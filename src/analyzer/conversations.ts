import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UUID_RE, type ConversationSummary, type RawToolCall, type RawTranscriptEntry } from "./types.js";
import {
  extractUserRequestText,
  findTranscriptPath,
  getBrainDir,
  inferContextWindow,
  parseJsonlFile,
  truncate,
  unwrapJsonString,
} from "./utils.js";

const SENDER_UUID_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const SWARM_ROLE_RE = /for @([a-z0-9_-]+)/i;
const CHILD_ID_RE = /"(?:conversationId|conversation_id)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;

const WORKSPACE_ROOTS = new Set(["code", "projects", "project", "repos", "repo", "src", "work", "dev", "github", "gitlab", "workspace", "workspaces", "git", "apps"]);
const IGNORED_MARKERS = ["/.gemini/", "/appdata/", "/program files/", "/program files (x86)/", "/windows/", "/node_modules/", "/temp/", "/tmp/", "/.cache/", "/system32/"];
const IGNORED_NAMES = new Set(["users", "home", "root", "desktop", "downloads", "documents", "tmp", "temp", "var", "etc", "usr", "opt", "bin"]);
const PATH_KEYS = ["Path", "path", "TargetFile", "filePath", "Cwd", "cwd", "SearchPath", "DirectoryPath", "Directory", "Workspace"];

export interface ParentMeta {
  title: string;
  startedAt: string;
  spawnedChildren: Map<string, { order: number; role?: string }>;
}

const convSummaryCache = new Map<string, { filePath: string; mtimeMs: number; size: number; summary: ConversationSummary; parentMeta: ParentMeta }>();
const diskParentMetaCache = new Map<string, { filePath: string; mtimeMs: number; size: number; meta: ParentMeta }>();
const annotationCache = new Map<string, { mtimeMs: number; title?: string }>();

export function extractStartedAt(entries: RawTranscriptEntry[], fallbackMs: number): { startedAt: string; startedAtMs: number } {
  const pick = (pred: (e: RawTranscriptEntry) => boolean) => {
    for (const e of entries) {
      if (e.created_at && pred(e)) {
        const ms = Date.parse(e.created_at);
        if (Number.isFinite(ms)) return { startedAt: new Date(ms).toISOString(), startedAtMs: ms };
      }
    }
    return null;
  };
  return pick((e) => e.type === "USER_INPUT") || pick(() => true) || { startedAt: new Date(fallbackMs).toISOString(), startedAtMs: fallbackMs };
}

export function extractSubagentInfo(convId: string, entries: RawTranscriptEntry[]): { parentId?: string; subagentRole?: string } {
  let parentId: string | undefined;
  let subagentRole: string | undefined;
  for (let i = 0; i < Math.min(entries.length, 6); i++) {
    const e = entries[i];
    if (e.type === "USER_INPUT") break;
    if (e.type !== "SYSTEM_MESSAGE" || !e.content) continue;
    const m = !parentId && e.content.match(SENDER_UUID_RE);
    if (m && m[1].toLowerCase() !== convId.toLowerCase()) parentId = m[1];
    const rm = !subagentRole && e.content.match(SWARM_ROLE_RE);
    if (rm) subagentRole = rm[1];
  }
  return { parentId, subagentRole };
}

function extractSpawnedChildren(entries: RawTranscriptEntry[]): ParentMeta["spawnedChildren"] {
  const children: ParentMeta["spawnedChildren"] = new Map();
  let pending: RawToolCall[] = [];
  let nextOrder = 1;
  for (const e of entries) {
    if (e.type === "USER_INPUT") pending = [];
    else if (e.type === "PLANNER_RESPONSE") pending = Array.isArray(e.tool_calls) ? [...e.tool_calls] : [];
    else if (e.type === "GENERIC") {
      const tc = pending.shift();
      if (!tc || !e.content || (tc.name !== "invoke_subagent" && tc.name !== "swarm")) continue;
      const roleRaw = tc.args?.Role ?? tc.args?.name;
      const role = roleRaw ? unwrapJsonString(roleRaw) : undefined;
      for (const m of e.content.matchAll(CHILD_ID_RE)) {
        if (!children.has(m[1])) children.set(m[1], { order: nextOrder++, role });
      }
    }
  }
  return children;
}

export function loadParentMetaFromDisk(brainDir: string, parentId: string): ParentMeta | null {
  if (!UUID_RE.test(parentId)) return null;
  const safeId = path.basename(parentId);
  const tf = findTranscriptPath(path.join(brainDir, safeId));
  if (!tf) return null;
  try {
    const stat = fs.statSync(tf);
    const cached = diskParentMetaCache.get(safeId);
    if (cached && cached.filePath === tf && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.meta;
    const entries = parseJsonlFile(tf);
    const firstUser = entries.find((e) => e.type === "USER_INPUT" && e.content);
    const title = firstUser?.content ? truncate(extractUserRequestText(firstUser.content) || "Untitled conversation", 72) : "Untitled conversation";
    const meta: ParentMeta = { title, startedAt: extractStartedAt(entries, stat.mtimeMs).startedAt, spawnedChildren: extractSpawnedChildren(entries) };
    diskParentMetaCache.set(safeId, { filePath: tf, mtimeMs: stat.mtimeMs, size: stat.size, meta });
    return meta;
  } catch { return null; }
}

function extractProjectFromPath(rawPath: string): string | null {
  let norm = unwrapJsonString(rawPath).trim().replace(/\\/g, "/");
  if (!norm) return null;
  norm = norm.replace(/^file:\/\/\/?/, "");
  try { norm = decodeURIComponent(norm); } catch { /* keep as-is */ }
  if (IGNORED_MARKERS.some((m) => norm.toLowerCase().includes(m))) return null;
  const parts = norm.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const valid = (c?: string) => (c && !IGNORED_NAMES.has(c.toLowerCase()) ? c : null);
  for (let i = 0; i < parts.length - 1; i++) {
    if (WORKSPACE_ROOTS.has(parts[i].toLowerCase())) {
      const hit = valid(parts[i + 1]);
      if (hit) return hit;
    }
  }
  if (/^[a-zA-Z]:$/.test(parts[0]) && parts.length >= 3) return valid(parts[1]);
  if ((parts[0].toLowerCase() === "home" || parts[0].toLowerCase() === "users") && parts.length >= 4) return valid(parts[2]);
  return null;
}

function inferProjectName(entries: RawTranscriptEntry[]): string | undefined {
  const counts = new Map<string, number>();
  for (const e of entries) {
    if (e.type !== "PLANNER_RESPONSE" || !Array.isArray(e.tool_calls)) continue;
    for (const tc of e.tool_calls) {
      for (const k of PATH_KEYS) {
        const val = tc?.args?.[k];
        const proj = typeof val === "string" ? extractProjectFromPath(val) : null;
        if (proj) counts.set(proj, (counts.get(proj) || 0) + 1);
      }
    }
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [name, count] of counts) {
    if (count > bestCount) { best = name; bestCount = count; }
  }
  return best;
}

export function readAnnotationTitle(convId: string): string | undefined {
  if (!UUID_RE.test(convId)) return undefined;
  const safeId = path.basename(convId);
  const annFile = path.join(os.homedir(), ".gemini", "antigravity", "annotations", `${safeId}.pbtxt`);
  if (!fs.existsSync(annFile)) { annotationCache.delete(safeId); return undefined; }
  try {
    const stat = fs.statSync(annFile);
    const cached = annotationCache.get(safeId);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.title;
    const m = fs.readFileSync(annFile, "utf8").match(/\btitle\s*:\s*"((?:\\.|[^"\\])*)"/);
    const title = m ? m[1].replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/\\\\/g, "\\").trim() || undefined : undefined;
    annotationCache.set(safeId, { mtimeMs: stat.mtimeMs, title });
    return title;
  } catch { return undefined; }
}

export function listConversations(limit = 30): ConversationSummary[] {
  const brainDir = getBrainDir();
  if (!fs.existsSync(brainDir)) return [];

  const candidates: Array<{ id: string; filePath: string; mtimeMs: number; size: number }> = [];
  for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const tf = findTranscriptPath(path.join(brainDir, d.name));
    if (!tf) continue;
    try {
      const stat = fs.statSync(tf);
      candidates.push({ id: d.name, filePath: tf, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { /* skip inaccessible */ }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const results: ConversationSummary[] = [];
  const parentMetaCache = new Map<string, ParentMeta>();

  for (const c of candidates.slice(0, limit)) {
    try {
      const annotationTitle = readAnnotationTitle(c.id);
      const cached = convSummaryCache.get(c.id);
      if (cached && cached.filePath === c.filePath && cached.mtimeMs === c.mtimeMs && cached.size === c.size) {
        const cloned: ConversationSummary = { ...cached.summary };
        if (annotationTitle) cloned.annotationTitle = annotationTitle;
        else delete cloned.annotationTitle;
        parentMetaCache.set(c.id, { ...cached.parentMeta, title: annotationTitle || cached.summary.title });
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
      const { parentId, subagentRole } = title === "Untitled conversation" ? extractSubagentInfo(c.id, entries) : {};
      const parentMeta: ParentMeta = { title: annotationTitle || title, startedAt, spawnedChildren: extractSpawnedChildren(entries) };
      parentMetaCache.set(c.id, parentMeta);

      const last = entries[entries.length - 1];
      const awaitingAgent = last
        ? last.type === "USER_INPUT" || last.type === "GENERIC" || last.type === "SYSTEM_MESSAGE" ||
          (last.type === "PLANNER_RESPONSE" && Array.isArray(last.tool_calls) && last.tool_calls.length > 0)
        : false;
      const contextWindow = inferContextWindow(model);
      const projectName = inferProjectName(entries);
      const summary: ConversationSummary = {
        id: c.id, title, model, turns, totalContext, contextWindow,
        utilizationPct: contextWindow > 0 ? (totalContext / contextWindow) * 100 : 0,
        sizeBytes: c.size, startedAt, startedAtMs,
        updatedAt: new Date(c.mtimeMs).toISOString(), updatedAtMs: c.mtimeMs, awaitingAgent,
        ...(annotationTitle ? { annotationTitle } : {}),
        ...(projectName ? { projectName } : {}),
        ...(parentId ? { parentId } : {}),
        ...(subagentRole ? { subagentRole } : {}),
      };
      convSummaryCache.set(c.id, { filePath: c.filePath, mtimeMs: c.mtimeMs, size: c.size, summary, parentMeta });
      results.push({ ...summary });
    } catch { /* skip malformed */ }
  }

  const childrenByParent = new Map<string, ConversationSummary[]>();
  for (const conv of results) {
    if (!conv.parentId) continue;
    const list = childrenByParent.get(conv.parentId) || [];
    list.push(conv);
    childrenByParent.set(conv.parentId, list);
  }
  for (const [parentId, children] of childrenByParent) {
    const pMeta = parentMetaCache.get(parentId) || loadParentMetaFromDisk(brainDir, parentId);
    if (pMeta) parentMetaCache.set(parentId, pMeta);
    const sorted = [...children].sort((a, b) => a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id));
    const used = new Set<number>();
    for (const child of sorted) {
      const info = pMeta?.spawnedChildren.get(child.id);
      if (info) {
        child.subagentIndex = info.order;
        used.add(info.order);
        if (!child.subagentRole && info.role) child.subagentRole = info.role;
      }
    }
    let fallback = 1;
    for (const child of sorted) {
      if (child.subagentIndex == null) {
        while (used.has(fallback)) fallback++;
        child.subagentIndex = fallback;
        used.add(fallback);
      }
      if (pMeta) { child.parentTitle = pMeta.title; child.parentStartedAt = pMeta.startedAt; }
    }
  }
  return results;
}
