import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type { CategoryId, ConversationSummary } from "../analyzer/index.js";
import {
  buildTextReport, computeSignature, esc, fmtRelTime, fmtTokens, getConvSelectLabel,
  isInteractingWithSelect, state, toFileUri, type Payload,
} from "./shared.js";
import { renderDetailView } from "./views/detail.js";
import { renderGlobalView } from "./views/global.js";
import { renderRecentStrip } from "./views/strip.js";

const app = new App({ name: "Context Inspector", version: "1.0.0" }, {});
const stripCallbacks = { syncTopbarVisibility, updateTopbarControls, renderContent, fetchContext, fetchGlobalConversations };

function showToast(msg: string) {
  state.toast = msg;
  renderContent();
  setTimeout(() => { if (state.toast === msg) { state.toast = null; renderContent(); } }, 2400);
}

function applyPayload(payload: Payload | undefined, isBackgroundPoll = false) {
  state.loading = false;
  if (!payload) return;
  const sig = computeSignature(payload);
  if (isBackgroundPoll && sig === state.lastRenderSig) {
    if (state.viewMode === "detail" && !isInteractingWithSelect() && Date.now() - state.lastStripRefreshMs >= 15_000) {
      if (Array.isArray(payload.conversations)) state.conversations = payload.conversations;
      renderRecentStrip(stripCallbacks);
    }
    return;
  }
  state.lastRenderSig = sig;
  if (Array.isArray(payload.conversations)) state.conversations = payload.conversations;
  state.analysis = payload.analysis ?? null;
  state.error = payload.error ?? null;
  renderShellIfNeeded();
  updateTopbarControls();
  renderRecentStrip(stripCallbacks);
  renderContent();
}

async function fetchGlobalConversations(silent = false) {
  if (state.globalInFlight) return;
  state.globalInFlight = true;
  if (!silent) { state.globalLoading = state.globalConversations.length === 0; renderContent(); }
  try {
    const res = await app.callServerTool({ name: "app_list_conversations", arguments: { limit: 100 } });
    const sc = res.structuredContent as unknown as { conversations?: ConversationSummary[] } | undefined;
    if (Array.isArray(sc?.conversations)) state.globalConversations = sc.conversations;
  } catch (err) {
    if (!silent) state.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.globalInFlight = false;
    state.globalLoading = false;
    if (state.viewMode === "global") renderContent();
  }
}

async function fetchContext(silent = false) {
  if (state.inFlight || (silent && isInteractingWithSelect())) return;
  state.inFlight = true;
  if (!silent) { state.loading = !state.analysis; renderContent(); }
  try {
    const args: Record<string, unknown> = {};
    if (!state.followLatest && state.selectedId !== "latest") args.conversationId = state.selectedId;
    if (state.windowOverride > 0) args.windowOverride = state.windowOverride;
    const res = await app.callServerTool({ name: "app_get_context", arguments: args });
    if (res.structuredContent) applyPayload(res.structuredContent as unknown as Payload, silent);
  } catch (err) {
    if (!silent) { state.error = err instanceof Error ? err.message : String(err); state.loading = false; renderContent(); }
  } finally {
    state.inFlight = false;
  }
}

async function openFileInAntigravity(filePath: string) {
  try {
    const req = { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri: toFileUri(filePath) } } as unknown as Parameters<typeof app.request>[0];
    const result = await app.request(req, z.object({ isError: z.boolean().optional() }).passthrough());
    if (result?.isError) showToast("Could not open file in side pane");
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
        <option value="0">auto</option><option value="128000">128k</option><option value="200000">200k</option><option value="1000000">1m</option>
      </select>
      <button id="btn-live" class="btn active" title="Auto-refresh every 3s"><span class="live-dot"></span>live</button>
      <button id="btn-refresh" class="btn" title="Refresh now">↻</button>
    </div>
    <div id="content-stack"></div>`;

  const convSelect = document.getElementById("conv-select") as HTMLSelectElement | null;
  const winSelect = document.getElementById("window-select") as HTMLSelectElement | null;
  for (const el of [convSelect, winSelect]) {
    if (!el) continue;
    el.onmousedown = el.onfocus = () => { state.selectOpen = true; };
    el.onblur = () => { state.selectOpen = false; };
  }
  if (convSelect) convSelect.onchange = () => {
    state.selectOpen = false;
    convSelect.blur();
    state.followLatest = convSelect.value === "latest";
    state.selectedId = convSelect.value;
    state.expandedSteps.clear();
    state.lastRenderSig = "";
    renderRecentStrip(stripCallbacks);
    fetchContext(false);
  };
  if (winSelect) winSelect.onchange = () => {
    state.selectOpen = false;
    winSelect.blur();
    state.windowOverride = Number(winSelect.value) || 0;
    state.lastRenderSig = "";
    fetchContext(false);
  };
  document.getElementById("btn-live")?.addEventListener("click", (e) => {
    state.liveEnabled = !state.liveEnabled;
    (e.currentTarget as HTMLElement).classList.toggle("active", state.liveEnabled);
    if (state.liveEnabled) (state.viewMode === "global" ? fetchGlobalConversations : fetchContext)(true);
  });
  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    state.lastRenderSig = "";
    (state.viewMode === "global" ? fetchGlobalConversations : fetchContext)(false);
  });
}

function syncTopbarVisibility() {
  const hidden = state.viewMode === "global" ? "none" : "";
  for (const id of ["conv-select", "window-select"]) {
    const el = document.getElementById(id) as HTMLElement | null;
    if (el) el.style.display = hidden;
  }
}

function updateTopbarControls() {
  syncTopbarVisibility();
  document.getElementById("btn-live")?.classList.toggle("active", state.liveEnabled);
  const winSelect = document.getElementById("window-select") as HTMLSelectElement | null;
  if (winSelect && !isInteractingWithSelect()) winSelect.value = String(state.windowOverride);

  const convSelect = document.getElementById("conv-select") as HTMLSelectElement | null;
  if (!convSelect || isInteractingWithSelect()) return;
  const targetVal = state.followLatest ? "latest" : state.selectedId;
  const options = state.conversations.map((c) => `<option value="${esc(c.id)}">${esc(`${getConvSelectLabel(c)} (${fmtTokens(c.totalContext)} · ${fmtRelTime(c.updatedAt)})`)}</option>`);
  if (targetVal !== "latest" && !state.conversations.some((c) => c.id === targetVal) && state.analysis?.conversationId === targetVal) {
    const a = state.analysis;
    options.push(`<option value="${esc(a.conversationId)}">${esc(`${a.annotationTitle || a.title} (${fmtTokens(a.totalContext)} · ${fmtRelTime(a.updatedAt)})`)}</option>`);
  }
  convSelect.innerHTML = [`<option value="latest">● auto-follow latest</option>`, ...options].join("");
  convSelect.value = targetVal;
}

function renderContent() {
  renderShellIfNeeded();
  const container = document.getElementById("content-stack");
  if (!container) return;

  if (state.viewMode === "global") {
    container.innerHTML = renderGlobalView();
    container.querySelectorAll<HTMLButtonElement>("[data-global-filter]").forEach((btn) => {
      btn.onclick = () => { state.globalFilter = btn.dataset.globalFilter === "working" ? "working" : "all"; renderContent(); };
    });
    container.querySelectorAll<HTMLButtonElement>("[data-global-id]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.globalId;
        if (!id) return;
        state.followLatest = btn.dataset.isFirst === "1";
        state.selectedId = state.followLatest ? "latest" : id;
        state.viewMode = "detail";
        syncTopbarVisibility();
        state.expandedSteps.clear();
        state.lastRenderSig = "";
        updateTopbarControls();
        renderRecentStrip(stripCallbacks);
        fetchContext(false);
      };
    });
    return;
  }

  if (state.loading && !state.analysis) { container.innerHTML = `<div class="status-banner">Reading transcript…</div>`; return; }
  if (state.error && !state.analysis) { container.innerHTML = `<div class="status-banner error">${esc(state.error)}</div>`; return; }
  if (!state.analysis) { container.innerHTML = `<div class="status-banner">No Antigravity conversation transcripts found yet.</div>`; return; }

  container.innerHTML = renderDetailView(state.analysis);
  wireContentEvents();
}

function wireContentEvents() {
  document.querySelectorAll<HTMLButtonElement>("[data-grid-mode]").forEach((b) => {
    b.onclick = () => { state.gridMode = b.dataset.gridMode === "active" ? "active" : "window"; renderContent(); };
  });
  document.querySelectorAll<HTMLElement>("[data-cat-filter]").forEach((row) => {
    row.onclick = () => {
      const cat = row.dataset.catFilter as CategoryId;
      if (cat === "system") state.categoryFilter = "all";
      else { state.categoryFilter = state.categoryFilter === cat ? "all" : cat; state.expandedAll = true; }
      renderContent();
    };
  });
  document.querySelectorAll<HTMLButtonElement>("[data-filter-pill]").forEach((b) => {
    b.onclick = () => { state.categoryFilter = b.dataset.filterPill as typeof state.categoryFilter; renderContent(); };
  });
  const toggleSet = (sel: string, rowSel: string, keyFn: (el: HTMLElement) => string | undefined, set: Set<string>) => {
    document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
      el.onclick = () => {
        const row = el.closest<HTMLElement>(rowSel);
        const key = row ? keyFn(row) : undefined;
        if (!row || !key) return;
        set.has(key) ? set.delete(key) : set.add(key);
        row.classList.toggle("expanded");
      };
    });
  };
  toggleSet(".hog-line", ".hog-row", (r) => r.dataset.hogKey, state.expandedSteps);
  toggleSet(".rec-line", ".rec-row", (r) => r.dataset.recId, state.expandedRecs);

  document.querySelectorAll<HTMLButtonElement>("[data-open-file]").forEach((b) => {
    b.onclick = (ev) => { ev.stopPropagation(); if (b.dataset.openFile) openFileInAntigravity(b.dataset.openFile); };
  });
  document.getElementById("btn-expand-all")?.addEventListener("click", () => { state.expandedAll = !state.expandedAll; renderContent(); });
  document.getElementById("btn-toggle-chart")?.addEventListener("click", () => { state.showChart = !state.showChart; renderContent(); });

  const tip = document.getElementById("chart-tip");
  if (tip) {
    document.querySelectorAll<SVGGElement>(".chart-bar-group").forEach((g) => {
      g.onmouseenter = () => { tip.textContent = g.dataset.tip || ""; tip.classList.add("visible"); };
      g.onmouseleave = () => { tip.classList.remove("visible"); };
    });
  }

  const sendReport = async (btnId: string, fn: (text: string) => Promise<unknown>, okMsg: string, failMsg: string) => {
    document.getElementById(btnId)?.addEventListener("click", async () => {
      if (!state.analysis) return;
      try { await fn(buildTextReport(state.analysis)); showToast(okMsg); } catch { showToast(failMsg); }
    });
  };
  sendReport("btn-attach", (text) => app.updateModelContext({ content: [{ type: "text", text }] }), "attached to next message", "attach failed");
  sendReport("btn-send", (text) => app.sendMessage({ role: "user", content: [{ type: "text", text }] }), "sent to chat", "send failed");
}

app.ontoolinput = () => { state.loading = !state.analysis; renderContent(); };
app.ontoolresult = (result) => applyPayload(result.structuredContent as unknown as Payload | undefined, false);
app.ontoolcancelled = () => { state.loading = false; renderContent(); };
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
  setTimeout(() => { if (!state.analysis && !state.inFlight) fetchContext(false); }, 400);
  setInterval(() => {
    if (state.liveEnabled && !document.hidden) (state.viewMode === "global" ? fetchGlobalConversations : fetchContext)(true);
  }, 3000);
}

init().catch((err) => { state.error = err instanceof Error ? err.message : String(err); state.loading = false; renderContent(); });
