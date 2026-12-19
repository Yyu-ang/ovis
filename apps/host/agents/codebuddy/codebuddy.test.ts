import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";

import { codebuddyFileIdentity, parseCodebuddyTranscript } from "./codebuddy.ts";
import { codebuddyProjectFolder, codebuddySessionForPane, defaultCodebuddyHome } from "./codebuddy-store.ts";

const SESSION = "01a28d3b-837b-70ef-8f88-bfc52be844d6";
const CWD = "c:\\DDL\\note\\DDL\\a project";
const at = (ms: number) => 1791542220000 + ms;

/** Records shaped as CodeBuddy 2.191.3 writes them, one per line. */
const rows = [
  { id: "u1", timestamp: at(0), type: "message", role: "user", content: [{ type: "input_text", text: "把仓库放到程序里" }], sessionId: SESSION, cwd: CWD },
  { id: "r1", parentId: "u1", timestamp: at(1), type: "reasoning", content: [], rawContent: [{ type: "reasoning_text", text: "先看目录结构" }], sessionId: SESSION, cwd: CWD },
  { id: "a1", parentId: "r1", timestamp: at(2), type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "我先看目录。" }], sessionId: SESSION, cwd: CWD },
  { id: "c1", parentId: "a1", timestamp: at(3), type: "function_call", callId: "call-1", name: "Bash", arguments: JSON.stringify({ command: "ls" }), sessionId: SESSION, cwd: CWD },
  { id: "t1", parentId: "c1", timestamp: at(4), type: "function_call_result", name: "Bash", callId: "call-1", status: "completed", output: { type: "text", text: "README.md" }, sessionId: SESSION, cwd: CWD },
  { id: "x1", timestamp: at(5), type: "ai-title", aiTitle: "把仓库放到程序里", sessionId: SESSION, cwd: CWD },
];
const text = rows.map((row) => JSON.stringify(row)).join("\n");

describe("CodeBuddy's transcript", () => {
  it("reads a prompt, a thought, a reply and a tool call with its result", () => {
    const turns = parseCodebuddyTranscript(text);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.role).toBe("user");
    expect(turns[0]!.ts).toBe(new Date(at(0)).toISOString());
    expect(turns[0]!.parts).toEqual([{ kind: "text", text: "把仓库放到程序里" }]);
    expect(turns[1]!.role).toBe("assistant");
    expect(turns[1]!.parts.map((part) => part.kind)).toEqual(["thinking", "text", "tool"]);
    const tool = turns[1]!.parts[2] as { name: string; input: string; output: string };
    expect(tool.name).toBe("Bash");
    expect(tool.input).toContain("ls");
    expect(tool.output).toBe("README.md");
  });

  it("keeps the words of a thought in rawContent, where CodeBuddy puts them", () => {
    const thought = parseCodebuddyTranscript(text).flatMap((turn) => turn.parts).find((part) => part.kind === "thinking");
    expect(thought).toEqual({ kind: "thinking", text: "先看目录结构" });
  });

  it("keeps no record that carries no conversation, and fails on a line it cannot read", () => {
    expect(parseCodebuddyTranscript(JSON.stringify(rows[5]))).toEqual([]);
    expect(() => parseCodebuddyTranscript("not json\n{}")).toThrow();
    expect(() => parseCodebuddyTranscript(`${JSON.stringify(rows[0])}\nnot json\n${JSON.stringify(rows[2])}`)).toThrow();
    // the file's last line may be one CodeBuddy is still writing
    expect(parseCodebuddyTranscript(`${JSON.stringify(rows[0])}\n{"type":"mess`)).toHaveLength(1);
  });

  it("names the session and the directory from the first record", () => {
    expect(codebuddyFileIdentity(JSON.stringify(rows[0]))).toEqual({ session: SESSION, cwd: CWD });
    expect(codebuddyFileIdentity("garbage")).toEqual({ session: null, cwd: null });
  });
});

describe("finding a CodeBuddy session", () => {
  const root = mkdtempSync(join(tmpdir(), "codebuddy-store-"));
  const home = join(root, ".codebuddy");
  const folder = join(home, "projects", codebuddyProjectFolder(CWD));
  const write = (name: string, first: Record<string, unknown>) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), `${JSON.stringify({ ...rows[0]!, ...first })}\n`, "utf8");
  };

  it("turns a working directory into the folder CodeBuddy names", () => {
    expect(codebuddyProjectFolder("c:\\DDL\\note")).toBe("c-DDL-note");
    expect(codebuddyProjectFolder("F:\\hermes_output")).toBe("f-hermes_output");
    expect(codebuddyProjectFolder("c:\\DDL\\note\\DDL\\a project")).toBe("c-DDL-note-DDL-a project");
  });

  afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

  it("takes the one session file the pane's folder holds", () => {
    write(`${SESSION}.jsonl`, {});
    expect(codebuddySessionForPane(home, CWD)).toEqual({ path: join(folder, `${SESSION}.jsonl`), session: SESSION });
  });

  it("answers nothing when a second session file makes the choice a guess", () => {
    write(`${SESSION}.jsonl`, {});
    write("01a28d3b-0000-0000-0000-000000000000.jsonl", { sessionId: "01a28d3b-0000-0000-0000-000000000000" });
    expect(codebuddySessionForPane(home, CWD, null, Date.now())).toBeNull();
  });

  it("takes the path a pane reported only when the record agrees on the session and the folder", () => {
    write(`${SESSION}.jsonl`, {});
    const path = join(folder, `${SESSION}.jsonl`);
    expect(codebuddySessionForPane(home, CWD, path)).toEqual({ path, session: SESSION });
    expect(codebuddySessionForPane(home, CWD, join(folder, "01a28d3b-dead.jsonl"))).toBeNull();
    expect(codebuddySessionForPane(home, "c:\\somewhere\\else", path)).toBeNull();
  });

  it("ignores a file whose own session id disagrees with its name", () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "01a28d3b-1111.jsonl"), `${JSON.stringify(rows[0])}\n`, "utf8");
    expect(codebuddySessionForPane(home, CWD)).toBeNull();
  });

  it("reads the home the environment names, and ~/.codebuddy otherwise", () => {
    expect(defaultCodebuddyHome({ CODEBUDDY_HOME: "D:\\cb" } as NodeJS.ProcessEnv, "win32")).toBe("D:\\cb");
    expect(defaultCodebuddyHome({ USERPROFILE: "C:\\Users\\someone" } as NodeJS.ProcessEnv, "win32")).toBe(join("C:\\Users\\someone", ".codebuddy"));
  });
});
