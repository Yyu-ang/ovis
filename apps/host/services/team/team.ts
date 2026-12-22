import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  teamConfigFrom, teamPlanFrom,
  type TeamConfig, type TeamDispatchFailure, type TeamDispatchRecord, type TeamDispatchSummary,
  type TeamDispatchTarget, type TeamMember, type TeamPlanTarget, type TeamPreflightCheck, type TeamPreflightResult, type TeamPreflightTarget,
  type TeamPreflightContext, type TeamTask, type TeamTaskPlan, type TeamTaskState,
} from "../../../../packages/protocol/team-desk.ts";
import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";
import { paneReadiness, resolveMachineRoute, type MachinePeerLike } from "./targets.ts";

export interface TeamSendResult {
  ok: boolean;
  reason?: string;
  code?: string;
  retryable?: boolean;
  pane_id?: string;
  duplicate?: boolean;
}

export interface TeamDispatchSender {
  /** Send the confirmed prompt to a pane on this PC. Returns false when the pane is busy/gone. */
  send(paneId: string, prompt: string): Promise<{ ok: boolean; reason?: string; code?: string; retryable?: boolean }>;
  /** Agent status of a pane on this PC ("working" | "blocked" | "idle" | "done" | null when unknown/gone). */
  paneStatus(paneId: string): string | null;
  /** An idle agent pane for the executor in the workspace, when session_policy reuses one. */
  idlePane(workspaceId: string | undefined, workspace: string, agentId: string): string | null;
  readonly localMachineNames: () => readonly string[];
  /** Peer PCs reachable through the existing machine channel (same endpoints inbox sync uses). */
  peers?: () => readonly { readonly id: string; readonly name: string; readonly url: string; readonly token: string }[];
  /** Live preflight probe for a dispatch target: machine, workspace, agent and session start conditions. */
  preflight?: (target: TeamPreflightTarget, context: TeamPreflightContext) => Promise<TeamPreflightResult> | TeamPreflightResult;
  /** Re-check a pane's live machine/workspace/agent/readiness immediately before sending. */
  validatePane?: (paneId: string, target: { machine?: string; machine_id?: string; workspace?: string; workspace_id?: string; agent_id?: string }) => TeamPaneValidation;
  /** Existing /api/pane/model capabilities, reused for preflight and switching. */
  readModel?: (paneId: string) => Promise<TeamModelStateResult> | TeamModelStateResult;
  changeModel?: (paneId: string, model: string) => Promise<TeamModelChangeResult> | TeamModelChangeResult;
}

export interface TeamPaneValidation {
  readonly ok: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly status?: string | null;
}

export interface TeamModelStateResult {
  readonly ok: boolean;
  readonly models?: readonly { readonly id: string; readonly label?: string }[];
  readonly currentModel?: string | null;
  readonly code?: string;
  readonly message?: string;
}

export interface TeamModelChangeResult {
  readonly ok: boolean;
  readonly applied?: boolean;
  readonly currentModel?: string | null;
  readonly code?: string;
  readonly message?: string;
}

type Fail = { readonly ok: false; readonly status: number; readonly error: { readonly code: string; readonly message: string } };
export type TeamOutcome<T> = { readonly ok: true; readonly value: T } | Fail;
const fail = (status: number, code: string, message: string): Fail => ({ ok: false, status, error: { code, message } });

interface QueueItem { task_id: string; team_id: string; version: number; rework_note: string | null; enqueued_at: string }
interface ActivePrepare { task_id: string; version: number; started_at: string; pane_id?: string; resent?: boolean }
interface DeliveryReceipt { state: "sending" | "sent" | "unknown"; pane_id?: string; at: string }
interface RemoteDelivery { state: "sending" | "sent" | "unknown" | "failed"; pane_id?: string; at: string }
interface TeamDocument {
  version: 1; teams: TeamConfig[]; tasks: TeamTask[]; remote_keys?: string[];
  /** FIFO coordinator queue (persisted): one active refine per team, the rest wait their turn. */
  queue?: QueueItem[];
  active?: Record<string, ActivePrepare>;
  /** Idempotency receipts for local dispatch deliveries, keyed by stable delivery key. */
  delivery_receipts?: Record<string, DeliveryReceipt>;
  /** Idempotency receipts for remote-send calls handled by this PC, keyed by idempotency_key. */
  remote_deliveries?: Record<string, RemoteDelivery>;
}

interface FailureInfo { readonly retryable: boolean; readonly hints: readonly string[] }
const FAILURE_INFO: Record<string, FailureInfo> = {
  machine_not_found: { retryable: false, hints: ["检查团队配置中的目标机器是否存在", "改选在线机器上的执行者后重试"] },
  machine_offline: { retryable: true, hints: ["等待目标机器重新连接后重试", "或改选在线的机器/执行者后重试"] },
  machine_reconnecting: { retryable: true, hints: ["目标机器正在重连，稍后重试", "或改选其他在线机器"] },
  machine_disabled: { retryable: false, hints: ["在机器列表中启用目标机器后重试", "或改选其他机器"] },
  machine_conflict: { retryable: false, hints: ["目标机器 ID 与名称指向不同机器，请重新选择目标机器", "确认机器列表后更新执行者配置"] },
  workspace_missing: { retryable: false, hints: ["确认目标工作区未被删除或重命名", "或选择其他可用工作区后重试"] },
  workspace_forbidden: { retryable: false, hints: ["在团队配置中为执行者添加该工作区授权", "或改选已获授权的执行者/工作区后重试"] },
  workspace_conflict: { retryable: false, hints: ["工作区 ID 与名称指向不同工作区，请重新选择目标工作区", "确认工作区列表后更新执行者配置"] },
  agent_unknown: { retryable: false, hints: ["在团队配置中为执行者选择有效的 AI 客户端", "或改选其他执行者"] },
  agent_unavailable: { retryable: false, hints: ["在目标机器安装或启用该 Agent 后重试", "或改选其他可用执行者"] },
  agent_mismatch: { retryable: false, hints: ["指定 Pane 当前运行的不是目标 Agent", "请改选该 Agent 的空闲会话或修正目标配置"] },
  model_unavailable: { retryable: false, hints: ["通过 /api/pane/model 支持的会话选择可用模型", "或改选其他空闲会话/执行者后重试"] },
  session_busy: { retryable: false, hints: ["等待当前会话空闲后重试", "或改选其他空闲会话/执行者"] },
  session_missing: { retryable: false, hints: ["在目标工作区打开一个该 Agent 的空闲会话后重试", "或改选其他已有空闲会话的执行者/工作区"] },
  peer_unreachable: { retryable: true, hints: ["确认目标机器在线且 Ovis 已连接，稍后重试", "或改选其他机器"] },
  delivery_timeout: { retryable: true, hints: ["确认目标机器连接后重试（复用同一幂等键，不会重复执行）", "或改选其他机器/工作区"] },
  delivery_unknown: { retryable: true, hints: ["先用同一目标重试（复用幂等键）；如仍不确定，确认上一次未执行后再选择新目标重试"] },
  delivery_failed: { retryable: true, hints: ["检查目标会话状态后重试", "或改选其他目标"] },
  no_dispatch_channel: { retryable: false, hints: ["确认本机 Ovis 已连接并启用团队派发通道"] },
  unauthorized_target: { retryable: false, hints: ["选择该机器/工作区已授权的执行者后重试"] },
  preflight_failed: { retryable: false, hints: ["根据预检结果修复目标后重试"] },
};

const failureInfo = (code: string): FailureInfo => FAILURE_INFO[code] ?? FAILURE_INFO.preflight_failed!;
const iso = (): string => new Date().toISOString();

/** Durable Team Desk store: teams + requirement cards in one JSON file under the state dir. */
export class TeamStore {
  private readonly path: string;
  private doc: TeamDocument;
  private readonly sender: TeamDispatchSender | null;
  private readonly prepareRetries = new Map<string, number>();
  private readonly pumping = new Set<string>();
  private readonly inFlight = new Map<string, Promise<TeamOutcome<TeamTask>>>();
  private readonly reservedPanes = new Map<string, string>();
  private readonly dispatchTimeoutMs: number;

  constructor(stateDir: string, sender: TeamDispatchSender | null = null, options: { readonly dispatchTimeoutMs?: number } = {}) {
    this.path = join(stateDir, "team-desk.json");
    this.sender = sender;
    this.dispatchTimeoutMs = options.dispatchTimeoutMs ?? 15_000;
    this.doc = this.read();
    this.doc.queue ??= [];
    this.doc.active ??= {};
    this.doc.delivery_receipts ??= {};
    this.doc.remote_deliveries ??= {};
    // A crash while a send was in flight leaves an uncertain outcome: never resend it automatically.
    for (const receipt of Object.values(this.doc.delivery_receipts)) if (receipt.state === "sending") receipt.state = "unknown";
    for (const delivery of Object.values(this.doc.remote_deliveries)) if (delivery.state === "sending") delivery.state = "unknown";
    // Restart recovery: an active refine whose coordinator never answered is re-queued at the head.
    for (const [teamId, active] of Object.entries(this.doc.active)) {
      const task = this.task(active.task_id);
      if (task !== undefined && task.state === "refining" && task.plan === null
        && !this.doc.queue.some((item) => item.task_id === task.id)) {
        this.doc.queue.unshift({ task_id: task.id, team_id: teamId, version: active.version, rework_note: task.rework_note ?? null, enqueued_at: new Date().toISOString() });
      }
    }
    this.doc.active = {};
    // Orphan refining cards (created before the queue existed, or lost active state) re-enter the queue.
    for (const task of this.doc.tasks) {
      if (task.state === "refining" && task.plan === null && task.archived_at === null
        && !this.doc.queue.some((q) => q.task_id === task.id)
        && !Object.values(this.doc.active).some((a) => a.task_id === task.id)) {
        this.doc.queue.push({ task_id: task.id, team_id: task.team_id, version: task.version ?? 1, rework_note: task.rework_note ?? null, enqueued_at: new Date().toISOString() });
      }
    }
    this.recoverDispatches();
    if (this.doc.queue.length > 0) {
      const timer = setTimeout(() => { for (const team of this.doc.teams) void this.pump(team.id).catch(() => {}); }, 5_000);
      (timer as { unref?: () => void }).unref?.();
    }
  }

  private read(): TeamDocument {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<TeamDocument>;
      if (parsed.version === 1 && Array.isArray(parsed.teams) && Array.isArray(parsed.tasks)) {
        const legacyKeys = Array.isArray(parsed.remote_keys) ? parsed.remote_keys as string[] : [];
        const remoteDeliveries: Record<string, RemoteDelivery> = {};
        for (const key of legacyKeys) remoteDeliveries[key] = { state: "sent", at: iso() };
        if (parsed.remote_deliveries !== undefined && typeof parsed.remote_deliveries === "object" && parsed.remote_deliveries !== null) {
          for (const [key, value] of Object.entries(parsed.remote_deliveries as Record<string, RemoteDelivery>)) {
            if (value !== null && typeof value === "object" && typeof value.state === "string") remoteDeliveries[key] = value;
          }
        }
        return {
          version: 1,
          teams: parsed.teams.map(teamConfigFrom).filter((item): item is TeamConfig => item !== null),
          tasks: parsed.tasks as TeamTask[],
          ...(legacyKeys.length > 0 ? { remote_keys: legacyKeys } : {}),
          queue: Array.isArray(parsed.queue) ? parsed.queue as QueueItem[] : [],
          active: typeof parsed.active === "object" && parsed.active !== null ? parsed.active as Record<string, ActivePrepare> : {},
          delivery_receipts: typeof parsed.delivery_receipts === "object" && parsed.delivery_receipts !== null
            ? parsed.delivery_receipts as Record<string, DeliveryReceipt> : {},
          remote_deliveries: remoteDeliveries,
        };
      }
    } catch { /* first run */ }
    return { version: 1, teams: [], tasks: [], queue: [], active: {}, delivery_receipts: {}, remote_deliveries: {} };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.doc, null, 2));
    renameSync(tmp, this.path);
  }

  /** Convert persisted in-progress dispatch states from a previous process into visible retryable failures. */
  private recoverDispatches(): void {
    const now = iso();
    let changed = false;
    this.doc.tasks = this.doc.tasks.map((task) => {
      const records = task.dispatch_records;
      if (records !== undefined && records.length > 0) {
        let recordChanged = false;
        const recovered = records.map((record) => {
          if (record.state !== "dispatching" && record.state !== "pending") return record;
          recordChanged = true;
          return {
            ...record,
            state: "retryable_failed" as const,
            updated_at: now,
            finished_at: now,
            failure: this.makeFailure("delivery_unknown", "服务重启前派发尚未确认结果；已保留派发标识，可重试同一目标（幂等去重）或改选目标。", record.target, true),
          };
        });
        if (recordChanged) {
          changed = true;
          const next = this.deriveTask({ ...task, dispatch_records: recovered, updated_at: now }, now);
          return next;
        }
        return task;
      }
      if (task.state === "dispatching") {
        changed = true;
        const taskNote = "服务重启前派发状态未完成，已恢复为可重试失败；原始需求和确认版本保持不变。";
        return {
          ...task,
          state: "dispatch_failed",
          note: taskNote,
          updated_at: now,
          activity: [...(task.activity ?? []), { at: now, kind: "recovered", text: "服务重启恢复：派发状态未完成，转为可重试失败" }].slice(-60),
        } satisfies TeamTask;
      }
      return task;
    });
    if (changed) this.save();
  }

  private logActivity(id: string, kind: string, text: string): void {
    const task = this.task(id); if (task === undefined) return;
    const activity = [...(task.activity ?? []), { at: iso(), kind, text }].slice(-60);
    this.replace({ ...task, activity });
  }

  deleteTask(id: string): TeamOutcome<{ deleted: string }> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    this.doc.tasks = this.doc.tasks.filter((t) => t.id !== id);
    this.doc.queue = (this.doc.queue ?? []).filter((q) => q.task_id !== id);
    const activeTeam = Object.entries(this.doc.active ?? {}).find(([, a]) => a.task_id === id)?.[0];
    this.save();
    if (activeTeam !== undefined) this.finishActive(activeTeam, id);
    return { ok: true, value: { deleted: id } };
  }

  private summaryOf(task: TeamTask): TeamDispatchSummary | null {
    const records = task.dispatch_records ?? [];
    if (records.length === 0) return null;
    return {
      total: records.length,
      pending: records.filter((r) => r.state === "pending").length,
      dispatching: records.filter((r) => r.state === "dispatching").length,
      succeeded: records.filter((r) => r.state === "succeeded").length,
      retryable_failed: records.filter((r) => r.state === "retryable_failed").length,
      needs_action: records.filter((r) => r.state === "needs_action").length,
    };
  }

  state(includeArchived = false): { teams: TeamConfig[]; tasks: TeamTask[]; queue: QueueItem[] } {
    const positions = new Map<string, number>();
    (this.doc.queue ?? []).forEach((item, index) => positions.set(item.task_id, index + 1));
    return {
      teams: this.doc.teams,
      tasks: this.doc.tasks
        .filter((task) => includeArchived || task.archived_at === null)
        .map((task) => {
          const active = this.doc.active?.[task.team_id];
          const isActive = active?.task_id === task.id;
          const team = this.doc.teams.find((t) => t.id === task.team_id);
          const paneId = isActive ? (active.pane_id ?? team?.coordinator?.pane_id ?? null) : null;
          return { ...task, version: task.version ?? 1, queue_position: positions.get(task.id) ?? null,
            dispatch_summary: this.summaryOf(task),
            coordinator_status: isActive && paneId !== null && this.sender !== null ? this.sender.paneStatus(paneId) : null,
            coordinator_pane_id: paneId, refine_sent_at: isActive ? active.started_at : null };
        }),
      queue: this.doc.queue ?? [],
    };
  }

  queueList(): QueueItem[] { return this.doc.queue ?? []; }

  cancelQueue(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    this.doc.queue = (this.doc.queue ?? []).filter((item) => item.task_id !== id);
    const next: TeamTask = { ...task, note: "已取消排队，可随时再次请协调员完善。", updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
  }

  moveQueue(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const queue = this.doc.queue ?? [];
    const at = queue.findIndex((item) => item.task_id === id);
    if (at > 0) { const [item] = queue.splice(at, 1); queue.splice(at - 1, 0, item!); this.doc.queue = queue; this.save(); }
    return { ok: true, value: task };
  }

  deleteTeam(id: string): TeamOutcome<{ deleted: string }> {
    if (!this.doc.teams.some((team) => team.id === id)) return fail(404, "team_unknown", `Unknown team ${id}`);
    this.doc.teams = this.doc.teams.filter((team) => team.id !== id);
    this.save();
    return { ok: true, value: { deleted: id } };
  }

  saveTeam(value: unknown): TeamOutcome<TeamConfig> {
    const team = teamConfigFrom(value);
    if (team === null) return fail(400, "invalid_team", "Expected { id, name, coordinator?, executors[] } with discovered agent_id values");
    for (const member of [...(team.coordinator ? [team.coordinator] : []), ...team.executors]) {
      if (resolveReportAgent(member.agent_id) === null) {
        return fail(400, "unknown_agent", `Unknown agent "${member.agent_id}" for member ${member.name}: pick an agent Ovis discovers (Settings → Agents).`);
      }
    }
    const at = this.doc.teams.findIndex((item) => item.id === team.id);
    if (at >= 0) this.doc.teams[at] = team; else this.doc.teams.push(team);
    this.save();
    return { ok: true, value: team };
  }

  createTask(teamId: string, requirement: string, references: readonly string[]): TeamOutcome<TeamTask> {
    if (!this.doc.teams.some((team) => team.id === teamId)) return fail(404, "team_unknown", `Unknown team ${teamId}`);
    if (requirement.trim() === "" || requirement.length > 20000) return fail(400, "invalid_requirement", "Requirement must be 1..20000 characters");
    const now = new Date().toISOString();
    const task: TeamTask = {
      id: `REQ-${randomUUID().slice(0, 8)}`, team_id: teamId, requirement, references,
      state: "refining", plan: null, confirmed_version: null, dispatched_at: null,
      dispatch_target: null, note: null, archived_at: null, version: 1, rework_note: null, created_at: now, updated_at: now,
    };
    this.doc.tasks.push(task);
    this.save();
    this.logActivity(task.id, "created", "需求已创建并入队");
    void this.prepare(task.id).catch(() => { /* note is recorded by prepare itself */ });
    return { ok: true, value: task };
  }

  private task(id: string): TeamTask | undefined {
    return this.doc.tasks.find((item) => item.id === id);
  }

  getTask(id: string): TeamTask | null {
    return this.task(id) ?? null;
  }

  private validateTargetAuthorization(team: TeamConfig | undefined, target: { executor_id: string; machine: string; machine_id?: string; workspace: string; workspace_id?: string }): TeamOutcome<TeamMember> {
    const executor = team?.executors.find((member) => member.id === target.executor_id && member.enabled);
    if (executor === undefined) return fail(400, "executor_unknown", `Executor ${target.executor_id} is not an enabled member of team ${team?.id ?? "?"}`);
    if (executor.workspaces.length > 0) {
      const workspaceAllowed = executor.workspaces.includes(target.workspace)
        || (target.workspace_id !== undefined && (executor.workspaces.includes(target.workspace_id) || executor.workspace_id === target.workspace_id));
      if (!workspaceAllowed) {
        return fail(400, "workspace_not_allowed", `Workspace ${target.workspace} is outside ${executor.name}'s allowed workspaces`);
      }
    }
    // ID wins when both sides have one; a mismatched ID is never rescued by a name match.
    const machineMatches = target.machine_id !== undefined && executor.machine_id !== undefined
      ? target.machine_id === executor.machine_id
      : target.machine === executor.machine;
    if (!machineMatches) {
      return fail(400, "machine_not_allowed", `Machine ${target.machine} is not authorized for executor ${executor.name} (configured machine: ${executor.machine})`);
    }
    return { ok: true, value: executor };
  }

  /** Coordinator submits the completed plan. Validated against the team's enabled executors/workspaces/machines. */
  submitPlan(id: string, value: unknown): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return fail(409, "already_dispatched", "A dispatched card cannot take a new plan; return it for rework first");
    if (task.state === "dispatching") return fail(409, "dispatching", `Task ${id} is dispatching; wait for it to finish before replacing the plan`);
    const echo = value as Record<string, unknown>;
    if (typeof echo.requirement_id !== "string" || echo.requirement_id !== id) {
      return fail(409, "requirement_mismatch", `Plan must echo requirement_id="${id}" exactly; refusing to accept ${JSON.stringify(echo.requirement_id)}`);
    }
    const expectedVersion = task.version ?? 1;
    if (typeof echo.requirement_version !== "number" || !Number.isSafeInteger(echo.requirement_version)) {
      return fail(409, "version_required", `Coordinator plan for ${id} must echo requirement_version=${expectedVersion} as an integer`);
    }
    if (echo.requirement_version !== expectedVersion) {
      return fail(409, "version_mismatch", `Plan is for ${id} v${echo.requirement_version} but the card is at v${expectedVersion}; stale round refused`);
    }
    const plan = teamPlanFrom(value, (task.plan?.version ?? 0) + 1);
    if (plan === null) return fail(400, "invalid_plan", "Expected title, summary, refined_requirement, prompt, executor_id, machine, workspace");
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const primary = this.validateTargetAuthorization(team, plan);
    if (!primary.ok) return primary;
    if (plan.targets !== undefined) {
      const seen = new Set<string>();
      for (let index = 0; index < plan.targets.length; index++) {
        const target = plan.targets[index]!;
        const targetId = target.target_id ?? `t${index + 1}`;
        if (seen.has(targetId)) return fail(400, "duplicate_target", `Duplicate dispatch target id ${targetId}`);
        seen.add(targetId);
        const checked = this.validateTargetAuthorization(team, target);
        if (!checked.ok) return checked;
      }
    }
    const linked: TeamTaskPlan = { ...plan, requirement_id: id, requirement_version: expectedVersion };
    const next: TeamTask = {
      ...task, plan: linked, state: "awaiting_confirm", confirmed_version: null, note: null,
      dispatch_target: null, dispatch_records: [], dispatched_at: null, updated_at: new Date().toISOString(),
    };
    this.replace(next);
    this.logActivity(id, "plan", "协调员已回交方案，待确认");
    this.finishActive(task.team_id, id);
    return { ok: true, value: next };
  }

  /** Active refine finished (plan in or failed): free the coordinator and take the next queued card. */
  private finishActive(teamId: string, taskId: string): void {
    const active = this.doc.active?.[teamId];
    if (active !== undefined && active.task_id === taskId) {
      delete this.doc.active![teamId];
      this.save();
    }
    void this.pump(teamId).catch(() => {});
  }

  /** The person confirms (optionally overriding executor/workspace/model); only then may it dispatch. */
  confirm(id: string, override: { executor_id?: string | undefined; machine?: string | undefined; machine_id?: string | undefined; workspace?: string | undefined; workspace_id?: string | undefined; pane_id?: string | undefined; model?: string | undefined }): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.plan === null) return fail(409, "no_plan", "No completed plan to confirm yet");
    if (task.state === "dispatched") return { ok: true, value: task };
    if (task.state === "dispatching") return fail(409, "dispatching", "This card is dispatching; wait for the result instead of confirming again");
    if ((task.state === "dispatch_failed" || task.state === "needs_action")
      && task.dispatch_records !== undefined && task.dispatch_records.length > 0) {
      return fail(409, "use_retry", "Use retry to recover failed dispatch targets without losing already succeeded targets");
    }
    let plan: TeamTaskPlan = task.plan;
    const targetOverride = override.executor_id !== undefined || override.workspace !== undefined
      || override.workspace_id !== undefined || override.pane_id !== undefined || override.machine !== undefined
      || override.machine_id !== undefined;
    if (targetOverride || override.model !== undefined) {
      const team = this.doc.teams.find((item) => item.id === task.team_id);
      const nextExecutorId = override.executor_id ?? plan.executor_id;
      const nextWorkspace = override.workspace ?? plan.workspace;
      const targetChanged = override.executor_id !== undefined || override.machine !== undefined
        || override.machine_id !== undefined || override.workspace !== undefined || override.workspace_id !== undefined;
      const proposedWorkspaceId = override.workspace_id
        ?? (override.workspace !== undefined || targetChanged ? undefined : plan.workspace_id);
      const nextMachine = override.machine ?? (override.executor_id !== undefined ? (team?.executors.find((m) => m.id === nextExecutorId)?.machine ?? plan.machine) : plan.machine);
      const nextMachineId = override.machine_id ?? (override.machine !== undefined || override.executor_id !== undefined
        ? team?.executors.find((m) => m.id === nextExecutorId)?.machine_id
        : plan.machine_id);
      const authorized = this.validateTargetAuthorization(team, {
        executor_id: nextExecutorId, machine: nextMachine, workspace: nextWorkspace,
        ...(nextMachineId === undefined ? {} : { machine_id: nextMachineId }),
        ...(proposedWorkspaceId === undefined ? {} : { workspace_id: proposedWorkspaceId }),
      });
      if (!authorized.ok) return authorized;
      const executor = authorized.value;
      const nextWorkspaceId = override.workspace_id
        ?? (override.workspace !== undefined
          ? undefined
          : (plan.executor_id === executor.id && plan.machine === executor.machine && plan.workspace === nextWorkspace ? plan.workspace_id : (executor.workspace === nextWorkspace ? executor.workspace_id : undefined)));
      const executorChanged = override.executor_id !== undefined && override.executor_id !== plan.executor_id;
      const workspaceChanged = (override.workspace !== undefined && override.workspace !== plan.workspace)
        || (override.workspace_id !== undefined && override.workspace_id !== plan.workspace_id);
      const machineChanged = (override.machine !== undefined && override.machine !== plan.machine)
        || (override.machine_id !== undefined && override.machine_id !== plan.machine_id)
        || executor.machine !== plan.machine || (executor.machine_id ?? undefined) !== (plan.machine_id ?? undefined);
      const keepPane = !executorChanged && !workspaceChanged && !machineChanged && override.pane_id === undefined;
      const paneId = override.pane_id !== undefined ? override.pane_id : (keepPane ? plan.pane_id : undefined);
      const model = override.model !== undefined ? (override.model.trim() === "" ? undefined : override.model.trim()) : plan.model;
      plan = {
        ...plan, executor_id: executor.id, machine: executor.machine,
        ...(executor.machine_id === undefined ? {} : { machine_id: executor.machine_id }),
        workspace: nextWorkspace,
        ...(nextWorkspaceId === undefined ? {} : { workspace_id: nextWorkspaceId }),
        ...(paneId === undefined ? {} : { pane_id: paneId }),
        ...(model === undefined ? {} : { model }),
        version: plan.version + 1,
      };
      if (plan.targets !== undefined && plan.targets.length === 1) {
        const only = plan.targets[0]!;
        plan = {
          ...plan,
          targets: [{
            ...only, executor_id: executor.id, machine: executor.machine, workspace: nextWorkspace,
            ...(executor.machine_id === undefined ? {} : { machine_id: executor.machine_id }),
            ...(nextWorkspaceId === undefined ? {} : { workspace_id: nextWorkspaceId }),
            ...(paneId === undefined ? {} : { pane_id: paneId }),
            ...(model === undefined ? {} : { model }),
          }],
        };
      }
    }
    const next: TeamTask = { ...task, plan, state: "awaiting_dispatch", confirmed_version: plan.version, note: null, dispatch_records: [], updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
  }

  returnToCoordinator(id: string, reworkNote?: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatching") return fail(409, "dispatching", "Task is dispatching; wait for the result before returning it");
    const note = reworkNote?.trim() ? reworkNote.trim().slice(0, 4000) : (task.rework_note ?? null);
    const queue = this.doc.queue ?? [];
    const queued = queue.find((item) => item.task_id === id);
    if (queued !== undefined) {
      // Already waiting: merge the rework feedback into its queue slot, never queue twice.
      queued.rework_note = note;
      queued.version = (task.version ?? 1) + 1;
      const next: TeamTask = { ...task, state: "refining", version: queued.version, rework_note: note, confirmed_version: null, dispatch_records: [], updated_at: new Date().toISOString() };
      this.replace(next);
      return { ok: true, value: next };
    }
    const active = this.doc.active?.[task.team_id];
    const version = (task.version ?? 1) + 1;
    const next: TeamTask = {
      ...task, state: "refining", version, rework_note: note, confirmed_version: null,
      dispatched_at: null, dispatch_target: null, dispatch_records: [], updated_at: new Date().toISOString(),
    };
    this.replace(next);
    if (active !== undefined && active.task_id === id) {
      // Mid-refine rework: queue the new round behind the current one; it runs when this round lands.
      queue.push({ task_id: id, team_id: task.team_id, version, rework_note: note, enqueued_at: new Date().toISOString() });
      this.doc.queue = queue;
      this.save();
      return { ok: true, value: next };
    }
    void this.prepare(id).catch(() => { /* recorded */ });
    return { ok: true, value: next };
  }

  archive(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const next: TeamTask = { ...task, archived_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
  }

  /**
   * Enqueue a refining card for the coordinator. One active refine per team;
   * the rest wait FIFO with a visible queue position instead of erroring.
   */
  async prepare(id: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched" && task.confirmed_version !== null) return fail(409, "already_dispatched", "A dispatched card needs no coordinator; return it for rework first");
    const queue = this.doc.queue ?? [];
    if (!queue.some((item) => item.task_id === id)) {
      queue.push({ task_id: id, team_id: task.team_id, version: task.version ?? 1, rework_note: task.rework_note ?? null, enqueued_at: new Date().toISOString() });
      this.doc.queue = queue;
      this.save();
    }
    void this.pump(task.team_id).catch(() => {});
    const current = this.task(id) ?? task;
    const position = (this.doc.queue ?? []).findIndex((item) => item.task_id === id);
    return { ok: true, value: { ...current, queue_position: position >= 0 ? position + 1 : null } };
  }

  /** Take the head of the team's queue when the coordinator is free and send the injection packet. */
  async pump(teamId: string): Promise<void> {
    if (this.pumping.has(teamId)) return;
    this.pumping.add(teamId);
    try { await this.pumpInner(teamId); } finally { this.pumping.delete(teamId); }
  }

  private async pumpInner(teamId: string): Promise<void> {
    this.doc.queue ??= [];
    this.doc.active ??= {};
    if (this.doc.active[teamId] !== undefined) return;
    const head = this.doc.queue.find((item) => item.team_id === teamId);
    if (head === undefined) return;
    const task = this.task(head.task_id);
    if (task === undefined || task.archived_at !== null) {
      this.doc.queue = this.doc.queue.filter((item) => item !== head);
      this.save();
      return this.pumpInner(teamId);
    }
    const team = this.doc.teams.find((item) => item.id === teamId);
    const coordinator = team?.coordinator ?? null;
    const setNote = (text: string): void => {
      const current = this.task(head.task_id);
      if (current !== undefined && current.state === "refining") {
        this.replace({ ...current, note: text, updated_at: new Date().toISOString() });
      }
    };
    if (team === undefined || coordinator === null || !coordinator.enabled) {
      setNote("团队还没有启用的协调员——在团队配置里选一个，需求会排队等待。");
      return;
    }
    const version = head.version;
    const prompt = [
      `[Ovis 协调员注入包] 你是团队「${team.name}」的协调员。职责：完善需求、推荐执行者与工作区；边界：只完善不派发、确认前不改目标项目、不用聊天文本交方案。`,
      `这是独立需求 ${task.id}（第 ${version} 版），与你之前处理过的任何需求无关，不要引用、合并或串用其他需求的内容。`,
      `原始需求：${task.requirement}`,
      ...(task.references.length > 0 ? [`参考资料：${task.references.join(" | ")}`] : []),
      ...(head.rework_note ? [`返工意见（本轮必须解决）：${head.rework_note}`] : []),
      ...(task.plan !== null ? [`上一版方案（供返工对照，不要照抄）：${JSON.stringify({ title: task.plan.title, summary: task.plan.summary, executor_id: task.plan.executor_id, workspace: task.plan.workspace })}`] : []),
      `团队可用执行者（只能推荐启用的，工作区须在其允许范围）：${JSON.stringify(team.executors.filter((m) => m.enabled).map((m) => ({ id: m.id, name: m.name, agent_id: m.agent_id, machine: m.machine, capabilities: m.capabilities, workspaces: m.workspaces })))}`,
      `只读调查必要上下文后，把结构化方案写成 JSON 文件并回交：ovis task submit-plan ${task.id} --file <plan.json>`,
      `plan.json 字段：title, summary, refined_requirement, prompt（完整执行提示词）, constraints[], acceptance[], executor_id, machine, workspace, 以及必须原样回显的 requirement_id: "${task.id}", requirement_version: ${version}（版本对不上会被拒绝，防串需求）。`,
      `无法确定的关键事项写进 summary 说明，不要猜。回交后停下等用户确认。`,
    ].join("\n");
    const sent = await this.sendToMember(coordinator, prompt, `prepare:${task.id}:v${version}`);
    if (!sent.ok) {
      const attempts = (this.prepareRetries.get(task.id) ?? 0) + 1;
      this.prepareRetries.set(task.id, attempts);
      setNote(`协调员 ${coordinator.name} 暂时联系不上（${sent.reason ?? "unavailable"}），需求在队列中等待，恢复后自动继续。`);
      if (attempts <= 120) {
        const timer = setTimeout(() => { void this.pump(teamId).catch(() => {}); }, 30_000);
        (timer as { unref?: () => void }).unref?.();
      }
      return;
    }
    this.prepareRetries.delete(task.id);
    this.doc.queue = this.doc.queue.filter((item) => item !== head);
    this.doc.active[teamId] = { task_id: task.id, version, started_at: new Date().toISOString(), ...(sent.pane_id ?? coordinator.pane_id ? { pane_id: sent.pane_id ?? coordinator.pane_id } : {}) };
    this.logActivity(task.id, "sent", `已发送完善请求给协调员 ${coordinator.name}`);
    this.save();
    const current = this.task(task.id);
    if (current !== undefined) this.replace({ ...current, note: null, updated_at: new Date().toISOString() });
    // Watchdog: coordinator session goes idle without submitting -> free the slot for the next card.
    const watchdog = setInterval(() => {
      const active = this.doc.active?.[teamId];
      if (active === undefined || active.task_id !== task.id) { clearInterval(watchdog); return; }
      const started = Date.parse(active.started_at);
      const paneId = coordinator.pane_id;
      const status = paneId !== undefined && this.sender !== null ? this.sender.paneStatus(paneId) : null;
      const idleMs = Date.now() - started;
      if (status !== null && status !== "working" && status !== "blocked" && idleMs > 2 * 60_000 && !active.resent) {
        active.resent = true; this.save();
        const stuck = this.task(task.id);
        if (stuck !== undefined && stuck.state === "refining") {
          this.replace({ ...stuck, note: "协调员会话空闲超过 2 分钟未处理，已自动重发完善请求；仍无响应可点「再次请协调员完善」或删除卡片。", updated_at: new Date().toISOString() });
          this.logActivity(task.id, "resent", "协调员空闲未响应，自动重发完善请求");
        }
        void this.sendToMember(coordinator, prompt, `prepare:${task.id}:v${version}:resend`).catch(() => {});
      }
      if (status === "working" && idleMs > 15 * 60_000) {
        const cur = this.task(task.id);
        if (cur !== undefined && cur.state === "refining" && !(cur.note ?? "").includes("处理较久")) {
          this.replace({ ...cur, note: "协调员工作中，处理较久（超过 15 分钟），可继续等待或退回重排。", updated_at: new Date().toISOString() });
        }
      }
      const idleLong = status !== null && status !== "working" && status !== "blocked" && Date.now() - started > 10 * 60_000;
      if (idleLong || Date.now() - started > 60 * 60_000) {
        clearInterval(watchdog);
        const stuck = this.task(task.id);
        if (stuck !== undefined && stuck.state === "refining") {
          this.replace({ ...stuck, note: "协调员这一轮没有回交方案，已释放队列；可再次请协调员完善。", updated_at: new Date().toISOString() });
        }
        this.finishActive(teamId, task.id);
      }
    }, 30_000);
    (watchdog as { unref?: () => void }).unref?.();
  }

  private senderPeers(): readonly { readonly id: string; readonly name: string; readonly url: string; readonly token: string }[] {
    return this.sender?.peers?.() ?? [];
  }

  private routeFor(target: { readonly machine: string; readonly machine_id?: string | undefined }) {
    return resolveMachineRoute(target, this.sender?.localMachineNames() ?? [], this.senderPeers());
  }

  private peerOf(route: { readonly ok: true; readonly kind: "peer"; readonly peer: MachinePeerLike }) {
    return this.senderPeers().find((peer) => peer.id === route.peer.id);
  }

  private reservationKey(target: { readonly machine: string; readonly machine_id?: string | undefined }, paneId: string): string {
    const route = this.sender === null ? null : this.routeFor(target);
    const machine = route?.ok ? (route.kind === "local" ? "local" : `peer:${route.peer.id}`) : (target.machine_id ?? target.machine);
    return `${machine}\0${paneId}`;
  }

  private reservePane(key: string, owner: string): boolean {
    const existing = this.reservedPanes.get(key);
    if (existing !== undefined && existing !== owner) return false;
    this.reservedPanes.set(key, owner);
    return true;
  }

  private releasePane(key: string, owner: string): void {
    if (this.reservedPanes.get(key) === owner) this.reservedPanes.delete(key);
  }

  /** Validate a pane on this PC against the expected workspace/agent and ready status. */
  private validatePaneLocal(paneId: string, target: { machine?: string; machine_id?: string; workspace?: string; workspace_id?: string; agent_id?: string }): { ok: true } | { ok: false; code: string; message: string } {
    if (this.sender === null) return { ok: false, code: "no_dispatch_channel", message: "no dispatch channel on this PC" };
    if (this.sender.validatePane !== undefined) {
      const result = this.sender.validatePane(paneId, target);
      if (!result.ok) return { ok: false, code: result.code ?? "preflight_failed", message: result.reason ?? "目标会话校验失败" };
      const readiness = paneReadiness(result.status ?? this.sender.paneStatus(paneId), paneId);
      if (!readiness.ok) return { ok: false, code: readiness.code, message: readiness.message };
      return { ok: true };
    }
    const readiness = paneReadiness(this.sender.paneStatus(paneId), paneId);
    if (!readiness.ok) return { ok: false, code: readiness.code, message: readiness.message };
    return { ok: true };
  }

  private async readModelForTarget(target: TeamDispatchTarget, paneId: string): Promise<TeamModelStateResult> {
    const route = this.routeFor(target);
    if (!route.ok) return { ok: false, code: route.code, message: route.message };
    if (route.kind === "local") {
      if (this.sender?.readModel === undefined) {
        return { ok: false, code: "model_unavailable", message: "当前派发通道不支持模型预检，无法确认模型可用性" };
      }
      try {
        return await this.sender.readModel(paneId);
      } catch (error) {
        return { ok: false, code: "model_unavailable", message: `模型预检失败：${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const peer = this.peerOf(route);
    if (peer === undefined) return { ok: false, code: "machine_offline", message: "目标机器未连接，无法校验模型" };
    try {
      const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/pane/model?pane_id=${encodeURIComponent(paneId)}`, {
        headers: { authorization: `Bearer ${peer.token}` },
        signal: AbortSignal.timeout(this.dispatchTimeoutMs),
      });
      const body = await response.json().catch(() => null) as {
        models?: { id?: unknown }[]; current?: { model?: unknown }; error?: { code?: unknown; message?: unknown };
      } | null;
      if (!response.ok) {
        const message = typeof body?.error?.message === "string" && body.error.message !== "" ? body.error.message : `peer model probe answered ${response.status}`;
        return { ok: false, code: "model_unavailable", message };
      }
      const models = Array.isArray(body?.models)
        ? body.models.filter((item): item is { id: string } => item !== null && typeof item === "object" && typeof item.id === "string").map((item) => ({ id: item.id }))
        : [];
      const currentModel = typeof body?.current?.model === "string" ? body.current.model : null;
      return { ok: true, models, currentModel };
    } catch (error) {
      return { ok: false, code: "model_unavailable", message: `远端模型预检失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async checkModelForTarget(target: TeamDispatchTarget, paneId: string | undefined): Promise<{ ok: boolean; code?: string; message?: string; check: TeamPreflightCheck; state?: TeamModelStateResult }> {
    const model = target.model?.trim() ?? "";
    if (model === "") return { ok: true, check: { name: "model", ok: true, message: "未指定模型" } };
    if (paneId === undefined) {
      const message = `未选定会话，无法校验目标模型 ${model}`;
      return { ok: false, code: "model_unavailable", message, check: { name: "model", ok: false, code: "model_unavailable", message } };
    }
    const state = await this.readModelForTarget(target, paneId);
    if (!state.ok) {
      const code = state.code ?? "model_unavailable";
      const message = state.message ?? `无法校验目标模型 ${model}`;
      return { ok: false, code, message, check: { name: "model", ok: false, code, message } };
    }
    const offered = state.currentModel?.trim() === model || (state.models ?? []).some((item) => item.id === model);
    if (!offered) {
      const list = (state.models ?? []).map((item) => item.id).join(", ");
      const message = `会话不提供模型 ${model}${list === "" ? "" : `（可选：${list}）`}`;
      return { ok: false, code: "model_unavailable", message, check: { name: "model", ok: false, code: "model_unavailable", message } };
    }
    return { ok: true, state, check: { name: "model", ok: true, message: `模型 ${model} 已由会话确认` } };
  }

  /** Apply the model through the existing /api/pane/model path before sending any prompt. */
  private async ensureModelForTarget(target: TeamDispatchTarget, paneId: string): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    const model = target.model?.trim() ?? "";
    if (model === "") return { ok: true };
    const checked = await this.checkModelForTarget(target, paneId);
    if (!checked.ok) return { ok: false, code: checked.code ?? "model_unavailable", message: checked.message ?? "模型校验失败" };
    if (checked.state?.currentModel?.trim() === model) return { ok: true };
    const route = this.routeFor(target);
    if (!route.ok) return { ok: false, code: route.code, message: route.message };
    if (route.kind === "local") {
      if (this.sender?.changeModel === undefined) return { ok: false, code: "model_unavailable", message: "当前派发通道不支持模型切换" };
      try {
        const changed = await this.sender.changeModel(paneId, model);
        if (changed.ok && changed.applied !== false && (changed.currentModel === undefined || changed.currentModel?.trim() === model)) return { ok: true };
        return { ok: false, code: "model_unavailable", message: changed.message ?? `模型切换未确认（当前 ${changed.currentModel ?? "未知"}）` };
      } catch (error) {
        return { ok: false, code: "model_unavailable", message: `模型切换失败：${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const peer = this.peerOf(route);
    if (peer === undefined) return { ok: false, code: "machine_offline", message: "目标机器未连接，无法切换模型" };
    try {
      const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/pane/model`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${peer.token}` },
        body: JSON.stringify({ pane_id: paneId, model }),
        signal: AbortSignal.timeout(this.dispatchTimeoutMs),
      });
      const body = await response.json().catch(() => null) as { applied?: unknown; current?: { model?: unknown }; error?: { code?: unknown; message?: unknown } } | null;
      if (response.ok && body?.applied === true && body?.current?.model === model) return { ok: true };
      const message = typeof body?.error?.message === "string" && body.error.message !== "" ? body.error.message : `peer model change answered ${response.status}`;
      return { ok: false, code: "model_unavailable", message };
    } catch (error) {
      return { ok: false, code: "model_unavailable", message: `远端模型切换失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** Send text to a member's session: local pane, idle pane in its workspace, or the peer PC that owns it. */
  private async sendToMember(
    member: { machine: string; machine_id?: string; pane_id?: string; workspace_id?: string; workspace?: string; workspaces: readonly string[]; agent_id: string },
    text: string,
    idempotencyKey: string,
  ): Promise<TeamSendResult> {
    if (this.sender === null) return { ok: false, code: "no_dispatch_channel", retryable: false, reason: "no dispatch channel on this PC" };
    const route = this.routeFor({ machine: member.machine, ...(member.machine_id === undefined ? {} : { machine_id: member.machine_id }) });
    if (!route.ok) return { ok: false, code: route.code, retryable: false, reason: route.message };
    const workspace = member.workspace ?? member.workspaces[0];
    if (route.kind === "peer") {
      const peer = this.peerOf(route);
      if (peer === undefined) return { ok: false, code: "machine_offline", retryable: true, reason: `${member.machine} is not a connected peer PC` };
      try {
        const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/team/remote-send`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${peer.token}` },
          body: JSON.stringify({
            pane_id: member.pane_id,
            workspace_id: member.workspace_id,
            workspace,
            agent_id: member.agent_id,
            text, idempotency_key: idempotencyKey,
          }),
          signal: AbortSignal.timeout(this.dispatchTimeoutMs),
        });
        const body = await response.json().catch(() => null) as {
          ok?: boolean; reason?: string; code?: string; retryable?: boolean; pane_id?: string; duplicate?: boolean;
          error?: { code?: string; message?: string };
        } | null;
        if (response.ok && body?.ok) {
          return {
            ok: true,
            ...(body.pane_id === undefined ? {} : { pane_id: body.pane_id }),
            ...(body.duplicate === true ? { duplicate: true } : {}),
          };
        }
        const reason = body?.reason ?? body?.error?.message ?? `peer answered ${response.status}`;
        const bodyCode = body?.code ?? body?.error?.code;
        const isTimeout = response.status === 504 || /timeout|timed out|超时/i.test(reason);
        return {
          ok: false,
          reason,
          code: bodyCode ?? (isTimeout ? "delivery_timeout" : "delivery_failed"),
          ...(body?.retryable === undefined ? {} : { retryable: body.retryable }),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError" || /timed?\s*out|timeout|aborted/i.test(error.message));
        return {
          ok: false,
          code: isTimeout ? "delivery_timeout" : "peer_unreachable",
          retryable: true,
          reason: isTimeout ? `peer delivery timed out (outcome unknown): ${message}` : `peer unreachable: ${message}`,
        };
      }
    }
    const target = {
      machine: member.machine,
      ...(member.machine_id === undefined ? {} : { machine_id: member.machine_id }),
      ...(workspace === undefined || workspace === "" ? {} : { workspace }),
      ...(member.workspace_id === undefined ? {} : { workspace_id: member.workspace_id }),
      agent_id: member.agent_id,
    };
    let paneId = member.pane_id ?? null;
    if (paneId !== null) {
      const validation = this.validatePaneLocal(paneId, target);
      if (!validation.ok) return { ok: false, code: validation.code, retryable: false, reason: validation.message };
    } else {
      paneId = this.sender.idlePane(member.workspace_id, workspace ?? "", member.agent_id);
      if (paneId === null) return { ok: false, code: "session_missing", retryable: false, reason: `no idle ${member.agent_id} session found` };
      const validation = this.validatePaneLocal(paneId, target);
      if (!validation.ok) return { ok: false, code: validation.code, retryable: false, reason: validation.message };
    }
    const sent = await this.sender.send(paneId, text);
    return sent.ok
      ? { ok: true, pane_id: paneId }
      : { ok: false, reason: sent.reason ?? "send failed", ...(sent.code === undefined ? {} : { code: sent.code }), ...(sent.retryable === undefined ? {} : { retryable: sent.retryable }) };
  }

  /**
   * A peer PC asks this PC to deliver text to a local session (cross-PC dispatch /
   * coordinator prepare). Idempotency keys are remembered so retries never re-send;
   * a crash mid-send records an uncertain outcome instead of risking a duplicate.
   */
  async remoteSend(value: { pane_id?: string | undefined; workspace_id?: string | undefined; workspace?: string | undefined; agent_id?: string | undefined; text?: string | undefined; idempotency_key?: string | undefined }): Promise<{ ok: boolean; reason?: string; code?: string; retryable?: boolean; pane_id?: string; duplicate?: boolean }> {
    if (typeof value.text !== "string" || value.text === "" || value.text.length > 60000) return { ok: false, reason: "text required (1..60000)", code: "invalid_text", retryable: false };
    const key = value.idempotency_key;
    const deliveries = this.doc.remote_deliveries ??= {};
    if (key !== undefined) {
      const existing = deliveries[key];
      if (existing !== undefined) {
        if (existing.state === "sent") return { ok: true, duplicate: true };
        if (existing.state === "sending" || existing.state === "unknown") {
          return { ok: false, code: "delivery_unknown", retryable: true, reason: "previous delivery outcome unknown; refusing duplicate send" };
        }
      }
    }
    if (this.sender === null) return { ok: false, reason: "no dispatch channel on this PC", code: "no_dispatch_channel", retryable: false };
    const target = {
      ...(value.workspace === undefined || value.workspace === "" ? {} : { workspace: value.workspace }),
      ...(value.workspace_id === undefined ? {} : { workspace_id: value.workspace_id }),
      ...(value.agent_id === undefined ? {} : { agent_id: value.agent_id }),
    };
    let paneId = value.pane_id ?? null;
    if (paneId !== null) {
      // An explicit pane is authoritative: never fall back to another idle session.
      const validation = this.validatePaneLocal(paneId, target);
      if (!validation.ok) return { ok: false, code: validation.code, retryable: false, reason: validation.message };
    } else {
      if (value.agent_id === undefined || value.agent_id === "") {
        return { ok: false, reason: "agent_id is required when pane_id is omitted", code: "session_missing", retryable: false };
      }
      paneId = this.sender.idlePane(value.workspace_id, value.workspace ?? "", value.agent_id);
      if (paneId === null) return { ok: false, reason: "no idle target session on this PC", code: "session_missing", retryable: false };
      const validation = this.validatePaneLocal(paneId, target);
      if (!validation.ok) return { ok: false, code: validation.code, retryable: false, reason: validation.message };
    }
    const owner = key ?? `remote:${randomUUID()}`;
    const reservationKey = `local\0${paneId}`;
    if (!this.reservePane(reservationKey, `remote:${owner}`)) {
      return { ok: false, reason: `target session ${paneId} is receiving another delivery`, code: "session_busy", retryable: true };
    }
    try {
      for (const [otherKey, other] of Object.entries(deliveries)) {
        if (otherKey !== key && other.state === "sending" && other.pane_id === paneId) {
          return { ok: false, reason: `target session ${paneId} is receiving another delivery`, code: "session_busy", retryable: true };
        }
      }
      if (key !== undefined) {
        deliveries[key] = { state: "sending", pane_id: paneId, at: iso() };
        this.save();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let sent: { ok: boolean; reason?: string; code?: string; retryable?: boolean };
      try {
        const timeout = new Promise<{ ok: false; code: string; retryable: boolean; reason: string }>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve({ ok: false, code: "delivery_timeout", retryable: true, reason: `remote send timed out after ${this.dispatchTimeoutMs}ms (outcome unknown)` });
          }, this.dispatchTimeoutMs);
          (timer as { unref?: () => void }).unref?.();
        });
        const sending = Promise.resolve()
          .then(() => this.sender!.send(paneId, value.text!))
          .catch((error) => ({ ok: false as const, code: "delivery_unknown", retryable: true, reason: error instanceof Error ? error.message : String(error) }));
        sent = await Promise.race([sending, timeout]);
        if (timer !== undefined) clearTimeout(timer);
      } catch (error) {
        if (timer !== undefined) clearTimeout(timer);
        sent = { ok: false, code: "delivery_unknown", retryable: true, reason: error instanceof Error ? error.message : String(error) };
      }
      if (!sent.ok) {
        const code = sent.code ?? (sent.retryable === true || sent.retryable === undefined ? "delivery_unknown" : "delivery_failed");
        const ambiguous = timedOut || code === "delivery_timeout" || code === "delivery_unknown";
        if (key !== undefined) {
          if (ambiguous) deliveries[key] = { state: "unknown", pane_id: paneId, at: iso() };
          else delete deliveries[key];
          this.save();
        }
        return { ...sent, code, retryable: sent.retryable ?? true };
      }
      if (key !== undefined) {
        deliveries[key] = { state: "sent", pane_id: paneId, at: iso() };
        this.doc.remote_keys = [...(this.doc.remote_keys ?? []).filter((item) => item !== key), key].slice(-500);
        this.save();
      }
      return { ok: true, pane_id: paneId };
    } finally {
      this.releasePane(reservationKey, `remote:${owner}`);
    }
  }

  private makeFailure(code: string, message: string, target: TeamDispatchTarget, retryable?: boolean, at = iso()): TeamDispatchFailure {
    const info = failureInfo(code);
    return {
      code, message, at, target,
      retryable: retryable ?? info.retryable,
      hints: info.hints,
    };
  }

  private planTargets(task: TeamTask, plan: TeamTaskPlan): TeamDispatchTarget[] {
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const targetOf = (value: { target_id?: string; executor_id: string; machine: string; machine_id?: string; workspace: string; workspace_id?: string; pane_id?: string; model?: string }, index: number): TeamDispatchTarget => {
      const executor = team?.executors.find((member) => member.id === value.executor_id);
      const sameExecutor = executor !== undefined && executor.id === value.executor_id;
      const sameMachine = sameExecutor && (value.machine_id !== undefined && executor.machine_id !== undefined
        ? value.machine_id === executor.machine_id
        : value.machine === executor.machine);
      const sameWorkspace = sameExecutor && (value.workspace_id !== undefined && executor.workspace_id !== undefined
        ? value.workspace_id === executor.workspace_id && (executor.workspace === undefined || value.workspace === executor.workspace)
        : value.workspace === executor.workspace);
      const paneId = value.pane_id ?? (sameExecutor && sameWorkspace ? executor.pane_id : undefined);
      const workspaceId = value.workspace_id ?? (sameWorkspace ? executor.workspace_id : undefined);
      const machineId = value.machine_id ?? (sameExecutor && sameMachine ? executor.machine_id : undefined);
      const model = value.model ?? (sameExecutor ? executor.model : undefined);
      return {
        target_id: value.target_id ?? `t${index + 1}`,
        executor_id: value.executor_id,
        ...(executor === undefined ? {} : { agent_id: executor.agent_id }),
        machine: value.machine,
        ...(machineId === undefined ? {} : { machine_id: machineId }),
        workspace: value.workspace,
        ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
        ...(paneId === undefined ? {} : { pane_id: paneId }),
        ...(model === undefined ? {} : { model }),
      };
    };
    if (plan.targets !== undefined && plan.targets.length > 0) {
      return plan.targets.map((target, index) => targetOf(target, index));
    }
    return [targetOf(plan, 0)];
  }

  private newRecord(task: TeamTask, plan: TeamTaskPlan, target: TeamDispatchTarget): TeamDispatchRecord {
    const now = iso();
    const dispatchId = `${task.id}:v${plan.version}:${target.target_id}`;
    return {
      dispatch_id: dispatchId,
      target_id: target.target_id,
      idempotency_key: `dispatch:${dispatchId}:a1:${randomUUID().slice(0, 8)}`,
      target,
      state: "pending",
      attempt: 1,
      started_at: now,
      updated_at: now,
    };
  }

  private applyRecordPatch(record: TeamDispatchRecord, patch: {
    target?: TeamDispatchTarget; idempotency_key?: string; state?: TeamDispatchRecord["state"]; attempt?: number;
    started_at?: string; updated_at?: string; finished_at?: string | null; pane_id?: string | null;
    failure?: TeamDispatchFailure | null; preflight?: TeamPreflightResult;
  }): TeamDispatchRecord {
    const finished_at = patch.finished_at === null ? undefined : (patch.finished_at ?? record.finished_at);
    const pane_id = patch.pane_id === null ? undefined : (patch.pane_id ?? record.pane_id);
    const failure = patch.failure === null ? undefined : (patch.failure ?? record.failure);
    const preflight = patch.preflight ?? record.preflight;
    return {
      dispatch_id: record.dispatch_id,
      target_id: record.target_id,
      idempotency_key: patch.idempotency_key ?? record.idempotency_key,
      target: patch.target ?? record.target,
      state: patch.state ?? record.state,
      attempt: patch.attempt ?? record.attempt,
      started_at: patch.started_at ?? record.started_at,
      updated_at: patch.updated_at ?? iso(),
      ...(finished_at === undefined ? {} : { finished_at }),
      ...(pane_id === undefined ? {} : { pane_id }),
      ...(failure === undefined ? {} : { failure }),
      ...(preflight === undefined ? {} : { preflight }),
    };
  }

  private updateRecord(taskId: string, dispatchId: string, updater: (record: TeamDispatchRecord) => TeamDispatchRecord): TeamTask | undefined {
    const task = this.task(taskId);
    if (task === undefined) return undefined;
    const records = (task.dispatch_records ?? []).map((record) => record.dispatch_id === dispatchId ? updater(record) : record);
    const next: TeamTask = { ...task, dispatch_records: records, updated_at: iso() };
    this.replace(next);
    return next;
  }

  private finishRecord(taskId: string, dispatchId: string, patch: Parameters<TeamStore["applyRecordPatch"]>[1]): TeamTask | undefined {
    const task = this.task(taskId);
    if (task === undefined) return undefined;
    const now = iso();
    const records = (task.dispatch_records ?? []).map((record) => record.dispatch_id === dispatchId
      ? this.applyRecordPatch(record, { updated_at: now, ...patch }) : record);
    const next = this.deriveTask({ ...task, dispatch_records: records }, now);
    this.replace(next);
    return next;
  }

  private deriveTask(task: TeamTask, now = iso()): TeamTask {
    const records = task.dispatch_records ?? [];
    if (records.length === 0) return { ...task, updated_at: now };
    let state: TeamTaskState;
    if (records.every((record) => record.state === "succeeded")) state = "dispatched";
    else if (records.some((record) => record.state === "dispatching" || record.state === "pending")) state = "dispatching";
    else if (records.some((record) => record.state === "needs_action")) state = "needs_action";
    else if (records.some((record) => record.state === "retryable_failed")) state = "dispatch_failed";
    else state = "awaiting_dispatch";
    const succeeded = records.filter((record) => record.state === "succeeded");
    const failed = records.find((record) => record.state === "needs_action")
      ?? records.find((record) => record.state === "retryable_failed");
    const primary = succeeded.find((record) => record.target_id === "t1") ?? succeeded[0];
    const note = failed?.failure !== undefined
      ? `${failed.target.machine} / ${failed.target.workspace}: ${failed.failure.message}` : null;
    const allDone = state === "dispatched";
    return {
      ...task,
      state,
      note,
      dispatch_summary: this.summaryOf(task),
      dispatched_at: allDone ? (task.dispatched_at ?? now) : null,
      dispatch_target: primary === undefined ? task.dispatch_target : {
        machine: primary.target.machine, workspace: primary.target.workspace,
        ...(primary.pane_id === undefined ? {} : { pane_id: primary.pane_id }),
      },
      updated_at: now,
    };
  }

  /** Live preflight for one target. Uses the host probe when provided, otherwise the generic sender capabilities. */
  async preflightTarget(target: TeamDispatchTarget, executor: TeamMember | undefined, team: TeamConfig | undefined): Promise<TeamPreflightResult> {
    const checkedAt = iso();
    const ctx: TeamPreflightContext = {
      agent_id: target.agent_id ?? executor?.agent_id ?? "",
      ...(executor?.name === undefined ? {} : { executor_name: executor.name }),
      ...(executor?.pane_id === undefined ? {} : { executor_pane_id: executor.pane_id }),
      ...(executor?.start_command === undefined ? {} : { start_command: executor.start_command }),
      session_policy: executor?.session_policy ?? "reuse_idle",
      allow_reuse_idle: executor?.session_policy === "reuse_idle" || (team?.preferences.reuse_idle_session ?? true),
      allow_new_session: executor?.session_policy === "create" || (team?.preferences.allow_new_session ?? true),
    };
    const probe: TeamPreflightTarget = {
      ...(target.executor_id === undefined ? {} : { executor_id: target.executor_id }),
      ...(ctx.agent_id === "" ? {} : { agent_id: ctx.agent_id }),
      machine: target.machine,
      ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
      workspace: target.workspace,
      ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
      ...(target.pane_id === undefined ? {} : { pane_id: target.pane_id }),
      ...(target.model === undefined ? {} : { model: target.model }),
      ...(ctx.start_command === undefined ? {} : { start_command: ctx.start_command }),
    };
    let result: TeamPreflightResult;
    if (this.sender?.preflight !== undefined) {
      try {
        const raw = await this.sender.preflight(probe, ctx);
        result = {
          ...raw,
          checks: Array.isArray(raw.checks) ? raw.checks : [],
          checked_at: raw.checked_at ?? checkedAt,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = {
          ok: false, checked_at: checkedAt, code: "preflight_failed",
          message: `预检探针异常：${message}`,
          checks: [{ name: "machine", ok: false, code: "preflight_failed", message }],
        };
      }
    } else {
      result = await this.fallbackPreflight(probe, ctx, checkedAt);
    }
    if (!result.ok) return result;
    if ((target.model?.trim() ?? "") === "") return result;
    const modelCheck = await this.checkModelForTarget(target, result.pane_id ?? target.pane_id);
    const checks = [...result.checks, modelCheck.check];
    if (!modelCheck.ok) {
      return {
        ok: false,
        checked_at: result.checked_at ?? checkedAt,
        checks,
        code: modelCheck.code ?? "model_unavailable",
        message: modelCheck.message ?? "模型预检失败",
        retryable: false,
        ...(result.pane_id === undefined ? {} : { pane_id: result.pane_id }),
      };
    }
    return { ...result, checks };
  }

  private async fallbackPreflight(probe: TeamPreflightTarget, ctx: TeamPreflightContext, checkedAt: string): Promise<TeamPreflightResult> {
    const checks: TeamPreflightCheck[] = [];
    const result = (code: string, message: string, retryable?: boolean, paneId?: string): TeamPreflightResult => ({
      ok: false, checked_at: checkedAt, code, message, checks,
      ...(retryable === undefined ? {} : { retryable }),
      ...(paneId === undefined ? {} : { pane_id: paneId }),
    });
    if (this.sender === null) {
      checks.push({ name: "machine", ok: false, code: "no_dispatch_channel", message: "本机没有可用的派发通道" });
      return result("no_dispatch_channel", "No dispatch channel on this PC.");
    }
    const agentId = ctx.agent_id;
    if (agentId === "" || resolveReportAgent(agentId) === null) {
      checks.push({ name: "agent", ok: false, code: "agent_unknown", message: `未知 Agent: ${agentId || "（未配置）"}` });
      return result("agent_unknown", `Executor has no valid agent_id (${agentId || "empty"}).`);
    }
    checks.push({ name: "agent", ok: true, message: `Agent ${agentId} 已配置` });
    const route = this.routeFor(probe);
    if (!route.ok) {
      checks.push({ name: "machine", ok: false, code: route.code, message: route.message });
      return result(route.code, route.message, false);
    }
    checks.push({ name: "machine", ok: true, message: route.kind === "local" ? `本机 ${probe.machine}` : `目标机器 ${probe.machine} 已连接` });
    checks.push({ name: "workspace", ok: true, message: `工作区 ${probe.workspace}（发送前实时校验）` });
    const validationTarget = {
      machine: probe.machine,
      ...(probe.machine_id === undefined ? {} : { machine_id: probe.machine_id }),
      workspace: probe.workspace,
      ...(probe.workspace_id === undefined ? {} : { workspace_id: probe.workspace_id }),
      agent_id: agentId,
    };
    let chosen: string | undefined = probe.pane_id;
    if (chosen !== undefined) {
      const validation = this.validatePaneLocal(chosen, validationTarget);
      if (!validation.ok) {
        checks.push({ name: "session", ok: false, code: validation.code, message: validation.message });
        return result(validation.code, validation.message, false);
      }
      checks.push({ name: "session", ok: true, message: `将使用会话 ${chosen}` });
    } else if (ctx.allow_reuse_idle) {
      const idle = this.sender.idlePane(probe.workspace_id, probe.workspace, agentId);
      if (idle !== null) {
        const validation = this.validatePaneLocal(idle, validationTarget);
        if (!validation.ok) {
          checks.push({ name: "session", ok: false, code: validation.code, message: validation.message });
          return result(validation.code, validation.message, false);
        }
        chosen = idle;
        checks.push({ name: "session", ok: true, message: `将使用会话 ${chosen}` });
      }
    }
    if (chosen === undefined) {
      checks.push({ name: "session", ok: false, code: "session_missing", message: `工作区 ${probe.workspace} 没有可用的空闲 ${agentId} 会话` });
      return result("session_missing", `No idle ${agentId} session in workspace ${probe.workspace}.`, false);
    }
    return { ok: true, checked_at: checkedAt, checks, pane_id: chosen };
  }

  private async preflightForTask(task: TeamTask, plan: TeamTaskPlan, target: TeamDispatchTarget): Promise<TeamPreflightResult> {
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === target.executor_id);
    return this.preflightTarget(target, executor, team);
  }

  /** Run preflight for the task's plan/targets without changing dispatch state or sending anything. */
  async preflightTask(id: string): Promise<TeamOutcome<{ task_id: string; version: number; targets: { target_id: string; target: TeamDispatchTarget; preflight: TeamPreflightResult }[] }>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.plan === null) return fail(409, "no_plan", "No completed plan to preflight yet");
    const plan = task.plan;
    const records = task.dispatch_records !== undefined && task.dispatch_records.length > 0 ? task.dispatch_records : undefined;
    const targets = records !== undefined
      ? records.map((record) => record.target)
      : this.planTargets(task, plan);
    const results = [];
    for (const target of targets) {
      results.push({ target_id: target.target_id, target, preflight: await this.preflightForTask(task, plan, target) });
    }
    return { ok: true, value: { task_id: id, version: plan.version, targets: results } };
  }

  private withDispatchLock(id: string, run: () => Promise<TeamOutcome<TeamTask>>): Promise<TeamOutcome<TeamTask>> {
    const existing = this.inFlight.get(id);
    if (existing !== undefined) return existing;
    const promise = run().finally(() => { this.inFlight.delete(id); });
    this.inFlight.set(id, promise);
    return promise;
  }

  /**
   * Dispatch the confirmed plan version exactly once. Repeating a click while in flight joins
   * the same attempt; a succeeded card returns itself. Failures are recorded per target with a
   * stable dispatch id and idempotency key so retries never duplicate a delivered prompt.
   */
  dispatch(id: string): Promise<TeamOutcome<TeamTask>> {
    return this.withDispatchLock(id, () => this.dispatchInner(id));
  }

  private async dispatchInner(id: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return { ok: true, value: task };
    if (task.state === "dispatching") return { ok: true, value: task };
    if (task.plan === null || task.confirmed_version === null || task.confirmed_version !== task.plan.version) {
      return fail(409, "not_confirmed", "Confirm the completed plan before dispatching");
    }
    const plan = task.plan;
    if (plan.requirement_id !== task.id || plan.requirement_version !== (task.version ?? 1)) {
      return fail(409, "version_mismatch", `Plan version does not match requirement ${task.id} v${task.version ?? 1}; ask the coordinator to resubmit`);
    }
    const targetList = this.planTargets(task, plan);
    let records = task.dispatch_records !== undefined && task.dispatch_records.length > 0
      ? [...task.dispatch_records]
      : targetList.map((target) => this.newRecord(task, plan, target));
    if (task.dispatch_records === undefined || task.dispatch_records.length === 0) {
      const now = iso();
      const next: TeamTask = {
        ...task, dispatch_records: records, state: "dispatching", note: null,
        updated_at: now,
        activity: [...(task.activity ?? []), { at: now, kind: "dispatch_started", text: `派发开始：${records.length} 个目标` }].slice(-60),
      };
      this.replace(next);
    }
    const pending = records.filter((record) => record.state !== "succeeded").map((record) => record.dispatch_id);
    if (pending.length === 0) {
      const final = this.deriveTask(this.task(id)!);
      this.replace(final);
      return { ok: true, value: final };
    }
    const result = await this.runDispatchRecords(id, plan, pending);
    return { ok: true, value: result };
  }

  private async runDispatchRecords(id: string, plan: TeamTaskPlan, dispatchIds: readonly string[]): Promise<TeamTask> {
    for (const dispatchId of dispatchIds) {
      const before = this.task(id);
      const record = before?.dispatch_records?.find((item) => item.dispatch_id === dispatchId);
      if (before === undefined || record === undefined || record.state === "succeeded") continue;
      const now = iso();
      this.updateRecord(id, dispatchId, (current) => this.applyRecordPatch(current, {
        state: "dispatching", started_at: now, updated_at: now, finished_at: null, failure: null,
      }));
      const startedTask = this.task(id);
      if (startedTask !== undefined) this.replace(this.deriveTask(startedTask, now));
      await this.dispatchOne(id, plan, dispatchId);
    }
    const task = this.task(id);
    if (task === undefined) throw new Error(`Task ${id} disappeared during dispatch`);
    const final = this.deriveTask(task);
    this.replace(final);
    return final;
  }

  private async dispatchOne(taskId: string, plan: TeamTaskPlan, dispatchId: string): Promise<void> {
    const task = this.task(taskId);
    if (task === undefined) return;
    const record = task.dispatch_records?.find((item) => item.dispatch_id === dispatchId);
    if (record === undefined) return;
    const target = record.target;
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === target.executor_id);
    const preflight = await this.preflightForTask(task, plan, target);
    if (!preflight.ok) {
      const code = preflight.code ?? "preflight_failed";
      const retryable = preflight.retryable ?? failureInfo(code).retryable;
      const failure = this.makeFailure(code, preflight.message ?? "派发前预检失败", target, retryable);
      this.finishRecord(taskId, dispatchId, {
        state: retryable ? "retryable_failed" : "needs_action",
        finished_at: iso(), failure, preflight,
      });
      this.logActivity(taskId, "dispatch_failed", `目标 ${target.machine}/${target.workspace} 预检失败：${failure.message}`);
      const current = this.task(taskId);
      if (current !== undefined) this.replace(this.deriveTask(current));
      return;
    }
    if (this.sender === null) {
      await this.failRecord(taskId, dispatchId, "no_dispatch_channel", "no dispatch channel on this PC", target, false, preflight);
      return;
    }
    const route = this.routeFor(target);
    if (!route.ok) {
      await this.failRecord(taskId, dispatchId, route.code, route.message, target, false, preflight);
      return;
    }
    const agentId = target.agent_id ?? executor?.agent_id;
    const validationTarget = {
      machine: target.machine,
      ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
      workspace: target.workspace,
      ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
      ...(agentId === undefined ? {} : { agent_id: agentId }),
    };
    const prompt = this.executorPrompt(task, plan);
    const receipts = this.doc.delivery_receipts ??= {};
    if (route.kind === "local") {
      const existingReceipt = receipts[record.idempotency_key];
      if (existingReceipt?.state === "sent") {
        this.completeRecord(taskId, dispatchId, existingReceipt.pane_id ?? record.pane_id, preflight, true);
        return;
      }
      if (existingReceipt?.state === "unknown") {
        const failure = this.makeFailure("delivery_unknown", "上一次投递结果不确定；为避免重复执行，请确认后可换目标或显式新尝试重发。", target, false);
        this.finishRecord(taskId, dispatchId, { state: "needs_action", finished_at: iso(), failure, preflight });
        this.logActivity(taskId, "dispatch_unknown", `目标 ${target.machine}/${target.workspace} 投递结果不确定，已阻止自动重复发送`);
        const current = this.task(taskId);
        if (current !== undefined) this.replace(this.deriveTask(current));
        return;
      }
      let paneId = preflight.pane_id ?? target.pane_id ?? null;
      if (paneId === null && executor !== undefined) {
        const contextAllowsReuse = executor.session_policy === "reuse_idle" || (team?.preferences.reuse_idle_session ?? true);
        if (contextAllowsReuse) paneId = this.sender.idlePane(target.workspace_id ?? executor.workspace_id, target.workspace, executor.agent_id);
      }
      if (paneId === null) {
        await this.failRecord(taskId, dispatchId, "session_missing", `工作区 ${target.workspace} 没有可用的 ${executor?.agent_id ?? agentId ?? "Agent"} 会话`, target, false, preflight);
        return;
      }
      const validation = this.validatePaneLocal(paneId, validationTarget);
      if (!validation.ok) {
        await this.failRecord(taskId, dispatchId, validation.code, validation.message, target, false, preflight);
        return;
      }
      const reservationKey = this.reservationKey(target, paneId);
      if (!this.reservePane(reservationKey, dispatchId)) {
        await this.failRecord(taskId, dispatchId, "session_busy", `会话 ${paneId} 正被其他任务占用`, target, true, preflight);
        return;
      }
      try {
        if ((target.model?.trim() ?? "") !== "") {
          const modelResult = await this.ensureModelForTarget(target, paneId);
          if (!modelResult.ok) {
            await this.failRecord(taskId, dispatchId, modelResult.code, modelResult.message, target, false, preflight);
            return;
          }
        }
        // Final live check immediately before sending: state may have changed since preflight.
        const finalValidation = this.validatePaneLocal(paneId, validationTarget);
        if (!finalValidation.ok) {
          await this.failRecord(taskId, dispatchId, finalValidation.code, finalValidation.message, target, false, preflight);
          return;
        }
        receipts[record.idempotency_key] = { state: "sending", pane_id: paneId, at: iso() };
        this.save();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        try {
          const timeout = new Promise<{ ok: false; code: string; retryable: boolean; reason: string }>((resolve) => {
            timer = setTimeout(() => { timedOut = true; resolve({ ok: false, code: "delivery_timeout", retryable: true, reason: `local send timed out after ${this.dispatchTimeoutMs}ms (outcome unknown)` }); }, this.dispatchTimeoutMs);
            (timer as { unref?: () => void }).unref?.();
          });
          const sent = await Promise.race([
            this.sender.send(paneId, prompt).catch((error) => ({ ok: false as const, code: "delivery_unknown", retryable: true, reason: error instanceof Error ? error.message : String(error) })),
            timeout,
          ]);
          if (timer !== undefined) clearTimeout(timer);
          if (sent.ok) {
            receipts[record.idempotency_key] = { state: "sent", pane_id: paneId, at: iso() };
            this.save();
            this.completeRecord(taskId, dispatchId, paneId, preflight, false);
            return;
          }
          const code = sent.code ?? "delivery_failed";
          if (timedOut || code === "delivery_timeout" || code === "delivery_unknown") {
            receipts[record.idempotency_key] = { state: "unknown", pane_id: paneId, at: iso() };
            this.save();
          } else {
            delete receipts[record.idempotency_key];
            this.save();
          }
          const retryable = sent.retryable ?? failureInfo(code).retryable;
          await this.failRecord(taskId, dispatchId, code, sent.reason ?? "发送失败", target, retryable, preflight);
        } catch (error) {
          if (timer !== undefined) clearTimeout(timer);
          receipts[record.idempotency_key] = { state: "unknown", pane_id: paneId, at: iso() };
          this.save();
          await this.failRecord(taskId, dispatchId, "delivery_unknown", error instanceof Error ? error.message : String(error), target, true, preflight);
        }
      } finally {
        this.releasePane(reservationKey, dispatchId);
      }
      return;
    }
    // Cross-PC dispatch: remote-send remembers the idempotency key on the peer as well.
    if (executor === undefined) {
      await this.failRecord(taskId, dispatchId, "agent_unknown", `执行者 ${target.executor_id} 已不在团队中`, target, false, preflight);
      return;
    }
    const existingReceipt = receipts[record.idempotency_key];
    if (existingReceipt?.state === "sent") {
      this.completeRecord(taskId, dispatchId, existingReceipt.pane_id ?? record.pane_id, preflight, true);
      return;
    }
    if (existingReceipt?.state === "unknown") {
      const failure = this.makeFailure("delivery_unknown", "上一次远端投递结果不确定；为避免重复执行，请确认后可显式新尝试重发。", target, false);
      this.finishRecord(taskId, dispatchId, { state: "needs_action", finished_at: iso(), failure, preflight });
      this.logActivity(taskId, "dispatch_unknown", `目标 ${target.machine}/${target.workspace} 远端投递结果不确定，已阻止自动重复发送`);
      const current = this.task(taskId);
      if (current !== undefined) this.replace(this.deriveTask(current));
      return;
    }
    const paneId = target.pane_id ?? preflight.pane_id ?? null;
    if (paneId === null) {
      await this.failRecord(taskId, dispatchId, "session_missing", `远端工作区 ${target.workspace} 未选定目标会话`, target, false, preflight);
      return;
    }
    const reservationKey = this.reservationKey(target, paneId);
    if (!this.reservePane(reservationKey, dispatchId)) {
      await this.failRecord(taskId, dispatchId, "session_busy", `会话 ${paneId} 正被其他任务占用`, target, true, preflight);
      return;
    }
    try {
      if ((target.model?.trim() ?? "") !== "") {
        const modelResult = await this.ensureModelForTarget(target, paneId);
        if (!modelResult.ok) {
          await this.failRecord(taskId, dispatchId, modelResult.code, modelResult.message, target, false, preflight);
          return;
        }
      }
      // Re-run live target validation immediately before the remote send.
      const recheck = await this.preflightForTask(task, plan, { ...target, pane_id: paneId });
      if (!recheck.ok) {
        const code = recheck.code ?? "preflight_failed";
        const retryable = recheck.retryable ?? failureInfo(code).retryable;
        await this.failRecord(taskId, dispatchId, code, recheck.message ?? "发送前预检失败", target, retryable, recheck);
        return;
      }
      receipts[record.idempotency_key] = { state: "sending", pane_id: paneId, at: iso() };
      this.save();
      const sent = await this.sendToMember(
        {
          ...executor, machine: target.machine,
          ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
          pane_id: paneId,
          ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
          workspace: target.workspace,
        },
        prompt,
        record.idempotency_key,
      );
      if (!sent.ok) {
        const code = sent.code ?? "delivery_failed";
        const ambiguous = code === "delivery_unknown" || code === "delivery_timeout";
        if (ambiguous) {
          receipts[record.idempotency_key] = { state: "unknown", pane_id: paneId, at: iso() };
          this.save();
        } else {
          delete receipts[record.idempotency_key];
          this.save();
        }
        const retryable = sent.retryable ?? failureInfo(code).retryable;
        await this.failRecord(taskId, dispatchId, code, sent.reason ?? "目标机器派发失败", target, retryable, preflight);
        return;
      }
      receipts[record.idempotency_key] = { state: "sent", pane_id: paneId, at: iso() };
      this.save();
      this.completeRecord(taskId, dispatchId, sent.pane_id ?? paneId, preflight, sent.duplicate === true);
    } finally {
      this.releasePane(reservationKey, dispatchId);
    }
  }

  private async failRecord(taskId: string, dispatchId: string, code: string, message: string, target: TeamDispatchTarget, retryable: boolean, preflight?: TeamPreflightResult): Promise<void> {
    const failure = this.makeFailure(code, message, target, retryable);
    this.finishRecord(taskId, dispatchId, {
      state: retryable ? "retryable_failed" : "needs_action",
      finished_at: iso(), failure,
      ...(preflight === undefined ? {} : { preflight }),
    });
    this.logActivity(taskId, "dispatch_failed", `目标 ${target.machine}/${target.workspace} 派发失败：${message}`);
    const current = this.task(taskId);
    if (current !== undefined) this.replace(this.deriveTask(current));
  }

  private completeRecord(taskId: string, dispatchId: string, paneId: string | undefined, preflight: TeamPreflightResult, duplicate: boolean): void {
    const task = this.task(taskId);
    if (task === undefined) return;
    const record = task.dispatch_records?.find((item) => item.dispatch_id === dispatchId);
    if (record === undefined) return;
    this.finishRecord(taskId, dispatchId, {
      state: "succeeded",
      finished_at: iso(),
      ...(paneId === undefined ? {} : { pane_id: paneId }),
      failure: null,
      preflight,
    });
    this.logActivity(taskId, "dispatched", `目标 ${record.target.machine}/${record.target.workspace} 派发成功${duplicate ? "（幂等去重命中，未重复执行）" : ""}${paneId === undefined ? "" : `，会话 ${paneId}`}`);
    const current = this.task(taskId);
    if (current !== undefined) this.replace(this.deriveTask(current));
  }

  /** Retry only failed/pending targets, optionally changing executor/machine/workspace/model for user-chosen targets. */
  retryDispatch(id: string, override: {
    target_id?: string | undefined; executor_id?: string | undefined; machine?: string | undefined; machine_id?: string | undefined;
    workspace?: string | undefined; workspace_id?: string | undefined; pane_id?: string | undefined; model?: string | undefined;
    new_attempt?: boolean | undefined;
  } = {}): Promise<TeamOutcome<TeamTask>> {
    return this.withDispatchLock(id, () => this.retryDispatchInner(id, override));
  }

  private async retryDispatchInner(id: string, override: {
    target_id?: string | undefined; executor_id?: string | undefined; machine?: string | undefined; machine_id?: string | undefined;
    workspace?: string | undefined; workspace_id?: string | undefined; pane_id?: string | undefined; model?: string | undefined;
    new_attempt?: boolean | undefined;
  }): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatching") return { ok: true, value: task };
    if (task.state === "dispatched") return { ok: true, value: task };
    if (task.plan === null || task.confirmed_version === null || task.confirmed_version !== task.plan.version) {
      return fail(409, "not_confirmed", "Confirm the completed plan before dispatching");
    }
    const plan = task.plan;
    if (plan.requirement_id !== task.id || plan.requirement_version !== (task.version ?? 1)) {
      return fail(409, "version_mismatch", `Plan version does not match requirement ${task.id} v${task.version ?? 1}; ask the coordinator to resubmit`);
    }
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    let records = task.dispatch_records !== undefined && task.dispatch_records.length > 0
      ? [...task.dispatch_records]
      : this.planTargets(task, plan).map((target) => this.newRecord(task, plan, target));
    const failed = records.filter((record) => record.state !== "succeeded");
    if (failed.length === 0) return { ok: true, value: task };
    const requestedTarget = override.target_id;
    if (requestedTarget !== undefined && !failed.some((record) => record.target_id === requestedTarget || record.dispatch_id === requestedTarget)) {
      return fail(404, "target_unknown", `No failed dispatch target ${requestedTarget} on ${id}`);
    }
    const hasOverride = override.executor_id !== undefined || override.machine !== undefined || override.machine_id !== undefined
      || override.workspace !== undefined || override.workspace_id !== undefined || override.pane_id !== undefined
      || override.model !== undefined || override.new_attempt === true;
    if (requestedTarget === undefined && failed.length > 1 && hasOverride) {
      return fail(400, "target_required", "Multiple targets failed; pass target_id to change or retry one target at a time");
    }
    const selected = requestedTarget === undefined
      ? failed
      : failed.filter((record) => record.target_id === requestedTarget || record.dispatch_id === requestedTarget);
    const now = iso();
    const changedTargetIds: string[] = [];
    const updatedRecords: TeamDispatchRecord[] = [];
    for (const record of records) {
      if (!selected.some((item) => item.dispatch_id === record.dispatch_id)) { updatedRecords.push(record); continue; }
      let nextTarget: TeamDispatchTarget = record.target;
      if (hasOverride && (override.executor_id !== undefined || override.machine !== undefined || override.machine_id !== undefined
        || override.workspace !== undefined || override.workspace_id !== undefined || override.pane_id !== undefined
        || override.model !== undefined)) {
        const nextExecutorId = override.executor_id ?? record.target.executor_id;
        const nextExecutorCfg = team?.executors.find((member) => member.id === nextExecutorId);
        const nextWorkspace = override.workspace ?? record.target.workspace;
        const workspaceChanged = nextWorkspace !== record.target.workspace
          || (override.workspace_id !== undefined && override.workspace_id !== record.target.workspace_id);
        const nextWorkspaceId = override.workspace_id ?? (workspaceChanged
          ? (nextExecutorCfg !== undefined && nextExecutorCfg.workspace === nextWorkspace ? nextExecutorCfg.workspace_id : undefined)
          : (override.executor_id !== undefined && nextExecutorCfg?.workspace === nextWorkspace && nextExecutorCfg.workspace_id !== undefined
            ? nextExecutorCfg.workspace_id : record.target.workspace_id));
        const nextMachine = override.machine ?? (override.executor_id !== undefined ? (nextExecutorCfg?.machine ?? record.target.machine) : record.target.machine);
        const machineChanged = nextMachine !== record.target.machine
          || (override.machine_id !== undefined && override.machine_id !== record.target.machine_id);
        const nextMachineId = override.machine_id ?? (override.executor_id !== undefined
          ? nextExecutorCfg?.machine_id
          : (machineChanged ? undefined : record.target.machine_id));
        const authorized = this.validateTargetAuthorization(team, {
          executor_id: nextExecutorId, machine: nextMachine, workspace: nextWorkspace,
          ...(nextMachineId === undefined ? {} : { machine_id: nextMachineId }),
          ...(nextWorkspaceId === undefined ? {} : { workspace_id: nextWorkspaceId }),
        });
        if (!authorized.ok) return authorized;
        const executor = authorized.value;
        const executorChanged = executor.id !== record.target.executor_id;
        const paneChanged = override.pane_id !== undefined;
        const paneId = paneChanged ? (override.pane_id!.trim() === "" ? undefined : override.pane_id)
          : (executorChanged || workspaceChanged || machineChanged ? undefined : record.target.pane_id);
        const model = override.model !== undefined ? (override.model.trim() === "" ? undefined : override.model.trim()) : record.target.model;
        nextTarget = {
          target_id: record.target_id,
          executor_id: executor.id,
          agent_id: executor.agent_id,
          machine: executor.machine,
          ...(executor.machine_id === undefined ? {} : { machine_id: executor.machine_id }),
          workspace: nextWorkspace,
          ...(nextWorkspaceId === undefined ? {} : { workspace_id: nextWorkspaceId }),
          ...(paneId === undefined ? {} : { pane_id: paneId }),
          ...(model === undefined ? {} : { model }),
        };
        const changed = nextTarget.executor_id !== record.target.executor_id
          || nextTarget.agent_id !== record.target.agent_id
          || nextTarget.machine !== record.target.machine
          || nextTarget.machine_id !== record.target.machine_id
          || nextTarget.workspace !== record.target.workspace
          || nextTarget.workspace_id !== record.target.workspace_id
          || nextTarget.pane_id !== record.target.pane_id
          || nextTarget.model !== record.target.model;
        if (changed) changedTargetIds.push(record.target_id);
      }
      const targetChanged = nextTarget.executor_id !== record.target.executor_id
        || nextTarget.agent_id !== record.target.agent_id
        || nextTarget.machine !== record.target.machine
        || nextTarget.machine_id !== record.target.machine_id
        || nextTarget.workspace !== record.target.workspace
        || nextTarget.workspace_id !== record.target.workspace_id
        || nextTarget.pane_id !== record.target.pane_id
        || nextTarget.model !== record.target.model;
      const rotateKey = targetChanged || override.new_attempt === true;
      const nextAttempt = record.attempt + 1;
      const idempotencyKey = rotateKey
        ? `dispatch:${record.dispatch_id}:a${nextAttempt}:${randomUUID().slice(0, 8)}`
        : record.idempotency_key;
      updatedRecords.push(this.applyRecordPatch(record, {
        target: nextTarget,
        idempotency_key: idempotencyKey,
        attempt: nextAttempt,
        state: "pending",
        started_at: now,
        updated_at: now,
        finished_at: null,
        failure: null,
      }));
      if (targetChanged || override.new_attempt === true) {
        // Explicit new attempt after an uncertain outcome gets a fresh delivery key, never automatic.
        if (override.new_attempt === true && this.doc.delivery_receipts?.[record.idempotency_key]?.state === "unknown") {
          delete this.doc.delivery_receipts[record.idempotency_key];
        }
      }
    }
    if (changedTargetIds.length > 0) {
      // Keep the confirmed version; only update target fields so a single failed target can recover in place.
      const primaryTarget = updatedRecords.find((record) => record.target_id === "t1")?.target;
      let nextPlan: TeamTaskPlan = plan;
      if (primaryTarget !== undefined) {
        const planTargetFrom = (record: TeamDispatchRecord): TeamPlanTarget => ({
          executor_id: record.target.executor_id,
          machine: record.target.machine,
          workspace: record.target.workspace,
          ...(record.target.machine_id === undefined ? {} : { machine_id: record.target.machine_id }),
          ...(record.target.workspace_id === undefined ? {} : { workspace_id: record.target.workspace_id }),
          ...(record.target.pane_id === undefined ? {} : { pane_id: record.target.pane_id }),
          ...(record.target.model === undefined ? {} : { model: record.target.model }),
        });
        nextPlan = {
          title: plan.title, summary: plan.summary,
          refined_requirement: plan.refined_requirement, prompt: plan.prompt,
          constraints: plan.constraints, acceptance: plan.acceptance,
          executor_id: primaryTarget.executor_id, machine: primaryTarget.machine, workspace: primaryTarget.workspace,
          version: plan.version,
          ...(primaryTarget.machine_id === undefined ? {} : { machine_id: primaryTarget.machine_id }),
          ...(primaryTarget.workspace_id === undefined ? {} : { workspace_id: primaryTarget.workspace_id }),
          ...(primaryTarget.pane_id === undefined ? {} : { pane_id: primaryTarget.pane_id }),
          ...(primaryTarget.model === undefined ? {} : { model: primaryTarget.model }),
          ...(plan.requirement_id === undefined ? {} : { requirement_id: plan.requirement_id }),
          ...(plan.requirement_version === undefined ? {} : { requirement_version: plan.requirement_version }),
          ...(plan.targets === undefined ? {} : {
            targets: plan.targets.map((target, index) => {
              const record = updatedRecords.find((item) => item.target_id === (target.target_id ?? `t${index + 1}`));
              if (record === undefined) {
                return {
                  executor_id: target.executor_id, machine: target.machine, workspace: target.workspace,
                  ...(target.target_id === undefined ? {} : { target_id: target.target_id }),
                  ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
                  ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
                  ...(target.pane_id === undefined ? {} : { pane_id: target.pane_id }),
                  ...(target.model === undefined ? {} : { model: target.model }),
                };
              }
              return {
                ...planTargetFrom(record),
                ...(target.target_id === undefined ? {} : { target_id: target.target_id }),
              };
            }),
          }),
        };
      }
      const next: TeamTask = {
        ...task,
        plan: nextPlan,
        dispatch_records: updatedRecords,
        state: "dispatching",
        note: null,
        updated_at: now,
        activity: [...(task.activity ?? []), { at: now, kind: "dispatch_retry", text: `用户修改目标 ${changedTargetIds.join(", ")} 后重试，确认版本保持 v${plan.version}` }].slice(-60),
      };
      this.replace(next);
    } else {
      const next: TeamTask = {
        ...task,
        dispatch_records: updatedRecords,
        state: "dispatching",
        note: null,
        updated_at: now,
        activity: [...(task.activity ?? []), { at: now, kind: "dispatch_retry", text: `重试失败目标：${selected.map((record) => record.target_id).join(", ")}` }].slice(-60),
      };
      this.replace(next);
    }
    const result = await this.runDispatchRecords(id, plan, selected.map((record) => record.dispatch_id));
    this.logActivitySafely(id, "retry_result", result.state === "dispatched" ? "所有目标已派发成功" : "部分目标仍需处理");
    return { ok: true, value: this.task(id) ?? result };
  }

  private logActivitySafely(id: string, kind: string, text: string): void {
    try { this.logActivity(id, kind, text); } catch { /* best effort */ }
  }

  /** Self-contained executor injection: role, requirement, acceptance, and the linked report-back command. */
  private executorPrompt(task: TeamTask, plan: TeamTaskPlan): string {
    return [
      `[Ovis 执行者注入包] 你是团队需求 ${task.id}（第 ${task.version ?? 1} 版）的执行者。这是独立需求，与其他需求无关。`,
      `原始需求：${task.requirement}`,
      `验收要求：${plan.acceptance.join("；") || "见执行提示词"}`,
      `回报方式：完成/进展/阻塞时用 ovis report "简短内容" --requirement ${task.id} 回报（交付用 --type delivery，需要用户决策加 --action）；不要只在会话里说。`,
      `--- 执行提示词 ---`,
      plan.prompt,
    ].join("\n");
  }

  private replace(task: TeamTask): void {
    const at = this.doc.tasks.findIndex((item) => item.id === task.id);
    if (at >= 0) this.doc.tasks[at] = task;
    this.save();
  }
}
