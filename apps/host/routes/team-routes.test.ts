import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleTeamRequest } from "./team-routes.ts";
import { TeamStore } from "../services/team/team.ts";

const team = {
  id: "main", name: "Main",
  coordinator: { id: "coord", name: "Coord", agent_id: "claude", machine: "PC", capabilities: [], workspaces: [], session_policy: "reuse_idle", enabled: true },
  executors: [{ id: "exec1", name: "Pi One", agent_id: "pi", machine: "PC", capabilities: ["code"], workspaces: ["ovis"], session_policy: "reuse_idle", enabled: true }],
};

const plan = {
  title: "Fix jump", summary: "SPA jump", refined_requirement: "Jump without reload",
  prompt: "Do the jump fix", constraints: [], acceptance: ["no reload"],
  executor_id: "exec1", machine: "PC", workspace: "ovis", pane_id: "w1:p1",
};

function makeStore() {
  return new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-routes-")), {
    localMachineNames: () => ["PC"],
    paneStatus: () => "idle",
    idlePane: () => "w1:p1",
    send: async () => ({ ok: true }),
  });
}

async function call(
  store: TeamStore,
  method: string,
  path: string,
  body: unknown,
  opts: { readOnly?: boolean; canExecute?: boolean } = {},
) {
  const url = new URL(`http://127.0.0.1:7317${path}`);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await handleTeamRequest(req, url, url.pathname, store, opts.readOnly ?? false, { canExecute: opts.canExecute ?? true });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe("handleTeamRequest coordinator probe", () => {
  it("returns 200 with detected ACP capabilities for a working coordinator", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-routes-acp-"));
    const script = join(dir, "mock-hermes-acp.ts");
    writeFileSync(script, `
process.stdin.setEncoding("utf8");
let buffer = "";
const send = (obj: unknown): void => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline: number;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line === "") continue;
    const msg = JSON.parse(line) as { id?: number | string; method?: string };
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "hermes-agent", version: "0.23.5" }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
    else if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
  }
});
`);
    const store = makeStore();
    const res = await call(store, "POST", "/api/team/coordinator/test", {
      coordinator: {
        ...team.coordinator, id: "hermes-acp", name: "Hermes ACP", agent_id: "acp",
        mode: "acp", acp: { command: process.execPath, args: ["run", script], lifecycle: "on_demand", permission_mode: "read_only" },
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.mode).toBe("acp");
    expect(res.body.protocol_version).toBe(1);
    expect(res.body.status).toBe("connected");
    expect((res.body.agent_info as { name?: string }).name).toBe("hermes-agent");
    expect(res.body.supports_load_session).toBe(true);
    expect(res.body.supports_model).toBe(false);
    expect(res.body.warnings).toEqual([]);
    store.close();
  });

  it("returns 400 with a clear reason when the ACP command is missing", async () => {
    const store = makeStore();
    const res = await call(store, "POST", "/api/team/coordinator/test", {
      coordinator: {
        ...team.coordinator, id: "missing-acp", name: "Missing ACP", agent_id: "acp",
        mode: "acp", acp: { command: "ovis-no-such-acp-command-xyz", args: [], lifecycle: "on_demand", permission_mode: "read_only" },
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe("acp_spawn_failed");
    expect(String(res.body.error)).toContain("ovis-no-such-acp-command-xyz");
    expect(String(res.body.error)).toContain("installed and available on PATH");
    store.close();
  });

  it("returns missing_acp_config when mode=acp has no acp.command", async () => {
    const store = makeStore();
    const res = await call(store, "POST", "/api/team/coordinator/test", {
      coordinator: { ...team.coordinator, id: "missing-config", name: "Missing config", agent_id: "acp", mode: "acp", acp: {} },
    });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe("missing_acp_config");
    expect(String(res.body.error)).toContain("acp.command");
    store.close();
  });

  it("returns a readable code and reason when the command is not an ACP agent", async () => {
    const store = makeStore();
    const res = await call(store, "POST", "/api/team/coordinator/test", {
      coordinator: {
        ...team.coordinator, id: "non-acp", name: "Non ACP", agent_id: "acp",
        mode: "acp", acp: { command: process.execPath, args: ["-e", "process.exit(0)"], lifecycle: "on_demand", permission_mode: "read_only" },
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe("acp_probe_failed");
    expect(String(res.body.error)).toContain("ACP process exited");
    expect(String(res.body.error)).toContain(process.execPath);
    store.close();
  });

  it("returns a readable code and reason for a remote ACP coordinator", async () => {
    const store = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-routes-remote-")), {
      localMachineNames: () => ["PC"],
      peers: () => [{ id: "peer-1", name: "REMOTE", url: "http://127.0.0.1:1", token: "tok" }],
      paneStatus: () => "idle", idlePane: () => "w1:p1", send: async () => ({ ok: true }),
    });
    const res = await call(store, "POST", "/api/team/coordinator/test", {
      coordinator: {
        ...team.coordinator, id: "remote-acp", name: "Remote ACP", agent_id: "acp", machine: "REMOTE", machine_id: "peer-1",
        mode: "acp", acp: { command: "hermes", args: ["acp"] },
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe("acp_remote_unsupported");
    expect(String(res.body.error)).toContain("REMOTE");
    store.close();
  });

  it("normalizes mode=acp coordinator agent_id to acp when saved", async () => {
    const store = makeStore();
    const res = await call(store, "POST", "/api/team/teams", {
      ...team,
      coordinator: { ...team.coordinator, agent_id: "hermes", mode: "acp", acp: { command: "hermes", args: ["acp"] } },
    });
    expect(res.status).toBe(200);
    expect((res.body.coordinator as { agent_id?: string }).agent_id).toBe("acp");
    store.close();
  });
});

describe("handleTeamRequest auth and validation", () => {
  it("refuses mutations and ACP probe for non-owner callers while keeping reads open", async () => {
    const store = makeStore();
    expect((await call(store, "GET", "/api/team/state", undefined, { canExecute: false })).status).toBe(200);
    expect((await call(store, "GET", "/api/team/options", undefined, { canExecute: false })).status).toBe(200);
    for (const [method, path, payload] of [
      ["POST", "/api/team/coordinator/test", { coordinator: { ...team.coordinator, mode: "acp", agent_id: "acp", acp: { command: "echo" } } }],
      ["POST", "/api/team/teams", team],
      ["DELETE", "/api/team/teams/main", undefined],
      ["POST", "/api/team/tasks", { team_id: "main", requirement: "hi" }],
      ["POST", "/api/team/remote-send", { pane_id: "w1:p1", text: "hi" }],
      ["POST", "/api/team/tasks/REQ-1/confirm", {}],
      ["POST", "/api/team/tasks/REQ-1/dispatch", {}],
      ["POST", "/api/team/tasks/REQ-1/permission", { permission_id: "perm-1", action: "allow" }],
      ["POST", "/api/team/tasks/REQ-1/ack", { delivery_id: "fb-1" }],
      ["POST", "/api/team/tasks/REQ-1/retry-feedback", {}],
      ["POST", "/api/team/tasks/REQ-1/recover", {}],
      ["POST", "/api/team/assist", {}],
    ] as const) {
      const res = await call(store, method, path, payload, { canExecute: false });
      expect(res.status).toBe(403);
      expect((res.body.error as { code?: string })?.code).toBe("owner_only");
    }
    store.close();
  });

  it("preserves explicit empty clears on confirm and enforces strict ack/retry-feedback routes", async () => {
    const store = makeStore();
    expect((await call(store, "POST", "/api/team/teams", team)).status).toBe(200);
    const created = await call(store, "POST", "/api/team/tasks", { team_id: "main", requirement: "route test" });
    expect(created.status).toBe(200);
    const taskId = String(created.body.id);
    expect((await call(store, "POST", `/api/team/tasks/${taskId}/plan`, { ...plan, model: "m1", env_ref: "prof_1", requirement_id: taskId, requirement_version: 1 })).status).toBe(200);
    const cleared = await call(store, "POST", `/api/team/tasks/${taskId}/confirm`, { model: "", env_ref: "", launch_args: [] });
    expect(cleared.status).toBe(200);
    expect((cleared.body.plan as Record<string, unknown>).model).toBeUndefined();
    expect((cleared.body.plan as Record<string, unknown>).env_ref).toBeUndefined();

    const ret = await call(store, "POST", `/api/team/tasks/${taskId}/return`, { note: "fix", tags: ["prompt"] });
    expect(ret.status).toBe(200);
    expect((await call(store, "POST", `/api/team/tasks/${taskId}/ack`, { delivery_id: "fb-missing" })).status).toBe(404);
    expect((await call(store, "POST", `/api/team/tasks/${taskId}/ack`, { version: 99 })).status).toBe(409);
    expect((await call(store, "POST", `/api/team/tasks/${taskId}/permission`, { permission_id: "perm-missing", action: "deny" })).status).toBe(409);
    store.close();
  });

  it("requires a prompt for AI assist and routes safe errors without saving", async () => {
    const store = makeStore();
    expect((await call(store, "POST", "/api/team/teams", team)).status).toBe(200);
    const assist = await call(store, "POST", "/api/team/assist", { draft: team });
    expect(assist.status).toBe(400);
    expect((assist.body.error as { code?: string })?.code).toBe("prompt_required");
    const noCoordinator = await call(store, "POST", "/api/team/assist", { draft: { ...team, coordinator: null }, prompt: "用空闲会话做代码开发" });
    expect(noCoordinator.status).toBe(409);
    expect((noCoordinator.body.error as { code?: string })?.code).toBe("coordinator_required");
    const state = await call(store, "GET", "/api/team/state", undefined);
    expect((state.body.teams as unknown[]).length).toBe(1);
    const created = await call(store, "POST", "/api/team/tasks", { team_id: "main", requirement: "route recover" });
    expect(created.status).toBe(200);
    const taskId = String(created.body.id);
    expect((await call(store, "POST", `/api/team/tasks/${taskId}/plan`, { ...plan, requirement_id: taskId, requirement_version: 1 })).status).toBe(200);
    const early = await call(store, "POST", `/api/team/tasks/${taskId}/recover`, {});
    expect(early.status).toBe(409);
    expect((early.body.error as { code?: string })?.code).toBe("invalid_state");
    store.close();
  });
});
