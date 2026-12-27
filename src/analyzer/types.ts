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
  toolSummaryByName: Array<{ name: string; calls: number; outputTokens: number; pctOfContext: number }>;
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
  savingsTokens: number;
  examples: Array<{ label: string; tokens: number; stepIndex?: number }>;
}

export interface RawToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

export interface RawTranscriptEntry {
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

export const CHARS_PER_TOKEN_ESTIMATE = 3.8;
export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export const CATEGORY_META: Record<CategoryId, { label: string; color: string }> = {
  system: { label: "System & tools", color: "#60a5fa" },
  tool_outputs: { label: "Tool outputs", color: "#38bdf8" },
  tool_calls: { label: "Tool call args", color: "#818cf8" },
  user: { label: "User messages", color: "#34d399" },
  assistant: { label: "Assistant replies", color: "#a78bfa" },
  thinking: { label: "Thinking", color: "#f472b6" },
};
