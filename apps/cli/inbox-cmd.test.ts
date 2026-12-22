import { describe, expect, it } from "bun:test";
import { runInboxCommand } from "./inbox-cmd.ts";

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), last: () => JSON.parse(out.at(-1) ?? "{}") };
};

describe("ovis inbox CLI", () => {
  it("passes list filters, pagination and mark flags through to host routes", async () => {
    const calls: { path: string; init?: RequestInit | undefined }[] = [];
    const transport = async (path: string, init?: RequestInit) => { calls.push({ path, init }); return Response.json({ ok: true }); };
    const out = io();
    const code = await runInboxCommand(["list", "--view", "unread", "--type", "decision", "--machine", "PC", "--workspace", "ovis", "--ai", "claude", "--q", "jump", "--requirement", "REQ-1", "--archived", "--order", "oldest", "--limit", "10", "--offset", "5"], { transport, env: { OVIS_TOKEN: "tok" }, stdout: out.stdout, stderr: out.stderr });
    expect(code).toBe(0);
    expect(calls[0]?.path).toBe("/api/inbox/reports?view=unread&type=decision&machine=PC&workspace=ovis&ai=claude&q=jump&requirement_id=REQ-1&order=oldest&limit=10&offset=5&archived=1");
    expect(new Headers(calls[0]!.init?.headers).get("authorization")).toBe("Bearer tok");
    const mark = io();
    expect(await runInboxCommand(["mark", "report-1", "--unread", "--unhandled", "--unarchived"], { transport, env: {}, stdout: mark.stdout, stderr: mark.stderr })).toBe(0);
    expect(calls[1]?.path).toBe("/api/inbox/mark");
    expect(JSON.parse(calls[1]!.init?.body as string)).toEqual({ id: "report-1", read: false, handled: false, archived: false });
  });
  it("reads one report with detail through include_detail", async () => {
    const calls: string[] = [];
    const transport = async (path: string) => { calls.push(path); return Response.json({ reports: [{ id: "report-1", detail: "long" }] }); };
    const out = io();
    expect(await runInboxCommand(["read", "report-1"], { transport, env: {}, stdout: out.stdout, stderr: out.stderr })).toBe(0);
    expect(calls[0]).toBe("/api/inbox/reports?archived=1&id=report-1&include_detail=1");
    expect(out.last()).toMatchObject({ id: "report-1", detail: "long" });
  });
  it("reports failures and bad arguments with exit codes", async () => {
    const fail = io();
    expect(await runInboxCommand(["summary"], { transport: async () => Response.json({ error: { code: "down" } }, { status: 500 }), env: {}, stdout: fail.stdout, stderr: fail.stderr })).toBe(1);
    const bad = io();
    expect(await runInboxCommand(["read"], { transport: async () => new Response("{}"), env: {}, stdout: bad.stdout, stderr: bad.stderr })).toBe(2);
    expect(bad.err[0]).toContain("Usage: ovis inbox");
  });
});
