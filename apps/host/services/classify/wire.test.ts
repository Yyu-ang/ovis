import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrPane, HerdrWorkspace, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { clusterDocumentBody } from "../../../../packages/protocol/cluster-overview.ts";
import type { TeamAcpConfig } from "../../../../packages/protocol/team-desk.ts";
import { ClusterStore } from "../clusters/cluster-store.ts";
import { sessionIdOf, type OverviewMachineSource } from "../clusters/overview.ts";
import type { AcpCoordinatorRunner, AcpPromptOutcome } from "../team/acp-coordinator.ts";
import { ClassificationService } from "./service.ts";
import { createClusterClassificationAdapter } from "./cluster-bridge.ts";
import { createHostClassificationRuntime } from "./runner.ts";
import { startClassificationTicker } from "./ticker.ts";
import type { ClassificationExecutor } from "./types.ts";

const MINUTE = 60_000;

const pane = (patch: Partial<HerdrPane> & { pane_id: string }): HerdrPane => ({
  agent_status: "idle", focused: false, revision: 1, tab_id: "t1", terminal_id: "term", workspace_id: "w1",
  ...patch,
} as HerdrPane);

const workspace = (workspace_id: string, label: string): HerdrWorkspace => ({
  active_tab_id: "t1", agent_status: "idle", focused: false, label, number: 0, pane_count: 1, tab_count: 1, workspace_id,
} as HerdrWorkspace);

const snapshot = (workspaces: HerdrWorkspace[], panes: HerdrPane[]): SessionSnapshot =>
  ({ agents: [], layouts: [], panes, protocol: 22, tabs: [], version: "test", workspaces } as SessionSnapshot);

const localSession = "local:pane:a1";
const remoteSession = "m2:pane:b1";

function sources(now: number): OverviewMachineSource[] {
  const local = snapshot([workspace("w1", "ovis")], [
    pane({ pane_id: "a1", agent: "claude", agent_status: "working", label: "修归类接线", changed_at: now - 12 * MINUTE }),
  ]);
  const remote = snapshot([workspace("w9", "docs")], [
    pane({ pane_id: "b1", workspace_id: "w9", agent: "codex", agent_status: "done", label: "写文档", changed_at: now - 20 * MINUTE }),
  ]);
  return [
    { id: "local", name: "本机", snapshot: local },
    { id: "m2", name: "5090D", snapshot: remote },
  ];
}

function stateDir(): string {
  return mkdtempSync(join(tmpdir(), "ovis-classify-wire-"));
}

function clustersFile(dir: string): unknown {
  return JSON.parse(readFileSync(join(dir, "clusters.json"), "utf8"));
}

function fakeAcp(reply: (prompt: string) => AcpPromptOutcome | Promise<AcpPromptOutcome>): AcpCoordinatorRunner & { calls: { teamId: string; prompt: string; command: string }[] } {
  const calls: { teamId: string; prompt: string; command: string }[] = [];
  return {
    calls,
    probe: async () => ({ ok: true, mode: "acp" as const, warnings: [] }),
    runPrompt: async (opts: { teamId?: string; config: TeamAcpConfig; prompt: string }) => {
      calls.push({ teamId: opts.teamId ?? "", prompt: opts.prompt, command: opts.config.command });
      return reply(opts.prompt);
    },
    close: () => {},
  } as unknown as AcpCoordinatorRunner & { calls: { teamId: string; prompt: string; command: string }[] };
}

const decideAll = (clusterId: string | null, confidence = 0.95): ClassificationExecutor => ({
  kind: "agent",
  evaluate: async (context) => context.candidates.map((candidate) => ({
    sessionId: candidate.session.id,
    clusterId,
    confidence,
    reason: "测试归类",
  })),
});

describe("ClusterOverviewBridge 接线（真实 ClusterStore + 多机 source）", () => {
  it("load 读真实 Overview 转 snapshot；save 把 agent 结果即时落盘 clusters.json", async () => {
    const dir = stateDir();
    const store = new ClusterStore(dir);
    const work = store.createCluster("工作");
    if (!work.ok) throw new Error("cluster not created");
    const now = Date.now();
    const adapter = createClusterClassificationAdapter({ store, machines: () => sources(now), stateDir: dir });
    const service = new ClassificationService({ executor: decideAll(work.cluster.id), adapter });

    const snapshotLoaded = await adapter.load(now);
    expect(snapshotLoaded.clusters.map((cluster) => cluster.name)).toEqual(["工作"]);
    expect(snapshotLoaded.sessions.map((session) => session.id).sort()).toEqual([localSession, remoteSession]);
    // ISO string from the contract was converted to epoch ms.
    expect(snapshotLoaded.sessions.find((session) => session.id === localSession)?.lastActivity).toBe(now - 12 * MINUTE);

    const result = await service.tick(now);
    expect(result.mode).toBe("patrol");
    expect(store.assignment(localSession)?.clusterId).toBe(work.cluster.id);
    expect(store.assignment(localSession)?.source).toBe("agent");
    expect(store.assignment(remoteSession)?.source).toBe("agent");

    // Persisted immediately to clusters.json (protocol shape, ISO timestamps).
    const disk = clusterDocumentBody(clustersFile(dir));
    expect(disk).not.toBeNull();
    const diskLocal = disk?.assignments.find((assignment) => assignment.sessionId === localSession);
    expect(diskLocal?.clusterId).toBe(work.cluster.id);
    expect(diskLocal?.source).toBe("agent");
    expect(typeof diskLocal?.updatedAt).toBe("string");

    // Evaluated fingerprints were saved: a second incremental run has no candidates.
    const second = await service.tick(now + MINUTE);
    expect(second.mode).toBe("incremental");
    expect(second.candidates).toHaveLength(0);
  });

  it("用户锁定项不被覆盖：不同归类只写入 suggestion 通道，清除建议也不动锁定", async () => {
    const dir = stateDir();
    const store = new ClusterStore(dir);
    const clusterA = store.createCluster("A");
    const clusterB = store.createCluster("B");
    if (!clusterA.ok || !clusterB.ok) throw new Error("cluster not created");
    store.assign({ sessionId: localSession, clusterId: clusterA.cluster.id, locked: true, source: "user" });
    const now = Date.now();
    const adapter = createClusterClassificationAdapter({ store, machines: () => sources(now), stateDir: dir });
    const service = new ClassificationService({ executor: decideAll(clusterB.cluster.id), adapter });

    await service.tick(now);
    const after = store.assignment(localSession);
    expect(after?.clusterId).toBe(clusterA.cluster.id);
    expect(after?.locked).toBe(true);
    expect(after?.source).toBe("user");
    expect(after?.suggestion?.clusterId).toBe(clusterB.cluster.id);
    // The lock and the suggestion both landed on disk.
    const disk = clusterDocumentBody(clustersFile(dir));
    const diskLocal = disk?.assignments.find((assignment) => assignment.sessionId === localSession);
    expect(diskLocal?.clusterId).toBe(clusterA.cluster.id);
    expect(diskLocal?.locked).toBe(true);
    expect(diskLocal?.source).toBe("user");
    expect(diskLocal?.suggestion?.clusterId).toBe(clusterB.cluster.id);

    // A removal proposal must reach the sidebar without undoing the user's lock.
    const pending = new ClassificationService({ executor: decideAll(null), adapter });
    await pending.runPatrol(now + MINUTE / 2);
    const restored = new ClusterStore(dir);
    expect(restored.assignment(localSession)).toMatchObject({
      clusterId: clusterA.cluster.id, locked: true, source: "user", suggestion: { clusterId: "unassigned" },
    });
    store.assign({ sessionId: localSession, clusterId: null, locked: true, source: "user" });
    expect(store.assignment(localSession)).toMatchObject({ clusterId: null, locked: true, source: "user", suggestion: null });
    store.assign({ sessionId: localSession, clusterId: clusterA.cluster.id, locked: true, source: "user" });
    store.suggest({ sessionId: localSession, clusterId: clusterB.cluster.id, reason: "other" });

    // Same cluster proposed again: the old suggestion is cleared through the suggestion channel only.
    const again = new ClassificationService({ executor: decideAll(clusterA.cluster.id), adapter });
    await again.runPatrol(now + MINUTE);
    const cleared = store.assignment(localSession);
    expect(cleared?.clusterId).toBe(clusterA.cluster.id);
    expect(cleared?.locked).toBe(true);
    expect(cleared?.source).toBe("user");
    expect(cleared?.suggestion).toBeNull();
  });
});

describe("runner 绑定与降级", () => {
  it("默认专用 Agent 走现有 ACP 通道，独立会话 key，归类落盘为 agent 来源", async () => {
    const dir = stateDir();
    const store = new ClusterStore(dir);
    const work = store.createCluster("工作");
    if (!work.ok) throw new Error("cluster not created");
    const now = Date.now();
    const adapter = createClusterClassificationAdapter({ store, machines: () => sources(now), stateDir: dir });
    const acp = fakeAcp(() => ({
      ok: true,
      text: JSON.stringify({ decisions: [
        { sessionId: localSession, clusterId: work.cluster.id, confidence: 0.9, reason: "正在修归类接线" },
        { sessionId: remoteSession, clusterId: work.cluster.id, confidence: 0.85, reason: "写文档" },
      ] }),
      warnings: [],
    }));
    const runtime = createHostClassificationRuntime({ config: {}, adapter, acp, teams: () => [] });
    expect(runtime.config.executor).toBe("agent");
    expect(runtime.tickIntervalMs).toBe(5 * MINUTE);

    const result = await runtime.service.tick(now);
    expect(result.executor).toBe("agent");
    expect(acp.calls).toHaveLength(1);
    expect(acp.calls[0]?.teamId).toBe("cluster-classify:agent");
    expect(acp.calls[0]?.prompt).toContain("修归类接线");
    expect(runtime.executor.status().degraded).toBe(false);
    expect(store.assignment(localSession)?.source).toBe("agent");
    expect(store.assignment(localSession)?.clusterId).toBe(work.cluster.id);
  });

  it("协调员模式复用团队协调员 ACP 配置；协调员未启用时降级为只整理待归类并如实记录", async () => {
    const dir = stateDir();
    const store = new ClusterStore(dir);
    const work = store.createCluster("工作");
    if (!work.ok) throw new Error("cluster not created");
    const now = Date.now();
    const adapter = createClusterClassificationAdapter({ store, machines: () => sources(now), stateDir: dir });
    const failing = fakeAcp(() => ({ ok: false, code: "acp_spawn_failed", reason: "hermes executable not found", warnings: [] }));
    const noCoordinator = createHostClassificationRuntime({ config: { executor: "coordinator" }, adapter, acp: failing, teams: () => [] });
    const first = await noCoordinator.service.tick(now);
    expect(first.ok).toBe(true);
    expect(noCoordinator.executor.status().degraded).toBe(true);
    expect(noCoordinator.executor.status().lastError).toContain("no enabled ACP coordinator");
    // Nothing was forced into a cluster: the sessions are only recorded as pending (script placeholders).
    expect(store.assignment(localSession)?.clusterId).toBeNull();
    expect(store.assignment(localSession)?.source).toBe("script");
    expect(failing.calls).toHaveLength(0);

    // With an enabled ACP coordinator, the coordinator runner is used and its failure also degrades honestly.
    const teams = [{ coordinator: { enabled: true, mode: "acp", acp: { command: "hermes", args: ["acp"] } } }];
    const coordinator = createHostClassificationRuntime({ config: { executor: "coordinator" }, adapter, acp: failing, teams: () => teams });
    await coordinator.service.runPatrol(now + MINUTE);
    expect(failing.calls).toHaveLength(1);
    expect(failing.calls[0]?.teamId).toBe("cluster-classify:coordinator");
    expect(coordinator.executor.status().degraded).toBe(true);
    expect(coordinator.executor.status().lastError).toContain("hermes executable not found");
    expect(store.assignment(localSession)?.clusterId).toBeNull();
  });

  it("tick 定时器按首跑 patrol、随后 incremental、间隔到了再 patrol；tick 抛错只记日志不拖垮", async () => {
    const dir = stateDir();
    const store = new ClusterStore(dir);
    store.createCluster("工作");
    const now = Date.now();
    let clock = now;
    const adapter = createClusterClassificationAdapter({ store, machines: () => sources(now), stateDir: dir });
    const runtime = createHostClassificationRuntime({
      config: { executor: "agent", patrolIntervalMinutes: 15, tickIntervalMs: 60_000 },
      adapter,
      acp: fakeAcp(() => ({ ok: true, text: "{\"decisions\":[]}", warnings: [] })),
      teams: () => [],
      clock: () => clock,
    });
    const logs: string[] = [];
    const ticker = startClassificationTicker({
      service: runtime.service,
      intervalMs: runtime.tickIntervalMs,
      executor: runtime.executor,
      now: () => clock,
      log: (message) => logs.push(message),
      error: (message) => logs.push(message),
    });
    try {
      const first = await ticker.runOnce();
      expect(first?.mode).toBe("patrol");
      clock += 30_000;
      const second = await ticker.runOnce();
      expect(second?.mode).toBe("incremental");
      clock += 16 * MINUTE;
      const third = await ticker.runOnce();
      expect(third?.mode).toBe("patrol");
      expect(logs.some((line) => line.includes("tick patrol ok"))).toBe(true);

      // A throwing tick never escapes the ticker: it is logged and the host keeps running.
      const broken = {
        tick: async () => { throw new Error("disk full"); },
      } as unknown as ClassificationService;
      const errors: string[] = [];
      const brokenTicker = startClassificationTicker({
        service: broken,
        intervalMs: 60_000,
        log: () => {},
        error: (message) => errors.push(message),
      });
      try {
        const none = await brokenTicker.runOnce();
        expect(none).toBeNull();
        expect(errors.join("\n")).toContain("disk full");
        expect(brokenTicker.isRunning()).toBe(false);
      } finally {
        brokenTicker.stop();
      }
    } finally {
      ticker.stop();
    }
  });

  it("sessionIdOf fixture 与真实 store 的会话密钥一致", () => {
    const p = pane({ pane_id: "a1", agent: "claude" });
    expect(sessionIdOf("local", p)).toBe(localSession);
  });
});
