import {
  DEFAULT_LIMITS, esc, fmtLimK, fmtRecentTime, fmtRelTime, fmtShortDate, fmtTokens,
  getContextLevel, getConvPrimaryLabel, getConvStartIso, getConvSubagentTag,
  getConvTooltip, isConvWorking, sanitizeLimits, state, writeStore,
} from "../shared.js";

export interface StripCallbacks {
  syncTopbarVisibility: () => void;
  updateTopbarControls: () => void;
  renderContent: () => void;
  fetchContext: (silent: boolean) => void;
  fetchGlobalConversations: (silent: boolean) => void;
}

const limitsValsHtml = () =>
  `<span class="lim-y">${fmtLimK(state.limits.warn)}</span>/<span class="lim-r">${fmtLimK(state.limits.danger)}</span>/<span class="lim-m">${state.limits.barMax > 0 ? fmtLimK(state.limits.barMax) : "win"}</span>`;

export function renderRecentStrip(cb: StripCallbacks) {
  const strip = document.getElementById("recent-strip");
  if (!strip) return;
  state.lastStripRefreshMs = Date.now();

  const recent = state.conversations.slice(0, 8);
  const activeId = state.analysis?.conversationId ?? (state.followLatest ? recent[0]?.id : state.selectedId);
  const isGlobal = state.viewMode === "global";

  const editorHtml = state.limitsOpen
    ? `<div class="limits-editor">
        <span class="limits-chip lim-green-hint" title="Green below yellow limit"><span class="lim-dot green"></span>&lt;${fmtLimK(state.limits.warn)}</span>
        <label class="limits-field" title="Yellow starts at (k tokens)"><span class="lim-dot yellow"></span><span>≥</span><input id="lim-warn" type="number" min="0" step="5" value="${Math.round(state.limits.warn / 1000)}" /><span>k</span></label>
        <label class="limits-field" title="Red starts at (k tokens)"><span class="lim-dot red"></span><span>≥</span><input id="lim-danger" type="number" min="0" step="5" value="${Math.round(state.limits.danger / 1000)}" /><span>k</span></label>
        <label class="limits-field" title="100% of bar in /global (k tokens; 0 = model window)"><span class="lim-bar-label">100%</span><input id="lim-barmax" type="number" min="0" step="10" value="${Math.round(state.limits.barMax / 1000)}" /><span>k</span></label>
        <span class="limits-actions">
          <button id="lim-use-win" class="btn-limits-mini${state.limits.barMax === 0 ? " active" : ""}" title="Use real model context window for 100%">win</button>
          <button id="lim-reset" class="btn-limits-mini" title="Reset to 70k / 120k / 150k">reset</button>
        </span>
      </div>`
    : "";

  const chipsHtml = isGlobal || recent.length === 0 ? "" : `<div class="recent-chips">${recent.map((c, idx) => {
    const isWorking = isConvWorking(c);
    const level = getContextLevel(c.totalContext);
    const subTag = getConvSubagentTag(c);
    const startIso = getConvStartIso(c);
    const dot = isWorking ? `<span class="status-dot working" title="Working"></span>` : "";
    const body = state.labelMode === "time"
      ? `<span class="recent-chip-head"><span class="recent-chip-title">${dot}${esc(getConvPrimaryLabel(c))}</span>${fmtShortDate(startIso) ? `<span class="recent-chip-date">${esc(fmtShortDate(startIso))}</span>` : ""}</span><span class="recent-chip-recent">recent: ${esc(fmtRecentTime(c.updatedAt, startIso))}</span>`
      : `<span class="recent-chip-title">${dot}${esc(getConvPrimaryLabel(c))}</span>`;
    return `<button class="recent-chip${c.id === activeId ? " active" : ""}${isWorking ? " is-working" : ""}${subTag ? " is-subagent" : ""}${level ? ` ctx-${level}` : ""}" data-recent-id="${esc(c.id)}" data-is-first="${idx === 0 ? "1" : "0"}" title="${esc(`${isWorking ? "[working] " : ""}${getConvTooltip(c)}`)}">${body}${subTag ? `<span class="recent-chip-subagent"><span class="tree-branch">└</span>${esc(subTag)}</span>` : ""}<span class="recent-chip-meta"><span class="${level ? `ctx-tok-${level}` : ""}">${fmtTokens(c.totalContext)}</span><span>${fmtRelTime(c.updatedAt)}</span></span></button>`;
  }).join("")}</div>`;

  strip.innerHTML = `
    <div class="recent-strip-header">
      <span>${isGlobal ? "all conversations" : "recent conversations"}</span>
      <span class="recent-strip-controls">
        <button id="btn-limits" class="btn-limits${state.limitsOpen ? " active" : ""}" title="Click to change personal token limits (yellow / red / 100% bar)"><span class="lim-label">change limits</span><span class="lim-vals">${limitsValsHtml()}</span></button>
        <span class="recent-strip-sep">·</span>
        <span class="mode-switch" title="Switch conversation label between first prompt and start time">show: <button data-label-mode="prompt" class="${state.labelMode === "prompt" ? "active" : ""}">prompt</button>/<button data-label-mode="time" class="${state.labelMode === "time" ? "active" : ""}">time</button></span>
        <span class="recent-strip-sep">·</span>
        <button id="btn-global" class="btn-global${isGlobal ? " active" : ""}" title="${isGlobal ? "Back to single conversation view" : "Show all conversations from newest with context usage bars"}">global</button>
      </span>
    </div>${editorHtml}${chipsHtml}`;

  const saveAndRefreshLimits = (next: typeof state.limits, fullStrip = true) => {
    state.limits = sanitizeLimits(next);
    writeStore("ctx-inspector-limits", JSON.stringify(state.limits));
    if (fullStrip) renderRecentStrip(cb);
    else {
      const btn = strip.querySelector<HTMLButtonElement>("#btn-limits");
      if (btn) btn.innerHTML = `<span class="lim-label">change limits</span> <span class="lim-vals">${limitsValsHtml()}</span>`;
      const green = strip.querySelector<HTMLElement>(".lim-green-hint");
      if (green) green.innerHTML = `<span class="lim-dot green"></span>&lt;${fmtLimK(state.limits.warn)}`;
      strip.querySelector("#lim-use-win")?.classList.toggle("active", state.limits.barMax === 0);
    }
    cb.renderContent();
  };

  strip.querySelector<HTMLButtonElement>("#btn-limits")?.addEventListener("click", () => { state.limitsOpen = !state.limitsOpen; renderRecentStrip(cb); });
  strip.querySelectorAll<HTMLInputElement>("#lim-warn, #lim-danger, #lim-barmax").forEach((inp) => {
    const read = (full: boolean) => {
      const k = (sel: string, fb: number) => { const v = Number(strip.querySelector<HTMLInputElement>(sel)?.value); return Number.isFinite(v) && v >= 0 ? v * 1000 : fb; };
      saveAndRefreshLimits({ warn: k("#lim-warn", state.limits.warn), danger: k("#lim-danger", state.limits.danger), barMax: k("#lim-barmax", state.limits.barMax) }, full);
    };
    inp.oninput = () => read(false);
    inp.onchange = () => read(true);
  });
  strip.querySelector<HTMLButtonElement>("#lim-use-win")?.addEventListener("click", () => saveAndRefreshLimits({ ...state.limits, barMax: 0 }));
  strip.querySelector<HTMLButtonElement>("#lim-reset")?.addEventListener("click", () => saveAndRefreshLimits({ ...DEFAULT_LIMITS }));

  strip.querySelector<HTMLButtonElement>("#btn-global")?.addEventListener("click", () => {
    state.viewMode = state.viewMode === "global" ? "detail" : "global";
    cb.syncTopbarVisibility();
    renderRecentStrip(cb);
    if (state.viewMode === "global") {
      if (state.globalConversations.length === 0 && state.conversations.length > 0) state.globalConversations = state.conversations;
      cb.renderContent();
      cb.fetchGlobalConversations(true);
    } else cb.renderContent();
  });

  strip.querySelectorAll<HTMLButtonElement>("[data-label-mode]").forEach((btn) => {
    btn.onclick = () => {
      const next = btn.dataset.labelMode === "time" ? "time" : "prompt";
      if (state.labelMode === next) return;
      state.labelMode = next;
      writeStore("ctx-inspector-label-mode", next);
      renderRecentStrip(cb);
      cb.updateTopbarControls();
      if (state.viewMode === "global") cb.renderContent();
    };
  });

  strip.querySelectorAll<HTMLButtonElement>("[data-recent-id]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.recentId;
      if (!id) return;
      state.followLatest = btn.dataset.isFirst === "1";
      state.selectedId = state.followLatest ? "latest" : id;
      state.expandedSteps.clear();
      state.lastRenderSig = "";
      cb.updateTopbarControls();
      renderRecentStrip(cb);
      cb.fetchContext(false);
    };
  });
}
