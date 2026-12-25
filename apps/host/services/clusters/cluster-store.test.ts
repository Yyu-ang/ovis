import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLUSTERS_FILE, ClusterStore, sessionMachine } from "./cluster-store.ts";

function dir(): string {
  const made = mkdtempSync(join(tmpdir(), "ovis-cluster-store-"));
  process.once("exit", () => rmSync(made, { recursive: true, force: true }));
  return made;
}

const now = () => new Date("2026-12-26T01:00:00.000Z");

describe("ClusterStore 持久化", () => {
  it("新建聚类后立即落盘，另一个实例能读回", () => {
    const state = dir();
    const store = new ClusterStore(state, now);
    const made = store.createCluster(" 后端 ");
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.cluster).toMatchObject({ name: "后端", order: 0 });
    const disk = JSON.parse(readFileSync(join(state, CLUSTERS_FILE), "utf8")) as { version: number; clusters: { id: string; name: string; order: number }[] };
    expect(disk.version).toBe(1);
    expect(disk.clusters).toEqual([{ id: made.cluster.id, name: "后端", order: 0 }]);
    expect(new ClusterStore(state).state().clusters).toEqual([made.cluster]);
  });

  it("重名与空名被拒绝，改名校验同类", () => {
    const store = new ClusterStore(dir(), now);
    const a = store.createCluster("A");
    expect(a.ok).toBe(true);
    expect(store.createCluster("A")).toEqual({ ok: false, error: "duplicate_name" });
    expect(store.createCluster("   ")).toEqual({ ok: false, error: "invalid_name" });
    if (!a.ok) return;
    expect(store.renameCluster(a.cluster.id, "B")).toEqual({ ok: true, cluster: { id: a.cluster.id, name: "B", order: 0 } });
    expect(store.renameCluster("missing", "C")).toEqual({ ok: false, error: "cluster_unknown" });
  });

  it("损坏的文档不阻塞启动，下次写入前把坏文件留档", () => {
    const state = dir();
    writeFileSync(join(state, CLUSTERS_FILE), "{not json");
    const store = new ClusterStore(state, now);
    expect(store.state()).toEqual({ version: 1, clusters: [], assignments: [] });
    store.createCluster("恢复");
    expect(readFileSync(`${join(state, CLUSTERS_FILE)}.bad`, "utf8")).toBe("{not json");
    expect(new ClusterStore(state).state().clusters.map((cluster) => cluster.name)).toEqual(["恢复"]);
  });
});

describe("ClusterStore 归类与锁定", () => {
  it("用户归类并锁定后即时保存；agent/脚本的归类被锁定挡住，只留建议", () => {
    const state = dir();
    const store = new ClusterStore(state, now);
    const cluster = store.createCluster("前端");
    if (!cluster.ok) throw new Error("cluster");
    const assigned = store.assign({ sessionId: "local:claude:id:s1", clusterId: cluster.cluster.id, locked: true, source: "user" });
    expect(assigned).toMatchObject({ ok: true, applied: true });
    if (!assigned.ok) return;
    expect(assigned.assignment).toMatchObject({ clusterId: cluster.cluster.id, locked: true, source: "user", updatedAt: now().toISOString() });

    const other = store.createCluster("运维");
    if (!other.ok) throw new Error("other");
    const byAgent = store.assign({ sessionId: "local:claude:id:s1", clusterId: other.cluster.id, source: "agent" });
    expect(byAgent.ok && byAgent.applied).toBe(false);
    expect(store.assignment("local:claude:id:s1")?.clusterId).toBe(cluster.cluster.id);
    expect(byAgent.ok && byAgent.assignment.clusterId).toBe(cluster.cluster.id);

    const suggested = store.suggest({ sessionId: "local:claude:id:s1", clusterId: other.cluster.id, reason: "最近在改部署脚本", source: "agent" });
    expect(suggested.ok && suggested.applied).toBe(false);
    expect(store.assignment("local:claude:id:s1")).toMatchObject({
      clusterId: cluster.cluster.id, locked: true, source: "user",
      suggestion: { clusterId: other.cluster.id, reason: "最近在改部署脚本" },
    });
    // 即时持久化：重新打开仍成立
    expect(new ClusterStore(state).assignment("local:claude:id:s1")?.locked).toBe(true);
    expect(new ClusterStore(state).assignment("local:claude:id:s1")?.suggestion).toEqual({ clusterId: other.cluster.id, reason: "最近在改部署脚本" });
  });

  it("未锁定的会话接受脚本归类；建议记录来源", () => {
    const store = new ClusterStore(dir(), now);
    const cluster = store.createCluster("数据");
    if (!cluster.ok) throw new Error("cluster");
    const outcome = store.suggest({ sessionId: "local:codex:id:x", clusterId: cluster.cluster.id, reason: "改了 schema", source: "script" });
    expect(outcome).toMatchObject({ ok: true, applied: true });
    if (!outcome.ok) return;
    expect(outcome.assignment).toMatchObject({ clusterId: cluster.cluster.id, locked: false, source: "script" });
  });

  it("用户显式移动已锁定的会话是允许的，锁定保持", () => {
    const store = new ClusterStore(dir(), now);
    const a = store.createCluster("A");
    const b = store.createCluster("B");
    if (!a.ok || !b.ok) throw new Error("clusters");
    store.assign({ sessionId: "local:p1", clusterId: a.cluster.id, locked: true });
    const moved = store.assign({ sessionId: "local:p1", clusterId: b.cluster.id });
    expect(moved.ok && moved.applied).toBe(true);
    expect(store.assignment("local:p1")).toMatchObject({ clusterId: b.cluster.id, locked: true, source: "user" });
    const unlocked = store.setLock("local:p1", false);
    expect(unlocked.ok && unlocked.assignment.locked).toBe(false);
  });

  it("未知聚类拒绝归类，空会话 id 拒绝", () => {
    const store = new ClusterStore(dir(), now);
    expect(store.assign({ sessionId: "local:p1", clusterId: "nope" })).toEqual({ ok: false, error: "cluster_unknown" });
    expect(store.assign({ sessionId: "  ", clusterId: null })).toEqual({ ok: false, error: "session_required" });
  });

  it("取消归类（clusterId=null）保留锁定与建议", () => {
    const store = new ClusterStore(dir(), now);
    const a = store.createCluster("A");
    if (!a.ok) throw new Error("cluster");
    store.assign({ sessionId: "local:p1", clusterId: a.cluster.id, locked: true });
    store.suggest({ sessionId: "local:p1", clusterId: a.cluster.id, reason: "匹配关键词" });
    const cleared = store.assign({ sessionId: "local:p1", clusterId: null });
    expect(cleared.ok && cleared.assignment).toMatchObject({ clusterId: null, locked: true, suggestion: { clusterId: a.cluster.id } });
  });
});

describe("ClusterStore 拖动/批量/删除/清理", () => {
  it("返回已排序的聚类并支持拖动排序", () => {
    const store = new ClusterStore(dir(), now);
    const a = store.createCluster("A");
    const b = store.createCluster("B");
    const c = store.createCluster("C");
    if (!a.ok || !b.ok || !c.ok) throw new Error("clusters");
    expect(store.state().clusters.map((cluster) => cluster.name)).toEqual(["A", "B", "C"]);
    const reordered = store.reorderClusters([c.cluster.id, a.cluster.id, b.cluster.id]);
    expect(reordered?.map((cluster) => cluster.name)).toEqual(["C", "A", "B"]);
    expect(store.state().clusters.map((cluster) => cluster.order)).toEqual([0, 1, 2]);
    expect(store.reorderClusters([a.cluster.id])).toBeNull();
    expect(store.reorderClusters([a.cluster.id, a.cluster.id, b.cluster.id])).toBeNull();
    expect(store.reorderClusters([a.cluster.id, b.cluster.id, "ghost"])).toBeNull();
  });

  it("批量拖动归类一次保存；未知聚类整批拒绝", () => {
    const store = new ClusterStore(dir(), now);
    const a = store.createCluster("A");
    const b = store.createCluster("B");
    if (!a.ok || !b.ok) throw new Error("clusters");
    const outcome = store.assignMany([
      { sessionId: "m1:p1", clusterId: a.cluster.id },
      { sessionId: "m1:p2", clusterId: b.cluster.id, locked: true },
    ]);
    expect(outcome.ok).toBe(true);
    expect(store.state().assignments.map((assignment) => [assignment.sessionId, assignment.clusterId, assignment.locked])).toEqual([
      ["m1:p1", a.cluster.id, false], ["m1:p2", b.cluster.id, true],
    ]);
    const bad = store.assignMany([{ sessionId: "m1:p3", clusterId: a.cluster.id }, { sessionId: "m1:p4", clusterId: "ghost" }]);
    expect(bad).toEqual({ ok: false, error: "cluster_unknown" });
    expect(store.assignment("m1:p3")).toBeUndefined();
  });

  it("删除聚类后其下会话回到待归类，锁定保留、建议清掉", () => {
    const store = new ClusterStore(dir(), now);
    const a = store.createCluster("A");
    if (!a.ok) throw new Error("cluster");
    store.assign({ sessionId: "local:p1", clusterId: a.cluster.id, locked: true });
    store.suggest({ sessionId: "local:p1", clusterId: a.cluster.id, reason: "x" });
    expect(store.deleteCluster(a.cluster.id)).toBe(true);
    expect(store.deleteCluster(a.cluster.id)).toBe(false);
    expect(store.assignment("local:p1")).toMatchObject({ clusterId: null, locked: true, suggestion: null });
  });

  it("关闭的会话自动移除；快照不可用的机器保留其归类", () => {
    const state = dir();
    const store = new ClusterStore(state, now);
    const a = store.createCluster("A");
    if (!a.ok) throw new Error("cluster");
    for (const sessionId of ["local:p1", "remote:p2", "offline:p3"]) store.assign({ sessionId, clusterId: a.cluster.id, locked: true });
    const removed = store.prune(new Map([
      ["local", new Set(["local:p1"])],
      ["remote", new Set(["remote:other"])],
    ]));
    expect(removed.sort()).toEqual(["remote:p2"]);
    expect(store.assignment("local:p1")).toBeDefined();
    expect(store.assignment("remote:p2")).toBeUndefined();
    expect(store.assignment("offline:p3")).toBeDefined();
    expect(new ClusterStore(state).assignment("remote:p2")).toBeUndefined();
    expect(sessionMachine("local:claude:id:abc")).toBe("local");
    expect(sessionMachine("noprefix")).toBeNull();
  });
});
