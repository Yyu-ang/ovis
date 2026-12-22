import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  computePlanDiff,
  formatShellCommand,
  hasControlChars,
  isSafeEnvRef,
  redactSensitiveText,
  REWORK_TAGS,
  teamConfigFrom,
  teamMemberFrom,
  teamPlanFrom,
  type CoordinatorProbeResult,
  type DeliveryStatus,
  type PlanDispatchOverrides,
  type ReturnFeedbackInput,
  type ReworkFeedback,
  type TeamAcpPendingPermission,
  type TeamConfig,
  type TeamMember,
  type TeamTask,
  type TeamTaskActivity,
  type TeamTaskPlan,
} from "../../../../packages/protocol/team-desk.ts";
import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";
import { AcpCoordinatorClient, type AcpCoordinatorRunner, type AcpPermissionDecision } from "./acp-coordinator.ts";

export interface TeamMachineOption {
  readonly id: string;
  readonly name: string;
  readonly state: string;
  readonly enabled: boolean;
  readonly error?: string | null;
  readonly workspaces: readonly { readonly id: string; readonly label: string }[];
  readonly panes: readonly {
    readonly pane_id: string;
    readonly workspace_id: string;
    readonly workspace: string;
    readonly agent: string;
    readonly status: string;
  }[];
}

export interface TeamDispatchSender {
  send(paneId: string, prompt: string): Promise<{ ok: boolean; reason?: string }>;
  paneStatus(paneId: string): string | null;
  idlePane(workspaceId: string | undefined, workspace: string, agentId: string): string | null;
  readonly localMachineNames: () => readonly string[];
  peers?: () => readonly { readonly id: string; readonly name: string; readonly url: string; readonly token: string }[];
  createSession?: (workspaceId: string | undefined, workspace: string, label: string, startCommand: string | undefined) => Promise<string | null>;
  changeModel?: (paneId: string, model: string) => Promise<{ ok: boolean; applied?: boolean; code?: string; reason?: string }>;
  machines?: () => readonly TeamMachineOption[];
}

type Fail = { readonly ok: false; readonly status: number; readonly error: { readonly code: string; readonly message: string } };
export type TeamOutcome<T> = { readonly ok: true; readonly value: T } | Fail;
const fail = (status: number, code: string, message: string): Fail => ({ ok: false, status, error: { code, message } });

interface QueueItem { task_id: string; team_id: string; version: number; rework_note: string | null; feedback_id?: string; enqueued_at: string }
interface ActivePrepare { task_id: string; version: number; started_at: string; pane_id?: string; feedback_id?: string; mode?: "session" | "acp"; resent?: boolean }
interface TeamDocument {
  version: 1; teams: TeamConfig[]; tasks: TeamTask[]; remote_keys?: string[];
  queue?: QueueItem[];
  active?: Record<string, ActivePrepare>;
}

const MAX_PLAN_HISTORY = 10;
const MAX_FEEDBACK_HISTORY = 30;
const MAX_ACTIVITY = 80;
const ACKABLE_STATUSES: ReadonlySet<DeliveryStatus> = new Set(["delivered", "acknowledged", "processing"]);
const RETRYABLE_STATUSES: ReadonlySet<DeliveryStatus> = new Set(["failed", "timeout"]);

type PeerInfo = { readonly id: string; readonly name: string; readonly url: string; readonly token: string };
type ResolvedMachine =
  | { readonly ok: true; readonly kind: "local" }
  | { readonly ok: true; readonly kind: "peer"; readonly peer: PeerInfo }
  | { readonly ok: false; readonly code: "machine_not_found" | "machine_conflict"; readonly message: string };

/**
 * Resolve a machine target with ID precedence (aligned with PR #18 targets.ts):
 * an explicit machine_id never falls back to a name match, and ID/name conflicts fail explicitly.
 */
export function resolveTeamMachineRoute(
  target: { readonly machine: string; readonly machine_id?: string | undefined },
  localNames: readonly string[],
  peers: readonly PeerInfo[],
): ResolvedMachine {
  const machineName = target.machine.trim();
  const machineId = target.machine_id?.trim() || undefined;
  const localNameMatches = localNames.includes(machineName);
  const localIdMatches = machineId === "local" || (machineId !== undefined && localNames.includes(machineId));
  const peerNameMatches = peers.filter((peer) => peer.name === machineName);
  if (machineId !== undefined) {
    const peerIdMatches = peers.filter((peer) => peer.id === machineId);
    if (localIdMatches && peerIdMatches.length > 0) {
      return { ok: false, code: "machine_conflict", message: `机器 ID ${machineId} 同时匹配本机与其他机器` };
    }
    if (peerIdMatches.length > 1) {
      return { ok: false, code: "machine_conflict", message: `机器 ID ${machineId} 匹配到多台机器` };
    }
    if (localIdMatches) {
      const nameConflict = peerNameMatches.length > 0 || (machineName !== "" && machineName !== "local" && !localNameMatches);
      if (nameConflict) {
        return { ok: false, code: "machine_conflict", message: `机器 ID ${machineId} 指向本机，但名称 ${target.machine} 指向其他机器` };
      }
      return { ok: true, kind: "local" };
    }
    if (peerIdMatches.length === 1) {
      const peer = peerIdMatches[0]!;
      const otherNameMatches = peerNameMatches.filter((item) => item.id !== peer.id).length > 0 || localNameMatches;
      if (otherNameMatches) {
        return { ok: false, code: "machine_conflict", message: `机器 ID ${machineId} 与名称 ${target.machine} 指向不同机器` };
      }
      return { ok: true, kind: "peer", peer };
    }
    return { ok: false, code: "machine_not_found", message: `未找到 ID 为 ${machineId} 的机器（不会改按名称 ${target.machine} 匹配）` };
  }
  if (localNames.length === 0) return { ok: true, kind: "local" };
  if (localNameMatches && peerNameMatches.length > 0) {
    return { ok: false, code: "machine_conflict", message: `机器名称 ${target.machine} 同时匹配本机与其他机器` };
  }
  if (peerNameMatches.length > 1) {
    return { ok: false, code: "machine_conflict", message: `机器名称 ${target.machine} 匹配到多台机器` };
  }
  if (localNameMatches) return { ok: true, kind: "local" };
  if (peerNameMatches.length === 1) return { ok: true, kind: "peer", peer: peerNameMatches[0]! };
  return { ok: false, code: "machine_not_found", message: `目标机器 ${target.machine} 不存在或未连接` };
}

function isAllowedAgent(member: TeamMember): boolean {
  if (member.mode === "acp" && member.agent_id === "acp" && member.acp !== undefined) return true;
  return resolveReportAgent(member.agent_id) !== null;
}

function sameAcpConfig(a: TeamMember | null, b: TeamMember | null): boolean {
  if (a === null || b === null) return a === b;
  return (a.mode ?? "session") === (b.mode ?? "session")
    && a.enabled === b.enabled
    && a.machine === b.machine
    && (a.machine_id ?? "") === (b.machine_id ?? "")
    && JSON.stringify(a.acp ?? null) === JSON.stringify(b.acp ?? null);
}

/** Durable Team Desk store: teams + requirement cards in one JSON file under the state dir. */
export class TeamStore {
  private readonly path: string;
  private doc: TeamDocument;
  private readonly sender: TeamDispatchSender | null;
  private readonly acp: AcpCoordinatorRunner;
  private readonly prepareRetries = new Map<string, number>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly watchdogs = new Map<string, ReturnType<typeof setInterval>>();
  private readonly pumping = new Set<string>();
  private closed = false;

  constructor(
    stateDir: string,
    sender: TeamDispatchSender | null = null,
    opts: { acpClient?: AcpCoordinatorRunner } = {},
  ) {
    this.path = join(stateDir, "team-desk.json");
    this.sender = sender;
    this.acp = opts.acpClient ?? new AcpCoordinatorClient();
    this.doc = this.read();
    this.doc.queue ??= [];
    this.doc.active ??= {};
    for (const [teamId, active] of Object.entries(this.doc.active)) {
      const task = this.task(active.task_id);
      if (task !== undefined && task.state === "refining" && task.plan === null
        && !this.doc.queue.some((item) => item.task_id === task.id)) {
        this.doc.queue.unshift({
          task_id: task.id, team_id: teamId, version: active.version,
          rework_note: task.rework_note ?? null,
          ...(active.feedback_id === undefined ? {} : { feedback_id: active.feedback_id }),
          enqueued_at: new Date().toISOString(),
        });
      }
    }
    this.doc.active = {};
    for (const task of this.doc.tasks) {
      if (task.pending_permission !== undefined && task.pending_permission !== null) {
        const { pending_permission: _drop, coordinator_waiting_permission: _dropWait, ...rest } = task;
        this.replace({ ...rest, pending_permission: null, coordinator_waiting_permission: null });
      }
      if (task.state === "refining" && task.plan === null && task.archived_at === null
        && !this.doc.queue.some((q) => q.task_id === task.id)
        && this.doc.teams.some((t) => t.id === task.team_id && t.coordinator?.enabled)) {
        this.doc.queue.push({ task_id: task.id, team_id: task.team_id, version: task.version ?? 1, rework_note: task.rework_note ?? null, enqueued_at: task.created_at });
      }
    }
    this.save();
    for (const teamId of new Set(this.doc.queue.map((item) => item.team_id))) {
      void this.pump(teamId).catch(() => {});
    }
  }

  close(): void {
    this.closed = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const wd of this.watchdogs.values()) clearInterval(wd);
    this.watchdogs.clear();
    this.acp.close();
  }

  private clearWatchdog(teamId: string): void {
    const existing = this.watchdogs.get(teamId);
    if (existing !== undefined) {
      clearInterval(existing);
      this.watchdogs.delete(teamId);
    }
  }

  private isActiveTurn(teamId: string, taskId: string, version: number, feedbackId: string | undefined): boolean {
    if (this.closed) return false;
    const active = this.doc.active?.[teamId];
    if (active === undefined) return false;
    if (active.task_id !== taskId || active.version !== version) return false;
    if (active.feedback_id !== feedbackId) return false;
    const task = this.task(taskId);
    return task !== undefined && task.state === "refining" && (task.version ?? 1) === version && task.archived_at === null;
  }

  private read(): TeamDocument {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<TeamDocument>;
      if (parsed.version === 1 && Array.isArray(parsed.teams) && Array.isArray(parsed.tasks)) {
        return { version: 1, teams: parsed.teams, tasks: parsed.tasks, remote_keys: parsed.remote_keys ?? [], queue: parsed.queue ?? [], active: parsed.active ?? {} };
      }
    } catch { /* fresh store */ }
    return { version: 1, teams: [], tasks: [], remote_keys: [], queue: [], active: {} };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.doc, null, 2), "utf8");
    renameSync(tmp, this.path);
  }

  private logActivity(id: string, kind: string, text: string, extra: Partial<Pick<TeamTaskActivity, "version" | "delivery_id" | "detail">> = {}): void {
    const task = this.task(id); if (task === undefined) return;
    const entry: TeamTaskActivity = {
      at: new Date().toISOString(), kind, text: redactSensitiveText(text),
      ...(extra.version === undefined ? {} : { version: extra.version }),
      ...(extra.delivery_id === undefined ? {} : { delivery_id: extra.delivery_id }),
      ...(extra.detail === undefined ? {} : { detail: redactSensitiveText(extra.detail) }),
    };
    this.replace({ ...task, activity: [...(task.activity ?? []), entry].slice(-MAX_ACTIVITY) });
  }

  private updateFeedback(taskId: string, feedbackId: string | undefined, patch: Partial<Omit<ReworkFeedback, "failure_reason">> & { failure_reason?: string | undefined }): void {
    const task = this.task(taskId);
    if (task === undefined || feedbackId === undefined) return;
    const list = task.feedback_history ?? [];
    const at = list.findIndex((item) => item.id === feedbackId);
    if (at < 0) return;
    const updated = [...list];
    const current = updated[at]!;
    const merged: Record<string, unknown> = { ...current, ...patch };
    if ("failure_reason" in patch) {
      if (patch.failure_reason === undefined) delete merged["failure_reason"];
      else merged["failure_reason"] = redactSensitiveText(patch.failure_reason);
    }
    if (patch.coordinator_response !== undefined) merged["coordinator_response"] = redactSensitiveText(patch.coordinator_response);
    updated[at] = merged as unknown as ReworkFeedback;
    this.replace({
      ...task,
      feedback_history: updated,
      ...(patch.delivery_status === undefined ? {} : { coordinator_delivery: patch.delivery_status }),
      updated_at: new Date().toISOString(),
    });
  }

  private pushPlanHistory(existing: readonly TeamTaskPlan[] | undefined, plan: TeamTaskPlan | null): TeamTaskPlan[] {
    if (plan === null) return [...(existing ?? [])];
    return [...(existing ?? []), plan].slice(-MAX_PLAN_HISTORY);
  }

  deleteTask(id: string): TeamOutcome<{ deleted: string }> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    this.doc.queue = (this.doc.queue ?? []).filter((item) => item.task_id !== id);
    const active = this.doc.active?.[task.team_id];
    if (active !== undefined && active.task_id === id) {
      delete this.doc.active![task.team_id];
      this.clearWatchdog(task.team_id);
      if (active.mode === "acp") this.acp.cancelTeam?.(task.team_id, task.acp_session_id ?? undefined);
    }
    const retryTimer = this.retryTimers.get(id);
    if (retryTimer !== undefined) { clearTimeout(retryTimer); this.retryTimers.delete(id); }
    this.doc.tasks = this.doc.tasks.filter((item) => item.id !== id);
    this.save();
    void this.pump(task.team_id).catch(() => {});
    return { ok: true, value: { deleted: id } };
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
          const coordMode = team?.coordinator?.mode ?? "session";
          const paneId = isActive && coordMode === "session" ? (active.pane_id ?? team?.coordinator?.pane_id ?? null) : null;
          const livePaneStatus = isActive && paneId !== null && this.sender !== null ? this.sender.paneStatus(paneId) : null;
          const latestFeedback = task.feedback_history?.[task.feedback_history.length - 1];
          let delivery: DeliveryStatus | null = task.coordinator_delivery ?? latestFeedback?.delivery_status ?? null;
          if (isActive && coordMode === "session" && livePaneStatus === "working" && (delivery === "delivered" || delivery === "acknowledged")) {
            delivery = "processing";
          }
          const coordinatorStatus = isActive
            ? (coordMode === "acp"
                ? (task.pending_permission ? "blocked" : (delivery === "processing" || delivery === "acknowledged" ? "working" : (task.coordinator_status ?? "starting")))
                : livePaneStatus)
            : (task.coordinator_status ?? null);
          return {
            ...task,
            version: task.version ?? 1,
            queue_position: positions.get(task.id) ?? null,
            coordinator_status: coordinatorStatus,
            coordinator_pane_id: paneId,
            coordinator_mode: coordMode,
            coordinator_delivery: delivery,
            refine_sent_at: isActive ? active.started_at : (task.refine_sent_at ?? null),
          };
        }),
      queue: this.doc.queue ?? [],
    };
  }

  options(machineFilter?: string): { machines: TeamMachineOption[]; agents: string[]; local_machines: readonly string[] } {
    const rawMachines = this.sender?.machines?.() ?? [];
    const filtered = machineFilter ? rawMachines.filter((m) => m.id === machineFilter || m.name === machineFilter) : rawMachines;
    const agents = [...new Set([
      ...rawMachines.flatMap((m) => m.panes.map((p) => p.agent)),
      ...this.doc.teams.flatMap((t) => [t.coordinator, ...t.executors].flatMap((m) => m === null ? [] : [m.agent_id])),
    ].filter((id) => id !== ""))].sort();
    return { machines: [...filtered], agents, local_machines: this.sender?.localMachineNames() ?? [] };
  }

  async testCoordinator(input: { team_id?: string | undefined; coordinator?: unknown }): Promise<CoordinatorProbeResult> {
    let coordinator: TeamMember | null = null;
    if (input.coordinator !== undefined) {
      coordinator = teamMemberFrom(input.coordinator);
      if (coordinator === null) {
        return { ok: false, mode: "session", code: "invalid_coordinator", warnings: [], error: "Coordinator config is invalid (check id, name, agent_id, machine, and acp.command/env_refs when mode=acp)." };
      }
    } else if (input.team_id !== undefined) {
      const team = this.doc.teams.find((t) => t.id === input.team_id);
      coordinator = team?.coordinator ?? null;
      if (coordinator === null) return { ok: false, mode: "session", code: "no_coordinator", warnings: [], error: `Team ${input.team_id} has no coordinator configured.` };
    } else {
      return { ok: false, mode: "session", code: "missing_input", warnings: [], error: "Provide team_id or coordinator config." };
    }
    if (!isAllowedAgent(coordinator)) return { ok: false, mode: coordinator.mode ?? "session", code: "unknown_agent", warnings: [], error: `Unknown agent "${coordinator.agent_id}".` };
    if (coordinator.mode === "acp") {
      if (coordinator.acp === undefined) return { ok: false, mode: "acp", code: "missing_acp_config", warnings: [], error: "ACP coordinator requires acp.command." };
      if (this.sender !== null) {
        const route = resolveTeamMachineRoute(coordinator, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
        if (!route.ok) return { ok: false, mode: "acp", code: route.code, warnings: [], error: route.message };
        if (route.kind !== "local") {
          return { ok: false, mode: "acp", code: "acp_remote_unsupported", warnings: [], error: `ACP coordinator currently runs on the local host only; target machine "${coordinator.machine}" resolves to remote peer "${route.peer.name}".` };
        }
      }
      return this.acp.probe(coordinator.acp);
    }
    if (this.sender === null) return { ok: false, mode: "session", code: "no_channel", warnings: [], error: "No dispatch channel on this PC." };
    const route = resolveTeamMachineRoute(coordinator, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
    if (!route.ok) return { ok: false, mode: "session", code: route.code, warnings: [], error: route.message };
    if (route.kind === "peer") {
      return { ok: true, mode: "session", status: "peer_connected", warnings: ["Session status on remote peer will be verified on send."] };
    }
    const paneId = coordinator.pane_id ?? this.sender.idlePane(coordinator.workspace_id, coordinator.workspace ?? coordinator.workspaces[0] ?? "", coordinator.agent_id);
    if (paneId === null) return { ok: false, mode: "session", code: "no_session", warnings: [], error: `No active/idle ${coordinator.agent_id} session found for ${coordinator.name}.` };
    const status = this.sender.paneStatus(paneId);
    if (status === null) return { ok: false, mode: "session", code: "session_gone", warnings: [], error: `Bound session ${paneId} no longer exists.` };
    return {
      ok: true, mode: "session", status,
      warnings: status === "working" || status === "blocked" ? [`Session ${paneId} is currently ${status}; requests will queue until idle.`] : [],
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
    this.clearWatchdog(id);
    this.acp.closeTeam?.(id);
    this.doc.teams = this.doc.teams.filter((team) => team.id !== id);
    this.save();
    return { ok: true, value: { deleted: id } };
  }

  saveTeam(value: unknown): TeamOutcome<TeamConfig> {
    const team = teamConfigFrom(value);
    if (team === null) return fail(400, "invalid_team", "Expected { id, name, coordinator?, executors[] } with valid agent_id and acp config when mode=acp");
    for (const member of [...(team.coordinator ? [team.coordinator] : []), ...team.executors]) {
      if (!isAllowedAgent(member)) {
        return fail(400, "unknown_agent", `Unknown agent "${member.agent_id}" for member ${member.name}: pick an agent Ovis discovers (Settings → Agents) or use mode="acp" with agent_id="acp".`);
      }
    }
    const at = this.doc.teams.findIndex((item) => item.id === team.id);
    const prev = at >= 0 ? this.doc.teams[at]! : null;
    if (prev !== null && !sameAcpConfig(prev.coordinator, team.coordinator)) {
      this.acp.closeTeam?.(team.id);
    }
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
      state: "refining", plan: null, recommended_plan: null, plan_history: [], feedback_history: [],
      confirmed_version: null, dispatched_at: null, dispatch_target: null, note: null, archived_at: null,
      version: 1, rework_note: null, coordinator_delivery: "queued", coordinator_waiting_permission: null,
      pending_permission: null,
      created_at: now, updated_at: now,
    };
    this.doc.tasks.push(task);
    this.save();
    this.logActivity(task.id, "created", "需求已创建并入队", { version: 1 });
    void this.prepare(task.id).catch(() => { /* note is recorded by prepare itself */ });
    return { ok: true, value: task };
  }

  private task(id: string): TeamTask | undefined { return this.doc.tasks.find((item) => item.id === id); }
  getTask(id: string): TeamTask | null { return this.task(id) ?? null; }

  submitPlan(id: string, value: unknown): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") {
      return fail(409, "already_dispatched", "A dispatched card cannot take a new plan; return it for rework first");
    }
    const echo = value as Record<string, unknown>;
    if (echo.requirement_id !== undefined && (typeof echo.requirement_id !== "string" || echo.requirement_id !== id)) {
      return fail(409, "requirement_mismatch", `Plan echoes ${JSON.stringify(echo.requirement_id)} but was submitted for ${id}; refusing to cross requirements`);
    }
    const expectedVersion = task.version ?? 1;
    if (echo.requirement_version !== undefined && (typeof echo.requirement_version !== "number" || !Number.isInteger(echo.requirement_version) || echo.requirement_version !== expectedVersion)) {
      return fail(409, "version_mismatch", `Plan is for ${id} v${JSON.stringify(echo.requirement_version)} but the card is at v${expectedVersion}; stale round refused`);
    }
    const active = this.doc.active?.[task.team_id];
    if (active !== undefined && active.task_id === id && echo.requirement_version === undefined) {
      return fail(409, "version_required", `Include requirement_id ("${id}") and requirement_version (${expectedVersion}) from the injection packet`);
    }
    const version = (task.plan?.version ?? 0) + 1;
    const plan = teamPlanFrom(value, version);
    if (plan === null) return fail(400, "invalid_plan", "Plan must include title, summary, refined_requirement, prompt, executor_id, machine, workspace");
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === plan.executor_id && member.enabled);
    if (executor === undefined) return fail(400, "executor_unknown", `Executor ${plan.executor_id} is not an enabled member of team ${task.team_id}`);
    if (executor.workspaces.length > 0 && !executor.workspaces.includes(plan.workspace)
      && !(plan.workspace_id !== undefined && executor.workspaces.includes(plan.workspace_id))) {
      return fail(400, "workspace_not_allowed", `Workspace ${plan.workspace} is outside ${executor.name}'s allowed workspaces`);
    }
    const linked: TeamTaskPlan = {
      ...plan,
      agent_id: plan.agent_id ?? executor.agent_id,
      session_policy: plan.session_policy ?? executor.session_policy,
      source: "coordinator",
      requirement_id: id,
      requirement_version: expectedVersion,
    };
    const now = new Date().toISOString();
    const feedbackHistory = [...(task.feedback_history ?? [])];
    for (let i = feedbackHistory.length - 1; i >= 0; i--) {
      if (feedbackHistory[i]!.version === expectedVersion && feedbackHistory[i]!.delivery_status !== "plan_submitted") {
        feedbackHistory[i] = {
          ...feedbackHistory[i]!,
          delivery_status: "plan_submitted",
          completed_at: now,
          ...(linked.coordinator_response === undefined ? {} : { coordinator_response: linked.coordinator_response }),
        };
        break;
      }
    }
    const next: TeamTask = {
      ...task, plan: linked, recommended_plan: linked,
      plan_history: this.pushPlanHistory(task.plan_history, task.plan),
      feedback_history: feedbackHistory, state: "awaiting_confirm", confirmed_version: null, note: null,
      coordinator_delivery: feedbackHistory.length > 0 ? "plan_submitted" : task.coordinator_delivery ?? null,
      coordinator_waiting_permission: null, pending_permission: null, updated_at: now,
    };
    this.replace(next);
    this.logActivity(id, "plan", `协调员已回交方案 v${linked.version}（需求第 ${expectedVersion} 版），待确认`, {
      version: expectedVersion, ...(linked.coordinator_response ? { detail: linked.coordinator_response } : {}),
    });
    this.finishActive(task.team_id, id);
    return { ok: true, value: next };
  }

  private finishActive(teamId: string, taskId: string, version?: number): void {
    const active = this.doc.active?.[teamId];
    if (active !== undefined && active.task_id === taskId && (version === undefined || active.version === version)) {
      this.clearWatchdog(teamId);
      delete this.doc.active![teamId];
      this.save();
    }
    if (!this.closed) void this.pump(teamId).catch(() => {});
  }

  /** Person confirms (or saves edited dispatch config in needs_action) without losing recommended_plan. */
  confirm(id: string, override: PlanDispatchOverrides): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.plan === null) return fail(409, "no_plan", "No completed plan to confirm yet");
    if (task.state === "dispatched") return { ok: true, value: task };
    const hasOverride = override.executor_id !== undefined || override.machine !== undefined || override.machine_id !== undefined
      || override.workspace !== undefined || override.workspace_id !== undefined || override.pane_id !== undefined
      || override.agent_id !== undefined || override.model !== undefined || override.session_policy !== undefined
      || override.start_command !== undefined || override.launch_args !== undefined || override.env_ref !== undefined
      || override.prompt !== undefined || override.refined_requirement !== undefined
      || override.constraints !== undefined || override.acceptance !== undefined;
    let plan: TeamTaskPlan = task.plan;
    const prevPlan = task.plan;
    if (hasOverride) {
      const team = this.doc.teams.find((item) => item.id === task.team_id);
      const targetExecutorId = override.executor_id ?? plan.executor_id;
      const executor = team?.executors.find((member) => member.id === targetExecutorId && member.enabled);
      if (executor === undefined) return fail(400, "executor_unknown", "所选执行者不是该团队已启用的成员。");

      // Strict machine + machine_id validation against executor (never let conflicting ID/name slip through).
      const reqMachineId = override.machine_id?.trim() || undefined;
      const reqMachine = override.machine?.trim() || undefined;
      if (reqMachineId !== undefined && executor.machine_id !== undefined && reqMachineId !== executor.machine_id) {
        return fail(400, "machine_mismatch", `所选机器 ID ${reqMachineId} 与执行者「${executor.name}」的机器 ID ${executor.machine_id} 不匹配，请先切换执行者。`);
      }
      if (reqMachine !== undefined && reqMachine !== executor.machine) {
        return fail(400, "machine_mismatch", `执行者「${executor.name}」位于机器 ${executor.machine}，与所选机器 ${reqMachine} 不匹配，请先切换该机器上的执行者。`);
      }
      const targetMachine = reqMachine ?? executor.machine;
      const nextMachineId = reqMachineId ?? executor.machine_id;

      const targetWorkspace = override.workspace !== undefined && override.workspace.trim() !== "" ? override.workspace.trim() : plan.workspace;
      const targetWorkspaceId = override.workspace_id !== undefined
        ? (override.workspace_id.trim() || undefined)
        : (override.workspace !== undefined && targetWorkspace !== plan.workspace ? undefined : plan.workspace_id);
      if (executor.workspaces.length > 0 && !executor.workspaces.includes(targetWorkspace)
        && !(targetWorkspaceId !== undefined && executor.workspaces.includes(targetWorkspaceId))) {
        return fail(400, "workspace_not_allowed", `工作区「${targetWorkspace}」不在执行者「${executor.name}」允许范围内（${executor.workspaces.join(", ")}）。`);
      }
      if (override.agent_id !== undefined && override.agent_id !== "" && override.agent_id !== executor.agent_id && resolveReportAgent(override.agent_id) === null) {
        return fail(400, "unknown_agent", `不支持的 Agent 类型：${override.agent_id}`);
      }

      const nextModel = override.model === undefined ? plan.model : (override.model.trim() === "" ? undefined : override.model.trim());
      if (nextModel !== undefined && (nextModel.length > 256 || hasControlChars(nextModel) || /\s/.test(nextModel))) {
        return fail(400, "invalid_model", "模型名称不能为空白、包含控制字符或超过 256 字符。");
      }
      const nextEnvRef = override.env_ref === undefined ? plan.env_ref : (override.env_ref.trim() === "" ? undefined : override.env_ref.trim());
      if (nextEnvRef !== undefined && !isSafeEnvRef(nextEnvRef)) {
        return fail(400, "invalid_env_ref", "环境配置引用只能是安全标识符（字母开头，仅含字母/数字/_.-），且不能为危险环境变量名或明文密钥。");
      }
      const nextStartCommand = override.start_command === undefined
        ? plan.start_command
        : (override.start_command.trim() === "" ? undefined : override.start_command.trim());
      if (nextStartCommand !== undefined && (nextStartCommand.length > 2000 || hasControlChars(nextStartCommand))) {
        return fail(400, "invalid_start_command", "启动命令必须为单行、不含控制字符且不超过 2000 字符。");
      }
      const nextLaunchArgs = override.launch_args === undefined
        ? plan.launch_args
        : (override.launch_args.length === 0 ? undefined : override.launch_args);
      if (nextLaunchArgs !== undefined && (nextLaunchArgs.length > 20 || nextLaunchArgs.some((a) => a.length > 256 || hasControlChars(a)))) {
        return fail(400, "invalid_launch_args", "启动参数最多 20 项，每项不含控制字符且不超过 256 字符。");
      }
      const effectivePolicy = override.session_policy ?? plan.session_policy ?? executor.session_policy;
      const effectiveCmdCheck = formatShellCommand(nextStartCommand ?? executor.start_command, nextLaunchArgs, process.platform);
      if (!effectiveCmdCheck.ok) {
        return fail(400, "invalid_launch_args", effectiveCmdCheck.error);
      }

      const machineChanged = targetMachine !== plan.machine || (nextMachineId !== undefined && plan.machine_id !== undefined && nextMachineId !== plan.machine_id);
      const executorChanged = override.executor_id !== undefined && override.executor_id !== plan.executor_id;
      const nextPaneId = override.pane_id !== undefined
        ? (override.pane_id.trim() === "" ? undefined : override.pane_id.trim())
        : (machineChanged || executorChanged ? executor.pane_id : plan.pane_id);

      const base: Record<string, unknown> = {
        ...plan,
        executor_id: executor.id,
        machine: targetMachine,
        workspace: targetWorkspace,
        agent_id: override.agent_id && override.agent_id !== "" ? override.agent_id : (executorChanged ? executor.agent_id : (plan.agent_id ?? executor.agent_id)),
        session_policy: effectivePolicy,
        prompt: override.prompt ?? plan.prompt,
        refined_requirement: override.refined_requirement ?? plan.refined_requirement,
        constraints: override.constraints ?? plan.constraints,
        acceptance: override.acceptance ?? plan.acceptance,
        source: "user",
        version: plan.version + 1,
      };
      const setOpt = (key: string, val: unknown): void => {
        if (val === undefined) delete base[key];
        else base[key] = val;
      };
      setOpt("machine_id", nextMachineId);
      setOpt("workspace_id", targetWorkspaceId);
      setOpt("pane_id", nextPaneId);
      setOpt("model", nextModel);
      setOpt("start_command", nextStartCommand);
      setOpt("launch_args", nextLaunchArgs);
      setOpt("env_ref", nextEnvRef);
      plan = base as unknown as TeamTaskPlan;
    }
    const diff = computePlanDiff(prevPlan, plan);
    const nextState = override.save_only === true ? task.state : "awaiting_dispatch";
    const next: TeamTask = {
      ...task,
      plan,
      recommended_plan: task.recommended_plan ?? prevPlan,
      plan_history: diff.length > 0 ? this.pushPlanHistory(task.plan_history, prevPlan) : (task.plan_history ?? []),
      state: nextState,
      confirmed_version: override.save_only === true ? task.confirmed_version : plan.version,
      note: override.save_only === true ? task.note : null,
      updated_at: new Date().toISOString(),
    };
    this.replace(next);
    if (diff.length > 0) {
      const summary = diff.map((d) => `${d.label}: ${d.before} -> ${d.after}`).join("；");
      this.logActivity(id, "config_updated", override.save_only ? "已保存修改后的派发配置" : "用户已修改派发配置并确认", {
        version: task.version ?? 1, detail: summary.slice(0, 600),
      });
    } else if (!override.save_only) {
      this.logActivity(id, "confirmed", `已确认方案 v${plan.version}，等待派发`, { version: task.version ?? 1 });
    }
    return { ok: true, value: next };
  }

  returnToCoordinator(id: string, input?: string | ReturnFeedbackInput): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const parsed: ReturnFeedbackInput = typeof input === "string" ? { note: input } : (input ?? {});
    const noteText = (parsed.note ?? "").trim().slice(0, 4000);
    const allowedTags = new Set<string>(REWORK_TAGS);
    const tags = (parsed.tags ?? []).map((t) => t.trim()).filter((t) => t !== "" && (allowedTags.has(t) || t.length <= 24)).slice(0, 8);
    const noNoteExplicit = parsed.no_note_explicit === true;
    if (noteText === "" && tags.length === 0 && !noNoteExplicit) {
      return fail(400, "feedback_required", "退回协调员必须填写修改意见、勾选问题类型，或明确选择「不附加意见，要求重新完善」。");
    }
    const combinedNote = noteText !== "" ? noteText : (tags.length > 0 ? `[${tags.join(" / ")}]` : "");
    const queue = this.doc.queue ?? [];
    const queued = queue.find((item) => item.task_id === id);
    const version = (task.version ?? 1) + 1;
    const now = new Date().toISOString();
    const feedbackId = `fb-${randomUUID().slice(0, 8)}`;
    const team = this.doc.teams.find((t) => t.id === task.team_id);
    const coord = team?.coordinator ?? null;
    const active = this.doc.active?.[task.team_id];
    const initialStatus: DeliveryStatus = (queued !== undefined || active !== undefined) ? "queued" : "submitted";
    const feedback: ReworkFeedback = {
      id: feedbackId, version, note: combinedNote,
      no_note_explicit: noteText === "" && tags.length === 0 && noNoteExplicit,
      tags, created_at: now, delivery_status: initialStatus, attempts: 0,
      ...(coord ? { target_mode: coord.mode ?? "session", target_ref: coord.name } : {}),
    };
    const next: TeamTask = {
      ...task, state: "refining", version, rework_note: combinedNote || null,
      feedback_history: [...(task.feedback_history ?? []), feedback].slice(-MAX_FEEDBACK_HISTORY),
      plan_history: this.pushPlanHistory(task.plan_history, task.plan),
      confirmed_version: null, dispatched_at: null, coordinator_delivery: initialStatus,
      coordinator_waiting_permission: null, pending_permission: null, note: null, updated_at: now,
    };
    this.replace(next);
    this.logActivity(
      id, "returned",
      feedback.no_note_explicit ? `退回协调员重新完善（需求第 ${version} 版，用户明确未附加意见）` : `退回协调员（需求第 ${version} 版）`,
      { version, delivery_id: feedbackId, ...(combinedNote ? { detail: combinedNote } : {}) },
    );
    if (queued !== undefined) {
      queued.rework_note = combinedNote || null; queued.version = version; queued.feedback_id = feedbackId; this.save();
      if (active === undefined) void this.pump(task.team_id).catch(() => {});
      return { ok: true, value: next };
    }
    if (active !== undefined && active.task_id === id) {
      queue.push({ task_id: id, team_id: task.team_id, version, rework_note: combinedNote || null, feedback_id: feedbackId, enqueued_at: now });
      this.doc.queue = queue; this.save();
      if (active.mode === "acp") {
        // Cancel superseded ACP turn so the new rework round can start promptly.
        this.acp.cancelTeam?.(task.team_id, task.acp_session_id ?? undefined);
      }
      return { ok: true, value: next };
    }
    void this.prepare(id, feedbackId).catch(() => { /* recorded */ });
    return { ok: true, value: next };
  }

  resolvePermission(
    id: string,
    input: { permission_id: string; option_id?: string | undefined; action?: "allow" | "deny" | "cancel" | undefined },
  ): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state !== "refining") return fail(409, "invalid_state", "Only a refining task can answer a coordinator permission request.");
    const pending = task.pending_permission;
    if (pending === undefined || pending === null || pending.id !== input.permission_id) {
      return fail(409, "permission_stale", `Permission request ${input.permission_id} is not active on task ${id}.`);
    }
    if (!this.acp.resolvePermission) {
      return fail(501, "permission_unsupported", "Active ACP runner does not support interactive permission responses.");
    }
    const decision: AcpPermissionDecision = {
      ...(input.option_id !== undefined ? { option_id: input.option_id } : {}),
      ...(input.action !== undefined ? { action: input.action } : {}),
    };
    const res = this.acp.resolvePermission(task.team_id, input.permission_id, decision);
    if (!res.ok) {
      const status = res.code === "invalid_permission_option" ? 400 : 409;
      return fail(status, res.code, res.message);
    }
    return { ok: true, value: this.task(id) ?? task };
  }

  ackTask(
    id: string,
    input: { delivery_id?: string | undefined; version?: number | undefined; message?: string | undefined },
  ): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.archived_at !== null || task.state !== "refining") {
      return fail(409, "invalid_state", `Cannot acknowledge task ${id} while state is ${task.state}.`);
    }
    const expectedVersion = task.version ?? 1;
    if (input.version !== undefined && (!Number.isInteger(input.version) || input.version !== expectedVersion)) {
      return fail(409, "version_mismatch", `Ack is for ${id} v${String(input.version)} but card is at v${expectedVersion}.`);
    }
    const list = task.feedback_history ?? [];
    let target: ReworkFeedback | undefined;
    if (input.delivery_id !== undefined) {
      target = list.find((f) => f.id === input.delivery_id);
      if (target === undefined) {
        return fail(404, "feedback_unknown", `Unknown feedback delivery_id ${input.delivery_id} on task ${id}.`);
      }
      if (target.version !== expectedVersion) {
        return fail(409, "version_mismatch", `Feedback ${target.id} belongs to v${target.version}, but card is at v${expectedVersion}.`);
      }
      if (!ACKABLE_STATUSES.has(target.delivery_status)) {
        return fail(409, "invalid_delivery_state", `Cannot acknowledge feedback ${target.id} in state "${target.delivery_status}"; it must be delivered first.`);
      }
    } else {
      const currentVersionFeedbacks = list.filter((f) => f.version === expectedVersion);
      if (currentVersionFeedbacks.length > 0) {
        target = currentVersionFeedbacks[currentVersionFeedbacks.length - 1]!;
        if (!ACKABLE_STATUSES.has(target.delivery_status)) {
          return fail(409, "invalid_delivery_state", `Cannot acknowledge feedback ${target.id} in state "${target.delivery_status}"; it must be delivered first.`);
        }
      } else {
        const curDelivery = task.coordinator_delivery;
        if (curDelivery === undefined || curDelivery === null || !ACKABLE_STATUSES.has(curDelivery)) {
          return fail(409, "invalid_delivery_state", `Cannot acknowledge task ${id} while delivery state is "${String(curDelivery ?? "none")}".`);
        }
      }
    }
    const now = new Date().toISOString();
    if (target !== undefined) {
      this.updateFeedback(id, target.id, {
        delivery_status: "acknowledged",
        acknowledged_at: target.acknowledged_at ?? now,
        ...(input.message ? { coordinator_response: input.message } : {}),
      });
    } else {
      this.replace({ ...task, coordinator_delivery: "acknowledged", updated_at: now });
    }
    this.logActivity(id, "acknowledged", input.message ? `协调员已确认收到：${input.message}` : "协调员已确认收到反馈", {
      version: expectedVersion, ...(target ? { delivery_id: target.id } : {}),
    });
    return { ok: true, value: this.task(id)! };
  }

  async retryFeedback(id: string, input: { delivery_id?: string | undefined } = {}): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.archived_at !== null || task.state !== "refining") {
      return fail(409, "invalid_state", `Cannot retry feedback while task ${id} is in state ${task.state}.`);
    }
    const active = this.doc.active?.[task.team_id];
    if (active !== undefined && active.task_id === id) {
      return fail(409, "already_active", `Task ${id} is already actively refining with the coordinator.`);
    }
    const expectedVersion = task.version ?? 1;
    const list = task.feedback_history ?? [];
    let target: ReworkFeedback | undefined;
    if (input.delivery_id !== undefined) {
      target = list.find((f) => f.id === input.delivery_id);
      if (target === undefined) return fail(404, "feedback_unknown", `Unknown feedback delivery_id ${input.delivery_id} on task ${id}.`);
      if (target.version !== expectedVersion) {
        return fail(409, "version_mismatch", `Feedback ${target.id} belongs to v${target.version}, but card is at v${expectedVersion}.`);
      }
      if (!RETRYABLE_STATUSES.has(target.delivery_status)) {
        return fail(409, "retry_not_allowed", `Feedback ${target.id} is in state "${target.delivery_status}" and cannot be retried.`);
      }
    } else {
      target = list[list.length - 1];
      if (target !== undefined) {
        if (target.version !== expectedVersion) {
          return fail(409, "version_mismatch", `Latest feedback ${target.id} belongs to v${target.version}, but card is at v${expectedVersion}.`);
        }
        if (!RETRYABLE_STATUSES.has(target.delivery_status)) {
          return fail(409, "retry_not_allowed", `Feedback ${target.id} is in state "${target.delivery_status}" and cannot be retried.`);
        }
      } else if (task.coordinator_delivery === undefined || task.coordinator_delivery === null || !RETRYABLE_STATUSES.has(task.coordinator_delivery)) {
        return fail(409, "retry_not_allowed", `Task ${id} delivery state "${String(task.coordinator_delivery ?? "none")}" is not retryable.`);
      }
    }
    if (target !== undefined) {
      this.updateFeedback(id, target.id, { delivery_status: "queued", failure_reason: undefined });
      this.logActivity(id, "retry_feedback", "正在重发退回意见给协调员", { version: expectedVersion, delivery_id: target.id });
    }
    const queue = this.doc.queue ?? [];
    if (!queue.some((q) => q.task_id === id)) {
      queue.push({
        task_id: id, team_id: task.team_id, version: expectedVersion,
        rework_note: target?.note || task.rework_note || null,
        ...(target ? { feedback_id: target.id } : {}),
        enqueued_at: new Date().toISOString(),
      });
      this.doc.queue = queue; this.save();
    }
    await this.pump(task.team_id);
    return { ok: true, value: this.task(id) ?? task };
  }

  archive(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const next: TeamTask = { ...task, archived_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
  }

  async prepare(id: string, feedbackId?: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched" && task.confirmed_version !== null) return fail(409, "already_dispatched", "A dispatched card needs no coordinator; return it for rework first");
    const queue = this.doc.queue ?? [];
    const existing = queue.find((item) => item.task_id === id);
    if (existing === undefined) {
      queue.push({
        task_id: id, team_id: task.team_id, version: task.version ?? 1, rework_note: task.rework_note ?? null,
        ...(feedbackId === undefined ? {} : { feedback_id: feedbackId }),
        enqueued_at: new Date().toISOString(),
      });
      this.doc.queue = queue; this.save();
    } else if (feedbackId !== undefined && existing.feedback_id === undefined) {
      existing.feedback_id = feedbackId; this.save();
    }
    void this.pump(task.team_id).catch(() => {});
    const current = this.task(id) ?? task;
    const position = (this.doc.queue ?? []).findIndex((item) => item.task_id === id);
    return { ok: true, value: { ...current, queue_position: position >= 0 ? position + 1 : null } };
  }

  async pump(teamId: string): Promise<void> {
    if (this.closed || this.pumping.has(teamId)) return;
    this.pumping.add(teamId);
    try { await this.pumpInner(teamId); } finally { this.pumping.delete(teamId); }
  }

  private buildCoordinatorPrompt(team: TeamConfig, task: TeamTask, head: QueueItem): string {
    const version = head.version;
    const feedback = head.feedback_id ? task.feedback_history?.find((f) => f.id === head.feedback_id) : undefined;
    const reworkLine = head.rework_note
      ? `返工意见（本轮必须解决）：${head.rework_note}`
      : (feedback?.no_note_explicit ? "返工说明：用户明确未附加具体意见，请重新审视并完善方案。" : null);
    return [
      `[Ovis 协调员注入包] 你是团队「${team.name}」的协调员。职责：完善需求、推荐执行者与工作区；边界：只完善不派发、确认前不改目标项目、不用聊天文本交方案。`,
      `这是独立需求 ${task.id}（第 ${version} 版），与你之前处理过的任何需求无关，不要引用、合并或串用其他需求的内容。`,
      `原始需求：${task.requirement}`,
      ...(task.references.length > 0 ? [`参考资料：${task.references.join(" | ")}`] : []),
      ...(reworkLine ? [reworkLine] : []),
      ...(task.plan !== null ? [`上一版方案（供返工对照，不要照抄）：${JSON.stringify({ title: task.plan.title, summary: task.plan.summary, executor_id: task.plan.executor_id, machine: task.plan.machine, workspace: task.plan.workspace })}`] : []),
      `团队可用执行者（只能推荐启用的，工作区须在其允许范围）：${JSON.stringify(team.executors.filter((m) => m.enabled).map((m) => ({ id: m.id, name: m.name, agent_id: m.agent_id, machine: m.machine, capabilities: m.capabilities, workspaces: m.workspaces })))}`,
      ...(team.coordinator?.mode === "acp"
        ? [`请直接回复一个结构化 JSON 方案（可用 \`\`\`json 代码块），或调用 ovis task submit-plan ${task.id} --file <plan.json>。`]
        : [`收到后可先回执：ovis task ack ${task.id}${head.feedback_id ? ` --delivery ${head.feedback_id}` : ""} --version ${version}；只读调查后回交：ovis task submit-plan ${task.id} --file <plan.json>`]),
      `plan.json 字段：title, summary, refined_requirement, prompt（完整执行提示词）, constraints[], acceptance[], executor_id, machine, workspace, coordinator_response（可选，说明如何回应返工意见）, 以及必须原样回显的 requirement_id: "${task.id}", requirement_version: ${version}（版本对不上会被拒绝，防串需求）。`,
      `无法确定的关键事项写进 summary 说明，不要猜。回交后停下等用户确认。`,
    ].join("\n");
  }

  private async pumpInner(teamId: string): Promise<void> {
    if (this.closed) return;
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
        this.replace({ ...current, note: redactSensitiveText(text), updated_at: new Date().toISOString() });
      }
    };
    if (team === undefined || coordinator === null || !coordinator.enabled) {
      setNote("团队还没有启用的协调员——在团队配置里选一个，需求会排队等待。");
      this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: "团队还没有启用的协调员" });
      return;
    }
    const version = head.version;
    const prompt = this.buildCoordinatorPrompt(team, task, head);
    const now = new Date().toISOString();
    const curFb = head.feedback_id ? task.feedback_history?.find((f) => f.id === head.feedback_id) : undefined;
    this.updateFeedback(task.id, head.feedback_id, { delivery_status: "sending", attempts: (curFb?.attempts ?? 0) + 1, failure_reason: undefined });

    if (coordinator.mode === "acp" && coordinator.acp !== undefined) {
      if (this.sender !== null) {
        const route = resolveTeamMachineRoute(coordinator, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
        if (!route.ok || route.kind !== "local") {
          const reason = !route.ok ? route.message : `ACP 协调员目前仅支持在本机运行，不能定位到远端机器 ${route.peer.name}`;
          this.doc.queue = this.doc.queue.filter((item) => item !== head);
          this.save();
          this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: reason });
          const cur = this.task(task.id);
          if (cur !== undefined && cur.state === "refining") {
            this.replace({ ...cur, coordinator_delivery: "failed", coordinator_status: "error", note: redactSensitiveText(reason), updated_at: new Date().toISOString() });
          }
          this.logActivity(task.id, "delivery_failed", reason, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
          return;
        }
      }
      this.doc.queue = this.doc.queue.filter((item) => item !== head);
      this.doc.active[teamId] = { task_id: task.id, version, started_at: now, mode: "acp", ...(head.feedback_id ? { feedback_id: head.feedback_id } : {}) };
      const curStart = this.task(task.id);
      if (curStart !== undefined && curStart.state === "refining") {
        this.replace({ ...curStart, coordinator_delivery: "sending", coordinator_status: "starting", coordinator_waiting_permission: null, pending_permission: null, updated_at: now });
      }
      this.save();
      this.logActivity(task.id, "sending", `正在通过 ACP 协调员 ${coordinator.name} 发送完善请求`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
      let sawReceipt = false;
      const outcome = await this.acp.runPrompt({
        teamId, config: coordinator.acp, prompt, existingSessionId: task.acp_session_id ?? null,
        callbacks: {
          onSessionReady: ({ sessionId, reused, warnings }) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            const cur = this.task(task.id); if (cur === undefined) return;
            // Session ready does NOT mean the prompt was delivered; keep delivery status at "sending".
            this.replace({ ...cur, acp_session_id: sessionId, coordinator_status: "starting", updated_at: new Date().toISOString() });
            this.logActivity(task.id, "session_ready", `ACP 会话已就绪：${sessionId}${reused ? "（复用）" : "（新建）"}，等待投递回执`, {
              version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}), ...(warnings.length > 0 ? { detail: warnings.join(" | ") } : {}),
            });
          },
          onPromptSent: ({ sessionId, requestId }) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            this.logActivity(task.id, "prompt_sent", `已向 ACP 会话 ${sessionId} 发送请求 #${requestId}，等待响应回执`, {
              version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}),
            });
          },
          onUpdate: ({ phase, sessionId, requestId }) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            const at = new Date().toISOString();
            const receipt = `acp:${sessionId}:req:${requestId}`;
            if (!sawReceipt) {
              sawReceipt = true;
              this.updateFeedback(task.id, head.feedback_id, {
                delivery_status: phase,
                delivered_at: at,
                delivery_receipt: receipt,
                target_mode: "acp",
                target_ref: coordinator.name,
                ...(phase === "acknowledged" ? { acknowledged_at: at } : { processing_at: at }),
              });
              const cur = this.task(task.id);
              if (cur !== undefined) this.replace({ ...cur, coordinator_delivery: phase, coordinator_status: "working", updated_at: at });
              this.logActivity(task.id, "delivered", `已收到 ACP 响应回执（${receipt}）`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
            } else {
              this.updateFeedback(task.id, head.feedback_id, {
                delivery_status: phase,
                ...(phase === "acknowledged" ? { acknowledged_at: at } : { processing_at: at }),
              });
            }
          },
          onPermissionRequest: (req: TeamAcpPendingPermission) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            const cur = this.task(task.id); if (cur === undefined) return;
            this.replace({ ...cur, pending_permission: req, coordinator_waiting_permission: req.description, coordinator_status: "blocked", updated_at: new Date().toISOString() });
            this.logActivity(task.id, "permission_wait", `ACP 协调员请求人工批准：${req.description}`, { version });
          },
          onPermissionResolved: ({ outcome: permOutcome, description }) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            const cur = this.task(task.id); if (cur === undefined) return;
            this.replace({ ...cur, pending_permission: null, coordinator_waiting_permission: null, coordinator_status: "working", updated_at: new Date().toISOString() });
            this.logActivity(task.id, "permission_resolved", `ACP 权限请求已${permOutcome === "allowed" ? "批准" : permOutcome === "denied" ? "拒绝" : "取消"}：${description}`, { version });
          },
          onPermissionDenied: (desc) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            this.logActivity(task.id, "permission_denied", `最小权限策略已自动拒绝：${desc}`, { version });
          },
        },
      });
      if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) {
        this.finishActive(teamId, task.id, version);
        return;
      }
      if (!outcome.ok) {
        const status: DeliveryStatus = outcome.timed_out ? "timeout" : "failed";
        const reason = outcome.reason ?? "ACP coordinator unavailable";
        this.updateFeedback(task.id, head.feedback_id, { delivery_status: status, failure_reason: reason });
        const cur = this.task(task.id);
        if (cur !== undefined && cur.state === "refining") {
          this.replace({
            ...cur, coordinator_delivery: status, coordinator_status: "error",
            coordinator_waiting_permission: null, pending_permission: null,
            note: `ACP 协调员${outcome.timed_out ? "超时" : "调用失败"}：${redactSensitiveText(reason)}。反馈已保留，可重试或恢复协调员。`,
            updated_at: new Date().toISOString(),
          });
        }
        this.logActivity(task.id, status === "timeout" ? "timeout" : "delivery_failed", `ACP 协调员${outcome.timed_out ? "超时" : "失败"}：${reason}`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
        this.finishActive(teamId, task.id, version);
        return;
      }
      if (!sawReceipt && outcome.session_id) {
        const at = new Date().toISOString();
        const receipt = `acp:${outcome.session_id}:req:${outcome.request_id ?? 0}`;
        this.updateFeedback(task.id, head.feedback_id, {
          delivery_status: "delivered", delivered_at: at, delivery_receipt: receipt,
          target_mode: "acp", target_ref: coordinator.name,
        });
      }
      const after = this.task(task.id);
      if (after !== undefined && after.state === "refining") {
        if (outcome.plan !== undefined) {
          // Preserve agent-echoed requirement_id / requirement_version so mismatched echoes are refused by submitPlan.
          const planPayload = {
            ...outcome.plan,
            requirement_id: outcome.plan["requirement_id"] !== undefined ? outcome.plan["requirement_id"] : task.id,
            requirement_version: outcome.plan["requirement_version"] !== undefined ? outcome.plan["requirement_version"] : version,
          };
          const submitted = this.submitPlan(task.id, planPayload);
          if (!submitted.ok) {
            this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: submitted.error.message });
            const cur = this.task(task.id);
            if (cur !== undefined && cur.state === "refining") {
              this.replace({ ...cur, pending_permission: null, coordinator_waiting_permission: null, coordinator_delivery: "failed", note: `ACP 协调员返回的方案未通过校验：${submitted.error.message}。请重试或退回修改。`, updated_at: new Date().toISOString() });
            }
            this.logActivity(task.id, "delivery_failed", `ACP 方案校验失败：${submitted.error.message}`, { version });
            this.finishActive(teamId, task.id, version);
          }
        } else {
          this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: "ACP coordinator did not return a structured JSON plan" });
          const cur = this.task(task.id);
          if (cur !== undefined && cur.state === "refining") {
            this.replace({ ...cur, pending_permission: null, coordinator_waiting_permission: null, coordinator_delivery: "failed", note: "ACP 协调员已回应但未返回结构化 JSON 方案，可重试或切换回会话模式。", updated_at: new Date().toISOString() });
          }
          this.logActivity(task.id, "delivery_failed", "ACP 协调员未返回结构化 JSON 方案", { version });
          this.finishActive(teamId, task.id, version);
        }
      }
      return;
    }

    const sent = await this.sendToMember(coordinator, prompt, `prepare:${task.id}:v${version}${head.feedback_id ? `:${head.feedback_id}` : ""}`);
    if (this.closed) return;
    if (!sent.ok || sent.receipt === undefined) {
      const attempts = (this.prepareRetries.get(task.id) ?? 0) + 1;
      this.prepareRetries.set(task.id, attempts);
      const reason = sent.reason ?? (sent.ok ? "coordinator send returned no verifiable receipt" : "unavailable");
      this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: reason });
      const cur = this.task(task.id);
      if (cur !== undefined && cur.state === "refining") {
        this.replace({ ...cur, coordinator_delivery: "failed", note: `协调员 ${coordinator.name} 暂时联系不上（${redactSensitiveText(reason)}），反馈与需求已保留，恢复后自动继续或点击重发。`, updated_at: new Date().toISOString() });
      }
      this.logActivity(task.id, "delivery_failed", `投递失败（将自动重试）：${reason}`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
      if (attempts <= 120 && !this.closed) {
        const prevTimer = this.retryTimers.get(task.id);
        if (prevTimer !== undefined) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          this.retryTimers.delete(task.id);
          if (!this.closed) void this.pump(teamId).catch(() => {});
        }, 30_000);
        (timer as { unref?: () => void }).unref?.();
        this.retryTimers.set(task.id, timer);
      }
      return;
    }
    this.prepareRetries.delete(task.id);
    const prevTimer = this.retryTimers.get(task.id);
    if (prevTimer !== undefined) { clearTimeout(prevTimer); this.retryTimers.delete(task.id); }
    this.doc.queue = this.doc.queue.filter((item) => item !== head);
    const chosenPane = sent.pane_id ?? coordinator.pane_id;
    const receipt = sent.receipt;
    this.doc.active[teamId] = { task_id: task.id, version, started_at: new Date().toISOString(), mode: "session", ...(chosenPane ? { pane_id: chosenPane } : {}), ...(head.feedback_id ? { feedback_id: head.feedback_id } : {}) };
    this.updateFeedback(task.id, head.feedback_id, { delivery_status: "delivered", delivered_at: new Date().toISOString(), delivery_receipt: receipt, target_mode: "session", target_ref: chosenPane ?? coordinator.name });
    this.logActivity(task.id, "delivered", `已送达协调员 ${coordinator.name}（回执：${receipt}）`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
    this.save();
    const current = this.task(task.id);
    if (current !== undefined) this.replace({ ...current, note: null, coordinator_delivery: "delivered", updated_at: new Date().toISOString() });
    this.clearWatchdog(teamId);
    const watchdog = setInterval(() => {
      if (this.closed) { this.clearWatchdog(teamId); return; }
      const active = this.doc.active?.[teamId];
      if (active === undefined || active.task_id !== task.id || active.version !== version || active.feedback_id !== head.feedback_id) {
        this.clearWatchdog(teamId);
        return;
      }
      const started = Date.parse(active.started_at);
      const paneId = active.pane_id ?? coordinator.pane_id;
      const status = paneId !== undefined && this.sender !== null ? this.sender.paneStatus(paneId) : null;
      const idleMs = Date.now() - started;
      if (status !== null && status !== "working" && status !== "blocked" && idleMs > 2 * 60_000 && !active.resent) {
        active.resent = true; this.save();
        const stuck = this.task(task.id);
        if (stuck !== undefined && stuck.state === "refining") {
          this.replace({ ...stuck, note: "协调员会话空闲超过 2 分钟未处理，已自动重发完善请求；仍无响应可点「再次请协调员完善」或重发反馈。", updated_at: new Date().toISOString() });
          this.logActivity(task.id, "resent", "协调员空闲未响应，自动重发完善请求", { version, ...(active.feedback_id ? { delivery_id: active.feedback_id } : {}) });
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
        this.clearWatchdog(teamId);
        const stuck = this.task(task.id);
        if (stuck !== undefined && stuck.state === "refining") {
          this.updateFeedback(task.id, active.feedback_id, { delivery_status: "timeout", failure_reason: "等待协调员回交超时" });
          this.replace({ ...stuck, coordinator_delivery: "timeout", note: "协调员这一轮超时未回交方案，已释放队列；反馈已保留，可点击重发。", updated_at: new Date().toISOString() });
          this.logActivity(task.id, "timeout", "等待协调员回交超时，已释放队列", { version, ...(active.feedback_id ? { delivery_id: active.feedback_id } : {}) });
        }
        this.finishActive(teamId, task.id, version);
      }
    }, 30_000);
    (watchdog as { unref?: () => void }).unref?.();
    this.watchdogs.set(teamId, watchdog);
  }

  private async sendToMember(
    member: { machine: string; machine_id?: string; pane_id?: string; workspace_id?: string; workspace?: string; workspaces: readonly string[]; agent_id: string; model?: string; session_policy?: "reuse_idle" | "create"; start_command?: string },
    text: string, idempotencyKey: string,
  ): Promise<{ ok: boolean; reason?: string; pane_id?: string; receipt?: string }> {
    if (this.sender === null) return { ok: false, reason: "no dispatch channel on this PC" };
    const route = resolveTeamMachineRoute(member, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
    if (!route.ok) return { ok: false, reason: route.message };
    if (route.kind === "peer") {
      const peer = route.peer;
      try {
        const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/team/remote-send`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${peer.token}` },
          body: JSON.stringify({
            pane_id: member.pane_id, workspace_id: member.workspace_id, workspace: member.workspace ?? member.workspaces[0],
            agent_id: member.agent_id, text, idempotency_key: idempotencyKey,
            ...(member.model === undefined ? {} : { model: member.model }),
            ...(member.session_policy === undefined ? {} : { session_policy: member.session_policy }),
            ...(member.start_command === undefined ? {} : { start_command: member.start_command }),
          }),
        });
        const body = await response.json().catch(() => null) as { ok?: boolean; reason?: string; pane_id?: string; duplicate?: boolean } | null;
        if (response.ok && body?.ok) {
          if (body.duplicate === true) return { ok: true, ...(body.pane_id === undefined ? {} : { pane_id: body.pane_id }), receipt: `remote:${peer.name}:dup` };
          if (typeof body.pane_id === "string" && body.pane_id !== "") return { ok: true, pane_id: body.pane_id, receipt: `remote:${peer.name}:${body.pane_id}` };
          return { ok: false, reason: `peer ${peer.name} returned ok without a verifiable pane_id receipt` };
        }
        return { ok: false, reason: redactSensitiveText(body?.reason ?? `peer answered ${response.status}`) };
      } catch (error) {
        return { ok: false, reason: `peer unreachable: ${redactSensitiveText(error instanceof Error ? error.message : String(error))}` };
      }
    }
    let paneId = member.pane_id ?? null;
    if (paneId !== null) {
      const status = this.sender.paneStatus(paneId);
      if (status === null) paneId = null;
      else if (status === "working" || status === "blocked") return { ok: false, reason: `session ${paneId} is ${status}` };
    }
    if (paneId === null) paneId = this.sender.idlePane(member.workspace_id, member.workspace ?? member.workspaces[0] ?? "", member.agent_id);
    if (paneId === null) return { ok: false, reason: `no idle ${member.agent_id} session found` };
    const chosenStatus = this.sender.paneStatus(paneId);
    if (chosenStatus === "working" || chosenStatus === "blocked") return { ok: false, reason: `session ${paneId} is ${chosenStatus}` };
    const sent = await this.sender.send(paneId, text);
    return sent.ok ? { ok: true, pane_id: paneId, receipt: `pane:${paneId}` } : { ok: false, ...(sent.reason === undefined ? {} : { reason: redactSensitiveText(sent.reason) }) };
  }

  async remoteSend(value: { pane_id?: string | undefined; workspace_id?: string | undefined; workspace?: string | undefined; agent_id?: string | undefined; text?: string | undefined; idempotency_key?: string | undefined }): Promise<{ ok: boolean; reason?: string; pane_id?: string; duplicate?: boolean }> {
    if (typeof value.text !== "string" || value.text === "" || value.text.length > 60000) return { ok: false, reason: "text required (1..60000)" };
    const key = value.idempotency_key;
    if (key !== undefined && (this.doc.remote_keys ?? []).includes(key)) return { ok: true, duplicate: true };
    if (this.sender === null) return { ok: false, reason: "no dispatch channel on this PC" };
    let paneId = value.pane_id ?? null;
    if (paneId !== null) {
      const status = this.sender.paneStatus(paneId);
      if (status === null) paneId = null;
      else if (status === "working" || status === "blocked") return { ok: false, reason: `session ${paneId} is ${status}` };
    }
    if (paneId === null && value.agent_id !== undefined) paneId = this.sender.idlePane(value.workspace_id, value.workspace ?? "", value.agent_id);
    if (paneId === null) return { ok: false, reason: "no idle target session on this PC" };
    const sent = await this.sender.send(paneId, value.text);
    if (!sent.ok) return sent;
    if (key !== undefined) { this.doc.remote_keys = [...(this.doc.remote_keys ?? []), key].slice(-500); this.save(); }
    return { ok: true, pane_id: paneId };
  }

  async dispatch(id: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return { ok: true, value: task };
    if (task.plan === null || task.confirmed_version === null || task.confirmed_version !== task.plan.version) {
      return fail(409, "not_confirmed", "Confirm the completed plan before dispatching");
    }
    const plan = task.plan;
    const needsAction = (note: string): TeamOutcome<TeamTask> => {
      const safe = redactSensitiveText(note);
      const next: TeamTask = { ...task, state: "needs_action", note: safe, updated_at: new Date().toISOString() };
      this.replace(next); this.logActivity(id, "needs_action", safe, { version: task.version ?? 1 });
      return { ok: true, value: next };
    };
    if (this.sender === null) return needsAction("No dispatch channel on this PC yet.");
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === plan.executor_id);
    const targetAgent = plan.agent_id ?? executor?.agent_id ?? "agent";
    const sessionPolicy = plan.session_policy ?? executor?.session_policy ?? "reuse_idle";
    const launchCmdResult = formatShellCommand(plan.start_command ?? executor?.start_command, plan.launch_args, process.platform);
    if (!launchCmdResult.ok) return needsAction(`启动配置无效：${launchCmdResult.error}`);
    const launchCmd = launchCmdResult.command;

    const route = resolveTeamMachineRoute(plan, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
    if (!route.ok) return needsAction(`目标机器定位失败：${route.message}`);
    if (route.kind === "peer") {
      if (executor === undefined) return needsAction("Executor is no longer a team member.");
      const sent = await this.sendToMember(
        {
          ...executor,
          agent_id: targetAgent,
          machine: plan.machine,
          ...(plan.machine_id === undefined ? {} : { machine_id: plan.machine_id }),
          ...(plan.pane_id === undefined ? {} : { pane_id: plan.pane_id }),
          ...(plan.workspace_id === undefined ? {} : { workspace_id: plan.workspace_id }),
          workspace: plan.workspace,
          ...(plan.model === undefined ? {} : { model: plan.model }),
          session_policy: sessionPolicy,
          ...(launchCmd === undefined ? {} : { start_command: launchCmd }),
        },
        this.executorPrompt(task, plan), `dispatch:${task.id}:v${plan.version}`,
      );
      if (!sent.ok) return needsAction(`Cross-PC dispatch to ${plan.machine} failed: ${sent.reason ?? "unavailable"}. Card kept; retry or edit target config.`);
      const next: TeamTask = { ...task, state: "dispatched", dispatched_at: new Date().toISOString(), note: null, dispatch_target: { machine: plan.machine, workspace: plan.workspace, ...(sent.pane_id === undefined ? {} : { pane_id: sent.pane_id }) }, updated_at: new Date().toISOString() };
      this.replace(next);
      this.logActivity(id, "dispatched", `已派发至 ${plan.machine} / ${plan.workspace}${sent.pane_id ? ` / ${sent.pane_id}` : ""}`, { version: task.version ?? 1 });
      return { ok: true, value: next };
    }

    let paneId = plan.pane_id ?? null;
    let createdSession = false;
    if (paneId !== null) {
      const status = this.sender.paneStatus(paneId);
      if (status === null) paneId = null;
      else if (status === "working" || status === "blocked") return needsAction(`Target session ${paneId} is ${status}; wait for it or pick another executor/session.`);
    }
    // Only reuse an existing pane when session_policy is NOT explicitly "create".
    if (paneId === null && sessionPolicy !== "create" && executor !== undefined && executor.pane_id !== undefined && executor.agent_id === targetAgent) {
      const status = this.sender.paneStatus(executor.pane_id);
      if (status !== null && status !== "working" && status !== "blocked") paneId = executor.pane_id;
    }
    if (paneId === null && sessionPolicy !== "create" && executor !== undefined && (team?.preferences.reuse_idle_session ?? true)) {
      paneId = this.sender.idlePane(plan.workspace_id, plan.workspace, targetAgent);
    }
    if (paneId === null && executor !== undefined && (sessionPolicy === "create" || (team?.preferences.allow_new_session ?? true)) && this.sender.createSession !== undefined) {
      paneId = await this.sender.createSession(plan.workspace_id, plan.workspace, executor.name, launchCmd);
      createdSession = paneId !== null;
    }
    if (paneId === null) return needsAction(`No idle ${targetAgent} session in workspace ${plan.workspace} and none could be created; open one or edit target config.`);

    const warnings: string[] = [];
    if (!createdSession && (plan.start_command !== undefined || (plan.launch_args !== undefined && plan.launch_args.length > 0))) {
      warnings.push("复用现有会话时未重新执行启动命令/参数（如需生效请选「创建新会话」）。");
    }
    if (plan.env_ref !== undefined) {
      warnings.push(`env_ref「${plan.env_ref}」仅作为引用标识传入提示词，宿主不会向已运行会话注入明文凭据。`);
    }
    if (plan.model !== undefined) {
      if (this.sender.changeModel !== undefined) {
        const switched = await this.sender.changeModel(paneId, plan.model);
        if (!switched.ok || switched.applied === false) {
          return needsAction(`未能将目标会话 ${paneId} 切换至模型 ${plan.model}：${switched.reason ?? switched.code ?? "model switch not applied"}。请留空模型或换支持切换的会话。`);
        }
      } else {
        warnings.push(`宿主未挂载模型切换能力，目标模型「${plan.model}」仅写入执行提示词。`);
      }
    }

    const sent = await this.sender.send(paneId, this.executorPrompt(task, plan));
    if (!sent.ok) return needsAction(sent.reason ?? "Could not send the prompt to the target session.");
    const noteText = warnings.length > 0 ? warnings.join(" ") : null;
    const next: TeamTask = {
      ...task, state: "dispatched", dispatched_at: new Date().toISOString(), note: noteText,
      dispatch_target: { machine: plan.machine, workspace: plan.workspace, pane_id: paneId },
      updated_at: new Date().toISOString(),
    };
    this.replace(next);
    this.logActivity(id, "dispatched", `已派发至 ${plan.machine} / ${plan.workspace} / ${paneId}${plan.model ? `（模型：${plan.model}${this.sender.changeModel ? "，已应用" : "，仅提示"}）` : ""}`, {
      version: task.version ?? 1, ...(noteText ? { detail: noteText } : {}),
    });
    return { ok: true, value: next };
  }

  private executorPrompt(task: TeamTask, plan: TeamTaskPlan): string {
    return [
      `[Ovis 执行者注入包] 你是团队需求 ${task.id}（第 ${task.version ?? 1} 版）的执行者。这是独立需求，与其他需求无关。`,
      `原始需求：${task.requirement}`,
      ...(plan.model ? [`目标模型（按执行环境支持情况应用）：${plan.model}`] : []),
      ...(plan.env_ref ? [`环境配置引用：${plan.env_ref}`] : []),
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
