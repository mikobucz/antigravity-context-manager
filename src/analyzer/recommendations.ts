import path from "node:path";
import type {
  CategoryBreakdown,
  ContextAnalysis,
  ContextHogItem,
  EnvironmentStats,
  Recommendation,
  RecommendationSeverity,
} from "./types.js";

export interface RecommendationInput {
  items: ContextHogItem[];
  categories: CategoryBreakdown[];
  totalContext: number;
  contextWindow: number;
  utilizationPct: number;
  cacheHitRate: number;
  turnCount: number;
  activeSinceStep: number;
  lastStep: number;
  envStats: EnvironmentStats;
  toolSummary: ContextAnalysis["toolSummaryByName"];
}

export function buildRecommendations(inp: RecommendationInput): {
  recommendations: Recommendation[];
  reclaimableTokens: number;
} {
  const recs: Recommendation[] = [];
  // Per-item savings (max across rules) so overlapping rules are not double-counted.
  const saved = new Map<string, number>();
  const key = (it: ContextHogItem) => `${it.stepIndex}|${it.category}|${it.label}|${it.tokens}`;
  const claim = (id: string, tokens: number) =>
    saved.set(id, Math.max(saved.get(id) || 0, tokens));
  const ex = (it: ContextHogItem) => ({
    label: `${it.toolName ? `[${it.toolName}] ` : ""}${it.label}`,
    tokens: it.tokens,
    stepIndex: it.stepIndex,
  });

  const outputs = inp.items.filter((i) => i.category === "tool_outputs");

  // 1. Same file (and same line range) read multiple times: older copies are redundant.
  const READ_TOOL_RE = /^(read|view|get|open|cat)_?(file|resource)?$/i;
  const byFile = new Map<string, { filePath: string; items: ContextHogItem[] }>();
  for (const it of outputs) {
    if (!it.filePath || it.tokens < 300) continue;
    if (!it.toolName || !READ_TOOL_RE.test(it.toolName)) continue;
    const readKey = `${it.filePath}#${it.readRange || "full"}`;
    const entry = byFile.get(readKey) || { filePath: it.filePath, items: [] };
    entry.items.push(it);
    byFile.set(readKey, entry);
  }
  const dupGroups: Array<{ file: string; copies: number; wasted: number; stale: ContextHogItem[] }> = [];
  for (const { filePath, items: list } of byFile.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.stepIndex - b.stepIndex);
    const stale = sorted.slice(0, -1);
    const wasted = stale.reduce((s, i) => s + i.tokens, 0);
    dupGroups.push({ file: filePath, copies: list.length, wasted, stale });
    for (const s of stale) claim(key(s), s.tokens);
  }
  if (dupGroups.length > 0) {
    dupGroups.sort((a, b) => b.wasted - a.wasted);
    const total = dupGroups.reduce((s, g) => s + g.wasted, 0);
    recs.push({
      id: "duplicate-reads",
      severity: total >= inp.contextWindow * 0.03 ? "high" : "medium",
      title: `${dupGroups.length} file${dupGroups.length > 1 ? "s" : ""} read more than once`,
      detail:
        "Older copies of the same file/output sit in context next to the newest one (the file may have changed in between).",
      action:
        "Read once and keep notes, use line ranges or grep instead of whole-file reads, or /compact to drop stale copies.",
      savingsTokens: total,
      examples: dupGroups.slice(0, 3).map((g) => ({
        label: `${path.basename(g.file)} ×${g.copies}`,
        tokens: g.wasted,
      })),
    });
  }

  // 2. Oversized single tool outputs.
  const bigThreshold = Math.max(8_000, inp.totalContext * 0.05);
  const big = outputs
    .filter((i) => i.tokens >= bigThreshold)
    .sort((a, b) => b.tokens - a.tokens);
  if (big.length > 0) {
    const total = big.reduce((s, i) => s + Math.round(i.tokens * 0.7), 0);
    for (const b of big) claim(key(b), Math.round(b.tokens * 0.7));
    recs.push({
      id: "oversized-outputs",
      severity: big.some((b) => b.tokens >= inp.totalContext * 0.1) ? "high" : "medium",
      title: `${big.length} very large tool output${big.length > 1 ? "s" : ""}`,
      detail: `Single results above ~${Math.round(bigThreshold / 1000)}k tokens. Typically ~70% of that is noise (logs, whole files, long listings).`,
      action:
        "Next time pipe through head/tail/grep, read line ranges, or limit command output. /compact removes what's already there.",
      savingsTokens: total,
      examples: big.slice(0, 3).map(ex),
    });
  }

  // 3. Stale tool outputs: old and big, safe to compact.
  const span = Math.max(1, inp.lastStep - inp.activeSinceStep);
  const staleCutoff = inp.activeSinceStep + span * 0.6;
  const stale = outputs
    .filter((i) => i.stepIndex < staleCutoff && i.tokens >= 1_500)
    .sort((a, b) => b.tokens - a.tokens);
  if (stale.length >= 3 && inp.turnCount >= 8) {
    const total = stale.reduce((s, i) => s + i.tokens, 0);
    for (const s of stale) claim(key(s), s.tokens);
    recs.push({
      id: "stale-outputs",
      severity: total >= inp.contextWindow * 0.05 ? "medium" : "low",
      title: `${stale.length} old tool outputs still in context`,
      detail:
        "Results from the first 60% of the active window, each over 1.5k tokens. They were useful then and are rarely needed verbatim now.",
      action: "Run /compact, or start a new conversation and carry over only the summary.",
      savingsTokens: total,
      examples: stale.slice(0, 3).map(ex),
    });
  }

  // 4. Large tool-call arguments (e.g. full file bodies sent in write calls).
  const bigArgs = inp.items
    .filter((i) => i.category === "tool_calls" && i.tokens >= 3_000)
    .sort((a, b) => b.tokens - a.tokens);
  if (bigArgs.length > 0) {
    const total = bigArgs.reduce((s, i) => s + Math.round(i.tokens * 0.5), 0);
    for (const b of bigArgs) claim(key(b), Math.round(b.tokens * 0.5));
    recs.push({
      id: "large-call-args",
      severity: "low",
      title: `${bigArgs.length} large tool call${bigArgs.length > 1 ? "s" : ""} (arguments)`,
      detail:
        "Full file contents or long scripts passed as arguments stay in context as well as being written to disk.",
      action: "Prefer targeted edits over rewriting whole files; keep scripts in files, not inline.",
      savingsTokens: total,
      examples: bigArgs.slice(0, 3).map(ex),
    });
  }

  // 5. One tool dominating the context.
  const topTool = inp.toolSummary[0];
  if (topTool && inp.totalContext > 0 && topTool.pctOfContext >= 25 && topTool.calls >= 3) {
    recs.push({
      id: "dominant-tool",
      severity: "low",
      title: `\`${topTool.name}\` owns ${topTool.pctOfContext.toFixed(0)}% of context`,
      detail: `${topTool.calls} calls returned ~${Math.round(topTool.outputTokens / 1000)}k tokens in total.`,
      action: "Check whether its output can be narrowed (filters, limits, summaries) or delegated to a subagent.",
      savingsTokens: 0,
      examples: [],
    });
  }

  // 6. Thinking share.
  const thinking = inp.categories.find((c) => c.id === "thinking");
  if (thinking && thinking.pctOfContext >= 20) {
    recs.push({
      id: "thinking-heavy",
      severity: "low",
      title: `Thinking takes ${thinking.pctOfContext.toFixed(0)}% of context`,
      detail: "Reasoning traces from earlier turns accumulate in the window.",
      action: "Use a lower reasoning effort for routine steps, or /compact after long reasoning phases.",
      savingsTokens: 0,
      examples: [],
    });
  }

  // 7. Heavy memory / rules files (loaded on every turn).
  for (const f of inp.envStats.memoryFiles) {
    if (f.tokens < 2_500) continue;
    claim(`env|${f.path}`, Math.round(f.tokens * 0.4));
    recs.push({
      id: `memory-${f.name}`,
      severity: f.tokens >= 6_000 ? "medium" : "low",
      title: `${f.name} is ~${(f.tokens / 1000).toFixed(1)}k tokens`,
      detail: "Rules/memory files are injected into every conversation.",
      action: "Trim duplicated or rarely used rules; move detail into skills that load on demand.",
      savingsTokens: Math.round(f.tokens * 0.4),
      examples: [{ label: f.path, tokens: f.tokens }],
    });
  }

  // 8. Low cache hit rate.
  if (inp.turnCount >= 5 && inp.totalContext > 20_000 && inp.cacheHitRate < 0.5) {
    recs.push({
      id: "low-cache",
      severity: "low",
      title: `Cache hit only ${(inp.cacheHitRate * 100).toFixed(0)}%`,
      detail: "Most of the prompt is re-processed each turn, which costs time and money.",
      action: "Avoid editing earlier context; long idle gaps can also expire the cache.",
      savingsTokens: 0,
      examples: [],
    });
  }

  // 9. Window pressure (listed first).
  if (inp.utilizationPct >= 60) {
    recs.push({
      id: "window-pressure",
      severity: inp.utilizationPct >= 80 ? "high" : "medium",
      title: `Context is ${inp.utilizationPct.toFixed(0)}% full`,
      detail: "Autocompact will trigger soon and may drop details you still need.",
      action: "Compact now on your terms, or checkpoint progress and start a fresh conversation.",
      savingsTokens: 0,
      examples: [],
    });
  }

  const rank: Record<RecommendationSeverity, number> = { high: 0, medium: 1, low: 2 };
  recs.sort(
    (a, b) => rank[a.severity] - rank[b.severity] || b.savingsTokens - a.savingsTokens
  );

  let reclaimable = 0;
  for (const v of saved.values()) reclaimable += v;
  return { recommendations: recs.slice(0, 8), reclaimableTokens: Math.min(reclaimable, inp.totalContext) };
}
