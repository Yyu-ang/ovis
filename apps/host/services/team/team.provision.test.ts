import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamStore, type TeamSessionProvisionSpec } from "./team.ts";

const team = {
  id: "main", name: "Main",
  coordinator: { id: "coord", name: "Coord", agent_id: "claude", machine: "PC", capabilities: [], workspaces: [], session_policy: "reuse_idle", enabled: true },
  executors: [{ id: "exec1", name: "Pi One", agent_id: "pi", machine: "PC", capabilities: ["code"], workspaces: ["ovis"], workspace: "ovis", workspace_id: "w1", session_policy: "create", enabled: true }],
};
const plan = {
  title: "Fix jump", summary: "SPA jump", refined_requirement: "Jump without reload",
  prompt: "Do the jump fix", constraints: [], acceptance: ["no reload"],
  executor_id: "exec1", machine: "PC", workspace: "ovis", workspace_id: "w1",
};

describe("TeamStore session provisioning", () => {
  it("creates a ready session, records progress, and delivers the confirmed task automatically", async () => {
    const sent: string[] = [];
    const created: unknown[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w9:p1" ? "idle" : null,
      idlePane: () => null,
      createSession: async (...args) => { created.push(args); return { pane_id: "w9:p1", session_id: "w9:p1" }; },
      paneMatches: (pane, target) => pane === "w9:p1" ? target.agent_id === "pi" && target.workspace_id === "w1" && target.machine === "PC" : false,
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam(team);
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    teamStore.confirm(task.value.id, {});
    const result = await teamStore.dispatch(task.value.id);
    expect(result.ok && result.value.state).toBe("dispatched");
    expect(created.length).toBe(1);
    const record = result.ok ? result.value.dispatch_records?.[0] : undefined;
    expect(record?.pane_id).toBe("w9:p1");
    expect(record?.session?.session_id).toBe("w9:p1");
    expect(record?.session?.action).toBe("created");
    expect(record?.progress?.map((step) => step.stage)).toEqual(["prepare", "create", "ready", "deliver", "started"]);
    expect(sent.length).toBe(1);
  });

  it("reuses only a matching idle session and never sends to a busy or mismatched session", async () => {
    const sent: string[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w1:p2" ? "idle" : "working",
      idlePane: () => "w1:p2",
      paneMatches: (pane) => pane === "w1:p2",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam({ ...team, executors: [{ ...team.executors[0]!, session_policy: "reuse_idle" }] });
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    teamStore.confirm(task.value.id, {});
    const result = await teamStore.dispatch(task.value.id);
    expect(result.ok && result.value.state).toBe("dispatched");
    expect(result.ok && result.value.dispatch_records?.[0]?.session?.action).toBe("reused");
    expect(sent.filter((item) => item.includes("Do the jump fix")).length).toBe(1);
  });

  it("keeps the created session on failure and recovers on explicit retry without duplicating execution", async () => {
    const sent: string[] = [];
    let attempts = 0;
    let pane: string | null = null;
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (id) => pane === id ? "idle" : null,
      idlePane: () => null,
      createSession: async () => { pane = "w9:p1"; return { pane_id: "w9:p1", session_id: "w9:p1" }; },
      paneMatches: (id) => pane === id,
      send: async (_pane, prompt) => { attempts += 1; if (attempts === 1) return { ok: false, reason: "network blip", retryable: true }; sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam(team);
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    teamStore.confirm(task.value.id, {});
    const first = await teamStore.dispatch(task.value.id);
    expect(first.ok && first.value.state).toBe("dispatch_failed");
    expect(first.ok && first.value.dispatch_records?.[0]?.pane_id).toBe("w9:p1");
    expect(first.ok && first.value.dispatch_records?.[0]?.failure?.code).toBe("delivery_failed");
    const retried = await teamStore.retryDispatch(task.value.id, {});
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(retried.ok && retried.value.dispatch_records?.[0]?.pane_id).toBe("w9:p1");
    expect(sent.length).toBe(1);
    expect(attempts).toBe(2);
  });

  it("waits for newly created agent readiness through the provisioning contract", async () => {
    const sent: string[] = [];
    let ready = false;
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => ready ? "idle" : "unknown",
      idlePane: () => null,
      createSession: async () => ({ pane_id: "w9:p1", session_id: "w9:p1" }),
      paneMatches: () => true,
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam(team);
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    teamStore.confirm(task.value.id, {});
    setTimeout(() => { ready = true; }, 40);
    const result = await teamStore.dispatch(task.value.id);
    expect(result.ok && result.value.state).toBe("dispatched");
    expect(sent.length).toBe(1);
  });

  it("repeated confirm does not duplicate an in-flight or completed dispatch", async () => {
    let resolveSend!: (value: { ok: true }) => void;
    const gate = new Promise<{ ok: true }>((resolve) => { resolveSend = resolve; });
    let sends = 0;
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => "idle",
      idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { if (prompt.includes("Do the jump fix")) sends += 1; return gate; },
    });
    teamStore.saveTeam({ ...team, executors: [{ ...team.executors[0]!, session_policy: "reuse_idle" }] });
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    expect(teamStore.confirm(task.value.id, {}).ok).toBe(true);
    const first = teamStore.dispatch(task.value.id);
    const second = teamStore.confirm(task.value.id, {});
    expect(second.ok).toBe(false);
    const same = teamStore.dispatch(task.value.id);
    resolveSend({ ok: true });
    const [a, b] = await Promise.all([first, same]);
    expect(a.ok && a.value.state).toBe("dispatched");
    expect(b.ok && b.value.state).toBe("dispatched");
    expect(sends).toBe(1);
    expect(teamStore.confirm(task.value.id, {}).ok).toBe(true);
  });

  it("serializes remote session creation and rejects concurrent or duplicate-key senders", async () => {
    const sends: string[] = [];
    const specs: TeamSessionProvisionSpec[] = [];
    let createCalls = 0;
    let releaseCreate!: (value: { pane_id: string; session_id: string }) => void;
    const store = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w9:p1" ? "idle" : null,
      idlePane: () => null,
      createSession: async (...args) => {
        createCalls += 1;
        if (args[4] !== undefined) specs.push(args[4]);
        return new Promise((resolve) => { releaseCreate = resolve; });
      },
      paneMatches: (pane, target) => pane === "w9:p1" && target.agent_id === "pi" && target.workspace_id === "w1",
      send: async (_pane, text) => { sends.push(text); return { ok: true }; },
    });
    store.saveTeam(team);
    const first = store.remoteSend({
      machine: "PC", workspace_id: "w1", workspace: "ovis", agent_id: "pi",
      text: "first", idempotency_key: "remote-create-1",
    });
    for (let i = 0; i < 50 && createCalls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(createCalls).toBe(1);
    const second = await store.remoteSend({
      machine: "PC", workspace_id: "w1", workspace: "ovis", agent_id: "pi",
      text: "second", idempotency_key: "remote-create-2",
    });
    const duplicateKey = await store.remoteSend({
      machine: "PC", workspace_id: "w1", workspace: "ovis", agent_id: "pi",
      text: "again", idempotency_key: "remote-create-1",
    });
    expect(second.ok).toBe(false);
    expect(second.code).toBe("session_busy");
    expect(second.retryable).toBe(true);
    expect(duplicateKey.ok).toBe(false);
    expect(duplicateKey.code).toBe("delivery_unknown");
    releaseCreate({ pane_id: "w9:p1", session_id: "w9:p1" });
    const firstResult = await first;
    expect(firstResult.ok).toBe(true);
    expect(firstResult.session?.action).toBe("created");
    expect(createCalls).toBe(1);
    expect(specs.length).toBe(1);
    expect(specs[0]?.workspace_id).toBe("w1");
    expect(sends).toEqual(["first"]);
  });

  it("retains the created session and receipt on validation failure and retries without recreating or duplicating", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
    const sends: string[] = [];
    let createCalls = 0;
    let matches = false;
    const store = new TeamStore(dir, {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w9:p1" ? "idle" : null,
      idlePane: () => null,
      paneMatches: (pane, target) => matches && pane === "w9:p1" && target.agent_id === "pi" && target.workspace_id === "w1",
      createSession: async () => { createCalls += 1; return { pane_id: "w9:p1", session_id: "w9:p1" }; },
      send: async (_pane, prompt) => { sends.push(prompt); return { ok: true }; },
    }, { readyTimeoutMs: 30, dispatchTimeoutMs: 2000 });
    // No coordinator: needs_action stays on the card so the receipt-retention retry path can be checked here.
    store.saveTeam({ ...team, coordinator: null });
    const task = store.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    store.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    store.confirm(task.value.id, {});
    const first = await store.dispatch(task.value.id);
    expect(first.ok && first.value.state).toBe("needs_action");
    const record = first.ok ? first.value.dispatch_records?.[0] : undefined;
    expect(record?.failure?.code).toBe("session_mismatch");
    expect(record?.pane_id).toBe("w9:p1");
    expect(record?.session?.pane_id).toBe("w9:p1");
    expect(record?.session?.action).toBe("created");
    expect(createCalls).toBe(1);
    expect(sends).toEqual([]);
    const saved = JSON.parse(readFileSync(join(dir, "team-desk.json"), "utf8")) as { delivery_receipts?: Record<string, { state?: string; session?: { pane_id?: string } }> };
    expect(saved.delivery_receipts?.[record?.idempotency_key ?? ""]?.state).toBe("provisioned");
    expect(saved.delivery_receipts?.[record?.idempotency_key ?? ""]?.session?.pane_id).toBe("w9:p1");
    matches = true;
    const retried = await store.retryDispatch(task.value.id, {});
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(createCalls).toBe(1);
    expect(sends.length).toBe(1);
  });

  it("times out strict idle/done readiness, keeps the session and receipt, and reuses it on retry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
    const sends: string[] = [];
    let createCalls = 0;
    let status = "unknown";
    const store = new TeamStore(dir, {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w9:p1" ? status : null,
      idlePane: () => null,
      paneMatches: (pane) => pane === "w9:p1",
      createSession: async () => { createCalls += 1; return { pane_id: "w9:p1", session_id: "w9:p1" }; },
      send: async (_pane, prompt) => { sends.push(prompt); return { ok: true }; },
    }, { readyTimeoutMs: 30, dispatchTimeoutMs: 500 });
    store.saveTeam(team);
    const task = store.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    store.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    store.confirm(task.value.id, {});
    const first = await store.dispatch(task.value.id);
    expect(first.ok && first.value.state).toBe("dispatch_failed");
    const record = first.ok ? first.value.dispatch_records?.[0] : undefined;
    expect(record?.failure?.code).toBe("session_not_ready");
    expect(record?.failure?.retryable).toBe(true);
    expect(record?.pane_id).toBe("w9:p1");
    expect(record?.session?.pane_id).toBe("w9:p1");
    expect(createCalls).toBe(1);
    expect(sends).toEqual([]);
    const saved = JSON.parse(readFileSync(join(dir, "team-desk.json"), "utf8")) as { delivery_receipts?: Record<string, { state?: string }> };
    expect(saved.delivery_receipts?.[record?.idempotency_key ?? ""]?.state).toBe("provisioned");
    status = "idle";
    const retried = await store.retryDispatch(task.value.id, {});
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(createCalls).toBe(1);
    expect(sends.length).toBe(1);
  });

  it("passes model and start command through to the remote peer and waits for a created session", async () => {
    const bodies: Record<string, unknown>[] = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if ((input instanceof Request ? input.url : input.toString()).endsWith("/api/team/remote-send")) {
          bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
          return new Response(JSON.stringify({
            ok: true, pane_id: "r9:p1", reused: false,
            session: { pane_id: "r9:p1", session_id: "r9:p1", machine: "PC2", workspace: "ovis", workspace_id: "w1", agent_id: "pi", action: "created" },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;
      const remoteTeam = {
        ...team,
        executors: [{ ...team.executors[0]!, machine: "PC2", model: "gpt-5", start_command: "pi --serve" }],
      };
      const store = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
        localMachineNames: () => ["PC"],
        peers: () => [{ id: "m2", name: "PC2", url: "http://peer.invalid", token: "token" }],
        paneStatus: () => null,
        idlePane: () => null,
        preflight: () => ({ ok: true, checked_at: new Date().toISOString(), checks: [{ name: "machine" as const, ok: true, message: "ok" }] }),
        createSession: async () => ({ pane_id: "", error: "local create must not run", code: "session_create_failed" }),
        send: async () => ({ ok: false, reason: "local send must not run", code: "delivery_failed", retryable: false }),
      });
      store.saveTeam(remoteTeam);
      const task = store.createTask("main", "x", []);
      if (!task.ok) throw new Error("create failed");
      store.submitPlan(task.value.id, { ...plan, machine: "PC2", model: "gpt-5", requirement_id: task.value.id, requirement_version: 1 });
      store.confirm(task.value.id, {});
      const result = await store.dispatch(task.value.id);
      expect(result.ok && result.value.state).toBe("dispatched");
      expect(bodies.length).toBe(1);
      const body = bodies[0]!;
      expect(body.model).toBe("gpt-5");
      expect(body.start_command).toBe("pi --serve");
      expect(body.machine).toBe("PC2");
      expect(body.workspace_id).toBe("w1");
      expect(body.allow_new_session).toBe(true);
      expect(body.session_policy).toBe("create");
      expect(typeof body.timeout_ms).toBe("number");
      const record = result.ok ? result.value.dispatch_records?.[0] : undefined;
      expect(record?.session?.action).toBe("created");
      expect(record?.progress?.map((step) => step.stage)).toEqual(["prepare", "create", "ready", "deliver", "started"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("applies the requested model on the peer before sending and passes it to createSession", async () => {
    const order: string[] = [];
    const specs: (TeamSessionProvisionSpec | undefined)[] = [];
    const store = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w9:p1" ? "idle" : null,
      idlePane: () => null,
      paneMatches: (pane) => pane === "w9:p1",
      createSession: async (...args) => { specs.push(args[4]); order.push("create"); return { pane_id: "w9:p1", session_id: "w9:p1" }; },
      readModel: async () => ({ ok: true, models: [{ id: "old" }, { id: "gpt-5" }], currentModel: "old" }),
      changeModel: async (_pane, model) => { order.push(`change:${model}`); return { ok: true, applied: true, currentModel: model }; },
      send: async () => { order.push("send"); return { ok: true }; },
    });
    store.saveTeam(team);
    const result = await store.remoteSend({
      machine: "PC", workspace_id: "w1", workspace: "ovis", agent_id: "pi",
      model: "gpt-5", start_command: "pi --serve", text: "run model", idempotency_key: "remote-model-1",
    });
    expect(result.ok).toBe(true);
    expect(specs[0]?.model).toBe("gpt-5");
    expect(order).toEqual(["create", "change:gpt-5", "send"]);
  });

  it("returns a bounded timeout when remote send hangs and keeps an unknown receipt without resending", async () => {
    const sends: number[] = [];
    const store = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => "idle",
      idlePane: () => "w1:p1",
      paneMatches: () => true,
      send: async () => { sends.push(1); return new Promise(() => { /* hangs */ }); },
    }, { dispatchTimeoutMs: 80 });
    store.saveTeam(team);
    const started = Date.now();
    const first = await store.remoteSend({
      machine: "PC", workspace_id: "w1", workspace: "ovis", agent_id: "pi",
      text: "hang", idempotency_key: "remote-timeout-1", timeout_ms: 60,
    });
    expect(first.ok).toBe(false);
    expect(first.code).toBe("delivery_timeout");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(sends.length).toBe(1);
    const second = await store.remoteSend({
      machine: "PC", workspace_id: "w1", workspace: "ovis", agent_id: "pi",
      text: "again", idempotency_key: "remote-timeout-1",
    });
    expect(second.ok).toBe(false);
    expect(second.code).toBe("delivery_unknown");
    expect(sends.length).toBe(1);
  });

  it("retains a peer-created session on validation failure and retries the same key without recreating or sending twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
    const sends: string[] = [];
    let createCalls = 0;
    let matches = false;
    const store = new TeamStore(dir, {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w9:p1" ? "idle" : null,
      idlePane: () => null,
      paneMatches: (pane) => matches && pane === "w9:p1",
      createSession: async () => { createCalls += 1; return { pane_id: "w9:p1", session_id: "w9:p1" }; },
      send: async (_pane, text) => { sends.push(text); return { ok: true }; },
    }, { dispatchTimeoutMs: 120 });
    store.saveTeam(team);
    const payload = {
      machine: "PC", workspace_id: "w1", workspace: "ovis", agent_id: "pi",
      text: "remote validation", idempotency_key: "remote-validation-1", timeout_ms: 100,
    };
    const first = await store.remoteSend(payload);
    expect(first.ok).toBe(false);
    expect(first.code).toBe("session_mismatch");
    expect(first.pane_id).toBe("w9:p1");
    expect(first.session?.action).toBe("created");
    expect(createCalls).toBe(1);
    expect(sends).toEqual([]);
    const saved = JSON.parse(readFileSync(join(dir, "team-desk.json"), "utf8")) as {
      remote_deliveries?: Record<string, { state?: string; pane_id?: string; session?: { pane_id?: string } }>;
    };
    expect(saved.remote_deliveries?.["remote-validation-1"]?.state).toBe("provisioned");
    expect(saved.remote_deliveries?.["remote-validation-1"]?.session?.pane_id).toBe("w9:p1");
    matches = true;
    const retried = await store.remoteSend(payload);
    expect(retried.ok).toBe(true);
    expect(retried.pane_id).toBe("w9:p1");
    expect(createCalls).toBe(1);
    expect(sends).toEqual(["remote validation"]);
  });

  it("retains remote session and receipt from a peer validation failure and resumes with the same pane on retry", async () => {
    const bodies: Record<string, unknown>[] = [];
    const originalFetch = globalThis.fetch;
    try {
      let calls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!(input instanceof Request ? input.url : input.toString()).endsWith("/api/team/remote-send")) return new Response("not found", { status: 404 });
        calls += 1;
        bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
        const session = { pane_id: "r9:p1", session_id: "r9:p1", machine: "PC2", workspace: "ovis", workspace_id: "w1", agent_id: "pi", action: "created" };
        if (calls === 1) {
          return new Response(JSON.stringify({ ok: false, code: "session_not_ready", retryable: true, reason: "agent still starting", pane_id: "r9:p1", session }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true, pane_id: "r9:p1", reused: false, session }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
      const remoteTeam = { ...team, executors: [{ ...team.executors[0]!, machine: "PC2", start_command: "pi --serve" }] };
      const store = new TeamStore(dir, {
        localMachineNames: () => ["PC"],
        peers: () => [{ id: "m2", name: "PC2", url: "http://peer.invalid", token: "token" }],
        paneStatus: () => null,
        idlePane: () => null,
        preflight: () => ({ ok: true, checked_at: new Date().toISOString(), checks: [{ name: "machine" as const, ok: true, message: "ok" }] }),
        createSession: async () => ({ pane_id: "", error: "local create must not run", code: "session_create_failed" }),
        send: async () => ({ ok: false, reason: "local send must not run", code: "delivery_failed", retryable: false }),
      });
      store.saveTeam(remoteTeam);
      const task = store.createTask("main", "x", []);
      if (!task.ok) throw new Error("create failed");
      store.submitPlan(task.value.id, { ...plan, machine: "PC2", requirement_id: task.value.id, requirement_version: 1 });
      store.confirm(task.value.id, {});
      const first = await store.dispatch(task.value.id);
      expect(first.ok && first.value.state).toBe("dispatch_failed");
      const record = first.ok ? first.value.dispatch_records?.[0] : undefined;
      expect(record?.failure?.code).toBe("session_not_ready");
      expect(record?.failure?.retryable).toBe(true);
      expect(record?.pane_id).toBe("r9:p1");
      expect(record?.session?.pane_id).toBe("r9:p1");
      expect(record?.session?.action).toBe("created");
      const saved = JSON.parse(readFileSync(join(dir, "team-desk.json"), "utf8")) as { delivery_receipts?: Record<string, { state?: string; session?: { pane_id?: string } }> };
      expect(saved.delivery_receipts?.[record?.idempotency_key ?? ""]?.state).toBe("provisioned");
      expect(saved.delivery_receipts?.[record?.idempotency_key ?? ""]?.session?.pane_id).toBe("r9:p1");
      expect(calls).toBe(1);
      const retried = await store.retryDispatch(task.value.id, {});
      expect(retried.ok && retried.value.state).toBe("dispatched");
      expect(calls).toBe(2);
      expect(bodies[1]?.pane_id).toBe("r9:p1");
      expect(retried.ok ? retried.value.dispatch_records?.[0]?.pane_id : undefined).toBe("r9:p1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
