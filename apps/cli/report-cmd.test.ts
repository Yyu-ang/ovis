import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReportInput, enqueueReport, parseReportArgs, queueFilePath, resolveReportContext, runReportCommand,
  type MachineLike, type ReportTransport,
} from "./report-cmd.ts";
import { REPORT_DETAIL_MAX_CHARS, REPORT_MAX_CHARS } from "../../packages/protocol/inbox.ts";

const MACHINES: readonly MachineLike[] = [
  {
    id: "local", name: "xyp", kind: "local", server_id: "0123456789abcdef0123456789abcdef",
    snapshot: {
      workspaces: [{ workspace_id: "w1", label: "ovis" }, { workspace_id: "w2", label: "docs" }],
      panes: [
        { pane_id: "w1:p1", workspace_id: "w1", agent: "claude", display_agent: "Claude Code", agent_session: { value: "sess-123" }, cwd: "E:\\code\\ovis" },
        { pane_id: "w2:p2", workspace_id: "w2", agent: "codex", display_agent: null, agent_session: null },
      ],
    },
  },
  { id: "pc-office", name: "office", kind: "ssh", server_id: "fedcba9876543210fedcba9876543210" },
];

describe("parseReportArgs", () => {
  it("parses body, type, action and value flags", () => {
    const parsed = parseReportArgs(["构建完成", "--type", "decision", "--action", "--workspace=w1", "--jump", "打开"]);
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") return;
    expect(parsed.options.body).toBe("构建完成");
    expect(parsed.options.type).toBe("decision");
    expect(parsed.options.action).toBe(true);
    expect(parsed.options.explicit.workspace).toBe("w1");
    expect(parsed.options.explicit.jumpLabel).toBe("打开");
    expect(parsed.options.contextOnly).toBe(false);
  });

  it("accepts --context with no message and --help anywhere", () => {
    const context = parseReportArgs(["--context"]);
    expect(context.kind === "run" && context.options.contextOnly).toBe(true);
    expect(parseReportArgs(["hello", "--help"]).kind).toBe("help");
  });

  it("refuses unknown flags, bad types, missing values and empty bodies", () => {
    expect(parseReportArgs(["hi", "--nope"]).kind).toBe("error");
    expect(parseReportArgs(["hi", "--type", "spam"]).kind).toBe("error");
    expect(parseReportArgs(["--workspace"]).kind).toBe("error");
    expect(parseReportArgs([]).kind).toBe("error");
    expect(parseReportArgs(["   ", "--type", "progress"]).kind).toBe("error");
    expect(parseReportArgs(["hi", "--detail-file", "--type", "finding"]).kind).toBe("error");
    expect(parseReportArgs(["hi", "--detail=--starts-with-dash"]).kind).toBe("run");
  });
});

describe("resolveReportContext source detection", () => {
  const now = "2026-12-21T10:00:00.000Z";

  it("resolves machine, workspace, AI, session and pane from HERDR_PANE_ID and the local snapshot", () => {
    const result = resolveReportContext({ env: { HERDR_PANE_ID: "w1:p1" }, machines: MACHINES, explicit: {}, host: "xyp", now });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context).toMatchObject({
      machine: "xyp", machine_id: "0123456789abcdef0123456789abcdef",
      workspace: "ovis", workspace_id: "w1", project: "ovis", folder: "ovis", ai: "Claude Code", ai_id: "claude", session_id: "sess-123", pane_id: "w1:p1", time: now,
      sources: { machine: "local", workspace: "env", ai: "pane", pane: "env", session: "pane" },
    });
  });

  it("falls back to the pane agent when display_agent is null", () => {
    const result = resolveReportContext({ env: { HERDR_PANE_ID: "w2:p2" }, machines: MACHINES, explicit: {}, host: "xyp", now });
    expect(result.ok && result.context).toMatchObject({ workspace: "docs", workspace_id: "w2", ai: "Codex", ai_id: "codex", pane_id: "w2:p2" });
  });

  it("labels workspace unknown without a pane or --workspace (#53)", () => {
    const result = resolveReportContext({ env: {}, machines: MACHINES, explicit: { ai: "claude" }, host: "xyp", now });
    expect(result.ok && result.context.workspace).toBe("unknown");
    expect(result.ok && result.context.sources.workspace).toBe("unknown");
  });

  it("refuses to guess the AI when neither pane nor env nor flag names it", () => {
    const result = resolveReportContext({ env: { HERDR_PANE_ID: "w1:p1" }, machines: [{ ...MACHINES[0]!, snapshot: { ...MACHINES[0]!.snapshot!, panes: [{ pane_id: "w1:p1", workspace_id: "w1" }] } }], explicit: {}, host: "xyp", now });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("ai_unknown");
  });

  it("uses explicit flags and HERDR_AGENT, and rejects an unknown pane or workspace", () => {
    const env = { HERDR_AGENT: "hermes" };
    const byEnv = resolveReportContext({ env, machines: MACHINES, explicit: { workspace: "w2" }, host: "xyp", now });
    expect(byEnv.ok && byEnv.context).toMatchObject({ workspace: "docs", workspace_id: "w2", ai: "Hermes", ai_id: "hermes", sources: { workspace: "flag", ai: "env" } });

    const badPane = resolveReportContext({ env: { HERDR_PANE_ID: "w9:p9", HERDR_AGENT: "claude" }, machines: MACHINES, explicit: {}, host: "xyp", now });
    expect(badPane.ok && badPane.context.workspace).toBe("unknown");

    const badWorkspace = resolveReportContext({ env: {}, machines: MACHINES, explicit: { workspace: "missing", ai: "claude" }, host: "xyp", now });
    expect(badWorkspace.ok === false && badWorkspace.code).toBe("workspace_unknown");

    const badMachine = resolveReportContext({ env: {}, machines: MACHINES, explicit: { machine: "nope", workspace: "w1", ai: "claude" }, host: "xyp", now });
    expect(badMachine.ok === false && badMachine.code).toBe("machine_unknown");
  });

  it("works offline with explicit flags and never invents a machine id", () => {
    const result = resolveReportContext({ env: {}, machines: null, explicit: { machine: "xyp", workspace: "ovis", ai: "claude", pane: "w1:p1" }, host: "xyp", now });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context).toMatchObject({ machine: "xyp", workspace: "ovis", ai: "Claude Code", ai_id: "claude", pane_id: "w1:p1", sources: { machine: "flag", workspace: "flag", ai: "flag", pane: "flag" } });
    expect(result.context.machine_id).toBeUndefined();
  });
});

describe("buildReportInput", () => {
  const context = {
    machine: "xyp", workspace: "ovis", workspace_id: "w1", ai: "Claude Code", ai_id: "claude", time: "2026-12-21T10:00:00.000Z",
    sources: { machine: "local", workspace: "env", ai: "pane", pane: "env", session: "none" as const },
  };

  it("marks decision/blocked/error as needing action and hashes a short dedupe key", () => {
    const decision = buildReportInput(context, { body: "请确认", type: "decision", action: false });
    expect(decision.action).toBe(true);
    expect(decision.dedupe_key?.length).toBeLessThanOrEqual(128);
    const sameAgain = buildReportInput(context, { body: "请确认", type: "decision", action: false });
    expect(sameAgain.dedupe_key).toBe(decision.dedupe_key);
    const progress = buildReportInput(context, { body: "进度", type: "progress", action: false });
    expect(progress.action).toBe(false);
    const flagged = buildReportInput(context, { body: "进度", type: "progress", action: true });
    expect(flagged.action).toBe(true);
  });
});

describe("runReportCommand delivery, queueing and exit codes", () => {
  const env = { HERDR_PANE_ID: "w1:p1" };
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), last: () => JSON.parse(out.at(-1) ?? "{}") };
  };

  it("delivers a report and prints the structured outcome", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ovis-report-"));
    const posted: unknown[] = [];
    const transport: ReportTransport = async (path, init) => {
      if (path === "/api/machines") return Response.json({ machines: MACHINES });
      if (path === "/api/inbox/reports") {
        posted.push(JSON.parse(init?.body as string));
        return Response.json({ outcome: "delivered", report: { id: "r-1" } }, { status: 201 });
      }
      return new Response("not found", { status: 404 });
    };
    const stream = io();
    const code = await runReportCommand(["构建完成，可以验收", "--type", "delivery"], {
      env, transport, stateDir, hostname: "xyp", stdout: stream.stdout, stderr: stream.stderr,
    });
    expect(code).toBe(0);
    expect(stream.last()).toMatchObject({ outcome: "delivered", delivery: "local", center_sync: "pending" });
    expect(posted[0]).toMatchObject({ machine: "xyp", workspace: "ovis", ai: "Claude Code", ai_id: "claude", type: "delivery", body: "构建完成，可以验收", pane_id: "w1:p1" });
  });

  it("reports duplicate and refused outcomes with the right exit code", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ovis-report-"));
    const duplicate = io();
    const dupCode = await runReportCommand(["短报"], {
      env, stateDir, hostname: "xyp", stdout: duplicate.stdout, stderr: duplicate.stderr,
      machines: MACHINES,
      transport: async (path) => path === "/api/inbox/reports" ? Response.json({ outcome: "duplicate", report: { id: "r-1" } }) : Response.json({}),
    });
    expect(dupCode).toBe(0);
    expect(duplicate.last().outcome).toBe("duplicate");

    const refused = io();
    const refusedCode = await runReportCommand(["短报"], {
      env, stateDir, hostname: "xyp", stdout: refused.stdout, stderr: refused.stderr,
      machines: MACHINES,
      transport: async (path) => path === "/api/inbox/reports" ? Response.json({ error: { code: "report_too_long", message: "too long", length: 120, max: 100 } }, { status: 422 }) : Response.json({}),
    });
    expect(refusedCode).toBe(1);
    expect(refused.last()).toMatchObject({ outcome: "failed", error: { code: "report_too_long" } });
  });

  it("prints the updated outcome when the host updated a requirement's existing notice", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ovis-report-"));
    const stream = io();
    const code = await runReportCommand(["问题已解决，PR #52 待审核。", "--requirement", "REQ-abcd1234", "--next", "审核 PR #52"], {
      env, stateDir, hostname: "xyp", stdout: stream.stdout, stderr: stream.stderr, machines: MACHINES,
      transport: async (path) => path === "/api/inbox/reports"
        ? Response.json({ outcome: "updated", report: { id: "r-1" } }, { status: 200 })
        : Response.json({ machines: MACHINES }),
    });
    expect(code).toBe(0);
    expect(stream.last()).toMatchObject({ outcome: "updated", delivery: "local", center_sync: "pending" });
  });

  it("refuses a report over 100 visible characters before any post", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ovis-report-"));
    let posts = 0;
    const stream = io();
    const code = await runReportCommand([`${"字".repeat(REPORT_MAX_CHARS)}`], {
      env, stateDir, hostname: "xyp", stdout: stream.stdout, stderr: stream.stderr, machines: MACHINES,
      transport: async (path) => { if (path === "/api/inbox/reports") posts++; return Response.json({}); },
    });
    expect(code).toBe(1);
    expect(posts).toBe(0);
    expect(stream.last()).toMatchObject({ outcome: "failed", error: { code: "report_too_long", max: 100 } });
  });

  it("queues while the host is down and delivers on the next call without duplicating", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ovis-report-"));
    const offline: ReportTransport = async () => { throw new Error("ECONNREFUSED"); };
    const first = io();
    const queuedCode = await runReportCommand(["离线汇报", "--ai", "claude", "--workspace", "w1"], {
      env: {}, transport: offline, stateDir, hostname: "xyp", stdout: first.stdout, stderr: first.stderr,
      machines: null,
    });
    expect(queuedCode).toBe(0);
    expect(first.last().outcome).toBe("queued");
    expect(existsSync(queueFilePath(stateDir))).toBe(true);
    const queuedId = first.last().report.id;
    expect(typeof queuedId).toBe("string");

    const posted: Record<string, unknown>[] = [];
    const online: ReportTransport = async (path, init) => {
      if (path === "/api/machines") return Response.json({ machines: MACHINES });
      posted.push(JSON.parse(init?.body as string));
      return Response.json({ outcome: "delivered", report: { id: "new" } }, { status: 201 });
    };
    const second = io();
    const deliveredCode = await runReportCommand(["新汇报", "--ai", "claude", "--workspace", "w1"], {
      env: {}, transport: online, stateDir, hostname: "xyp", stdout: second.stdout, stderr: second.stderr,
      machines: MACHINES, now: "2026-12-21T10:05:00.000Z",
    });
    expect(deliveredCode).toBe(0);
    expect(posted.map((item) => item["body"])).toEqual(["离线汇报", "新汇报"]);
    expect(posted[0]?.["id"]).toBe(queuedId);
    expect(second.last()).toMatchObject({ outcome: "delivered", queued_delivered: 1 });
    expect(existsSync(queueFilePath(stateDir))).toBe(false);
  });

  it("keeps the queue when the host is still offline and dedupes an enqueued id", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ovis-report-"));
    const input = buildReportInput({
      machine: "xyp", workspace: "ovis", workspace_id: "w1", ai: "Claude Code", ai_id: "claude", time: "2026-12-21T10:00:00.000Z",
      sources: { machine: "local", workspace: "env", ai: "pane", pane: "none", session: "none" },
    }, { body: "same", type: "progress", action: false });
    enqueueReport(stateDir, input);
    enqueueReport(stateDir, input);
    const queue = JSON.parse(readFileSync(queueFilePath(stateDir), "utf8")) as { items: unknown[] };
    expect(queue.items).toHaveLength(1);
  });

  it("prints context with --context and exits 1 when context is unknown", async () => {
    const stream = io();
    const code = await runReportCommand(["--context"], {
      env: { HERDR_PANE_ID: "w1:p1" }, machines: MACHINES, hostname: "xyp", now: "2026-12-21T10:00:00.000Z",
      transport: async () => Response.json({}), stateDir: mkdtempSync(join(tmpdir(), "ovis-report-")), stdout: stream.stdout, stderr: stream.stderr,
    });
    expect(code).toBe(0);
    expect(stream.last()).toMatchObject({ outcome: "context", context: { machine: "xyp", workspace: "ovis", ai: "Claude Code", ai_id: "claude", pane_id: "w1:p1" } });

    const bad = io();
    const badCode = await runReportCommand(["--context"], {
      env: {}, machines: MACHINES, hostname: "xyp", transport: async () => Response.json({}),
      stateDir: mkdtempSync(join(tmpdir(), "ovis-report-")), stdout: bad.stdout, stderr: bad.stderr,
    });
    expect(badCode).toBe(1);
    expect(bad.last()).toMatchObject({ outcome: "failed", error: { code: "ai_unknown" } });
  });

  it("exits 2 on bad arguments before touching the host", async () => {
    const stream = io();
    const code = await runReportCommand(["--type", "spam"], {
      env, machines: MACHINES, hostname: "xyp", transport: async () => { throw new Error("should not be called"); },
      stateDir: mkdtempSync(join(tmpdir(), "ovis-report-")), stdout: stream.stdout, stderr: stream.stderr,
    });
    expect(code).toBe(2);
    expect(stream.err[0]).toContain("unknown type");
  });
});


describe("result-first structured report fields", () => {
  it("parses --next and repeatable --link flags without counting them in the summary limit", () => {
    const parsed = parseReportArgs([
      "PR #42 已就绪，可以审阅。", "--type", "decision", "--action",
      "--next", "先检查测试结果和关键代码变更",
      "--link", "查看 PR=https://github.com/Yyu-ang/ovis/pull/42",
      "--link", "查看测试=https://github.com/Yyu-ang/ovis/actions/runs/1",
    ]);
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") return;
    expect(parsed.options.explicit.nextStep).toBe("先检查测试结果和关键代码变更");
    expect(parsed.options.explicit.links).toEqual([
      { label: "查看 PR", url: "https://github.com/Yyu-ang/ovis/pull/42" },
      { label: "查看测试", url: "https://github.com/Yyu-ang/ovis/actions/runs/1" },
    ]);
    expect(parseReportArgs(["hi", "--next", "字".repeat(81)]).kind).toBe("error");
    expect(parseReportArgs(["hi", "--link", "bad=javascript:alert(1)"]).kind).toBe("error");
    expect(parseReportArgs(["hi", "--link", "no-url"]).kind).toBe("error");
  });

  it("carries structured fields through buildReportInput and dedupes by them", () => {
    const context = {
      machine: "xyp", workspace: "ovis", workspace_id: "w1", ai: "Claude Code", ai_id: "claude", time: "2026-12-21T10:00:00.000Z",
      sources: { machine: "local", workspace: "env", ai: "pane", pane: "env", session: "none" as const },
    };
    const simple = buildReportInput(context, { body: "提交 Issue 任务已完成：#18。", type: "delivery", action: false });
    expect(simple.next_step).toBeUndefined();
    expect(simple.links).toBeUndefined();
    const withFields = buildReportInput(context, {
      body: "PR #42 已就绪，可以审阅。", type: "decision", action: false,
      nextStep: "先检查测试结果和关键代码变更",
      links: [{ label: "查看 PR", url: "https://github.com/Yyu-ang/ovis/pull/42" }],
    });
    expect(withFields.action).toBe(true);
    expect(withFields.next_step).toBe("先检查测试结果和关键代码变更");
    expect(withFields.links).toHaveLength(1);
    const changed = buildReportInput(context, {
      body: "PR #42 已就绪，可以审阅。", type: "decision", action: false,
      nextStep: "直接合并",
      links: [{ label: "查看 PR", url: "https://github.com/Yyu-ang/ovis/pull/42" }],
    });
    expect(changed.dedupe_key).not.toBe(withFields.dedupe_key);
  });
});

describe("report detail and long body", () => {
  const env = { HERDR_PANE_ID: "w1:p1" };
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), last: () => JSON.parse(out.at(-1) ?? "{}") };
  };
  const transportFor = (posted: unknown[]): ReportTransport => async (path, init) => {
    if (path === "/api/machines") return Response.json({ machines: MACHINES });
    if (path === "/api/inbox/reports") { posted.push(JSON.parse(init?.body as string)); return Response.json({ outcome: "delivered", report: { id: "r-1" } }, { status: 201 }); }
    return new Response("not found", { status: 404 });
  };
  it("keeps summary under 100 chars while accepting long detail and hashing it", async () => {
    const context = { machine: "xyp", workspace: "ovis", workspace_id: "w1", ai: "Claude Code", ai_id: "claude", time: "2026-12-21T10:00:00.000Z", sources: { machine: "local" as const, workspace: "env" as const, ai: "pane" as const, pane: "env" as const, session: "none" as const } };
    const one = buildReportInput(context, { body: "same", type: "progress", action: false, detail: "one" });
    const two = buildReportInput(context, { body: "same", type: "progress", action: false, detail: "two" });
    expect(one.detail).toBe("one");
    expect(one.dedupe_key).not.toBe(two.dedupe_key);
    const posted: Record<string, unknown>[] = [];
    const stream = io();
    const code = await runReportCommand(["短报", "--detail", "长".repeat(500)], { env, transport: transportFor(posted), stateDir: mkdtempSync(join(tmpdir(), "ovis-report-")), hostname: "xyp", stdout: stream.stdout, stderr: stream.stderr, machines: MACHINES });
    expect(code).toBe(0);
    expect(posted[0]).toMatchObject({ body: "短报", detail: "长".repeat(500) });
  });
  it("reads detail from --detail-file and --body-file and refuses conflicting flags", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-report-"));
    const file = join(dir, "detail.md");
    writeFileSync(file, "完整长报告\n第二行", "utf8");
    const posted: Record<string, unknown>[] = [];
    const first = io();
    expect(await runReportCommand(["短报", "--detail-file", file], { env, transport: transportFor(posted), stateDir: dir, hostname: "xyp", stdout: first.stdout, stderr: first.stderr, machines: MACHINES })).toBe(0);
    const second = io();
    expect(await runReportCommand(["短报", "--body-file", file], { env, transport: transportFor(posted), stateDir: dir, hostname: "xyp", stdout: second.stdout, stderr: second.stderr, machines: MACHINES })).toBe(0);
    expect(posted.map((item) => item["detail"])).toEqual(["完整长报告\n第二行", "完整长报告\n第二行"]);
    const bad = io();
    const badCode = await runReportCommand(["短报", "--detail", "x", "--detail-file", file], { env, transport: async () => { throw new Error("should not be called"); }, stateDir: dir, hostname: "xyp", stdout: bad.stdout, stderr: bad.stderr, machines: MACHINES });
    expect(badCode).toBe(2);
  });
  it("fails cleanly on empty, unreadable or over-long detail before posting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-report-"));
    const empty = join(dir, "empty.md");
    writeFileSync(empty, "  \n", "utf8");
    const tooLong = join(dir, "long.md");
    writeFileSync(tooLong, "x".repeat(REPORT_DETAIL_MAX_CHARS + 1), "utf8");
    let posts = 0;
    const transport: ReportTransport = async (path) => {
      if (path === "/api/inbox/reports") { posts++; return Response.json({ outcome: "delivered", report: { id: "r" } }, { status: 201 }); }
      return Response.json({ machines: MACHINES });
    };
    const cases = [["--detail-file", empty, "detail_empty"], ["--detail-file", join(dir, "missing.md"), "detail_file_unreadable"], ["--detail-file", tooLong, "report_detail_too_long"], ["--detail", "x".repeat(REPORT_DETAIL_MAX_CHARS + 1), "report_detail_too_long"]] as const;
    for (const [flag, value, code] of cases) {
      const stream = io();
      const exit = await runReportCommand(["短报", flag, value], { env, transport, stateDir: dir, hostname: "xyp", stdout: stream.stdout, stderr: stream.stderr, machines: MACHINES });
      expect(exit).toBe(1);
      expect(stream.last()).toMatchObject({ outcome: "failed", error: { code } });
    }
    expect(posts).toBe(0);
  });
});
