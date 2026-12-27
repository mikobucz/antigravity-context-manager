import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHARS_PER_TOKEN_ESTIMATE, type RawToolCall, type RawTranscriptEntry } from "./types.js";

export function getBrainDir(): string {
  return process.env.ANTIGRAVITY_BRAIN_DIR || path.join(os.homedir(), ".gemini", "antigravity", "brain");
}

export function inferContextWindow(model: string): number {
  const m = (model || "").toLowerCase();
  if (m.includes("gemini") || m.includes("gpt-4.1") || m.includes("gpt-5")) return 1_000_000;
  if (m.includes("gpt-4o")) return 128_000;
  return 200_000;
}

export const estimateTokens = (text?: string): number =>
  text ? Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE) : 0;

export function unwrapJsonString(value: unknown): string {
  if (typeof value !== "string") {
    if (value == null) return "";
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  const t = value.trim();
  if ((t[0] === '"' && t.endsWith('"')) || (t[0] === "{" && t.endsWith("}")) || (t[0] === "[" && t.endsWith("]"))) {
    try {
      const p = JSON.parse(t);
      return typeof p === "string" ? p : JSON.stringify(p);
    } catch { return value; }
  }
  return value;
}

export function extractUserRequestText(raw: string): string {
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1] : raw).replace(/\s+/g, " ").trim();
}

export const truncate = (text: string, maxLen: number): string =>
  text.length <= maxLen ? text : text.slice(0, maxLen - 1).trimEnd() + "…";

export function findTranscriptPath(convDir: string): string | null {
  const logsDir = path.join(convDir, ".system_generated", "logs");
  for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const p = path.join(logsDir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function parseJsonlFile(filePath: string): RawTranscriptEntry[] {
  const entries: RawTranscriptEntry[] = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { entries.push(JSON.parse(t) as RawTranscriptEntry); } catch { /* partial trailing line */ }
  }
  return entries;
}

export function describeToolCall(tc: RawToolCall | undefined): {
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
    const startLine = args.StartLine ?? args.startLine;
    const endLine = args.EndLine ?? args.endLine;
    const readRange = startLine != null || endLine != null ? `${startLine ?? ""}-${endLine ?? ""}` : undefined;
    return { toolName, label: path.basename(filePath) || filePath, detail: filePath, filePath, readRange };
  }
  if (args.toolSummary) {
    const cmd = args.CommandLine ? unwrapJsonString(args.CommandLine) : undefined;
    return {
      toolName,
      label: truncate(unwrapJsonString(args.toolSummary), 56),
      detail: cmd ? truncate(cmd.replace(/\s+/g, " "), 120) : undefined,
    };
  }
  if (args.CommandLine) {
    const cmd = unwrapJsonString(args.CommandLine).replace(/\s+/g, " ");
    return { toolName, label: truncate(cmd, 56), detail: truncate(cmd, 120) };
  }
  if (args.query || args.focus) {
    return { toolName, label: truncate(unwrapJsonString(args.query ?? args.focus), 56) };
  }
  const keys = Object.keys(args);
  if (keys.length > 0) {
    const first = unwrapJsonString(args[keys[0]]).replace(/\s+/g, " ");
    return { toolName, label: `${toolName}: ${truncate(first, 44)}` };
  }
  return { toolName, label: toolName };
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}
