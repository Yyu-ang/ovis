import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTaskCommand } from "./task-cmd.ts";

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), last: () => JSON.parse(out.at(-1) ?? "{}") };
};

const transportFor = (calls: { path: string; init?: RequestInit | undefined }[]) => async (path: string, init?: RequestInit) => {
  calls.push({ path, init });
  if (path === "/api/inbox/reports?archived=1&requirement_id=REQ-1&include_detail=1") return Response.json({ reports: [{ id: "rep-1" }], unread: 0, pending: 0, total: 1 });
  if (path === "/api/inbox/reports" && init?.method === "POST") return Response.json({ outcome: "delivered", report: { id: "rep-1" } }, { status: 201 });
  if (path.startsWith("/api/team/tasks/")) return Response.json({ id: "REQ-1" });
  return Response.json({ teams: [], tasks: [], queue: [], total: 0 });
};

describe("ovis task CLI", () => {
  it("lists with filters and reads a card with linked reports", async () => {
    const calls: { path: string; init?: RequestInit | undefined }[] = [];
    const out = io();
    expect(await runTaskCommand(["list", "--team", "main", "--state", "refining", "--executor", "exec1", "--machine", "PC", "--workspace", "ovis", "--q", "jump", "--archived", "--limit", "5", "--offset", "2"], { transport: transportFor(calls), env: {}, stdout: out.stdout, stderr: out.stderr })).toBe(0);
    expect(calls[0]?.path).toBe("/api/team/state?team_id=main&state=refining&executor_id=exec1&machine=PC&workspace=ovis&q=jump&limit=5&offset=2&archived=1");
    const readOut = io();
    expect(await runTaskCommand(["read", "REQ-1"], { transport: transportFor(calls), env: {}, stdout: readOut.stdout, stderr: readOut.stderr })).toBe(0);
    expect(calls[1]?.path).toBe("/api/team/tasks/REQ-1");
    expect(calls[2]?.path).toBe("/api/inbox/reports?archived=1&requirement_id=REQ-1&include_detail=1");
    expect(readOut.last()).toMatchObject({ task: { id: "REQ-1" }, linked_reports: [{ id: "rep-1" }] });
  });
  it("posts a short summary with long detail and marks actionable types", async () => {
    const calls: { path: string; init?: RequestInit | undefined }[] = [];
    const out = io();
    expect(await runTaskCommand(["report", "REQ-1", "短报", "--type", "decision", "--detail", "long detail", "--machine", "P", "--workspace", "w", "--ai", "a"], { transport: transportFor(calls), env: {}, stdout: out.stdout, stderr: out.stderr })).toBe(0);
    expect(calls[0]?.path).toBe("/api/inbox/reports");
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ machine: "P", workspace: "w", ai: "a", type: "decision", body: "短报", action: true, requirement_id: "REQ-1", detail: "long detail" });
    expect(out.last()).toMatchObject({ outcome: "delivered" });
    const dir = mkdtempSync(join(tmpdir(), "ovis-task-"));
    const file = join(dir, "detail.md");
    writeFileSync(file, "完整长报告", "utf8");
    const fileOut = io();
    expect(await runTaskCommand(["report", "REQ-1", "短报", "--detail-file", file], { transport: transportFor(calls), env: {}, stdout: fileOut.stdout, stderr: fileOut.stderr })).toBe(0);
    expect(JSON.parse(calls[1]!.init?.body as string)).toMatchObject({ body: "短报", requirement_id: "REQ-1", detail: "完整长报告", action: false });
  });
  it("reports detail file errors and bad arguments before posting", async () => {
    const calls: { path: string; init?: RequestInit | undefined }[] = [];
    const out = io();
    expect(await runTaskCommand(["report", "REQ-1", "短报", "--detail", "x".repeat(20001)], { transport: transportFor(calls), env: {}, stdout: out.stdout, stderr: out.stderr })).toBe(1);
    expect(out.last()).toMatchObject({ error: { code: "report_detail_too_long" } });
    expect(calls.length).toBe(0);
    const missing = io();
    expect(await runTaskCommand(["report", "REQ-1", "短报", "--detail-file", join(mkdtempSync(join(tmpdir(), "ovis-task-")), "missing.md")], { transport: transportFor(calls), env: {}, stdout: missing.stdout, stderr: missing.stderr })).toBe(1);
    expect(missing.last()).toMatchObject({ error: { code: "detail_file_unreadable" } });
    const emptyFile = join(mkdtempSync(join(tmpdir(), "ovis-task-")), "empty.md");
    writeFileSync(emptyFile, " \n", "utf8");
    const empty = io();
    expect(await runTaskCommand(["report", "REQ-1", "短报", "--detail-file", emptyFile], { transport: transportFor(calls), env: {}, stdout: empty.stdout, stderr: empty.stderr })).toBe(1);
    expect(empty.last()).toMatchObject({ error: { code: "detail_empty" } });
    const bad = io();
    expect(await runTaskCommand(["report", "REQ-1", "短报", "--detail", "x", "--detail-file", "y"], { transport: transportFor(calls), env: {}, stdout: bad.stdout, stderr: bad.stderr })).toBe(2);
    expect(bad.err[0]).toContain("use only one of --detail, --detail-file or --body-file");
    const type = io();
    expect(await runTaskCommand(["report", "REQ-1", "短报", "--type", "spam"], { transport: transportFor(calls), env: {}, stdout: type.stdout, stderr: type.stderr })).toBe(2);
    const swallow = io();
    expect(await runTaskCommand(["report", "REQ-1", "短报", "--detail", "--action"], { transport: transportFor(calls), env: {}, stdout: swallow.stdout, stderr: swallow.stderr })).toBe(2);
    expect(calls.length).toBe(0);
  });
});
