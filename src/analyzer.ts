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
  readRange?: string;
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
  annotationTitle?: string;
  projectName?: string;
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
  awaitingAgent?: boolean;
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
  annotationTitle?: string;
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
  recommendations: Recommendation[];
  reclaimableTokens: number;
  reclaimablePct: number;
}

export type RecommendationSeverity = "high" | "medium" | "low";

export interface Recommendation {
  id: string;
  severity: RecommendationSeverity;
  title: string;
  detail: string;
  action: string;
  /** Estimated tokens that could be freed (0 = advisory only). */
  savingsTokens: number;
  examples: Array<{ label: string; tokens: number; stepIndex?: number }>;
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
  readRange?: string;
} {
  const toolName = tc?.name || "tool";
  const args = tc?.args || {};

  const rawPath = args.Path ?? args.path ?? args.TargetFile ?? args.filePath;
  if (rawPath) {
    const filePath = unwrapJsonString(rawPath);
    const base = path.basename(filePath) || filePath;
    const startLine = args.StartLine ?? args.startLine;
    const endLine = args.EndLine ?? args.endLine;
    const readRange =
      startLine != null || endLine != null
        ? `${startLine ?? ""}-${endLine ?? ""}`
        : undefined;
    return { toolName, label: base, detail: filePath, filePath, readRange };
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

interface CachedConvSummary {
  filePath: string;
  mtimeMs: number;
  size: number;
  summary: ConversationSummary;
  parentMeta: ParentMeta;
}

interface CachedParentMeta {
  filePath: string;
  mtimeMs: number;
  size: number;
  meta: ParentMeta;
}

interface CachedAnnotation {
  mtimeMs: number;
  title?: string;
}

const convSummaryCache = new Map<string, CachedConvSummary>();
const diskParentMetaCache = new Map<string, CachedParentMeta>();
const annotationCache = new Map<string, CachedAnnotation>();

function loadParentMetaFromDisk(brainDir: string, parentId: string): ParentMeta | null {
  if (!UUID_RE.test(parentId)) return null;
  const safeId = path.basename(parentId);
  const tf = findTranscriptPath(path.join(brainDir, safeId));
  if (!tf) return null;
  try {
    const stat = fs.statSync(tf);
    const cached = diskParentMetaCache.get(safeId);
    if (
      cached &&
      cached.filePath === tf &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached.meta;
    }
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
    const meta: ParentMeta = { title, startedAt, spawnedChildren };
    diskParentMetaCache.set(safeId, { filePath: tf, mtimeMs: stat.mtimeMs, size: stat.size, meta });
    return meta;
  } catch {
    return null;
  }
}

const WORKSPACE_ROOT_NAMES = new Set([
  "code",
  "projects",
  "project",
  "repos",
  "repo",
  "src",
  "work",
  "dev",
  "github",
  "gitlab",
  "workspace",
  "workspaces",
  "git",
  "apps",
]);

const IGNORED_PATH_MARKERS = [
  "/.gemini/",
  "/appdata/",
  "/program files/",
  "/program files (x86)/",
  "/windows/",
  "/node_modules/",
  "/temp/",
  "/tmp/",
  "/.cache/",
  "/system32/",
];

const IGNORED_PROJECT_NAMES = new Set([
  "users",
  "home",
  "root",
  "desktop",
  "downloads",
  "documents",
  "tmp",
  "temp",
  "var",
  "etc",
  "usr",
  "opt",
  "bin",
]);

function extractProjectFromPath(rawPath: string): string | null {
  const cleaned = unwrapJsonString(rawPath).trim();
  if (!cleaned) return null;
  let norm = cleaned.replace(/\\/g, "/");
  if (norm.startsWith("file:///")) norm = norm.slice(8);
  else if (norm.startsWith("file://")) norm = norm.slice(7);
  try {
    norm = decodeURIComponent(norm);
  } catch {
    // keep as-is
  }
  const lower = norm.toLowerCase();
  if (IGNORED_PATH_MARKERS.some((m) => lower.includes(m))) return null;

  const parts = norm.split("/").filter(Boolean);
  if (parts.length < 2) return null;

  // Prefer segment immediately after known workspace roots (e.g. G:/code/<proj>/...)
  for (let i = 0; i < parts.length - 1; i++) {
    const segLower = parts[i].toLowerCase();
    if (WORKSPACE_ROOT_NAMES.has(segLower)) {
      const candidate = parts[i + 1];
      if (candidate && !IGNORED_PROJECT_NAMES.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
  }

  // Fallback for Windows drive paths like G:/MyProject/...
  if (/^[a-zA-Z]:$/.test(parts[0]) && parts.length >= 3) {
    const candidate = parts[1];
    if (candidate && !IGNORED_PROJECT_NAMES.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  // Fallback for POSIX home paths like /home/user/MyProject/...
  if (
    (parts[0].toLowerCase() === "home" || parts[0].toLowerCase() === "users") &&
    parts.length >= 4
  ) {
    const candidate = parts[2];
    if (candidate && !IGNORED_PROJECT_NAMES.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  return null;
}

function inferProjectName(entries: RawTranscriptEntry[]): string | undefined {
  const counts = new Map<string, number>();
  const pathKeys = [
    "Path",
    "path",
    "TargetFile",
    "filePath",
    "Cwd",
    "cwd",
    "SearchPath",
    "DirectoryPath",
    "Directory",
    "Workspace",
  ];

  for (const e of entries) {
    if (e.type !== "PLANNER_RESPONSE" || !Array.isArray(e.tool_calls)) continue;
    for (const tc of e.tool_calls) {
      const args = tc?.args;
      if (!args) continue;
      for (const k of pathKeys) {
        const val = args[k];
        if (typeof val !== "string") continue;
        const proj = extractProjectFromPath(val);
        if (proj) {
          counts.set(proj, (counts.get(proj) || 0) + 1);
        }
      }
    }
  }

  let best: string | undefined;
  let bestCount = 0;
  for (const [name, count] of counts.entries()) {
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

function readAnnotationTitle(convId: string): string | undefined {
  if (!UUID_RE.test(convId)) return undefined;
  const safeId = path.basename(convId);
  const annFile = path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "annotations",
    `${safeId}.pbtxt`
  );
  if (!fs.existsSync(annFile)) {
    annotationCache.delete(safeId);
    return undefined;
  }
  try {
    const stat = fs.statSync(annFile);
    const cached = annotationCache.get(safeId);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.title;
    }
    const raw = fs.readFileSync(annFile, "utf8");
    const m = raw.match(/\btitle\s*:\s*"((?:\\.|[^"\\])*)"/);
    let title: string | undefined;
    if (m) {
      const unescaped = m[1]
        .replace(/\\"/g, '"')
        .replace(/\\n/g, " ")
        .replace(/\\\\/g, "\\")
        .trim();
      title = unescaped || undefined;
    }
    annotationCache.set(safeId, { mtimeMs: stat.mtimeMs, title });
    return title;
  } catch {
    return undefined;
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
      const annotationTitle = readAnnotationTitle(c.id);
      const cached = convSummaryCache.get(c.id);
      if (
        cached &&
        cached.filePath === c.filePath &&
        cached.mtimeMs === c.mtimeMs &&
        cached.size === c.size
      ) {
        // Clone so parent enrichment below doesn't mutate cache entries across calls
        const cloned: ConversationSummary = { ...cached.summary };
        if (annotationTitle) cloned.annotationTitle = annotationTitle;
        else delete cloned.annotationTitle;
        const pMeta: ParentMeta = {
          ...cached.parentMeta,
          title: annotationTitle || cached.summary.title,
        };
        parentMetaCache.set(c.id, pMeta);
        results.push(cloned);
        continue;
      }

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
      const projectName = inferProjectName(entries);

      const pMeta: ParentMeta = { title: annotationTitle || title, startedAt, spawnedChildren };
      parentMetaCache.set(c.id, pMeta);

      const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;
      let awaitingAgent = false;
      if (lastEntry) {
        if (
          lastEntry.type === "USER_INPUT" ||
          lastEntry.type === "GENERIC" ||
          lastEntry.type === "SYSTEM_MESSAGE"
        ) {
          awaitingAgent = true;
        } else if (lastEntry.type === "PLANNER_RESPONSE") {
          awaitingAgent =
            Array.isArray(lastEntry.tool_calls) && lastEntry.tool_calls.length > 0;
        }
      }

      const contextWindow = inferContextWindow(model);
      const summary: ConversationSummary = {
        id: c.id,
        title,
        ...(annotationTitle ? { annotationTitle } : {}),
        ...(projectName ? { projectName } : {}),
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
        awaitingAgent,
        ...(parentId ? { parentId } : {}),
        ...(subagentRole ? { subagentRole } : {}),
      };
      convSummaryCache.set(c.id, {
        filePath: c.filePath,
        mtimeMs: c.mtimeMs,
        size: c.size,
        summary,
        parentMeta: pMeta,
      });
      results.push({ ...summary });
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

interface RecommendationInput {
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

function buildRecommendations(inp: RecommendationInput): {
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
  if (!safeId || safeId === "." || safeId === ".." || safeId !== targetId) {
    throw new Error(`Invalid conversation id: ${targetId}`);
  }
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
    readRange?: string;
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
              readRange: desc.readRange,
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
          readRange: desc.readRange,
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
      ...(it.readRange ? { readRange: it.readRange } : {}),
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
  // Keep global top 25 plus top 15 per category so category filters always show items
  const selectedHogs = new Set<ContextHogItem>(calibratedItems.slice(0, 25));
  const perCatCount = new Map<string, number>();
  for (const item of calibratedItems) {
    const c = perCatCount.get(item.category) || 0;
    if (c < 15) {
      selectedHogs.add(item);
      perCatCount.set(item.category, c + 1);
    }
  }
  const topHogs = Array.from(selectedHogs).sort((a, b) => b.tokens - a.tokens);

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
  const lastStep = entries.length > 0 ? (entries[entries.length - 1].step_index ?? entries.length - 1) : 0;
  const { recommendations, reclaimableTokens } = buildRecommendations({
    items: calibratedItems,
    categories,
    totalContext: latestTotalContext,
    contextWindow,
    utilizationPct,
    cacheHitRate,
    turnCount: turns.length,
    activeSinceStep,
    lastStep,
    envStats,
    toolSummary: toolSummaryByName,
  });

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

  const annotationTitle = readAnnotationTitle(safeId);

  return {
    conversationId: safeId,
    title,
    ...(annotationTitle ? { annotationTitle } : {}),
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
    recommendations,
    reclaimableTokens,
    reclaimablePct: latestTotalContext > 0 ? (reclaimableTokens / latestTotalContext) * 100 : 0,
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
