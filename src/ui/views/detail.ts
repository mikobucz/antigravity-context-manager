import type { CategoryId, ContextAnalysis, ContextHogItem } from "../../analyzer/index.js";
import {
  esc, fmtTokens, getContextLevel, prettifyModelName, state,
  svgBufferGlyph, svgFilledGlyph, svgFreeGlyph,
} from "../shared.js";

function renderGlyphGrid(a: ContextAnalysis): string {
  const TOTAL = 200;
  const cells: Array<{ html: string; title: string }> = [];
  if (state.gridMode === "window") {
    const bufferCells = Math.max(1, Math.round((a.autocompactBufferTokens / a.contextWindow) * TOTAL));
    const usable = TOTAL - bufferCells;
    for (const c of a.categories) {
      if (c.tokens <= 0) continue;
      const exact = (c.tokens / a.contextWindow) * TOTAL;
      const count = exact > 0 && exact < 0.5 ? 1 : Math.round(exact);
      for (let i = 0; i < count && cells.length < usable; i++) {
        cells.push({ html: svgFilledGlyph(c.color), title: `${c.label}: ${fmtTokens(c.tokens)} tokens (${c.pctOfWindow.toFixed(1)}%)` });
      }
    }
    while (cells.length < usable) cells.push({ html: svgFreeGlyph(), title: `Free space: ${fmtTokens(a.freeTokens)} (${((a.freeTokens / a.contextWindow) * 100).toFixed(1)}%)` });
    for (let i = 0; i < bufferCells && cells.length < TOTAL; i++) {
      cells.push({ html: svgBufferGlyph(), title: `Autocompact buffer: ${fmtTokens(a.autocompactBufferTokens)} tokens (3.3%)` });
    }
  } else {
    for (const c of a.categories) {
      if (c.tokens <= 0) continue;
      for (let i = 0; i < Math.max(1, Math.round((c.pctOfContext / 100) * TOTAL)) && cells.length < TOTAL; i++) {
        cells.push({ html: svgFilledGlyph(c.color), title: `${c.label}: ${fmtTokens(c.tokens)} tokens (${c.pctOfContext.toFixed(1)}% of active)` });
      }
    }
    const fb = a.categories.find((c) => c.tokens > 0);
    while (cells.length < TOTAL) cells.push({ html: fb ? svgFilledGlyph(fb.color) : svgFreeGlyph(), title: fb?.label || "Empty" });
  }
  return `<div class="glyph-grid">${cells.slice(0, TOTAL).map((c) => `<span class="g-cell" title="${esc(c.title)}">${c.html}</span>`).join("")}</div>`;
}

function renderMiniChart(a: ContextAnalysis): string {
  if (a.turns.length === 0) return "";
  const W = 460, H = 92, padL = 36, padR = 6, padT = 8, padB = 16;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const niceMax = Math.ceil(Math.max(...a.turns.map((t) => t.totalContext), 1000) / 1000) * 1000;
  const n = a.turns.length, gap = n > 24 ? 1 : 2, barW = Math.max(3, (plotW - gap * (n - 1)) / n);

  const grid = [0, 0.5, 1].map((f) => {
    const y = padT + plotH * (1 - f);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="2,3"/><text x="${padL - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">${fmtTokens(Math.round(niceMax * f))}</text>`;
  }).join("");

  const bars = a.turns.map((t, i) => {
    const x = padL + i * (barW + gap);
    const totalH = (t.totalContext / niceMax) * plotH;
    const cacheH = (t.cacheRead / niceMax) * plotH;
    const freshH = Math.max(0, totalH - cacheH);
    const yCache = padT + plotH - cacheH;
    const tip = `T${t.turn}: ${fmtTokens(t.totalContext)} (${t.delta >= 0 ? "+" : ""}${fmtTokens(t.delta)}) · cache ${(t.cacheHitRate * 100).toFixed(0)}%`;
    return `<g class="chart-bar-group" data-tip="${esc(tip)}"><rect x="${x.toFixed(1)}" y="${padT}" width="${barW.toFixed(1)}" height="${plotH}" fill="transparent"/>${cacheH > 0 ? `<rect x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${cacheH.toFixed(1)}" rx="1" fill="#60a5fa" fill-opacity="0.65"/>` : ""}${freshH > 0 ? `<rect x="${x.toFixed(1)}" y="${(yCache - freshH).toFixed(1)}" width="${barW.toFixed(1)}" height="${freshH.toFixed(1)}" rx="1" fill="#4ade80" fill-opacity="0.85"/>` : ""}</g>`;
  }).join("");

  return `<div class="chart-box"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${bars}<text x="${padL}" y="${H - 3}" font-size="8.5" fill="currentColor" fill-opacity="0.5">T1</text>${n > 1 ? `<text x="${W - padR}" y="${H - 3}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">T${n}</text>` : ""}</svg><div id="chart-tip" class="chart-tip"></div></div>`;
}

function renderHogRow(h: ContextHogItem): string {
  const key = `${h.stepIndex}|${h.category}|${h.toolName || ""}|${h.label}|${h.chars}`;
  return `
    <div class="hog-row${state.expandedSteps.has(key) ? " expanded" : ""}" data-hog-key="${esc(key)}">
      <div class="hog-line">
        <span class="tree-branch">└</span>
        <span class="hog-tag">[${esc(h.toolName || h.category)}]</span>
        <span class="hog-name" title="${esc(h.detail || h.label)}">${esc(h.label)}</span>
        <span class="hog-tok">~${fmtTokens(h.tokens)} (${h.pctOfContext.toFixed(1)}%)</span>
      </div>
      <div class="hog-preview">
        <pre>${esc(h.preview)}</pre>
        ${h.filePath ? `<div class="hog-actions"><button class="btn" data-open-file="${esc(h.filePath)}">open file</button></div>` : ""}
      </div>
    </div>`;
}

function renderRecommendations(a: ContextAnalysis): string {
  const recs = a.recommendations || [];
  const overlapNote = recs.reduce((s, r) => s + r.savingsTokens, 0) > a.reclaimableTokens + 100 ? " · overlaps deduped" : "";
  const header = `<div class="term-section-title">Recommendations <span class="term-muted">· ${a.reclaimableTokens > 0 ? `could free ~${fmtTokens(a.reclaimableTokens)} (${a.reclaimablePct.toFixed(0)}% of active)${overlapNote} · heuristic` : "heuristic estimates"}</span></div>`;
  if (recs.length === 0) {
    return `<div class="term-section">${header}<div class="term-subline"><span class="tree-branch">└</span>nothing obvious to trim right now</div><div class="term-subline term-muted"><span class="tree-branch">└</span>checked: duplicate reads · oversized outputs · stale outputs · large call args · thinking share · memory files · cache hit · window pressure</div></div>`;
  }
  const rows = recs.map((r) => `
    <div class="rec-row sev-${r.severity}${state.expandedRecs.has(r.id) ? " expanded" : ""}" data-rec-id="${esc(r.id)}">
      <div class="rec-line"><span class="rec-dot"></span><span class="rec-title">${esc(r.title)}</span><span class="rec-save">${r.savingsTokens > 0 ? `~${fmtTokens(r.savingsTokens)}` : "tip"}</span></div>
      <div class="rec-body">
        <div class="rec-detail">${esc(r.detail)}</div>
        ${r.examples.map((e) => `<div class="rec-ex"><span class="tree-branch">·</span>${esc(e.label)} <span class="term-muted">~${fmtTokens(e.tokens)}</span></div>`).join("")}
        <div class="rec-action"><span class="term-muted">→</span> ${esc(r.action)}</div>
      </div>
    </div>`).join("");
  return `<div class="term-section">${header}<div class="rec-list">${rows}</div></div>`;
}

const FILTER_BUTTONS: Array<{ id: "all" | Exclude<CategoryId, "system">; label: string }> = [
  { id: "all", label: "all" }, { id: "tool_outputs", label: "tool outputs" }, { id: "tool_calls", label: "tool args" },
  { id: "user", label: "user" }, { id: "assistant", label: "assistant" }, { id: "thinking", label: "thinking" },
];

export function renderDetailView(a: ContextAnalysis): string {
  const ctxLevel = getContextLevel(a.totalContext);
  const pctClass = ctxLevel ? `pct-${ctxLevel}` : "";
  const filteredHogs = state.categoryFilter === "all" ? a.topHogs : a.topHogs.filter((h) => h.category === state.categoryFilter);
  const visibleHogs = state.expandedAll ? filteredHogs.slice(0, 20) : filteredHogs.slice(0, 5);

  return `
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
          <div class="token-total"><span class="${pctClass}">${fmtTokens(a.totalContext)}</span>/${fmtTokens(a.contextWindow)} tokens <span class="${pctClass}">(${a.utilizationPct.toFixed(1)}%)</span></div>
          <div class="cat-heading">Estimated usage by category</div>
          ${a.categories.map((c) => {
            const pct = state.gridMode === "window" ? c.pctOfWindow : c.pctOfContext;
            const isSel = c.id !== "system" && state.categoryFilter === c.id;
            return `<div class="cat-line${isSel ? " selected" : ""}" data-cat-filter="${c.id}" title="Click to filter hogs"><span class="cat-glyph">${svgFilledGlyph(c.color)}</span><span class="cat-label" style="color:${c.color}">${esc(c.label)}:</span><span class="cat-val">${fmtTokens(c.tokens)} tokens</span><span class="cat-pct">(${pct.toFixed(1)}%)</span></div>`;
          }).join("")}
          <div class="cat-line indent-out" style="cursor:default"><span class="cat-glyph">${svgFreeGlyph("var(--free-color)", 0.9)}</span><span class="cat-label" style="color:var(--free-color)">Free space:</span><span class="cat-val">${fmtTokens(a.freeTokens)}</span><span class="cat-pct">(${((a.freeTokens / a.contextWindow) * 100).toFixed(1)}%)</span></div>
          <div class="cat-line indent-out" style="cursor:default"><span class="cat-glyph">${svgBufferGlyph("var(--buffer-color)", 0.9)}</span><span class="cat-label" style="color:var(--buffer-color)">Autocompact buffer:</span><span class="cat-val">${fmtTokens(a.autocompactBufferTokens)} tokens</span><span class="cat-pct">(${((a.autocompactBufferTokens / a.contextWindow) * 100).toFixed(1)}%)</span></div>
        </div>
      </div>

      <div class="term-section"><div class="term-section-title">Auto-compact window: ${fmtTokens(a.contextWindow)} tokens <span class="term-muted">· cache hit ${(a.cacheHitRate * 100).toFixed(0)}% · ${a.turnCount} turns · out ${fmtTokens(a.totalOutputTokens)}</span></div></div>
      <div class="term-section"><div class="term-section-title">MCP tools <span class="term-muted">· /mcp (loaded on-demand)</span></div><div class="term-subline"><span class="tree-branch">└</span>${a.envStats.mcpToolCount} tools · ${a.envStats.mcpServerCount} servers</div></div>
      <div class="term-section"><div class="term-section-title">Memory &amp; rules <span class="term-muted">· /memory</span></div><div class="term-subline"><span class="tree-branch">└</span>${a.envStats.memoryFileCount} ${a.envStats.memoryFileCount === 1 ? "file" : "files"} · ${fmtTokens(a.envStats.memoryTokens)} tokens</div></div>
      <div class="term-section"><div class="term-section-title">Skills <span class="term-muted">· /skills</span></div><div class="term-subline"><span class="tree-branch">└</span>${a.envStats.skillCount} skills · ~${fmtTokens(a.envStats.skillIndexTokens)} index tokens</div></div>

      <div class="term-section">
        <div class="term-section-title">Top context hogs <span class="term-muted">· ${filteredHogs.length} items${state.categoryFilter !== "all" ? ` (${state.categoryFilter})` : ""}</span></div>
        ${state.expandedAll ? `<div class="filter-row">${FILTER_BUTTONS.map((fb) => `<button class="filter-btn${state.categoryFilter === fb.id ? " active" : ""}" data-filter-pill="${fb.id}">${fb.label}</button>`).join("")}</div>` : ""}
        <div class="hog-tree">${visibleHogs.length > 0 ? visibleHogs.map(renderHogRow).join("") : `<div class="term-subline"><span class="tree-branch">└</span>no items in this category</div>`}</div>
      </div>

      ${renderRecommendations(a)}
      ${state.showChart ? `<div class="term-section"><div class="term-section-title">Growth timeline <span class="term-muted">· hover bars for delta</span></div>${renderMiniChart(a)}</div>` : ""}

      <div class="footer-bar">
        <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center">
          <button id="btn-expand-all" class="btn-link">${state.expandedAll ? "/context compact" : "/context all to expand"}</button>
          <button id="btn-toggle-chart" class="btn-link">${state.showChart ? "hide timeline" : "show timeline"}</button>
          ${state.toast ? `<span class="term-muted">${esc(state.toast)}</span>` : ""}
        </div>
        <div style="display:flex;gap:6px">
          ${state.canUpdateContext ? `<button id="btn-attach" class="btn">attach</button>` : ""}
          ${state.canMessage ? `<button id="btn-send" class="btn">send</button>` : ""}
        </div>
      </div>
    </div>`;
}
