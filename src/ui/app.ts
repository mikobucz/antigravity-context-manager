import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type {
  CategoryId,
  ContextAnalysis,
  ContextHogItem,
  ConversationSummary,
} from "../analyzer.js";

interface Payload {
  analysis: ContextAnalysis | null;
  conversations: ConversationSummary[];
  error?: string;
}

function loadSavedLabelMode(): "prompt" | "time" {
  try {
    return localStorage.getItem("ctx-inspector-label-mode") === "time" ? "time" : "prompt";
  } catch {
    return "prompt";
  }
}

function saveLabelMode(mode: "prompt" | "time") {
  try {
    localStorage.setItem("ctx-inspector-label-mode", mode);
  } catch {
    // ignore sandboxed storage errors
  }
}

interface ContextLimits {
  warn: number; // yellow threshold (tokens)
  danger: number; // red threshold (tokens)
  barMax: number; // 100% bar cap in /global (tokens; 0 = model window)
}

const DEFAULT_LIMITS: ContextLimits = {
  warn: 70_000,
  danger: 120_000,
  barMax: 150_000,
};

function sanitizeLimits(raw: Partial<ContextLimits> | null | undefined): ContextLimits {
  const warn =
    typeof raw?.warn === "number" && Number.isFinite(raw.warn) && raw.warn >= 0
      ? Math.round(raw.warn)
      : DEFAULT_LIMITS.warn;
  const danger =
    typeof raw?.danger === "number" && Number.isFinite(raw.danger) && raw.danger >= 0
      ? Math.max(warn, Math.round(raw.danger))
      : Math.max(warn, DEFAULT_LIMITS.danger);
  const barMax =
    typeof raw?.barMax === "number" && Number.isFinite(raw.barMax) && raw.barMax >= 0
      ? Math.round(raw.barMax)
      : DEFAULT_LIMITS.barMax;
  return { warn, danger, barMax };
}

function loadSavedLimits(): ContextLimits {
  try {
    const raw = localStorage.getItem("ctx-inspector-limits");
    if (!raw) return { ...DEFAULT_LIMITS };
    return sanitizeLimits(JSON.parse(raw) as Partial<ContextLimits>);
  } catch {
    return { ...DEFAULT_LIMITS };
  }
}

function saveLimits(limits: ContextLimits) {
  try {
    localStorage.setItem("ctx-inspector-limits", JSON.stringify(limits));
  } catch {
    // ignore sandboxed storage errors
  }
}

function fmtLimK(tokens: number): string {
  if (tokens <= 0) return "0";
  const k = tokens / 1000;
  return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
}

const state = {
  analysis: null as ContextAnalysis | null,
  conversations: [] as ConversationSummary[],
  globalConversations: [] as ConversationSummary[],
  globalLoading: false,
  globalFilter: "all" as "all" | "working",
  limits: loadSavedLimits(),
  limitsOpen: false,
  viewMode: "detail" as "detail" | "global",
  error: null as string | null,
  loading: true,
  followLatest: true,
  selectedId: "latest",
  windowOverride: 0, // 0 = auto
  gridMode: "window" as "window" | "active",
  labelMode: loadSavedLabelMode(),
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

const app = new App({ name: "Context Inspector", version: "1.0.0" }, {});

// Crisp Claude-style terminal glyphs as inline SVGs
function svgFilledGlyph(color: string): string {
  return `<svg viewBox="0 0 12 12" fill="none"><ellipse cx="6" cy="3.2" rx="4.2" ry="1.7" fill="${color}"/><path d="M1.8 3.2v5.4c0 .95 1.88 1.7 4.2 1.7s4.2-.75 4.2-1.7V3.2" fill="${color}" fill-opacity="0.82"/><path d="M1.8 5.9c0 .95 1.88 1.7 4.2 1.7s4.2-.75 4.2-1.7" stroke="#0e1116" stroke-width="0.9" stroke-opacity="0.55"/></svg>`;
}

function svgFreeGlyph(color = "currentColor", opacity = 0.34): string {
  return `<svg viewBox="0 0 12 12" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="1.2" stroke-linecap="round"><path d="M2 4.3V2.5a.5.5 0 0 1 .5-.5h1.8M7.7 2h1.8a.5.5 0 0 1 .5.5v1.8M10 7.7v1.8a.5.5 0 0 1-.5.5H7.7M4.3 10H2.5a.5.5 0 0 1-.5-.5V7.7"/></svg>`;
}

function svgBufferGlyph(color = "currentColor", opacity = 0.55): string {
  return `<svg viewBox="0 0 12 12" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="1.15" stroke-linecap="round"><rect x="2" y="2" width="8" height="8" rx="1.2"/><path d="M3.6 3.6l4.8 4.8M8.4 3.6L3.6 8.4"/></svg>`;
}

function esc(s: string | undefined | null): string {
  if (!s) return "";
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}m` : `${m.toFixed(2)}m`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return k >= 100 ? `${k.toFixed(0)}k` : `${k.toFixed(1)}k`;
  }
  return String(Math.round(n));
}

function fmtRelTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 10) return "now";
  if (diffSec < 60) return `${diffSec}s`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function fmtClockTime(iso: string | undefined, withSeconds = false): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  return withSeconds ? `${hh}:${mm}:${pad2(d.getSeconds())}` : `${hh}:${mm}`;
}

function fmtShortDate(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const dd = pad2(d.getDate());
  const mo = pad2(d.getMonth() + 1);
  if (d.getFullYear() === now.getFullYear()) {
    return `${dd}.${mo}`;
  }
  return `${dd}.${mo}.${String(d.getFullYear()).slice(-2)}`;
}

function isSameCalendarDay(aIso: string | undefined, bIso: string | undefined): boolean {
  if (!aIso || !bIso) return true;
  const a = new Date(aIso);
  const b = new Date(bIso);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return true;
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function fmtRecentTime(updatedIso: string | undefined, startIso?: string): string {
  if (!updatedIso) return "—";
  const clock = fmtClockTime(updatedIso, false);
  if (clock === "—") return "—";
  if (startIso && !isSameCalendarDay(updatedIso, startIso)) {
    const d = fmtShortDate(updatedIso);
    return d ? `${d} ${clock}` : clock;
  }
  return clock;
}

function fmtFullStartTime(iso: string | undefined): string {
  if (!iso) return "unknown";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function getContextLevel(tokens: number): "" | "warn" | "danger" {
  if (state.limits.danger > 0 && tokens >= state.limits.danger) return "danger";
  if (state.limits.warn > 0 && tokens >= state.limits.warn) return "warn";
  return "";
}

function isConvWorking(c: ConversationSummary): boolean {
  const ageSec = Math.max(0, (Date.now() - c.updatedAtMs) / 1000);
  if (ageSec < 25) return true;
  if (c.awaitingAgent && ageSec < 120) return true;
  return false;
}

function getConvStartIso(c: ConversationSummary): string {
  return c.parentId ? c.parentStartedAt || c.startedAt : c.startedAt;
}

function getConvPrimaryLabel(c: ConversationSummary): string {
  const isSub = Boolean(c.parentId);
  if (state.labelMode === "time") {
    return fmtClockTime(getConvStartIso(c), true);
  }
  return isSub ? c.parentTitle || c.title : c.title;
}

function getConvSelectLabel(c: ConversationSummary): string {
  const subTag = getConvSubagentTag(c);
  if (state.labelMode === "time") {
    const startIso = getConvStartIso(c);
    const datePart = fmtShortDate(startIso);
    const startPart = `${datePart ? `${datePart} ` : ""}${fmtClockTime(startIso, true)}`;
    const recentPart = `recent: ${fmtRecentTime(c.updatedAt, startIso)}`;
    const base = `${startPart} · ${recentPart}`;
    return subTag ? `${base} — ${subTag}` : base;
  }
  const primary = getConvPrimaryLabel(c);
  return subTag ? `${primary} — ${subTag}` : primary;
}

function getConvSubagentTag(c: ConversationSummary): string | null {
  if (!c.parentId) return null;
  return `subagent ${c.subagentIndex ?? 1}`;
}

function getConvTooltip(c: ConversationSummary): string {
  const recent = fmtFullStartTime(c.updatedAt);
  if (c.parentId) {
    const parentName = c.parentTitle || c.title;
    const roleSuffix = c.subagentRole ? ` (${c.subagentRole})` : "";
    const started = fmtFullStartTime(c.parentStartedAt || c.startedAt);
    return `${parentName} — subagent ${c.subagentIndex ?? 1}${roleSuffix}\nstarted ${started} · recent ${recent}`;
  }
  return `${c.title}\nstarted ${fmtFullStartTime(c.startedAt)} · recent ${recent}`;
}

function prettifyModelName(model: string): string {
  if (!model || model === "unknown") return "Antigravity Model";
  return model
    .split("-")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ");
}

function toFileUri(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
  if (/^[a-zA-Z]:\//.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = normalized.slice(2);
    return `file:///${drive}${encodePath(rest)}`;
  }
  if (normalized.startsWith("/")) {
    return `file://${encodePath(normalized)}`;
  }
  return `file:///${encodePath(normalized)}`;
}

function buildTextReport(a: ContextAnalysis): string {
  const lines = [
    `> /context — ${a.title}`,
    `${a.model} · ${fmtTokens(a.totalContext)}/${fmtTokens(a.contextWindow)} tokens (${a.utilizationPct.toFixed(1)}%) · cache ${(a.cacheHitRate * 100).toFixed(0)}%`,
    ...a.categories
      .filter((c) => c.tokens > 0)
      .map((c) => `  ${c.label}: ${fmtTokens(c.tokens)} tokens (${c.pctOfWindow.toFixed(1)}%)`),
  ];
  if (a.topHogs.length > 0) {
    lines.push("Top context hogs:");
    for (const h of a.topHogs.slice(0, 5)) {
      lines.push(`  [${h.toolName || h.category}] ${h.label}: ~${fmtTokens(h.tokens)}`);
    }
  }
  if ((a.recommendations || []).length > 0) {
    lines.push("Recommendations:");
    for (const r of a.recommendations.slice(0, 5)) {
      lines.push(`  [${r.severity}] ${r.title}${r.savingsTokens > 0 ? ` (~${fmtTokens(r.savingsTokens)})` : ""} — ${r.action}`);
    }
  }
  return lines.join("\n");
}

function isInteractingWithSelect(): boolean {
  if (state.selectOpen) return true;
  const active = document.activeElement;
  return Boolean(active && active.tagName === "SELECT");
}

function computeSignature(payload: Payload): string {
  const a = payload.analysis;
  const topConv = payload.conversations[0];
  return [
    a?.conversationId ?? "",
    a?.updatedAt ?? "",
    a?.totalContext ?? 0,
    a?.stepCount ?? 0,
    a?.contextWindow ?? 0,
    payload.conversations.length,
    topConv?.id ?? "",
    topConv?.updatedAtMs ?? 0,
    payload.error ?? "",
  ].join("|");
}

function showToast(msg: string) {
  state.toast = msg;
  renderContent();
  setTimeout(() => {
    if (state.toast === msg) {
      state.toast = null;
      renderContent();
    }
  }, 2400);
}

function applyPayload(payload: Payload | undefined, isBackgroundPoll = false) {
  state.loading = false;
  if (!payload) return;

  const sig = computeSignature(payload);
  if (isBackgroundPoll && sig === state.lastRenderSig) {
    if (
      state.viewMode === "detail" &&
      !isInteractingWithSelect() &&
      Date.now() - state.lastStripRefreshMs >= 15_000
    ) {
      if (Array.isArray(payload.conversations)) {
        state.conversations = payload.conversations;
      }
      renderRecentStrip();
    }
    return;
  }
  state.lastRenderSig = sig;

  if (Array.isArray(payload.conversations)) {
    state.conversations = payload.conversations;
  }
  state.analysis = payload.analysis ?? null;
  state.error = payload.error ?? null;

  renderShellIfNeeded();
  updateTopbarControls();
  renderRecentStrip();
  renderContent();
}

async function fetchGlobalConversations(silent = false) {
  if (state.globalInFlight) return;
  state.globalInFlight = true;
  if (!silent) {
    state.globalLoading = state.globalConversations.length === 0;
    renderContent();
  }
  try {
    const res = await app.callServerTool({
      name: "app_list_conversations",
      arguments: { limit: 100 },
    });
    const sc = res.structuredContent as unknown as { conversations?: ConversationSummary[] } | undefined;
    if (sc && Array.isArray(sc.conversations)) {
      state.globalConversations = sc.conversations;
    }
  } catch (err) {
    if (!silent) {
      state.error = err instanceof Error ? err.message : String(err);
    }
  } finally {
    state.globalInFlight = false;
    state.globalLoading = false;
    if (state.viewMode === "global") {
      renderContent();
    }
  }
}

async function fetchContext(silent = false) {
  if (state.inFlight) return;
  if (silent && isInteractingWithSelect()) return;

  state.inFlight = true;
  if (!silent) {
    state.loading = !state.analysis;
    renderContent();
  }
  try {
    const args: Record<string, unknown> = {};
    if (!state.followLatest && state.selectedId !== "latest") {
      args.conversationId = state.selectedId;
    }
    if (state.windowOverride > 0) {
      args.windowOverride = state.windowOverride;
    }
    const res = await app.callServerTool({
      name: "app_get_context",
      arguments: args,
    });
    const sc = res.structuredContent as unknown as Payload | undefined;
    if (sc) {
      applyPayload(sc, silent);
    }
  } catch (err) {
    if (!silent) {
      state.error = err instanceof Error ? err.message : String(err);
      state.loading = false;
      renderContent();
    }
  } finally {
    state.inFlight = false;
  }
}

async function openFileInAntigravity(filePath: string) {
  try {
    const req = {
      method: "com.google.antigravity/toggle-aux-pane",
      params: { tabType: "fileView", uri: toFileUri(filePath) },
    } as unknown as Parameters<typeof app.request>[0];
    const result = await app.request(
      req,
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (result?.isError) {
      showToast("Could not open file in side pane");
    }
  } catch {
    showToast("File preview unavailable on this view");
  }
}

function renderShellIfNeeded() {
  const root = document.getElementById("root");
  if (!root || document.getElementById("content-stack")) return;

  root.innerHTML = `
    <div id="recent-strip" class="recent-strip"></div>
    <div class="topbar">
      <select id="conv-select" class="conv-select" title="Select conversation"></select>
      <select id="window-select" class="window-select" title="Context window">
        <option value="0">auto</option>
        <option value="128000">128k</option>
        <option value="200000">200k</option>
        <option value="1000000">1m</option>
      </select>
      <button id="btn-live" class="btn active" title="Auto-refresh every 3s">
        <span class="live-dot"></span>live
      </button>
      <button id="btn-refresh" class="btn" title="Refresh now">↻</button>
    </div>
    <div id="content-stack"></div>
  `;

  const convSelect = document.getElementById("conv-select") as HTMLSelectElement | null;
  if (convSelect) {
    convSelect.onmousedown = () => {
      state.selectOpen = true;
    };
    convSelect.onfocus = () => {
      state.selectOpen = true;
    };
    convSelect.onblur = () => {
      state.selectOpen = false;
    };
    convSelect.onchange = () => {
      state.selectOpen = false;
      convSelect.blur();
      if (convSelect.value === "latest") {
        state.followLatest = true;
        state.selectedId = "latest";
      } else {
        state.followLatest = false;
        state.selectedId = convSelect.value;
      }
      state.expandedSteps.clear();
      state.lastRenderSig = "";
      renderRecentStrip();
      fetchContext(false);
    };
  }

  const winSelect = document.getElementById("window-select") as HTMLSelectElement | null;
  if (winSelect) {
    winSelect.onmousedown = () => {
      state.selectOpen = true;
    };
    winSelect.onfocus = () => {
      state.selectOpen = true;
    };
    winSelect.onblur = () => {
      state.selectOpen = false;
    };
    winSelect.onchange = () => {
      state.selectOpen = false;
      winSelect.blur();
      state.windowOverride = Number(winSelect.value) || 0;
      state.lastRenderSig = "";
      fetchContext(false);
    };
  }

  const btnLive = document.getElementById("btn-live");
  if (btnLive) {
    btnLive.onclick = () => {
      state.liveEnabled = !state.liveEnabled;
      btnLive.classList.toggle("active", state.liveEnabled);
      if (state.liveEnabled) {
        if (state.viewMode === "global") fetchGlobalConversations(true);
        else fetchContext(true);
      }
    };
  }

  const btnRefresh = document.getElementById("btn-refresh");
  if (btnRefresh) {
    btnRefresh.onclick = () => {
      state.lastRenderSig = "";
      if (state.viewMode === "global") fetchGlobalConversations(false);
      else fetchContext(false);
    };
  }
}

function syncTopbarVisibility() {
  const convSel = document.getElementById("conv-select") as HTMLElement | null;
  const winSel = document.getElementById("window-select") as HTMLElement | null;
  const hidden = state.viewMode === "global" ? "none" : "";
  if (convSel) convSel.style.display = hidden;
  if (winSel) winSel.style.display = hidden;
}

function updateTopbarControls() {
  syncTopbarVisibility();

  const btnLive = document.getElementById("btn-live");
  if (btnLive) {
    btnLive.classList.toggle("active", state.liveEnabled);
  }

  const winSelect = document.getElementById("window-select") as HTMLSelectElement | null;
  if (winSelect && !isInteractingWithSelect()) {
    winSelect.value = String(state.windowOverride);
  }

  const convSelect = document.getElementById("conv-select") as HTMLSelectElement | null;
  if (!convSelect || isInteractingWithSelect()) return;

  const targetVal = state.followLatest ? "latest" : state.selectedId;
  const options = state.conversations.map((c) => {
    const displayName = getConvSelectLabel(c);
    const label = `${displayName} (${fmtTokens(c.totalContext)} · ${fmtRelTime(c.updatedAt)})`;
    return `<option value="${esc(c.id)}">${esc(label)}</option>`;
  });

  if (
    targetVal !== "latest" &&
    !state.conversations.some((c) => c.id === targetVal) &&
    state.analysis &&
    state.analysis.conversationId === targetVal
  ) {
    const a = state.analysis;
    const title = a.annotationTitle || a.title;
    options.push(
      `<option value="${esc(a.conversationId)}">${esc(`${title} (${fmtTokens(a.totalContext)} · ${fmtRelTime(a.updatedAt)})`)}</option>`
    );
  }

  convSelect.innerHTML = [`<option value="latest">● auto-follow latest</option>`, ...options].join("");
  convSelect.value = targetVal;
}

function renderRecentStrip() {
  const strip = document.getElementById("recent-strip");
  if (!strip) return;
  state.lastStripRefreshMs = Date.now();

  const recent = state.conversations.slice(0, 8);
  const activeId =
    state.analysis?.conversationId ?? (state.followLatest ? recent[0]?.id : state.selectedId);

  const isGlobal = state.viewMode === "global";

  strip.innerHTML = `
    <div class="recent-strip-header">
      <span>${isGlobal ? "all conversations" : "recent conversations"}</span>
      <span class="recent-strip-controls">
        <button id="btn-limits" class="btn-limits${state.limitsOpen ? " active" : ""}" title="Click to change personal token limits (yellow / red / 100% bar)">
          <span class="lim-label">change limits</span>
          <span class="lim-vals"><span class="lim-y">${fmtLimK(state.limits.warn)}</span>/<span class="lim-r">${fmtLimK(state.limits.danger)}</span>/<span class="lim-m">${state.limits.barMax > 0 ? fmtLimK(state.limits.barMax) : "win"}</span></span>
        </button>
        <span class="recent-strip-sep">·</span>
        <span class="mode-switch" title="Switch conversation label between first prompt and start time">
          show:
          <button data-label-mode="prompt" class="${state.labelMode === "prompt" ? "active" : ""}">prompt</button>/
          <button data-label-mode="time" class="${state.labelMode === "time" ? "active" : ""}">time</button>
        </span>
        <span class="recent-strip-sep">·</span>
        <button id="btn-global" class="btn-global${isGlobal ? " active" : ""}" title="${isGlobal ? "Back to single conversation view" : "Show all conversations from newest with context usage bars"}">global</button>
      </span>
    </div>
    ${
      state.limitsOpen
        ? `<div class="limits-editor">
            <span class="limits-chip lim-green-hint" title="Green below yellow limit">
              <span class="lim-dot green"></span>&lt;${fmtLimK(state.limits.warn)}
            </span>
            <label class="limits-field" title="Yellow starts at (in thousands of tokens)">
              <span class="lim-dot yellow"></span>
              <span>≥</span>
              <input id="lim-warn" type="number" min="0" step="5" value="${Math.round(state.limits.warn / 1000)}" />
              <span>k</span>
            </label>
            <label class="limits-field" title="Red starts at (in thousands of tokens)">
              <span class="lim-dot red"></span>
              <span>≥</span>
              <input id="lim-danger" type="number" min="0" step="5" value="${Math.round(state.limits.danger / 1000)}" />
              <span>k</span>
            </label>
            <label class="limits-field" title="100% of bar in /global (in thousands of tokens; 0 = model window)">
              <span class="lim-bar-label">100%</span>
              <input id="lim-barmax" type="number" min="0" step="10" value="${Math.round(state.limits.barMax / 1000)}" />
              <span>k</span>
            </label>
            <span class="limits-actions">
              <button id="lim-use-win" class="btn-limits-mini${state.limits.barMax === 0 ? " active" : ""}" title="Use real model context window for 100%">win</button>
              <button id="lim-reset" class="btn-limits-mini" title="Reset to 70k / 120k / 150k">reset</button>
            </span>
          </div>`
        : ""
    }
    ${
      isGlobal || recent.length === 0
        ? ""
        : `<div class="recent-chips">
      ${recent
        .map((c, idx) => {
          const isActive = c.id === activeId;
          const isWorking = isConvWorking(c);
          const level = getContextLevel(c.totalContext);
          const primaryLabel = getConvPrimaryLabel(c);
          const subTag = getConvSubagentTag(c);
          const tip = `${isWorking ? "[working] " : ""}${getConvTooltip(c)}`;
          const startIso = getConvStartIso(c);
          const startDate = state.labelMode === "time" ? fmtShortDate(startIso) : "";
          const recentTime =
            state.labelMode === "time" ? fmtRecentTime(c.updatedAt, startIso) : "";
          const dotHtml = isWorking
            ? `<span class="status-dot working" title="Working"></span>`
            : "";
          return `
            <button class="recent-chip${isActive ? " active" : ""}${isWorking ? " is-working" : ""}${subTag ? " is-subagent" : ""}${level ? ` ctx-${level}` : ""}" data-recent-id="${esc(c.id)}" data-is-first="${idx === 0 ? "1" : "0"}" title="${esc(tip)}">
              ${
                state.labelMode === "time"
                  ? `<span class="recent-chip-head">
                      <span class="recent-chip-title">${dotHtml}${esc(primaryLabel)}</span>
                      ${startDate ? `<span class="recent-chip-date">${esc(startDate)}</span>` : ""}
                    </span>
                    <span class="recent-chip-recent">recent: ${esc(recentTime)}</span>`
                  : `<span class="recent-chip-title">${dotHtml}${esc(primaryLabel)}</span>`
              }
              ${
                subTag
                  ? `<span class="recent-chip-subagent"><span class="tree-branch">└</span>${esc(subTag)}</span>`
                  : ""
              }
              <span class="recent-chip-meta">
                <span class="${level ? `ctx-tok-${level}` : ""}">${fmtTokens(c.totalContext)}</span>
                <span>${fmtRelTime(c.updatedAt)}</span>
              </span>
            </button>
          `;
        })
        .join("")}
    </div>`
    }
  `;

  const btnLimits = strip.querySelector<HTMLButtonElement>("#btn-limits");
  if (btnLimits) {
    btnLimits.onclick = () => {
      state.limitsOpen = !state.limitsOpen;
      renderRecentStrip();
    };
  }

  const applyLimitsFromInputs = (rerenderStrip = false) => {
    const warnEl = strip.querySelector<HTMLInputElement>("#lim-warn");
    const dangerEl = strip.querySelector<HTMLInputElement>("#lim-danger");
    const barEl = strip.querySelector<HTMLInputElement>("#lim-barmax");
    const warnK = Number(warnEl?.value);
    const dangerK = Number(dangerEl?.value);
    const barK = Number(barEl?.value);
    state.limits = sanitizeLimits({
      warn: Number.isFinite(warnK) && warnK >= 0 ? warnK * 1000 : state.limits.warn,
      danger: Number.isFinite(dangerK) && dangerK >= 0 ? dangerK * 1000 : state.limits.danger,
      barMax: Number.isFinite(barK) && barK >= 0 ? barK * 1000 : state.limits.barMax,
    });
    saveLimits(state.limits);
    if (rerenderStrip) {
      renderRecentStrip();
    } else {
      const btn = strip.querySelector<HTMLButtonElement>("#btn-limits");
      if (btn) {
        btn.innerHTML = `<span class="lim-label">change limits</span> <span class="lim-vals"><span class="lim-y">${fmtLimK(state.limits.warn)}</span>/<span class="lim-r">${fmtLimK(state.limits.danger)}</span>/<span class="lim-m">${state.limits.barMax > 0 ? fmtLimK(state.limits.barMax) : "win"}</span></span>`;
      }
      const greenHint = strip.querySelector<HTMLElement>(".lim-green-hint");
      if (greenHint) {
        greenHint.innerHTML = `<span class="lim-dot green"></span>&lt;${fmtLimK(state.limits.warn)}`;
      }
      const winBtn = strip.querySelector<HTMLButtonElement>("#lim-use-win");
      if (winBtn) {
        winBtn.classList.toggle("active", state.limits.barMax === 0);
      }
    }
    renderContent();
  };

  strip.querySelectorAll<HTMLInputElement>("#lim-warn, #lim-danger, #lim-barmax").forEach((inp) => {
    inp.oninput = () => applyLimitsFromInputs(false);
    inp.onchange = () => applyLimitsFromInputs(true);
  });

  const btnLimWin = strip.querySelector<HTMLButtonElement>("#lim-use-win");
  if (btnLimWin) {
    btnLimWin.onclick = () => {
      state.limits = sanitizeLimits({ ...state.limits, barMax: 0 });
      saveLimits(state.limits);
      renderRecentStrip();
      renderContent();
    };
  }

  const btnLimReset = strip.querySelector<HTMLButtonElement>("#lim-reset");
  if (btnLimReset) {
    btnLimReset.onclick = () => {
      state.limits = { ...DEFAULT_LIMITS };
      saveLimits(state.limits);
      renderRecentStrip();
      renderContent();
    };
  }

  const btnGlobal = strip.querySelector<HTMLButtonElement>("#btn-global");
  if (btnGlobal) {
    btnGlobal.onclick = () => {
      state.viewMode = state.viewMode === "global" ? "detail" : "global";
      syncTopbarVisibility();
      renderRecentStrip();
      if (state.viewMode === "global") {
        if (state.globalConversations.length === 0 && state.conversations.length > 0) {
          state.globalConversations = state.conversations;
        }
        renderContent();
        fetchGlobalConversations(true);
      } else {
        renderContent();
      }
    };
  }

  strip.querySelectorAll<HTMLButtonElement>("[data-label-mode]").forEach((btn) => {
    btn.onclick = () => {
      const next = btn.dataset.labelMode === "time" ? "time" : "prompt";
      if (state.labelMode === next) return;
      state.labelMode = next;
      saveLabelMode(next);
      renderRecentStrip();
      updateTopbarControls();
      if (state.viewMode === "global") {
        renderContent();
      }
    };
  });

  strip.querySelectorAll<HTMLButtonElement>("[data-recent-id]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.recentId;
      if (!id) return;
      if (btn.dataset.isFirst === "1") {
        state.followLatest = true;
        state.selectedId = "latest";
      } else {
        state.followLatest = false;
        state.selectedId = id;
      }
      state.expandedSteps.clear();
      state.lastRenderSig = "";
      updateTopbarControls();
      renderRecentStrip();
      fetchContext(false);
    };
  });
}

function renderGlobalView(): string {
  const list =
    state.globalConversations.length > 0 ? state.globalConversations : state.conversations;

  if (state.globalLoading && list.length === 0) {
    return `<div class="status-banner">Loading all conversations…</div>`;
  }

  if (list.length === 0) {
    return `<div class="status-banner">No Antigravity conversation transcripts found yet.</div>`;
  }

  const activeId = state.analysis?.conversationId ?? "";
  const newestId = list[0]?.id ?? "";

  const workingIds = new Set<string>();
  for (const c of list) {
    if (isConvWorking(c)) workingIds.add(c.id);
  }
  const workingCount = workingIds.size;
  const idleCount = Math.max(0, list.length - workingCount);

  const byId = new Map<string, ConversationSummary>();
  for (const c of list) {
    byId.set(c.id, c);
  }

  // Group subagents under their parent when the parent is present in the list
  const childrenByParent = new Map<string, ConversationSummary[]>();
  const roots: ConversationSummary[] = [];
  for (const c of list) {
    if (c.parentId && byId.has(c.parentId)) {
      const arr = childrenByParent.get(c.parentId) || [];
      arr.push(c);
      childrenByParent.set(c.parentId, arr);
    } else {
      roots.push(c);
    }
  }

  // Sort each group's subagents stably by index / start time
  for (const arr of childrenByParent.values()) {
    arr.sort(
      (a, b) =>
        (a.subagentIndex ?? 0) - (b.subagentIndex ?? 0) ||
        a.startedAtMs - b.startedAtMs ||
        a.id.localeCompare(b.id)
    );
  }

  // Keep groups ordered by the most recent activity within the parent or its subagents
  roots.sort((a, b) => {
    const aMax = Math.max(
      a.updatedAtMs,
      ...(childrenByParent.get(a.id) || []).map((ch) => ch.updatedAtMs)
    );
    const bMax = Math.max(
      b.updatedAtMs,
      ...(childrenByParent.get(b.id) || []).map((ch) => ch.updatedAtMs)
    );
    return bMax - aMax;
  });

  const renderRow = (
    c: ConversationSummary,
    isChild: boolean,
    isOrphanSub = false,
    hasWorkingChild = false
  ): string => {
    const effectiveMax = state.limits.barMax > 0 ? state.limits.barMax : c.contextWindow;
    const rawPct = effectiveMax > 0 ? (c.totalContext / effectiveMax) * 100 : 0;
    const barPct = Math.max(0, Math.min(100, rawPct));
    const level = getContextLevel(c.totalContext);
    const fillClass = level;
    const pctTextClass = level ? `pct-${level}` : "";
    const subTag = getConvSubagentTag(c);
    const isActive = c.id === activeId;
    const isNewest = c.id === newestId;
    const isWorking = workingIds.has(c.id);
    const proj = c.projectName || "unknown";
    const projClass = c.projectName ? "" : " unknown";

    const convDisplayTitle = c.parentId
      ? c.parentTitle || c.annotationTitle || c.title
      : c.annotationTitle || c.title;

    const startIso = getConvStartIso(c);
    const timeStr =
      state.labelMode === "time"
        ? `${fmtRecentTime(c.updatedAt, startIso)} · ${fmtRelTime(c.updatedAt)}`
        : fmtRelTime(c.updatedAt);

    const statusLabel = isWorking
      ? "working"
      : hasWorkingChild
        ? "subagent working"
        : "idle";

    const limitLine =
      state.limits.barMax > 0
        ? `${fmtTokens(c.totalContext)}/${fmtTokens(effectiveMax)} (${rawPct.toFixed(1)}%) · window ${fmtTokens(c.contextWindow)}`
        : `${fmtTokens(c.totalContext)}/${fmtTokens(c.contextWindow)} (${rawPct.toFixed(1)}%)`;

    const fullTip = [
      `status: ${statusLabel}`,
      c.projectName ? `project: ${c.projectName}` : "project: unknown",
      getConvTooltip(c),
      limitLine,
    ].join("\n");

    const rowClasses = [
      "global-row",
      isWorking ? "is-working" : hasWorkingChild ? "has-working-child" : "is-idle",
      isActive ? "is-active" : "",
      isChild ? "is-tree-child" : "",
      isOrphanSub ? "is-subagent" : "",
      level ? `ctx-${level}` : "",
    ]
      .filter(Boolean)
      .join(" ");

    const dotHtml = isWorking
      ? `<span class="status-dot working" title="Working"></span>`
      : hasWorkingChild
        ? `<span class="status-dot working" title="Subagent working"></span>`
        : `<span class="status-dot idle" title="Idle"></span>`;

    return `
      <button class="${rowClasses}" data-global-id="${esc(c.id)}" data-is-first="${isNewest ? "1" : "0"}" title="${esc(fullTip)}">
        <div class="global-row-top">
          <div class="global-row-left">
            ${dotHtml}
            ${!isChild ? `<span class="global-project${projClass}">${esc(proj)}</span>` : ""}
            <span class="global-title">${esc(isChild ? (c.subagentRole || subTag || convDisplayTitle) : convDisplayTitle)}</span>
            ${subTag && (!isChild || c.subagentRole) ? `<span class="global-subagent">${esc(subTag)}</span>` : ""}
          </div>
          <span class="global-row-right">
            ${
              isWorking
                ? `<span class="global-working-badge">working</span>`
                : hasWorkingChild
                  ? `<span class="global-sub-working-badge">sub working</span>`
                  : ""
            }
            <span class="global-time">${esc(timeStr)}</span>
          </span>
        </div>
        <div class="global-bar-wrap">
          <div class="global-bar-track">
            <div class="global-bar-fill${fillClass ? ` ${fillClass}` : ""}" style="width:${barPct.toFixed(1)}%"></div>
          </div>
          <span class="global-stats">
            <span class="${pctTextClass}">${fmtTokens(c.totalContext)}</span>/${fmtTokens(effectiveMax)} <span class="${pctTextClass}">(${rawPct.toFixed(1)}%)</span>
          </span>
        </div>
      </button>
    `;
  };

  const visibleRoots =
    state.globalFilter === "working"
      ? roots.filter(
          (r) =>
            workingIds.has(r.id) ||
            (childrenByParent.get(r.id) || []).some((ch) => workingIds.has(ch.id))
        )
      : roots;

  const rows =
    visibleRoots.length > 0
      ? visibleRoots
          .map((root) => {
            const allChildren = childrenByParent.get(root.id) || [];
            const children =
              state.globalFilter === "working"
                ? allChildren.filter((ch) => workingIds.has(ch.id))
                : allChildren;
            const anyChildWorking = allChildren.some((ch) => workingIds.has(ch.id));
            if (children.length === 0) {
              return renderRow(root, false, Boolean(root.parentId), anyChildWorking);
            }
            return `
              <div class="global-group">
                <div class="global-parent-wrap">
                  ${renderRow(root, false, false, anyChildWorking)}
                </div>
                <div class="global-children">
                  ${children
                    .map(
                      (ch) => `
                      <div class="global-child-item">
                        ${renderRow(ch, true, false, false)}
                      </div>`
                    )
                    .join("")}
                </div>
              </div>
            `;
          })
          .join("")
      : `<div class="status-banner">No conversations are actively working right now.</div>`;

  return `
    <div class="term-panel">
      <div class="cmd-header">
        <div class="cmd-line">
          <span class="global-header-left">
            <span><span class="cmd-prompt">&gt;</span> /global</span>
            <span class="global-status-summary">
              <span class="global-count-working${workingCount > 0 ? " active" : ""}">
                <span class="status-dot ${workingCount > 0 ? "working" : "idle"}"></span>${workingCount} working
              </span>
              <span class="term-muted">· ${idleCount} idle</span>
            </span>
          </span>
          <span class="mode-switch" title="Filter conversations by activity">
            show:
            <button data-global-filter="all" class="${state.globalFilter === "all" ? "active" : ""}">all</button>/
            <button data-global-filter="working" class="${state.globalFilter === "working" ? "active" : ""}">working</button>
          </span>
        </div>
        <div class="cmd-sub"><span class="tree-branch">└</span>Project · Conversation · Context Fill</div>
      </div>
      <div class="global-list">${rows}</div>
    </div>
  `;
}

function renderGlyphGrid(a: ContextAnalysis): string {
  const TOTAL = 200; // 20 cols x 10 rows (exact Claude /context grid!)
  const cells: Array<{ html: string; title: string }> = [];

  if (state.gridMode === "window") {
    const bufferCells = Math.max(
      1,
      Math.round((a.autocompactBufferTokens / a.contextWindow) * TOTAL)
    );
    const usableCells = TOTAL - bufferCells;

    for (const c of a.categories) {
      if (c.tokens <= 0) continue;
      const exact = (c.tokens / a.contextWindow) * TOTAL;
      const count = exact > 0 && exact < 0.5 ? 1 : Math.round(exact);
      for (let i = 0; i < count && cells.length < usableCells; i++) {
        cells.push({
          html: svgFilledGlyph(c.color),
          title: `${c.label}: ${fmtTokens(c.tokens)} tokens (${c.pctOfWindow.toFixed(1)}%)`,
        });
      }
    }

    while (cells.length < usableCells) {
      cells.push({
        html: svgFreeGlyph(),
        title: `Free space: ${fmtTokens(a.freeTokens)} (${((a.freeTokens / a.contextWindow) * 100).toFixed(1)}%)`,
      });
    }

    for (let i = 0; i < bufferCells && cells.length < TOTAL; i++) {
      cells.push({
        html: svgBufferGlyph(),
        title: `Autocompact buffer: ${fmtTokens(a.autocompactBufferTokens)} tokens (3.3%)`,
      });
    }
  } else {
    for (const c of a.categories) {
      if (c.tokens <= 0) continue;
      const count = Math.max(1, Math.round((c.pctOfContext / 100) * TOTAL));
      for (let i = 0; i < count && cells.length < TOTAL; i++) {
        cells.push({
          html: svgFilledGlyph(c.color),
          title: `${c.label}: ${fmtTokens(c.tokens)} tokens (${c.pctOfContext.toFixed(1)}% of active)`,
        });
      }
    }
    const fallback = a.categories.find((c) => c.tokens > 0);
    while (cells.length < TOTAL) {
      cells.push({
        html: fallback ? svgFilledGlyph(fallback.color) : svgFreeGlyph(),
        title: fallback ? fallback.label : "Empty",
      });
    }
  }

  return `<div class="glyph-grid">${cells
    .slice(0, TOTAL)
    .map((c) => `<span class="g-cell" title="${esc(c.title)}">${c.html}</span>`)
    .join("")}</div>`;
}

function renderMiniChart(a: ContextAnalysis): string {
  if (a.turns.length === 0) return "";
  const W = 460;
  const H = 92;
  const padL = 36;
  const padR = 6;
  const padT = 8;
  const padB = 16;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxCtx = Math.max(...a.turns.map((t) => t.totalContext), 1000);
  const niceMax = Math.ceil(maxCtx / 1000) * 1000;
  const n = a.turns.length;
  const gap = n > 24 ? 1 : 2;
  const barW = Math.max(3, (plotW - gap * (n - 1)) / n);

  const gridLines = [0, 0.5, 1]
    .map((f) => {
      const y = padT + plotH * (1 - f);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="2,3"/>
        <text x="${padL - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">${fmtTokens(Math.round(niceMax * f))}</text>
      `;
    })
    .join("");

  const bars = a.turns
    .map((t, idx) => {
      const x = padL + idx * (barW + gap);
      const totalH = (t.totalContext / niceMax) * plotH;
      const cacheH = (t.cacheRead / niceMax) * plotH;
      const freshH = Math.max(0, totalH - cacheH);
      const yCache = padT + plotH - cacheH;
      const yFresh = yCache - freshH;
      const sign = t.delta >= 0 ? "+" : "";
      const tip = `T${t.turn}: ${fmtTokens(t.totalContext)} (${sign}${fmtTokens(t.delta)}) · cache ${(t.cacheHitRate * 100).toFixed(0)}%`;
      return `
        <g class="chart-bar-group" data-tip="${esc(tip)}">
          <rect x="${x.toFixed(1)}" y="${padT}" width="${barW.toFixed(1)}" height="${plotH}" fill="transparent"/>
          ${cacheH > 0 ? `<rect x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${cacheH.toFixed(1)}" rx="1" fill="#60a5fa" fill-opacity="0.65"/>` : ""}
          ${freshH > 0 ? `<rect x="${x.toFixed(1)}" y="${yFresh.toFixed(1)}" width="${barW.toFixed(1)}" height="${freshH.toFixed(1)}" rx="1" fill="#4ade80" fill-opacity="0.85"/>` : ""}
        </g>
      `;
    })
    .join("");

  return `
    <div class="chart-box">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        ${gridLines}
        ${bars}
        <text x="${padL}" y="${H - 3}" font-size="8.5" fill="currentColor" fill-opacity="0.5">T1</text>
        ${n > 1 ? `<text x="${W - padR}" y="${H - 3}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">T${n}</text>` : ""}
      </svg>
      <div id="chart-tip" class="chart-tip"></div>
    </div>
  `;
}

function renderHogRow(h: ContextHogItem): string {
  const key = `${h.stepIndex}|${h.category}|${h.toolName || ""}|${h.label}|${h.chars}`;
  const expanded = state.expandedSteps.has(key);
  const tag = h.toolName || h.category;
  return `
    <div class="hog-row${expanded ? " expanded" : ""}" data-hog-key="${esc(key)}">
      <div class="hog-line">
        <span class="tree-branch">└</span>
        <span class="hog-tag">[${esc(tag)}]</span>
        <span class="hog-name" title="${esc(h.detail || h.label)}">${esc(h.label)}</span>
        <span class="hog-tok">~${fmtTokens(h.tokens)} (${h.pctOfContext.toFixed(1)}%)</span>
      </div>
      <div class="hog-preview">
        <pre>${esc(h.preview)}</pre>
        ${
          h.filePath
            ? `<div class="hog-actions"><button class="btn" data-open-file="${esc(h.filePath)}">open file</button></div>`
            : ""
        }
      </div>
    </div>
  `;
}

function renderRecommendations(a: ContextAnalysis): string {
  const recs = a.recommendations || [];
  const rawSum = recs.reduce((s, r) => s + r.savingsTokens, 0);
  const overlapNote = rawSum > a.reclaimableTokens + 100 ? " · overlaps deduped" : "";
  const header = `
    <div class="term-section-title">
      Recommendations
      <span class="term-muted">· ${
        a.reclaimableTokens > 0
          ? `could free ~${fmtTokens(a.reclaimableTokens)} (${a.reclaimablePct.toFixed(0)}% of active)${overlapNote} · heuristic`
          : "heuristic estimates"
      }</span>
    </div>`;
  if (recs.length === 0) {
    return `<div class="term-section">${header}
      <div class="term-subline"><span class="tree-branch">└</span>nothing obvious to trim right now</div>
      <div class="term-subline term-muted"><span class="tree-branch">└</span>checked: duplicate reads · oversized outputs · stale outputs · large call args · thinking share · memory files · cache hit · window pressure</div></div>`;
  }
  const rows = recs
    .map((r) => {
      const open = state.expandedRecs.has(r.id);
      const save = r.savingsTokens > 0 ? `~${fmtTokens(r.savingsTokens)}` : "tip";
      const examples = r.examples
        .map(
          (e) =>
            `<div class="rec-ex"><span class="tree-branch">·</span>${esc(e.label)} <span class="term-muted">~${fmtTokens(e.tokens)}</span></div>`
        )
        .join("");
      return `
      <div class="rec-row sev-${r.severity}${open ? " expanded" : ""}" data-rec-id="${esc(r.id)}">
        <div class="rec-line">
          <span class="rec-dot"></span>
          <span class="rec-title">${esc(r.title)}</span>
          <span class="rec-save">${save}</span>
        </div>
        <div class="rec-body">
          <div class="rec-detail">${esc(r.detail)}</div>
          ${examples}
          <div class="rec-action"><span class="term-muted">→</span> ${esc(r.action)}</div>
        </div>
      </div>`;
    })
    .join("");
  return `<div class="term-section">${header}<div class="rec-list">${rows}</div></div>`;
}

function renderContent() {
  renderShellIfNeeded();
  const container = document.getElementById("content-stack");
  if (!container) return;

  if (state.viewMode === "global") {
    container.innerHTML = renderGlobalView();
    container.querySelectorAll<HTMLButtonElement>("[data-global-filter]").forEach((btn) => {
      btn.onclick = () => {
        state.globalFilter = btn.dataset.globalFilter === "working" ? "working" : "all";
        renderContent();
      };
    });
    container.querySelectorAll<HTMLButtonElement>("[data-global-id]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.globalId;
        if (!id) return;
        if (btn.dataset.isFirst === "1") {
          state.followLatest = true;
          state.selectedId = "latest";
        } else {
          state.followLatest = false;
          state.selectedId = id;
        }
        state.viewMode = "detail";
        syncTopbarVisibility();
        state.expandedSteps.clear();
        state.lastRenderSig = "";
        updateTopbarControls();
        renderRecentStrip();
        fetchContext(false);
      };
    });
    return;
  }

  if (state.loading && !state.analysis) {
    container.innerHTML = `<div class="status-banner">Reading transcript…</div>`;
    return;
  }

  if (state.error && !state.analysis) {
    container.innerHTML = `<div class="status-banner error">${esc(state.error)}</div>`;
    return;
  }

  const a = state.analysis;
  if (!a) {
    container.innerHTML = `<div class="status-banner">No Antigravity conversation transcripts found yet.</div>`;
    return;
  }

  const ctxLevel = getContextLevel(a.totalContext);
  const pctClass = ctxLevel ? `pct-${ctxLevel}` : "";
  const freePct = (a.freeTokens / a.contextWindow) * 100;
  const bufPct = (a.autocompactBufferTokens / a.contextWindow) * 100;

  const filteredHogs =
    state.categoryFilter === "all"
      ? a.topHogs
      : a.topHogs.filter((h) => h.category === state.categoryFilter);
  const visibleHogs = state.expandedAll ? filteredHogs.slice(0, 20) : filteredHogs.slice(0, 5);

  const filterButtons: Array<{ id: "all" | Exclude<CategoryId, "system">; label: string }> = [
    { id: "all", label: "all" },
    { id: "tool_outputs", label: "tool outputs" },
    { id: "tool_calls", label: "tool args" },
    { id: "user", label: "user" },
    { id: "assistant", label: "assistant" },
    { id: "thinking", label: "thinking" },
  ];

  container.innerHTML = `
    <div class="term-panel">
      <div class="cmd-header">
        <div class="cmd-line">
          <span><span class="cmd-prompt">&gt;</span> /context</span>
          <span class="mode-switch" title="Switch 200-cell grid scale">
            grid:
            <button data-grid-mode="window" class="${state.gridMode === "window" ? "active" : ""}">window</button>/
            <button data-grid-mode="active" class="${state.gridMode === "active" ? "active" : ""}">active</button>
          </span>
        </div>
        <div class="cmd-sub"><span class="tree-branch">└</span>Context Usage</div>
      </div>

      <div class="hero-split">
        ${renderGlyphGrid(a)}

        <div class="hero-legend">
          <div class="model-name">${esc(prettifyModelName(a.model))}</div>
          <div class="model-id">${esc(a.model)}</div>
          <div class="token-total">
            <span class="${pctClass}">${fmtTokens(a.totalContext)}</span>/${fmtTokens(a.contextWindow)} tokens
            <span class="${pctClass}">(${a.utilizationPct.toFixed(1)}%)</span>
          </div>

          <div class="cat-heading">Estimated usage by category</div>
          ${a.categories
            .map((c) => {
              const pct = state.gridMode === "window" ? c.pctOfWindow : c.pctOfContext;
              const isSel = c.id !== "system" && state.categoryFilter === c.id;
              return `
                <div class="cat-line${isSel ? " selected" : ""}" data-cat-filter="${c.id}" title="Click to filter hogs">
                  <span class="cat-glyph">${svgFilledGlyph(c.color)}</span>
                  <span class="cat-label" style="color:${c.color}">${esc(c.label)}:</span>
                  <span class="cat-val">${fmtTokens(c.tokens)} tokens</span>
                  <span class="cat-pct">(${pct.toFixed(1)}%)</span>
                </div>
              `;
            })
            .join("")}

          <div class="cat-line indent-out" style="cursor:default">
            <span class="cat-glyph">${svgFreeGlyph("var(--free-color)", 0.9)}</span>
            <span class="cat-label" style="color:var(--free-color)">Free space:</span>
            <span class="cat-val">${fmtTokens(a.freeTokens)}</span>
            <span class="cat-pct">(${freePct.toFixed(1)}%)</span>
          </div>
          <div class="cat-line indent-out" style="cursor:default">
            <span class="cat-glyph">${svgBufferGlyph("var(--buffer-color)", 0.9)}</span>
            <span class="cat-label" style="color:var(--buffer-color)">Autocompact buffer:</span>
            <span class="cat-val">${fmtTokens(a.autocompactBufferTokens)} tokens</span>
            <span class="cat-pct">(${bufPct.toFixed(1)}%)</span>
          </div>
        </div>
      </div>

      <div class="term-section">
        <div class="term-section-title">
          Auto-compact window: ${fmtTokens(a.contextWindow)} tokens
          <span class="term-muted">· cache hit ${(a.cacheHitRate * 100).toFixed(0)}% · ${a.turnCount} turns · out ${fmtTokens(a.totalOutputTokens)}</span>
        </div>
      </div>

      <div class="term-section">
        <div class="term-section-title">MCP tools <span class="term-muted">· /mcp (loaded on-demand)</span></div>
        <div class="term-subline"><span class="tree-branch">└</span>${a.envStats.mcpToolCount} tools · ${a.envStats.mcpServerCount} servers</div>
      </div>

      <div class="term-section">
        <div class="term-section-title">Memory &amp; rules <span class="term-muted">· /memory</span></div>
        <div class="term-subline">
          <span class="tree-branch">└</span>${a.envStats.memoryFileCount} ${a.envStats.memoryFileCount === 1 ? "file" : "files"} · ${fmtTokens(a.envStats.memoryTokens)} tokens
        </div>
      </div>

      <div class="term-section">
        <div class="term-section-title">Skills <span class="term-muted">· /skills</span></div>
        <div class="term-subline"><span class="tree-branch">└</span>${a.envStats.skillCount} skills · ~${fmtTokens(a.envStats.skillIndexTokens)} index tokens</div>
      </div>

      <div class="term-section">
        <div class="term-section-title">
          Top context hogs
          <span class="term-muted">· ${filteredHogs.length} items${state.categoryFilter !== "all" ? ` (${state.categoryFilter})` : ""}</span>
        </div>
        ${
          state.expandedAll
            ? `<div class="filter-row">${filterButtons
                .map(
                  (fb) =>
                    `<button class="filter-btn${state.categoryFilter === fb.id ? " active" : ""}" data-filter-pill="${fb.id}">${fb.label}</button>`
                )
                .join("")}</div>`
            : ""
        }
        <div class="hog-tree">
          ${
            visibleHogs.length > 0
              ? visibleHogs.map((h) => renderHogRow(h)).join("")
              : `<div class="term-subline"><span class="tree-branch">└</span>no items in this category</div>`
          }
        </div>
      </div>

      ${renderRecommendations(a)}

      ${
        state.showChart
          ? `<div class="term-section">
              <div class="term-section-title">Growth timeline <span class="term-muted">· hover bars for delta</span></div>
              ${renderMiniChart(a)}
            </div>`
          : ""
      }

      <div class="footer-bar">
        <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center">
          <button id="btn-expand-all" class="btn-link">${
            state.expandedAll ? "/context compact" : "/context all to expand"
          }</button>
          <button id="btn-toggle-chart" class="btn-link">${
            state.showChart ? "hide timeline" : "show timeline"
          }</button>
          ${state.toast ? `<span class="term-muted">${esc(state.toast)}</span>` : ""}
        </div>
        <div style="display:flex;gap:6px">
          ${state.canUpdateContext ? `<button id="btn-attach" class="btn">attach</button>` : ""}
          ${state.canMessage ? `<button id="btn-send" class="btn">send</button>` : ""}
        </div>
      </div>
    </div>
  `;

  wireContentEvents();
}

function wireContentEvents() {
  document.querySelectorAll<HTMLButtonElement>("[data-grid-mode]").forEach((btn) => {
    btn.onclick = () => {
      state.gridMode = btn.dataset.gridMode === "active" ? "active" : "window";
      renderContent();
    };
  });

  document.querySelectorAll<HTMLElement>("[data-cat-filter]").forEach((row) => {
    row.onclick = () => {
      const cat = row.dataset.catFilter as CategoryId;
      if (cat === "system") {
        state.categoryFilter = "all";
      } else {
        state.categoryFilter = state.categoryFilter === cat ? "all" : cat;
        state.expandedAll = true;
      }
      renderContent();
    };
  });

  document.querySelectorAll<HTMLButtonElement>("[data-filter-pill]").forEach((btn) => {
    btn.onclick = () => {
      state.categoryFilter = btn.dataset.filterPill as typeof state.categoryFilter;
      renderContent();
    };
  });

  document.querySelectorAll<HTMLElement>(".hog-line").forEach((line) => {
    line.onclick = () => {
      const row = line.closest<HTMLElement>(".hog-row");
      const key = row?.dataset.hogKey;
      if (!key) return;
      if (state.expandedSteps.has(key)) state.expandedSteps.delete(key);
      else state.expandedSteps.add(key);
      row.classList.toggle("expanded");
    };
  });

  document.querySelectorAll<HTMLElement>(".rec-line").forEach((line) => {
    line.onclick = () => {
      const row = line.closest<HTMLElement>(".rec-row");
      const id = row?.dataset.recId;
      if (!id || !row) return;
      if (state.expandedRecs.has(id)) state.expandedRecs.delete(id);
      else state.expandedRecs.add(id);
      row.classList.toggle("expanded");
    };
  });

  document.querySelectorAll<HTMLButtonElement>("[data-open-file]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const fp = btn.dataset.openFile;
      if (fp) openFileInAntigravity(fp);
    };
  });

  const btnExpand = document.getElementById("btn-expand-all");
  if (btnExpand) {
    btnExpand.onclick = () => {
      state.expandedAll = !state.expandedAll;
      renderContent();
    };
  }

  const btnChart = document.getElementById("btn-toggle-chart");
  if (btnChart) {
    btnChart.onclick = () => {
      state.showChart = !state.showChart;
      renderContent();
    };
  }

  const tip = document.getElementById("chart-tip");
  if (tip) {
    document.querySelectorAll<SVGGElement>(".chart-bar-group").forEach((g) => {
      g.onmouseenter = () => {
        tip.textContent = g.dataset.tip || "";
        tip.classList.add("visible");
      };
      g.onmouseleave = () => {
        tip.classList.remove("visible");
      };
    });
  }

  const btnAttach = document.getElementById("btn-attach");
  if (btnAttach && state.analysis) {
    btnAttach.onclick = async () => {
      if (!state.analysis) return;
      try {
        await app.updateModelContext({
          content: [{ type: "text", text: buildTextReport(state.analysis) }],
        });
        showToast("attached to next message");
      } catch {
        showToast("attach failed");
      }
    };
  }

  const btnSend = document.getElementById("btn-send");
  if (btnSend && state.analysis) {
    btnSend.onclick = async () => {
      if (!state.analysis) return;
      try {
        await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: buildTextReport(state.analysis) }],
        });
        showToast("sent to chat");
      } catch {
        showToast("send failed");
      }
    };
  }
}

app.ontoolinput = () => {
  state.loading = !state.analysis;
  renderContent();
};

app.ontoolresult = (result) => {
  const sc = result.structuredContent as unknown as Payload | undefined;
  applyPayload(sc, false);
};

app.ontoolcancelled = () => {
  state.loading = false;
  renderContent();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  renderShellIfNeeded();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  state.canMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  setTimeout(() => {
    if (!state.analysis && !state.inFlight) {
      fetchContext(false);
    }
  }, 400);

  setInterval(() => {
    if (state.liveEnabled && !document.hidden) {
      if (state.viewMode === "global") fetchGlobalConversations(true);
      else fetchContext(true);
    }
  }, 3000);
}

init().catch((err) => {
  state.error = err instanceof Error ? err.message : String(err);
  state.loading = false;
  renderContent();
});
