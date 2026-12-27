import type { ConversationSummary } from "../../analyzer/index.js";
import {
  esc, fmtRecentTime, fmtRelTime, fmtTokens, getContextLevel, getConvStartIso,
  getConvSubagentTag, getConvTooltip, isConvWorking, state,
} from "../shared.js";

export function renderGlobalView(): string {
  const list = state.globalConversations.length > 0 ? state.globalConversations : state.conversations;
  if (state.globalLoading && list.length === 0) return `<div class="status-banner">Loading all conversations…</div>`;
  if (list.length === 0) return `<div class="status-banner">No Antigravity conversation transcripts found yet.</div>`;

  const activeId = state.analysis?.conversationId ?? "";
  const newestId = list[0]?.id ?? "";
  const workingIds = new Set(list.filter(isConvWorking).map((c) => c.id));
  const byId = new Map(list.map((c) => [c.id, c]));

  const childrenByParent = new Map<string, ConversationSummary[]>();
  const roots: ConversationSummary[] = [];
  for (const c of list) {
    if (c.parentId && byId.has(c.parentId)) {
      const arr = childrenByParent.get(c.parentId) || [];
      arr.push(c);
      childrenByParent.set(c.parentId, arr);
    } else roots.push(c);
  }
  for (const arr of childrenByParent.values()) {
    arr.sort((a, b) => (a.subagentIndex ?? 0) - (b.subagentIndex ?? 0) || a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id));
  }
  const groupMaxTime = (r: ConversationSummary) => Math.max(r.updatedAtMs, ...(childrenByParent.get(r.id) || []).map((ch) => ch.updatedAtMs));
  roots.sort((a, b) => groupMaxTime(b) - groupMaxTime(a));

  const renderRow = (c: ConversationSummary, isChild: boolean, isOrphanSub = false, hasWorkingChild = false): string => {
    const effectiveMax = state.limits.barMax > 0 ? state.limits.barMax : c.contextWindow;
    const rawPct = effectiveMax > 0 ? (c.totalContext / effectiveMax) * 100 : 0;
    const barPct = Math.max(0, Math.min(100, rawPct));
    const level = getContextLevel(c.totalContext);
    const pctClass = level ? `pct-${level}` : "";
    const subTag = getConvSubagentTag(c);
    const isWorking = workingIds.has(c.id);
    const title = c.parentId ? c.parentTitle || c.annotationTitle || c.title : c.annotationTitle || c.title;
    const timeStr = state.labelMode === "time" ? `${fmtRecentTime(c.updatedAt, getConvStartIso(c))} · ${fmtRelTime(c.updatedAt)}` : fmtRelTime(c.updatedAt);
    const limitLine = state.limits.barMax > 0
      ? `${fmtTokens(c.totalContext)}/${fmtTokens(effectiveMax)} (${rawPct.toFixed(1)}%) · window ${fmtTokens(c.contextWindow)}`
      : `${fmtTokens(c.totalContext)}/${fmtTokens(c.contextWindow)} (${rawPct.toFixed(1)}%)`;
    const fullTip = [`status: ${isWorking ? "working" : hasWorkingChild ? "subagent working" : "idle"}`, `project: ${c.projectName || "unknown"}`, getConvTooltip(c), limitLine].join("\n");
    const cls = ["global-row", isWorking ? "is-working" : hasWorkingChild ? "has-working-child" : "is-idle", c.id === activeId ? "is-active" : "", isChild ? "is-tree-child" : "", isOrphanSub ? "is-subagent" : "", level ? `ctx-${level}` : ""].filter(Boolean).join(" ");
    const badge = isWorking ? `<span class="global-working-badge">working</span>` : hasWorkingChild ? `<span class="global-sub-working-badge">sub working</span>` : "";

    return `
      <button class="${cls}" data-global-id="${esc(c.id)}" data-is-first="${c.id === newestId ? "1" : "0"}" title="${esc(fullTip)}">
        <div class="global-row-top">
          <div class="global-row-left">
            <span class="status-dot ${isWorking || hasWorkingChild ? "working" : "idle"}" title="${isWorking ? "Working" : hasWorkingChild ? "Subagent working" : "Idle"}"></span>
            ${!isChild ? `<span class="global-project${c.projectName ? "" : " unknown"}">${esc(c.projectName || "unknown")}</span>` : ""}
            <span class="global-title">${esc(isChild ? c.subagentRole || subTag || title : title)}</span>
            ${subTag && (!isChild || c.subagentRole) ? `<span class="global-subagent">${esc(subTag)}</span>` : ""}
          </div>
          <span class="global-row-right">${badge}<span class="global-time">${esc(timeStr)}</span></span>
        </div>
        <div class="global-bar-wrap">
          <div class="global-bar-track"><div class="global-bar-fill${level ? ` ${level}` : ""}" style="width:${barPct.toFixed(1)}%"></div></div>
          <span class="global-stats"><span class="${pctClass}">${fmtTokens(c.totalContext)}</span>/${fmtTokens(effectiveMax)} <span class="${pctClass}">(${rawPct.toFixed(1)}%)</span></span>
        </div>
      </button>`;
  };

  const visibleRoots = state.globalFilter === "working"
    ? roots.filter((r) => workingIds.has(r.id) || (childrenByParent.get(r.id) || []).some((ch) => workingIds.has(ch.id)))
    : roots;

  const rows = visibleRoots.length > 0
    ? visibleRoots.map((root) => {
        const allCh = childrenByParent.get(root.id) || [];
        const ch = state.globalFilter === "working" ? allCh.filter((x) => workingIds.has(x.id)) : allCh;
        const anyChWorking = allCh.some((x) => workingIds.has(x.id));
        if (ch.length === 0) return renderRow(root, false, Boolean(root.parentId), anyChWorking);
        return `<div class="global-group"><div class="global-parent-wrap">${renderRow(root, false, false, anyChWorking)}</div><div class="global-children">${ch.map((x) => `<div class="global-child-item">${renderRow(x, true)}</div>`).join("")}</div></div>`;
      }).join("")
    : `<div class="status-banner">No conversations are actively working right now.</div>`;

  return `
    <div class="term-panel">
      <div class="cmd-header">
        <div class="cmd-line">
          <span class="global-header-left">
            <span><span class="cmd-prompt">&gt;</span> /global</span>
            <span class="global-status-summary">
              <span class="global-count-working${workingIds.size > 0 ? " active" : ""}"><span class="status-dot ${workingIds.size > 0 ? "working" : "idle"}"></span>${workingIds.size} working</span>
              <span class="term-muted">· ${Math.max(0, list.length - workingIds.size)} idle</span>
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
    </div>`;
}
