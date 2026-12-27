import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extractStartedAt,
  extractSubagentInfo,
  listConversations,
  loadParentMetaFromDisk,
  readAnnotationTitle,
} from "./conversations.js";
import { buildRecommendations } from "./recommendations.js";
import {
  CATEGORY_META,
  type CategoryBreakdown,
  type CategoryId,
  type ContextAnalysis,
  type ContextHogItem,
  type EnvironmentStats,
  type RawToolCall,
  type TurnPoint,
} from "./types.js";
import {
  describeToolCall,
  estimateTokens,
  extractUserRequestText,
  findTranscriptPath,
  formatTokens,
  getBrainDir,
  inferContextWindow,
  parseJsonlFile,
  truncate,
} from "./utils.js";

export type {
  CategoryBreakdown,
  CategoryId,
  ContextAnalysis,
  ContextHogItem,
  ConversationSummary,
  EnvironmentStats,
  Recommendation,
  RecommendationSeverity,
  TurnPoint,
} from "./types.js";
export { listConversations } from "./conversations.js";
export { formatTokens, getBrainDir, inferContextWindow } from "./utils.js";

function collectEnvironmentStats(): EnvironmentStats {
  const geminiRoot = path.join(os.homedir(), ".gemini");
  const agyRoot = path.join(geminiRoot, "antigravity");
  const configRoot = path.join(geminiRoot, "config");

  let mcpServerCount = 0;
  let mcpToolCount = 0;
  const mcpDir = path.join(agyRoot, "mcp");
  if (fs.existsSync(mcpDir)) {
    try {
      for (const d of fs.readdirSync(mcpDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        mcpServerCount++;
        mcpToolCount += fs.readdirSync(path.join(mcpDir, d.name)).filter((f) => f.endsWith(".json")).length;
      }
    } catch { /* ignore */ }
  }

  const memoryFiles: EnvironmentStats["memoryFiles"] = [];
  const addMem = (fp: string) => {
    try {
      if (!fs.existsSync(fp)) return;
      const tokens = estimateTokens(fs.readFileSync(fp, "utf8"));
      if (tokens > 0) memoryFiles.push({ name: path.basename(fp), path: fp, tokens });
    } catch { /* ignore */ }
  };
  for (const fp of [path.join(geminiRoot, "GEMINI.md"), path.join(configRoot, "GEMINI.md"), path.join(configRoot, "AGENTS.md")]) addMem(fp);
  const rulesDir = path.join(configRoot, "rules");
  if (fs.existsSync(rulesDir)) {
    try { for (const f of fs.readdirSync(rulesDir)) if (f.endsWith(".md")) addMem(path.join(rulesDir, f)); } catch { /* ignore */ }
  }

  let skillCount = 0;
  let skillIndexTokens = 0;
  const seen = new Set<string>();
  for (const root of [path.join(configRoot, "skills"), path.join(agyRoot, "builtin", "skills")]) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory() || seen.has(d.name)) continue;
        const skillMd = path.join(root, d.name, "SKILL.md");
        if (!fs.existsSync(skillMd)) continue;
        seen.add(d.name);
        skillCount++;
        skillIndexTokens += estimateTokens(fs.readFileSync(skillMd, "utf8").slice(0, 450));
      }
    } catch { /* ignore */ }
  }

  return {
    mcpServerCount, mcpToolCount,
    memoryFileCount: memoryFiles.length,
    memoryTokens: memoryFiles.reduce((s, f) => s + f.tokens, 0),
    memoryFiles, skillCount, skillIndexTokens,
  };
}

export function analyzeConversation(conversationId?: string, windowOverride?: number): ContextAnalysis {
  const brainDir = getBrainDir();
  let targetId = conversationId;
  if (!targetId || targetId === "latest") {
    const convs = listConversations(1);
    if (convs.length === 0) throw new Error(`No Antigravity conversation transcripts found in ${brainDir}`);
    targetId = convs[0].id;
  }

  const safeId = path.basename(targetId);
  if (!safeId || safeId === "." || safeId === ".." || safeId !== targetId) throw new Error(`Invalid conversation id: ${targetId}`);
  const tf = findTranscriptPath(path.join(brainDir, safeId));
  if (!tf) throw new Error(`Transcript not found for conversation ${safeId}`);

  const stat = fs.statSync(tf);
  const entries = parseJsonlFile(tf);

  let title = "Untitled conversation";
  let model = "unknown";
  let totalOutputTokens = 0;
  let latestTotalContext = 0;
  let latestFreshInput = 0;
  let latestCacheRead = 0;
  let firstTurnStep = -1;
  let firstTurnTotal = 0;
  let preFirstTurnUserEst = 0;
  let compactionCount = 0;
  let activeSinceStep = 0;
  let prevTurnTotal = 0;
  const turns: TurnPoint[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const stepIdx = e.step_index ?? i;
    if (title === "Untitled conversation" && e.type === "USER_INPUT" && e.content) {
      const text = extractUserRequestText(e.content);
      if (text) title = truncate(text, 80);
    }
    if (firstTurnStep === -1 && e.type === "USER_INPUT" && e.content) preFirstTurnUserEst += estimateTokens(e.content);
    if (e.type !== "PLANNER_RESPONSE") continue;

    if (e.model) model = e.model;
    const fresh = e.input_tokens || 0;
    const cached = e.cache_read_tokens || 0;
    const total = fresh + cached;
    const out = e.output_tokens || 0;
    totalOutputTokens += out;
    if (firstTurnStep === -1 && total > 0) { firstTurnStep = stepIdx; firstTurnTotal = total; }

    const compacted = prevTurnTotal > 4000 && total > 0 && total < prevTurnTotal * 0.65;
    if (compacted) { compactionCount++; activeSinceStep = stepIdx; }
    turns.push({
      turn: turns.length + 1, stepIndex: stepIdx, createdAt: e.created_at,
      totalContext: total, freshInput: fresh, cacheRead: cached, outputTokens: out,
      cacheHitRate: total > 0 ? cached / total : 0,
      delta: prevTurnTotal > 0 ? total - prevTurnTotal : total, compacted,
    });
    if (total > 0) { latestTotalContext = total; latestFreshInput = fresh; latestCacheRead = cached; prevTurnTotal = total; }
  }

  const contextWindow = windowOverride && windowOverride > 0 ? windowOverride : inferContextWindow(model);
  const baselineTokens = firstTurnTotal > 0 ? Math.max(0, Math.min(latestTotalContext, firstTurnTotal - preFirstTurnUserEst)) : 0;

  type RawItem = Omit<ContextHogItem, "tokens" | "pctOfContext"> & { rawTokens: number };
  const rawItems: RawItem[] = [];
  let pendingToolCalls: RawToolCall[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const stepIdx = e.step_index ?? i;
    const active = stepIdx >= activeSinceStep;
    if (e.type === "USER_INPUT") {
      pendingToolCalls = [];
      if (active && e.content) {
        const clean = extractUserRequestText(e.content) || "User message";
        rawItems.push({ stepIndex: stepIdx, category: "user", label: truncate(clean, 64), rawTokens: estimateTokens(e.content), chars: e.content.length, preview: truncate(clean || e.content, 500), createdAt: e.created_at });
      }
    } else if (e.type === "PLANNER_RESPONSE") {
      pendingToolCalls = Array.isArray(e.tool_calls) ? [...e.tool_calls] : [];
      if (!active) continue;
      for (const [cat, text] of [["assistant", e.content], ["thinking", e.thinking]] as const) {
        if (text && text.trim()) {
          rawItems.push({ stepIndex: stepIdx, category: cat, label: truncate(text.replace(/\s+/g, " ").trim(), 64), rawTokens: estimateTokens(text), chars: text.length, preview: truncate(text.trim(), 500), createdAt: e.created_at });
        }
      }
      for (const tc of e.tool_calls || []) {
        const serialized = JSON.stringify(tc);
        const desc = describeToolCall(tc);
        rawItems.push({ stepIndex: stepIdx, category: "tool_calls", ...desc, rawTokens: estimateTokens(serialized), chars: serialized.length, preview: truncate(serialized, 500), createdAt: e.created_at });
      }
    } else if (e.type === "GENERIC") {
      const matched = pendingToolCalls.shift();
      if (active && e.content) {
        rawItems.push({ stepIndex: stepIdx, category: "tool_outputs", ...describeToolCall(matched), rawTokens: estimateTokens(e.content), chars: e.content.length, preview: truncate(e.content.trim(), 500), createdAt: e.created_at });
      }
    }
  }

  const remaining = Math.max(0, latestTotalContext - baselineTokens);
  const rawBodySum = rawItems.reduce((acc, it) => acc + it.rawTokens, 0);
  const calibrationRatio = rawBodySum > 0 && remaining > 0 ? remaining / rawBodySum : 1;

  const catOrder: CategoryId[] = ["system", "tool_outputs", "user", "assistant", "thinking", "tool_calls"];
  const categoryTotals: Record<CategoryId, { tokens: number; count: number }> = {
    system: { tokens: baselineTokens, count: baselineTokens > 0 ? 1 : 0 },
    tool_outputs: { tokens: 0, count: 0 }, user: { tokens: 0, count: 0 },
    assistant: { tokens: 0, count: 0 }, thinking: { tokens: 0, count: 0 }, tool_calls: { tokens: 0, count: 0 },
  };
  const toolMap = new Map<string, { calls: number; outputTokens: number }>();

  const calibratedItems: ContextHogItem[] = rawItems.map(({ rawTokens, ...rest }) => {
    const tokens = Math.max(1, Math.round(rawTokens * calibrationRatio));
    categoryTotals[rest.category].tokens += tokens;
    categoryTotals[rest.category].count += 1;
    if (rest.category === "tool_outputs" && rest.toolName) {
      const ex = toolMap.get(rest.toolName) || { calls: 0, outputTokens: 0 };
      toolMap.set(rest.toolName, { calls: ex.calls + 1, outputTokens: ex.outputTokens + tokens });
    }
    return { ...rest, tokens, pctOfContext: latestTotalContext > 0 ? (tokens / latestTotalContext) * 100 : 0 };
  });

  const drift = latestTotalContext - catOrder.reduce((s, id) => s + categoryTotals[id].tokens, 0);
  if (drift !== 0 && latestTotalContext > 0) {
    const largest = catOrder.slice(1).reduce((best, id) => (categoryTotals[id].tokens > categoryTotals[best].tokens ? id : best), "tool_outputs" as CategoryId);
    if (categoryTotals[largest].tokens + drift >= 0) categoryTotals[largest].tokens += drift;
  }

  const categories: CategoryBreakdown[] = catOrder.map((id) => ({
    id, ...CATEGORY_META[id], tokens: categoryTotals[id].tokens,
    pctOfContext: latestTotalContext > 0 ? (categoryTotals[id].tokens / latestTotalContext) * 100 : 0,
    pctOfWindow: contextWindow > 0 ? (categoryTotals[id].tokens / contextWindow) * 100 : 0,
    itemCount: categoryTotals[id].count,
  }));

  calibratedItems.sort((a, b) => b.tokens - a.tokens);
  const selectedHogs = new Set<ContextHogItem>(calibratedItems.slice(0, 25));
  const perCat = new Map<string, number>();
  for (const item of calibratedItems) {
    const c = perCat.get(item.category) || 0;
    if (c < 15) { selectedHogs.add(item); perCat.set(item.category, c + 1); }
  }
  const topHogs = Array.from(selectedHogs).sort((a, b) => b.tokens - a.tokens);
  const toolSummaryByName = Array.from(toolMap.entries())
    .map(([name, info]) => ({ name, ...info, pctOfContext: latestTotalContext > 0 ? (info.outputTokens / latestTotalContext) * 100 : 0 }))
    .sort((a, b) => b.outputTokens - a.outputTokens);

  const autocompactBufferTokens = Math.round(contextWindow * 0.033);
  const freeTokens = Math.max(0, contextWindow - latestTotalContext - autocompactBufferTokens);
  const utilizationPct = contextWindow > 0 ? (latestTotalContext / contextWindow) * 100 : 0;
  const cacheHitRate = latestTotalContext > 0 ? latestCacheRead / latestTotalContext : 0;
  const envStats = collectEnvironmentStats();
  const lastStep = entries.length > 0 ? (entries[entries.length - 1].step_index ?? entries.length - 1) : 0;
  const { recommendations, reclaimableTokens } = buildRecommendations({
    items: calibratedItems, categories, totalContext: latestTotalContext, contextWindow,
    utilizationPct, cacheHitRate, turnCount: turns.length, activeSinceStep, lastStep,
    envStats, toolSummary: toolSummaryByName,
  });

  const { startedAt } = extractStartedAt(entries, stat.mtimeMs);
  let parentId: string | undefined, parentTitle: string | undefined, parentStartedAt: string | undefined;
  let subagentIndex: number | undefined, subagentRole: string | undefined;
  if (title === "Untitled conversation") {
    ({ parentId, subagentRole } = extractSubagentInfo(safeId, entries));
    const pMeta = parentId ? loadParentMetaFromDisk(brainDir, parentId) : null;
    if (pMeta) {
      parentTitle = pMeta.title;
      parentStartedAt = pMeta.startedAt;
      const spawnInfo = pMeta.spawnedChildren.get(safeId);
      if (spawnInfo) { subagentIndex = spawnInfo.order; if (!subagentRole && spawnInfo.role) subagentRole = spawnInfo.role; }
      title = `${pMeta.title} — subagent ${subagentIndex ?? 1}`;
    }
  }
  const annotationTitle = readAnnotationTitle(safeId);

  return {
    conversationId: safeId, title, model, startedAt, updatedAt: stat.mtime.toISOString(),
    ...(annotationTitle ? { annotationTitle } : {}),
    ...(parentId ? { parentId } : {}), ...(parentTitle ? { parentTitle } : {}),
    ...(parentStartedAt ? { parentStartedAt } : {}), ...(subagentIndex != null ? { subagentIndex } : {}),
    ...(subagentRole ? { subagentRole } : {}),
    totalContext: latestTotalContext, freshInputTokens: latestFreshInput, cacheReadTokens: latestCacheRead,
    cacheHitRate, totalOutputTokens, contextWindow, autocompactBufferTokens, freeTokens, utilizationPct,
    turnCount: turns.length, stepCount: entries.length, compactionCount, activeSinceStep, baselineTokens,
    calibrationRatio, categories, topHogs, turns, toolSummaryByName, envStats, recommendations,
    reclaimableTokens, reclaimablePct: latestTotalContext > 0 ? (reclaimableTokens / latestTotalContext) * 100 : 0,
  };
}

export function formatTextSummary(a: ContextAnalysis): string {
  const lines = [
    `Context Usage — ${a.title}`,
    `Model: ${a.model} | Conversation: ${a.conversationId}`,
    `Active Context: ${formatTokens(a.totalContext)} / ${formatTokens(a.contextWindow)} (${a.utilizationPct.toFixed(1)}%) | Cache Hit: ${(a.cacheHitRate * 100).toFixed(0)}% | Turns: ${a.turnCount}`,
    "",
    "Category Breakdown:",
    ...a.categories.filter((c) => c.tokens > 0).map((c) => `  - ${c.label}: ${formatTokens(c.tokens)} tokens (${c.pctOfContext.toFixed(1)}% of active, ${c.pctOfWindow.toFixed(2)}% of window)`),
  ];
  if (a.topHogs.length > 0) {
    lines.push("", "Top Context Hogs:", ...a.topHogs.slice(0, 8).map((h) => `  - [${h.toolName || h.category}] ${h.label}: ~${formatTokens(h.tokens)} tokens (${h.pctOfContext.toFixed(1)}%)`));
  }
  return lines.join("\n");
}
