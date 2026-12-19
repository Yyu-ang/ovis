/**
 * CodeBuddy (Tencent's `@tencent-ai/codebuddy-code`) writes one JSONL file per session at
 * `<home>/projects/<cwd turned into a folder name>/<sessionId>.jsonl`. A line is one record, each
 * carrying `sessionId`, `cwd`, a millisecond `timestamp` and an `id`/`parentId` chain:
 * - `{ type: "message", role: "user", content: [{ type: "input_text", text }] }`;
 * - `{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }`;
 * - `{ type: "reasoning", content: [], rawContent: [{ type: "reasoning_text", text }] }`, the words
 *   in `rawContent` while `content` stays empty;
 * - `{ type: "function_call", callId, name, arguments }`, `arguments` a JSON string;
 * - `{ type: "function_call_result", callId, name, status, output: { type: "text", text } }`;
 * - `ai-title`, `summary`, `session-meta`, `turn-metrics`, `file-history-snapshot`, which name a
 *   session or count tokens and carry no conversation.
 */
import type { ConversationPart, ConversationTurn } from "../../../../packages/protocol/protocol.ts";
import { toolSummary } from "../common/transcript-records.ts";
import { trimOutput } from "../common/tool-output.ts";

type Row = Record<string, unknown>;
type Tool = Extract<ConversationPart, { kind: "tool" }>;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

export class CodebuddyUnavailable extends Error {
  constructor() {
    super("CodeBuddy's transcript is in a shape the reader does not know");
    this.name = "CodebuddyUnavailable";
  }
}

/** The text of one content array, keeping only the blocks of the kind this record carries. */
function blocks(value: unknown, kinds: readonly string[]): string {
  if (!Array.isArray(value)) return typeof value === "string" ? value : "";
  return value.flatMap((block) => {
    if (!isRow(block) || typeof block.text !== "string") return [];
    if (kinds.length > 0 && !kinds.includes(String(block.type))) return [];
    return [block.text];
  }).join("\n");
}

const words = (value: string): boolean => value.trim() !== "";

export function codebuddyPrompt(entry: Row): string | null {
  if (entry.type !== "message" || entry.role !== "user") return null;
  const text = blocks(entry.content, ["input_text", "text"]);
  return words(text) ? text : null;
}

function iso(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function parseCodebuddyTranscript(text: string): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  const tools = new Map<string, Tool>();
  const answer = (ts: string | null, part: ConversationPart): void => {
    const last = turns.at(-1);
    if (last?.role === "assistant") {
      last.parts.push(part);
      if (ts !== null) last.end_ts = ts;
    } else {
      turns.push({ role: "assistant", ts, ...(ts === null ? {} : { end_ts: ts }), parts: [part] });
    }
  };
  const lines = text.split("\n");
  for (const [at, line] of lines.entries()) {
    if (line === "") continue;
    let entry: unknown;
    // the last line can be one CodeBuddy is still writing
    try { entry = JSON.parse(line); } catch { if (at < lines.length - 1) throw new CodebuddyUnavailable(); continue; }
    if (!isRow(entry)) throw new CodebuddyUnavailable();
    const ts = iso(entry.timestamp);
    const prompt = codebuddyPrompt(entry);
    if (prompt !== null) {
      turns.push({ role: "user", ts, parts: [{ kind: "text", text: prompt }] });
      continue;
    }
    if (entry.type === "message" && entry.role === "assistant") {
      const reply = blocks(entry.content, ["output_text", "text"]);
      if (words(reply)) answer(ts, { kind: "text", text: reply });
      continue;
    }
    if (entry.type === "reasoning") {
      const thought = blocks(entry.rawContent, ["reasoning_text", "text"]) || blocks(entry.content, ["reasoning_text", "text"]);
      if (words(thought)) answer(ts, { kind: "thinking", text: thought });
      continue;
    }
    if (entry.type === "function_call") {
      const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : "tool";
      const input = typeof entry.arguments === "string" ? entry.arguments : "";
      let args: Row = {};
      try { const parsed: unknown = JSON.parse(input); if (isRow(parsed)) args = parsed; } catch { /* a call whose arguments were cut */ }
      const part: Tool = { kind: "tool", name, summary: toolSummary(name, args), input, output: "" };
      if (typeof entry.callId === "string" && entry.callId !== "") tools.set(entry.callId, part);
      answer(ts, part);
      continue;
    }
    if (entry.type === "function_call_result") {
      const part = typeof entry.callId === "string" ? tools.get(entry.callId) : undefined;
      if (part === undefined) continue;
      const output = isRow(entry.output) ? blocks(entry.output.text, []) : "";
      trimOutput(part, output, "");
      delete part.output_ref;
      delete part.output_size;
      if (entry.status !== "completed") part.error = true;
    }
  }
  return turns;
}

/** The session id CodeBuddy wrote in the file's first record, and the directory it ran in. */
export function codebuddyFileIdentity(firstLine: string): { session: string | null; cwd: string | null } {
  try {
    const row: unknown = JSON.parse(firstLine);
    if (!isRow(row)) return { session: null, cwd: null };
    return {
      session: typeof row.sessionId === "string" && row.sessionId !== "" ? row.sessionId : null,
      cwd: typeof row.cwd === "string" && row.cwd !== "" ? row.cwd : null,
    };
  } catch { return { session: null, cwd: null }; }
}
