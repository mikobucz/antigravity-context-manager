import type { CategoryId, ContextAnalysis, ConversationSummary } from "../analyzer/index.js";

export interface Payload {
  analysis: ContextAnalysis | null;
  conversations: ConversationSummary[];
  error?: string;
}

export interface ContextLimits {
  warn: number;
  danger: number;
  barMax: number;
}

export const DEFAULT_LIMITS: ContextLimits = { warn: 70_000, danger: 120_000, barMax: 150_000 };

const readStore = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
export const writeStore = (key: string, val: string) => { try { localStorage.setItem(key, val); } catch { /* sandboxed */ } };

export function sanitizeLimits(raw?: Partial<ContextLimits> | null): ContextLimits {
  const num = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : fb);
  const warn = num(raw?.warn, DEFAULT_LIMITS.warn);
  return { warn, danger: Math.max(warn, num(raw?.danger, DEFAULT_LIMITS.danger)), barMax: num(raw?.barMax, DEFAULT_LIMITS.barMax) };
}

function loadLimits(): ContextLimits {
  const raw = readStore("ctx-inspector-limits");
  if (!raw) return { ...DEFAULT_LIMITS };
  try { return sanitizeLimits(JSON.parse(raw) as Partial<ContextLimits>); } catch { return { ...DEFAULT_LIMITS }; }
}

export const state = {
  analysis: null as ContextAnalysis | null,
  conversations: [] as ConversationSummary[],
  globalConversations: [] as ConversationSummary[],
  globalLoading: false,
  globalFilter: "all" as "all" | "working",
  limits: loadLimits(),
  limitsOpen: false,
  viewMode: "detail" as "detail" | "global",
  error: null as string | null,
  loading: true,
  followLatest: true,
  selectedId: "latest",
  windowOverride: 0,
  gridMode: "window" as "window" | "active",
  labelMode: (readStore("ctx-inspector-label-mode") === "time" ? "time" : "prompt") as "prompt" | "time",
  categoryFilter: "all" as "all" | Exclude<CategoryId, "system">,
  liveEnabled: true,
  expandedAll: false,
  showChart: false,
  expandedSteps: new Set<string>(),
  expandedRecs: new Set<string>(),
  inFlight: false,
  globalInFlight: false,
  canMessage: false,
  canUpdateContext: false,
  toast: null as string | null,
  lastRenderSig: "",
  lastStripRefreshMs: 0,
  selectOpen: false,
};

export function getContextLevel(tokens: number): "" | "warn" | "danger" {
  if (state.limits.danger > 0 && tokens >= state.limits.danger) return "danger";
  if (state.limits.warn > 0 && tokens >= state.limits.warn) return "warn";
  return "";
}

export const isInteractingWithSelect = (): boolean =>
  state.selectOpen || document.activeElement?.tagName === "SELECT";

export function computeSignature(payload: Payload): string {
  const a = payload.analysis;
  const top = payload.conversations[0];
  return [a?.conversationId ?? "", a?.updatedAt ?? "", a?.totalContext ?? 0, a?.stepCount ?? 0, a?.contextWindow ?? 0, payload.conversations.length, top?.id ?? "", top?.updatedAtMs ?? 0, payload.error ?? ""].join("|");
}

export const svgFilledGlyph = (color: string) =>
  `<svg viewBox="0 0 12 12" fill="none"><ellipse cx="6" cy="3.2" rx="4.2" ry="1.7" fill="${color}"/><path d="M1.8 3.2v5.4c0 .95 1.88 1.7 4.2 1.7s4.2-.75 4.2-1.7V3.2" fill="${color}" fill-opacity="0.82"/><path d="M1.8 5.9c0 .95 1.88 1.7 4.2 1.7s4.2-.75 4.2-1.7" stroke="#0e1116" stroke-width="0.9" stroke-opacity="0.55"/></svg>`;

export const svgFreeGlyph = (color = "currentColor", opacity = 0.34) =>
  `<svg viewBox="0 0 12 12" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="1.2" stroke-linecap="round"><path d="M2 4.3V2.5a.5.5 0 0 1 .5-.5h1.8M7.7 2h1.8a.5.5 0 0 1 .5.5v1.8M10 7.7v1.8a.5.5 0 0 1-.5.5H7.7M4.3 10H2.5a.5.5 0 0 1-.5-.5V7.7"/></svg>`;

export const svgBufferGlyph = (color = "currentColor", opacity = 0.55) =>
  `<svg viewBox="0 0 12 12" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="1.15" stroke-linecap="round"><rect x="2" y="2" width="8" height="8" rx="1.2"/><path d="M3.6 3.6l4.8 4.8M8.4 3.6L3.6 8.4"/></svg>`;

export const esc = (s?: string | null) =>
  s ? s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;") : "";

export const fmtLimK = (t: number) => (t <= 0 ? "0" : Number.isInteger(t / 1000) ? `${t / 1000}k` : `${(t / 1000).toFixed(1)}k`);

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return Number.isInteger(n / 1_000_000) ? `${n / 1_000_000}m` : `${(n / 1_000_000).toFixed(2)}m`;
  if (n >= 1_000) return n >= 100_000 ? `${(n / 1_000).toFixed(0)}k` : `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function fmtRelTime(iso: string): string {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (s < 10) return "now";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));
const parseDate = (iso?: string) => { const d = iso ? new Date(iso) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };

export function fmtClockTime(iso?: string, withSeconds = false): string {
  const d = parseDate(iso);
  return d ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}${withSeconds ? `:${pad2(d.getSeconds())}` : ""}` : "—";
}

export function fmtShortDate(iso?: string): string {
  const d = parseDate(iso);
  if (!d) return "";
  const yr = d.getFullYear() === new Date().getFullYear() ? "" : `.${String(d.getFullYear()).slice(-2)}`;
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}${yr}`;
}

export function fmtRecentTime(updatedIso?: string, startIso?: string): string {
  const u = parseDate(updatedIso);
  if (!u) return "—";
  const clock = fmtClockTime(updatedIso, false);
  const s = parseDate(startIso);
  const sameDay = !s || (u.getFullYear() === s.getFullYear() && u.getMonth() === s.getMonth() && u.getDate() === s.getDate());
  return sameDay ? clock : `${fmtShortDate(updatedIso)} ${clock}`;
}

export function fmtFullStartTime(iso?: string): string {
  const d = parseDate(iso);
  return d ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtClockTime(iso, true)}` : "unknown";
}

export function isConvWorking(c: ConversationSummary): boolean {
  const ageSec = Math.max(0, (Date.now() - c.updatedAtMs) / 1000);
  return ageSec < 25 || Boolean(c.awaitingAgent && ageSec < 120);
}

export const getConvStartIso = (c: ConversationSummary) => (c.parentId ? c.parentStartedAt || c.startedAt : c.startedAt);
export const getConvSubagentTag = (c: ConversationSummary) => (c.parentId ? `subagent ${c.subagentIndex ?? 1}` : null);
export const getConvPrimaryLabel = (c: ConversationSummary) =>
  state.labelMode === "time" ? fmtClockTime(getConvStartIso(c), true) : c.parentId ? c.parentTitle || c.title : c.title;

export function getConvSelectLabel(c: ConversationSummary): string {
  const sub = getConvSubagentTag(c);
  if (state.labelMode === "time") {
    const startIso = getConvStartIso(c);
    const d = fmtShortDate(startIso);
    const base = `${d ? `${d} ` : ""}${fmtClockTime(startIso, true)} · recent: ${fmtRecentTime(c.updatedAt, startIso)}`;
    return sub ? `${base} — ${sub}` : base;
  }
  const primary = getConvPrimaryLabel(c);
  return sub ? `${primary} — ${sub}` : primary;
}

export function getConvTooltip(c: ConversationSummary): string {
  const recent = fmtFullStartTime(c.updatedAt);
  if (c.parentId) {
    const role = c.subagentRole ? ` (${c.subagentRole})` : "";
    return `${c.parentTitle || c.title} — subagent ${c.subagentIndex ?? 1}${role}\nstarted ${fmtFullStartTime(getConvStartIso(c))} · recent ${recent}`;
  }
  return `${c.title}\nstarted ${fmtFullStartTime(c.startedAt)} · recent ${recent}`;
}

export const prettifyModelName = (model: string) =>
  !model || model === "unknown" ? "Antigravity Model" : model.split("-").map((p) => (p ? p[0].toUpperCase() + p.slice(1) : p)).join(" ");

export function toFileUri(filePath: string): string {
  const norm = filePath.replace(/\\/g, "/");
  const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");
  if (/^[a-zA-Z]:\//.test(norm)) return `file:///${norm.slice(0, 2)}${enc(norm.slice(2))}`;
  return norm.startsWith("/") ? `file://${enc(norm)}` : `file:///${enc(norm)}`;
}

export function buildTextReport(a: ContextAnalysis): string {
  const lines = [
    `> /context — ${a.title}`,
    `${a.model} · ${fmtTokens(a.totalContext)}/${fmtTokens(a.contextWindow)} tokens (${a.utilizationPct.toFixed(1)}%) · cache ${(a.cacheHitRate * 100).toFixed(0)}%`,
    ...a.categories.filter((c) => c.tokens > 0).map((c) => `  ${c.label}: ${fmtTokens(c.tokens)} tokens (${c.pctOfWindow.toFixed(1)}%)`),
  ];
  if (a.topHogs.length > 0) {
    lines.push("Top context hogs:", ...a.topHogs.slice(0, 5).map((h) => `  [${h.toolName || h.category}] ${h.label}: ~${fmtTokens(h.tokens)}`));
  }
  if ((a.recommendations || []).length > 0) {
    lines.push("Recommendations:", ...a.recommendations.slice(0, 5).map((r) => `  [${r.severity}] ${r.title}${r.savingsTokens > 0 ? ` (~${fmtTokens(r.savingsTokens)})` : ""} — ${r.action}`));
  }
  return lines.join("\n");
}
