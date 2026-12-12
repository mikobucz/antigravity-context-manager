import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type CategoryId =
  | "system"
  | "tool_outputs"
  | "user"
  | "assistant"
  | "thinking"
  | "tool_calls";

export interface CategoryBreakdown {
  id: CategoryId;
  label: string;
  tokens: number;
  pctOfContext: number;
  pctOfWindow: number;
  itemCount: number;
  color: string;
}

export interface ContextHogItem {
  stepIndex: number;
  category: Exclude<CategoryId, "system">;
  toolName?: string;
  label: string;
  detail?: string;
  filePath?: string;
  tokens: number;
  pctOfContext: number;
  chars: number;
  preview: string;
  createdAt?: string;
}

export interface TurnPoint {
  turn: number;
  stepIndex: number;
  createdAt?: string;
  totalContext: number;
  freshInput: number;
  cacheRead: number;
  outputTokens: number;
  cacheHitRate: number;
  delta: number;
  compacted: boolean;
}

export interface ConversationSummary {
  id: string;
  title: string;
  model: string;
  turns: number;
  totalContext: number;
  contextWindow: number;
  utilizationPct: number;
  sizeBytes: number;
  startedAt: string;
  startedAtMs: number;
  updatedAt: string;
  updatedAtMs: number;
  parentId?: string;
  parentTitle?: string;
  parentStartedAt?: string;
  subagentIndex?: number;
  subagentRole?: string;
}

export interface EnvironmentStats {
  mcpServerCount: number;
  mcpToolCount: number;
  memoryFileCount: number;
  memoryTokens: number;
  memoryFiles: Array<{ name: string; path: string; tokens: number }>;
  skillCount: number;
  skillIndexTokens: number;
}

export interface ContextAnalysis {
  conversationId: string;
  title: string;
  model: string;
  startedAt: string;
  updatedAt: string;
  parentId?: string;
  parentTitle?: string;
  parentStartedAt?: string;
  subagentIndex?: number;
  subagentRole?: string;
  totalContext: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  totalOutputTokens: number;
  contextWindow: number;
  autocompactBufferTokens: number;
  freeTokens: number;
  utilizationPct: number;
  turnCount: number;
  stepCount: number;
  compactionCount: number;
  activeSinceStep: number;
  baselineTokens: number;
  calibrationRatio: number;
  categories: CategoryBreakdown[];
  topHogs: ContextHogItem[];
  turns: TurnPoint[];
  toolSummaryByName: Array<{
    name: string;
    calls: number;
    outputTokens: number;
    pctOfContext: number;
  }>;
  envStats: EnvironmentStats;
}

interface RawToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface RawTranscriptEntry {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  content?: string;
  thinking?: string;
  tool_calls?: RawToolCall[];
}

const CHARS_PER_TOKEN_ESTIMATE = 3.8;

const CATEGORY_META: Record<CategoryId, { label: string; color: string }> = {
  system: { label: "System & tools", color: "#60a5fa" },
  tool_outputs: { label: "Tool outputs", color: "#38bdf8" },
  tool_calls: { label: "Tool call args", color: "#818cf8" },
  user: { label: "User messages", color: "#34d399" },
  assistant: { label: "Assistant replies", color: "#a78bfa" },
  thinking: { label: "Thinking", color: "#f472b6" },
};

function collectEnvironmentStats(): EnvironmentStats {
  const geminiRoot = path.join(os.homedir(), ".gemini");
  const agyRoot = path.join(geminiRoot, "antigravity");
  const configRoot = path.join(geminiRoot, "config");

  // 1. MCP servers & tool schemas
  let mcpServerCount = 0;
  let mcpToolCount = 0;
  const mcpDir = path.join(agyRoot, "mcp");
  if (fs.existsSync(mcpDir)) {
    try {
      for (const d of fs.readdirSync(mcpDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        mcpServerCount++;
        const srvDir = path.join(mcpDir, d.name);
        for (const f of fs.readdirSync(srvDir)) {
          if (f.endsWith(".json")) mcpToolCount++;
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. Memory / Rules files
  const memoryFiles: Array<{ name: string; path: string; tokens: number }> = [];
  const candidateFiles = [
    path.join(geminiRoot, "GEMINI.md"),
    path.join(configRoot, "GEMINI.md"),
    path.join(configRoot, "AGENTS.md"),
  ];
  for (const fp of candidateFiles) {
    if (fs.existsSync(fp)) {
      try {
        const text = fs.readFileSync(fp, "utf8");
        const tokens = estimateTokens(text);
        if (tokens > 0) {
          memoryFiles.push({ name: path.basename(fp), path: fp, tokens });
        }
      } catch {
        // ignore
      }
    }
  }
  const rulesDir = path.join(configRoot, "rules");
  if (fs.existsSync(rulesDir)) {
    try {
      for (const f of fs.readdirSync(rulesDir)) {
        if (!f.endsWith(".md")) continue;
        const fp = path.join(rulesDir, f);
        const tokens = estimateTokens(fs.readFileSync(fp, "utf8"));
        if (tokens > 0) memoryFiles.push({ name: f, path: fp, tokens });
      }
    } catch {
      // ignore
    }
  }
  const memoryTokens = memoryFiles.reduce((s, f) => s + f.tokens, 0);

  // 3. Skills (builtin + user)
  let skillCount = 0;
  let skillIndexTokens = 0;
  const skillRoots = [
    path.join(configRoot, "skills"),
    path.join(agyRoot, "builtin", "skills"),
  ];
  const seenSkills = new Set<string>();
  for (const root of skillRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory() || seenSkills.has(d.name)) continue;
        const skillMd = path.join(root, d.name, "SKILL.md");
        if (!fs.existsSync(skillMd)) continue;
        seenSkills.add(d.name);
        skillCount++;
        // Estimate frontmatter description contribution (~first 450 chars)
        const head = fs.readFileSync(skillMd, "utf8").slice(0, 450);
        skillIndexTokens += estimateTokens(head);
      }
    } catch {
      // ignore
    }
  }

  return {
    mcpServerCount,
    mcpToolCount,
    memoryFileCount: memoryFiles.length,
    memoryTokens,
    memoryFiles,
    skillCount,
    skillIndexTokens,
  };
}

export function getBrainDir(): string {
  return (
    process.env.ANTIGRAVITY_BRAIN_DIR ||
    path.join(os.homedir(), ".gemini", "antigravity", "brain")
  );
}

export function inferContextWindow(model: string): number {
  const m = (model || "").toLowerCase();
  if (m.includes("gemini")) return 1_000_000;
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-4.1") || m.includes("gpt-5")) return 1_000_000;
  if (m.includes("o1") || m.includes("o3") || m.includes("o4")) return 200_000;
  if (m.includes("gpt-4o")) return 128_000;
  return 200_000;
}

function estimateTokens(text: string | undefined): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

function unwrapJsonString(value: unknown): string {
  if (typeof value !== "string") {
    if (value == null) return "";
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    } catch {
      return value;
    }
  }
  return value;
}

function extractUserRequestText(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const body = match ? match[1] : raw;
  return body.replace(/\s+/g, " ").trim();
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1).trimEnd() + "…";
}

function findTranscriptPath(convDir: string): string | null {
  const full = path.join(convDir, ".system_generated", "logs", "transcript_full.jsonl");
  if (fs.existsSync(full)) return full;
  const compact = path.join(convDir, ".system_generated", "logs", "transcript.jsonl");
  if (fs.existsSync(compact)) return compact;
  return null;
}

function parseJsonlFile(filePath: string): RawTranscriptEntry[] {
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const entries: RawTranscriptEntry[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed) as RawTranscriptEntry);
    } catch {
      // Ignore partial trailing line while Antigravity is mid-write
    }
  }
  return entries;
}

function describeToolCall(tc: RawToolCall | undefined): {
  toolName: string;
  label: string;
  detail?: string;
  filePath?: string;
} {
  const toolName = tc?.name || "tool";
  const args = tc?.args || {};

  const rawPath = args.Path ?? args.path ?? args.TargetFile ?? args.filePath;
  if (rawPath) {
    const filePath = unwrapJsonString(rawPath);
    const base = path.basename(filePath) || filePath;
    return { toolName, label: base, detail: filePath, filePath };
  }

  if (args.toolSummary) {
    const summary = unwrapJsonString(args.toolSummary);
    const cmd = args.CommandLine ? unwrapJsonString(args.CommandLine) : undefined;
    return {
      toolName,
      label: truncate(summary, 56),
      detail: cmd ? truncate(cmd.replace(/\s+/g, " "), 120) : undefined,
    };
  }

  if (args.CommandLine) {
    const cmd = unwrapJsonString(args.CommandLine).replace(/\s+/g, " ");
    return { toolName, label: truncate(cmd, 56), detail: truncate(cmd, 120) };
  }

  if (args.query) {
    const q = unwrapJsonString(args.query);
    return { toolName, label: truncate(q, 56) };
  }

  if (args.focus) {
    return { toolName, label: truncate(unwrapJsonString(args.focus), 56) };
  }

  const keys = Object.keys(args);
  if (keys.length > 0) {
    const firstVal = unwrapJsonString(args[keys[0]]).replace(/\s+/g, " ");
    return { toolName, label: `${toolName}: ${truncate(firstVal, 44)}` };
  }

  return { toolName, label: toolName };
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SENDER_UUID_RE =
  /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const SWARM_ROLE_RE = /for @([a-z0-9_-]+)/i;

function extractStartedAt(
  entries: RawTranscriptEntry[],
  fallbackMs: number
): { startedAt: string; startedAtMs: number } {
  // Prefer the first USER_INPUT timestamp (when the user started the prompt)
  for (const e of entries) {
    if (e.type === "USER_INPUT" && e.created_at) {
      const ms = Date.parse(e.created_at);
      if (Number.isFinite(ms)) {
        return { startedAt: new Date(ms).toISOString(), startedAtMs: ms };
      }
    }
  }
  // Fallback to the earliest entry timestamp (e.g. for subagents)
  for (const e of entries) {
    if (e.created_at) {
      const ms = Date.parse(e.created_at);
      if (Number.isFinite(ms)) {
        return { startedAt: new Date(ms).toISOString(), startedAtMs: ms };
      }
    }
  }
  return { startedAt: new Date(fallbackMs).toISOString(), startedAtMs: fallbackMs };
}

function extractSubagentInfo(
  convId: string,
  entries: RawTranscriptEntry[]
): { parentId?: string; subagentRole?: string } {
  let parentId: string | undefined;
  let subagentRole: string | undefined;
  const limit = Math.min(entries.length, 6);
  for (let i = 0; i < limit; i++) {
    const e = entries[i];
    if (e.type === "USER_INPUT") break;
    if (e.type !== "SYSTEM_MESSAGE" || !e.content) continue;
    if (!parentId) {
      const m = e.content.match(SENDER_UUID_RE);
      if (m && m[1].toLowerCase() !== convId.toLowerCase()) {
        parentId = m[1];
      }
    }
    if (!subagentRole) {
      const rm = e.content.match(SWARM_ROLE_RE);
      if (rm) subagentRole = rm[1];
    }
  }
  return { parentId, subagentRole };
}

interface SpawnedChildInfo {
  order: number;
  role?: string;
}

function extractSpawnedChildren(entries: RawTranscriptEntry[]): Map<string, SpawnedChildInfo> {
  const children = new Map<string, SpawnedChildInfo>();
  let pending: RawToolCall[] = [];
  let nextOrder = 1;

  for (const e of entries) {
    if (e.type === "USER_INPUT") {
      pending = [];
    } else if (e.type === "PLANNER_RESPONSE") {
      pending = Array.isArray(e.tool_calls) ? [...e.tool_calls] : [];
    } else if (e.type === "GENERIC") {
      const tc = pending.shift();
      if (!tc || !e.content) continue;
      if (tc.name === "invoke_subagent" || tc.name === "swarm") {
        // Match conversationId or conversation_id in tool output
        const matches = e.content.matchAll(
          /"(?:conversationId|conversation_id)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi
        );
        const roleRaw = tc.args?.Role ?? tc.args?.name;
        const role = roleRaw ? unwrapJsonString(roleRaw) : undefined;
        for (const m of matches) {
          const childId = m[1];
          if (!children.has(childId)) {
            children.set(childId, { order: nextOrder++, role });
          }
        }
      }
    }
  }

  return children;
}

interface ParentMeta {
  title: string;
  startedAt: string;
  spawnedChildren: Map<string, SpawnedChildInfo>;
}

function loadParentMetaFromDisk(brainDir: string, parentId: string): ParentMeta | null {
  if (!UUID_RE.test(parentId)) return null;
  const safeId = path.basename(parentId);
  const tf = findTranscriptPath(path.join(brainDir, safeId));
  if (!tf) return null;
  try {
    const stat = fs.statSync(tf);
    const entries = parseJsonlFile(tf);
    let title = "Untitled conversation";
    for (const e of entries) {
      if (e.type === "USER_INPUT" && e.content) {
        const text = extractUserRequestText(e.content);
        if (text) {
          title = truncate(text, 72);
          break;
        }
      }
    }
    const { startedAt } = extractStartedAt(entries, stat.mtimeMs);
    const spawnedChildren = extractSpawnedChildren(entries);
    return { title, startedAt, spawnedChildren };
  } catch {
    return null;
  }
}

export function listConversations(limit = 30): ConversationSummary[] {
  const brainDir = getBrainDir();
  if (!fs.existsSync(brainDir)) return [];

  const dirs = fs.readdirSync(brainDir, { withFileTypes: true });
  const candidates: Array<{ id: string; filePath: string; mtimeMs: number; size: number }> = [];

  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const convDir = path.join(brainDir, d.name);
    const tf = findTranscriptPath(convDir);
    if (!tf) continue;
    try {
      const stat = fs.statSync(tf);
      candidates.push({ id: d.name, filePath: tf, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      // Skip inaccessible files
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = candidates.slice(0, limit);

  const results: ConversationSummary[] = [];
  const parentMetaCache = new Map<string, ParentMeta>();

  for (const c of selected) {
    try {
      const entries = parseJsonlFile(c.filePath);
      let title = "Untitled conversation";
      let model = "unknown";
      let turns = 0;
      let totalContext = 0;

      for (const e of entries) {
        if (title === "Untitled conversation" && e.type === "USER_INPUT" && e.content) {
          const text = extractUserRequestText(e.content);
          if (text) title = truncate(text, 72);
        }
        if (e.type === "PLANNER_RESPONSE") {
          turns++;
          if (e.model) model = e.model;
          const t = (e.input_tokens || 0) + (e.cache_read_tokens || 0);
          if (t > 0) totalContext = t;
        }
      }

      const { startedAt, startedAtMs } = extractStartedAt(entries, c.mtimeMs);
      const { parentId, subagentRole } =
        title === "Untitled conversation" ? extractSubagentInfo(c.id, entries) : {};
      const spawnedChildren = extractSpawnedChildren(entries);

      parentMetaCache.set(c.id, { title, startedAt, spawnedChildren });

      const contextWindow = inferContextWindow(model);
      results.push({
        id: c.id,
        title,
        model,
        turns,
        totalContext,
        contextWindow,
        utilizationPct: contextWindow > 0 ? (totalContext / contextWindow) * 100 : 0,
        sizeBytes: c.size,
        startedAt,
        startedAtMs,
        updatedAt: new Date(c.mtimeMs).toISOString(),
        updatedAtMs: c.mtimeMs,
        ...(parentId ? { parentId } : {}),
        ...(subagentRole ? { subagentRole } : {}),
      });
    } catch {
      // Skip malformed conversation
    }
  }

  // Enrich subagents with parent title, parent start time, and deterministic 1-based index
  const childrenByParent = new Map<string, ConversationSummary[]>();
  for (const conv of results) {
    if (!conv.parentId) continue;
    const list = childrenByParent.get(conv.parentId) || [];
    list.push(conv);
    childrenByParent.set(conv.parentId, list);
  }

  for (const [parentId, children] of childrenByParent.entries()) {
    let pMeta = parentMetaCache.get(parentId) || null;
    if (!pMeta) {
      pMeta = loadParentMetaFromDisk(brainDir, parentId);
      if (pMeta) parentMetaCache.set(parentId, pMeta);
    }

    // Sort fallback by startedAtMs ascending so numbering is stable
    const sorted = [...children].sort(
      (a, b) => a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id)
    );

    const usedOrders = new Set<number>();
    for (const child of sorted) {
      const spawnInfo = pMeta?.spawnedChildren.get(child.id);
      if (spawnInfo) {
        child.subagentIndex = spawnInfo.order;
        usedOrders.add(spawnInfo.order);
        if (!child.subagentRole && spawnInfo.role) {
          child.subagentRole = spawnInfo.role;
        }
      }
    }

    let fallbackOrder = 1;
    for (const child of sorted) {
      if (child.subagentIndex == null) {
        while (usedOrders.has(fallbackOrder)) fallbackOrder++;
        child.subagentIndex = fallbackOrder;
        usedOrders.add(fallbackOrder);
      }
      if (pMeta) {
        child.parentTitle = pMeta.title;
        child.parentStartedAt = pMeta.startedAt;
      }
    }
  }

  return results;
}

export function analyzeConversation(
  conversationId?: string,
  windowOverride?: number
): ContextAnalysis {
  const brainDir = getBrainDir();
  let targetId = conversationId;

  if (!targetId || targetId === "latest") {
    const convs = listConversations(1);
    if (convs.length === 0) {
      throw new Error(`No Antigravity conversation transcripts found in ${brainDir}`);
    }
    targetId = convs[0].id;
  }

  // Prevent path traversal
  const safeId = path.basename(targetId);
  const convDir = path.join(brainDir, safeId);
  const tf = findTranscriptPath(convDir);
  if (!tf) {
    throw new Error(`Transcript not found for conversation ${safeId}`);
  }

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

  const turns: TurnPoint[] = [];
  let compactionCount = 0;
  let activeSinceStep = 0;
  let prevTurnTotal = 0;

  // Pass 1: turns, compaction detection, baseline
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const stepIdx = e.step_index ?? i;

    if (title === "Untitled conversation" && e.type === "USER_INPUT" && e.content) {
      const text = extractUserRequestText(e.content);
      if (text) title = truncate(text, 80);
    }

    if (firstTurnStep === -1 && e.type === "USER_INPUT" && e.content) {
      preFirstTurnUserEst += estimateTokens(e.content);
    }

    if (e.type === "PLANNER_RESPONSE") {
      if (e.model) model = e.model;
      const fresh = e.input_tokens || 0;
      const cached = e.cache_read_tokens || 0;
      const total = fresh + cached;
      const out = e.output_tokens || 0;
      totalOutputTokens += out;

      if (firstTurnStep === -1 && total > 0) {
        firstTurnStep = stepIdx;
        firstTurnTotal = total;
      }

      const compacted = prevTurnTotal > 4000 && total > 0 && total < prevTurnTotal * 0.65;
      if (compacted) {
        compactionCount++;
        activeSinceStep = stepIdx;
      }

      const delta = prevTurnTotal > 0 ? total - prevTurnTotal : total;
      const hitRate = total > 0 ? cached / total : 0;

      turns.push({
        turn: turns.length + 1,
        stepIndex: stepIdx,
        createdAt: e.created_at,
        totalContext: total,
        freshInput: fresh,
        cacheRead: cached,
        outputTokens: out,
        cacheHitRate: hitRate,
        delta,
        compacted,
      });

      if (total > 0) {
        latestTotalContext = total;
        latestFreshInput = fresh;
        latestCacheRead = cached;
        prevTurnTotal = total;
      }
    }
  }

  const contextWindow =
    windowOverride && windowOverride > 0 ? windowOverride : inferContextWindow(model);

  const baselineTokens =
    firstTurnTotal > 0
      ? Math.max(0, Math.min(latestTotalContext, firstTurnTotal - preFirstTurnUserEst))
      : 0;

  // Pass 2: collect items in the active window (pairing GENERIC outputs with tool_calls)
  interface RawItem {
    stepIndex: number;
    category: Exclude<CategoryId, "system">;
    toolName?: string;
    label: string;
    detail?: string;
    filePath?: string;
    rawTokens: number;
    chars: number;
    preview: string;
    createdAt?: string;
  }

  const rawItems: RawItem[] = [];
  let pendingToolCalls: RawToolCall[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const stepIdx = e.step_index ?? i;
    const inActiveWindow = stepIdx >= activeSinceStep;

    if (e.type === "USER_INPUT") {
      pendingToolCalls = [];
      if (inActiveWindow && e.content) {
        const cleanText = extractUserRequestText(e.content);
        rawItems.push({
          stepIndex: stepIdx,
          category: "user",
          label: truncate(cleanText || "User message", 64),
          rawTokens: estimateTokens(e.content),
          chars: e.content.length,
          preview: truncate(cleanText || e.content, 500),
          createdAt: e.created_at,
        });
      }
    } else if (e.type === "PLANNER_RESPONSE") {
      pendingToolCalls = Array.isArray(e.tool_calls) ? [...e.tool_calls] : [];

      if (inActiveWindow) {
        if (e.content && e.content.trim()) {
          rawItems.push({
            stepIndex: stepIdx,
            category: "assistant",
            label: truncate(e.content.replace(/\s+/g, " ").trim(), 64),
            rawTokens: estimateTokens(e.content),
            chars: e.content.length,
            preview: truncate(e.content.trim(), 500),
            createdAt: e.created_at,
          });
        }

        if (e.thinking && e.thinking.trim()) {
          rawItems.push({
            stepIndex: stepIdx,
            category: "thinking",
            label: truncate(e.thinking.replace(/\s+/g, " ").trim(), 64),
            rawTokens: estimateTokens(e.thinking),
            chars: e.thinking.length,
            preview: truncate(e.thinking.trim(), 500),
            createdAt: e.created_at,
          });
        }

        if (e.tool_calls && e.tool_calls.length > 0) {
          for (const tc of e.tool_calls) {
            const serialized = JSON.stringify(tc);
            const desc = describeToolCall(tc);
            rawItems.push({
              stepIndex: stepIdx,
              category: "tool_calls",
              toolName: desc.toolName,
              label: desc.label,
              detail: desc.detail,
              filePath: desc.filePath,
              rawTokens: estimateTokens(serialized),
              chars: serialized.length,
              preview: truncate(serialized, 500),
              createdAt: e.created_at,
            });
          }
        }
      }
    } else if (e.type === "GENERIC") {
      const matchedCall = pendingToolCalls.shift();
      if (inActiveWindow && e.content) {
        const desc = describeToolCall(matchedCall);
        rawItems.push({
          stepIndex: stepIdx,
          category: "tool_outputs",
          toolName: desc.toolName,
          label: desc.label,
          detail: desc.detail,
          filePath: desc.filePath,
          rawTokens: estimateTokens(e.content),
          chars: e.content.length,
          preview: truncate(e.content.trim(), 500),
          createdAt: e.created_at,
        });
      }
    }
  }

  // Calibrate body items so categories sum exactly to latestTotalContext
  const remainingContext = Math.max(0, latestTotalContext - baselineTokens);
  const rawBodySum = rawItems.reduce((acc, it) => acc + it.rawTokens, 0);
  const calibrationRatio =
    rawBodySum > 0 && remainingContext > 0 ? remainingContext / rawBodySum : 1;

  const categoryTotals: Record<CategoryId, { tokens: number; count: number }> = {
    system: { tokens: baselineTokens, count: baselineTokens > 0 ? 1 : 0 },
    tool_outputs: { tokens: 0, count: 0 },
    user: { tokens: 0, count: 0 },
    assistant: { tokens: 0, count: 0 },
    thinking: { tokens: 0, count: 0 },
    tool_calls: { tokens: 0, count: 0 },
  };

  const toolMap = new Map<string, { calls: number; outputTokens: number }>();

  const calibratedItems: ContextHogItem[] = rawItems.map((it) => {
    const tokens = Math.max(1, Math.round(it.rawTokens * calibrationRatio));
    categoryTotals[it.category].tokens += tokens;
    categoryTotals[it.category].count += 1;

    if (it.category === "tool_outputs" && it.toolName) {
      const existing = toolMap.get(it.toolName) || { calls: 0, outputTokens: 0 };
      existing.calls += 1;
      existing.outputTokens += tokens;
      toolMap.set(it.toolName, existing);
    }

    return {
      stepIndex: it.stepIndex,
      category: it.category,
      toolName: it.toolName,
      label: it.label,
      detail: it.detail,
      filePath: it.filePath,
      tokens,
      pctOfContext: latestTotalContext > 0 ? (tokens / latestTotalContext) * 100 : 0,
      chars: it.chars,
      preview: it.preview,
      createdAt: it.createdAt,
    };
  });

  // Normalize rounding drift on the largest non-system category so sum === latestTotalContext
  const catOrder: CategoryId[] = [
    "system",
    "tool_outputs",
    "user",
    "assistant",
    "thinking",
    "tool_calls",
  ];
  const currentSum = catOrder.reduce((s, id) => s + categoryTotals[id].tokens, 0);
  const drift = latestTotalContext - currentSum;
  if (drift !== 0 && latestTotalContext > 0) {
    let largestCat: CategoryId = "tool_outputs";
    let maxVal = -1;
    for (const id of catOrder) {
      if (id === "system") continue;
      if (categoryTotals[id].tokens > maxVal) {
        maxVal = categoryTotals[id].tokens;
        largestCat = id;
      }
    }
    if (categoryTotals[largestCat].tokens + drift >= 0) {
      categoryTotals[largestCat].tokens += drift;
    }
  }

  const categories: CategoryBreakdown[] = catOrder.map((id) => {
    const tokens = categoryTotals[id].tokens;
    return {
      id,
      label: CATEGORY_META[id].label,
      color: CATEGORY_META[id].color,
      tokens,
      pctOfContext: latestTotalContext > 0 ? (tokens / latestTotalContext) * 100 : 0,
      pctOfWindow: contextWindow > 0 ? (tokens / contextWindow) * 100 : 0,
      itemCount: categoryTotals[id].count,
    };
  });

  calibratedItems.sort((a, b) => b.tokens - a.tokens);
  const topHogs = calibratedItems.slice(0, 25);

  const toolSummaryByName = Array.from(toolMap.entries())
    .map(([name, info]) => ({
      name,
      calls: info.calls,
      outputTokens: info.outputTokens,
      pctOfContext: latestTotalContext > 0 ? (info.outputTokens / latestTotalContext) * 100 : 0,
    }))
    .sort((a, b) => b.outputTokens - a.outputTokens);

  const autocompactBufferTokens = Math.round(contextWindow * 0.033);
  const freeTokens = Math.max(0, contextWindow - latestTotalContext - autocompactBufferTokens);
  const utilizationPct = contextWindow > 0 ? (latestTotalContext / contextWindow) * 100 : 0;
  const cacheHitRate = latestTotalContext > 0 ? latestCacheRead / latestTotalContext : 0;
  const envStats = collectEnvironmentStats();

  const { startedAt } = extractStartedAt(entries, stat.mtimeMs);
  let parentId: string | undefined;
  let parentTitle: string | undefined;
  let parentStartedAt: string | undefined;
  let subagentIndex: number | undefined;
  let subagentRole: string | undefined;

  if (title === "Untitled conversation") {
    const info = extractSubagentInfo(safeId, entries);
    parentId = info.parentId;
    subagentRole = info.subagentRole;
    if (parentId) {
      const pMeta = loadParentMetaFromDisk(brainDir, parentId);
      if (pMeta) {
        parentTitle = pMeta.title;
        parentStartedAt = pMeta.startedAt;
        const spawnInfo = pMeta.spawnedChildren.get(safeId);
        if (spawnInfo) {
          subagentIndex = spawnInfo.order;
          if (!subagentRole && spawnInfo.role) subagentRole = spawnInfo.role;
        }
        title = `${pMeta.title} — subagent ${subagentIndex ?? 1}`;
      }
    }
  }

  return {
    conversationId: safeId,
    title,
    model,
    startedAt,
    updatedAt: stat.mtime.toISOString(),
    ...(parentId ? { parentId } : {}),
    ...(parentTitle ? { parentTitle } : {}),
    ...(parentStartedAt ? { parentStartedAt } : {}),
    ...(subagentIndex != null ? { subagentIndex } : {}),
    ...(subagentRole ? { subagentRole } : {}),
    totalContext: latestTotalContext,
    freshInputTokens: latestFreshInput,
    cacheReadTokens: latestCacheRead,
    cacheHitRate,
    totalOutputTokens,
    contextWindow,
    autocompactBufferTokens,
    freeTokens,
    utilizationPct,
    turnCount: turns.length,
    stepCount: entries.length,
    compactionCount,
    activeSinceStep,
    baselineTokens,
    calibrationRatio,
    categories,
    topHogs,
    turns,
    toolSummaryByName,
    envStats,
  };
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatTextSummary(a: ContextAnalysis): string {
  const lines: string[] = [
    `Context Usage — ${a.title}`,
    `Model: ${a.model} | Conversation: ${a.conversationId}`,
    `Active Context: ${formatTokens(a.totalContext)} / ${formatTokens(a.contextWindow)} (${a.utilizationPct.toFixed(1)}%) | Cache Hit: ${(a.cacheHitRate * 100).toFixed(0)}% | Turns: ${a.turnCount}`,
    "",
    "Category Breakdown:",
  ];

  for (const c of a.categories) {
    if (c.tokens === 0) continue;
    lines.push(
      `  - ${c.label}: ${formatTokens(c.tokens)} tokens (${c.pctOfContext.toFixed(1)}% of active, ${c.pctOfWindow.toFixed(2)}% of window)`
    );
  }

  if (a.topHogs.length > 0) {
    lines.push("", "Top Context Hogs:");
    for (const h of a.topHogs.slice(0, 8)) {
      const prefix = h.toolName ? `[${h.toolName}] ` : `[${h.category}] `;
      lines.push(`  - ${prefix}${h.label}: ~${formatTokens(h.tokens)} tokens (${h.pctOfContext.toFixed(1)}%)`);
    }
  }

  return lines.join("\n");
}
