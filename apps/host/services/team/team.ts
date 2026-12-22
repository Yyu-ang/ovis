import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  computePlanDiff,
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
  type TeamConfig,
  type TeamMember,
  type TeamTask,
  type TeamTaskActivity,
  type TeamTaskPlan,
} from "../../../../packages/protocol/team-desk.ts";
import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";
import { AcpCoordinatorClient, type AcpCoordinatorRunner } from "./acp-coordinator.ts";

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

function isAllowedAgent(member: TeamMember): boolean {
  if (member.mode === "acp" && member.agent_id === "acp" && member.acp !== undefined) return true;
  return resolveReportAgent(member.agent_id) !== null;
}

function formatLaunchCommand(base: string | undefined, launchArgs: readonly string[] | undefined): string | undefined {
  if (!base || base.trim() === "") return undefined;
  const trimmed = base.trim();
  if (!launchArgs || launchArgs.length === 0) return trimmed;
  const quoted = launchArgs.map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg));
  return `${trimmed} ${quoted.join(" ")}`;
}

/** Durable Team Desk store: teams + requirement cards in one JSON file under the state dir. */
export class TeamStore {
  private readonly path: string;
  private doc: TeamDocument;
  private readonly sender: TeamDispatchSender | null;
  private readonly acp: AcpCoordinatorRunner;
  private readonly prepareRetries = new Map<string, number>();
  private readonly pumping = new Set<string>();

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
      if (task.state === "refining" && task.plan === null && task.archived_at === null
        && !this.doc.queue.some((q) => q.task_id === task.id)
        && !Object.values(this.doc.active).some((a) => a.task_id === task.id)) {
        this.doc.queue.push({ task_id: task.id, team_id: task.team_id, version: task.version ?? 1, rework_note: task.rework_note ?? null, enqueued_at: new Date().toISOString() });
      }
    }
    if (this.doc.queue.length > 0) {
      const timer = setTimeout(() => { for (const team of this.doc.teams) void this.pump(team.id).catch(() => {}); }, 5_000);
      (timer as { unref?: () => void }).unref?.();
    }
  }

  close(): void { this.acp.close(); }

  private read(): TeamDocument {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<TeamDocument>;
      if (parsed.version === 1 && Array.isArray(parsed.teams) && Array.isArray(parsed.tasks)) {
        return {
          version: 1,
          teams: parsed.teams.map(teamConfigFrom).filter((item): item is TeamConfig => item !== null),
          tasks: parsed.tasks as TeamTask[],
          ...(Array.isArray(parsed.remote_keys) ? { remote_keys: parsed.remote_keys as string[] } : {}),
          queue: Array.isArray(parsed.queue) ? parsed.queue as QueueItem[] : [],
          active: typeof parsed.active === "object" && parsed.active !== null ? parsed.active as Record<string, ActivePrepare> : {},
        };
      }
    } catch { /* first run */ }
    return { version: 1, teams: [], tasks: [], queue: [], active: {} };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.doc, null, 2));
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
    this.doc.tasks = this.doc.tasks.filter((t) => t.id !== id);
    this.doc.queue = (this.doc.queue ?? []).filter((q) => q.task_id !== id);
    const activeTeam = Object.entries(this.doc.active ?? {}).find(([, a]) => a.task_id === id)?.[0];
    this.save();
    if (activeTeam !== undefined) this.finishActive(activeTeam, id);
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
                ? (task.coordinator_waiting_permission ? "blocked" : (delivery === "processing" || delivery === "acknowledged" ? "working" : (task.coordinator_status ?? "starting")))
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
    const filtered = machineFilter ? rawMachines.filter((m) => m.name === machineFilter || m.id === machineFilter) : rawMachines;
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
        return { ok: false, mode: "session", code: "invalid_coordinator", warnings: [], error: "Coordinator config is invalid (check id, name, agent_id, machine, and acp.command when mode=acp)." };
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
      return this.acp.probe(coordinator.acp);
    }
    if (this.sender === null) return { ok: false, mode: "session", code: "no_channel", warnings: [], error: "No dispatch channel on this PC." };
    const localNames = this.sender.localMachineNames();
    const isLocal = localNames.length === 0 || localNames.includes(coordinator.machine) || coordinator.machine_id === "local";
    if (!isLocal) {
      const peer = (this.sender.peers?.() ?? []).find((item) => item.name === coordinator!.machine || item.id === coordinator!.machine_id);
      if (peer === undefined) return { ok: false, mode: "session", code: "peer_offline", warnings: [], error: `${coordinator.machine} is not a connected peer PC.` };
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
    const echo = value as Record<string, unknown>;
    if (task.state === "dispatched" && task.plan !== null && task.confirmed_version === task.plan.version && echo.requirement_version === undefined) {
      return fail(409, "already_dispatched", "A dispatched card cannot take a new plan; return it for rework first");
    }
    if (echo.requirement_id !== undefined && echo.requirement_id !== id) {
      return fail(409, "requirement_mismatch", `Plan echoes ${JSON.stringify(echo.requirement_id)} but was submitted for ${id}; refusing to cross requirements`);
    }
    const expectedVersion = task.version ?? 1;
    if (echo.requirement_version !== undefined && echo.requirement_version !== expectedVersion) {
      return fail(409, "version_mismatch", `Plan is for ${id} v${JSON.stringify(echo.requirement_version)} but the card is at v${expectedVersion}; stale round refused`);
    }
    const active = this.doc.active?.[task.team_id];
    if (active !== undefined && active.task_id === id && echo.requirement_version === undefined) {
      return fail(409, "version_required", `Coordinator plan for ${id} must echo requirement_id and requirement_version=${expectedVersion}`);
    }
    const plan = teamPlanFrom(value, (task.plan?.version ?? 0) + 1);
    if (plan === null) return fail(400, "invalid_plan", "Expected title, summary, refined_requirement, prompt, executor_id, machine, workspace");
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
      coordinator_waiting_permission: null, updated_at: now,
    };
    this.replace(next);
    this.logActivity(id, "plan", `协调员已回交方案 v${linked.version}（需求第 ${expectedVersion} 版），待确认`, {
      version: expectedVersion, ...(linked.coordinator_response ? { detail: linked.coordinator_response } : {}),
    });
    this.finishActive(task.team_id, id);
    return { ok: true, value: next };
  }

  private finishActive(teamId: string, taskId: string): void {
    const active = this.doc.active?.[teamId];
    if (active !== undefined && active.task_id === taskId) { delete this.doc.active![teamId]; this.save(); }
    void this.pump(teamId).catch(() => {});
  }
  /** Person confirms (or saves edited dispatch config in needs_action) without losing recommended_plan. */
  confirm(id: string, override: PlanDispatchOverrides): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.plan === null) return fail(409, "no_plan", "No completed plan to confirm yet");
    if (task.state === "dispatched") return { ok: true, value: task };
    const hasOverride = override.executor_id !== undefined || override.machine !== undefined || override.workspace !== undefined
      || override.workspace_id !== undefined || override.pane_id !== undefined || override.agent_id !== undefined
      || override.model !== undefined || override.session_policy !== undefined || override.start_command !== undefined
      || override.launch_args !== undefined || override.env_ref !== undefined || override.prompt !== undefined
      || override.refined_requirement !== undefined || override.constraints !== undefined || override.acceptance !== undefined;
    let plan: TeamTaskPlan = task.plan;
    const prevPlan = task.plan;
    if (hasOverride) {
      const team = this.doc.teams.find((item) => item.id === task.team_id);
      const targetExecutorId = override.executor_id ?? plan.executor_id;
      const executor = team?.executors.find((member) => member.id === targetExecutorId && member.enabled);
      if (executor === undefined) return fail(400, "executor_unknown", "所选执行者不是该团队已启用的成员。");
      const targetMachine = override.machine ?? executor.machine;
      const machineIdMatches = override.machine_id !== undefined && executor.machine_id !== undefined && override.machine_id === executor.machine_id;
      if (override.machine !== undefined && override.machine !== executor.machine && !machineIdMatches) {
        return fail(400, "machine_mismatch", `执行者「${executor.name}」位于机器 ${executor.machine}，与所选机器 ${override.machine} 不匹配，请先切换该机器上的执行者。`);
      }
      const targetWorkspace = override.workspace ?? plan.workspace;
      const targetWorkspaceId = override.workspace_id ?? (override.workspace !== undefined && override.workspace !== plan.workspace ? undefined : plan.workspace_id);
      if (executor.workspaces.length > 0 && !executor.workspaces.includes(targetWorkspace)
        && !(targetWorkspaceId !== undefined && executor.workspaces.includes(targetWorkspaceId))) {
        return fail(400, "workspace_not_allowed", `工作区「${targetWorkspace}」不在执行者「${executor.name}」允许范围内（${executor.workspaces.join(", ")}）。`);
      }
      if (override.agent_id !== undefined && override.agent_id !== executor.agent_id && resolveReportAgent(override.agent_id) === null) {
        return fail(400, "unknown_agent", `不支持的 Agent 类型：${override.agent_id}`);
      }
      if (override.model !== undefined && (override.model.length > 256 || /\s/.test(override.model))) {
        return fail(400, "invalid_model", "模型名称不能为空白或超过 256 字符。");
      }
      if (override.env_ref !== undefined && !isSafeEnvRef(override.env_ref)) {
        return fail(400, "invalid_env_ref", "环境配置引用只能是安全标识符（字母开头，仅含字母/数字/_.-），严禁填入明文密钥或赋值语句。");
      }
      if (override.start_command !== undefined && (override.start_command.length > 2000 || /[\r\n]/.test(override.start_command))) {
        return fail(400, "invalid_start_command", "启动命令必须为单行且不超过 2000 字符。");
      }
      if (override.launch_args !== undefined && (override.launch_args.length > 20 || override.launch_args.some((a) => a.length > 256))) {
        return fail(400, "invalid_launch_args", "启动参数最多 20 项，每项不超过 256 字符。");
      }
      const nextMachineId = override.machine_id ?? executor.machine_id;
      const machineChanged = override.machine !== undefined && override.machine !== plan.machine;
      const executorChanged = override.executor_id !== undefined && override.executor_id !== plan.executor_id;
      const nextPaneId = override.pane_id !== undefined ? override.pane_id : (machineChanged || executorChanged ? executor.pane_id : plan.pane_id);
      plan = {
        ...plan,
        executor_id: executor.id,
        machine: targetMachine,
        ...(nextMachineId === undefined ? {} : { machine_id: nextMachineId }),
        workspace: targetWorkspace,
        ...(targetWorkspaceId === undefined ? {} : { workspace_id: targetWorkspaceId }),
        ...(nextPaneId === undefined ? {} : { pane_id: nextPaneId }),
        agent_id: override.agent_id ?? executor.agent_id,
        ...(override.model === undefined ? (plan.model === undefined ? {} : { model: plan.model }) : { model: override.model }),
        session_policy: override.session_policy ?? plan.session_policy ?? executor.session_policy,
        ...(override.start_command === undefined ? (plan.start_command === undefined ? {} : { start_command: plan.start_command }) : { start_command: override.start_command }),
        ...(override.launch_args === undefined ? (plan.launch_args === undefined ? {} : { launch_args: plan.launch_args }) : { launch_args: override.launch_args }),
        ...(override.env_ref === undefined ? (plan.env_ref === undefined ? {} : { env_ref: plan.env_ref }) : { env_ref: override.env_ref }),
        prompt: override.prompt ?? plan.prompt,
        refined_requirement: override.refined_requirement ?? plan.refined_requirement,
        constraints: override.constraints ?? plan.constraints,
        acceptance: override.acceptance ?? plan.acceptance,
        source: "user",
        version: plan.version + 1,
      };
      if ((machineChanged || executorChanged) && override.pane_id === undefined && executor.pane_id === undefined) {
        const { pane_id: _drop, ...rest } = plan;
        plan = rest;
      }
      if (override.workspace !== undefined && override.workspace !== prevPlan.workspace && override.workspace_id === undefined) {
        const { workspace_id: _dropWs, ...rest } = plan;
        plan = rest;
      }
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
      coordinator_waiting_permission: null, note: null, updated_at: now,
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
      return { ok: true, value: next };
    }
    void this.prepare(id, feedbackId).catch(() => { /* recorded */ });
    return { ok: true, value: next };
  }

  ackTask(id: string, input: { delivery_id?: string | undefined; message?: string | undefined }): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const list = task.feedback_history ?? [];
    const target = input.delivery_id ? list.find((f) => f.id === input.delivery_id) : list[list.length - 1];
    const now = new Date().toISOString();
    if (target !== undefined) {
      this.updateFeedback(id, target.id, {
        delivery_status: target.delivery_status === "plan_submitted" ? "plan_submitted" : "acknowledged",
        acknowledged_at: now,
        ...(input.message ? { coordinator_response: input.message } : {}),
      });
    } else {
      this.replace({ ...task, coordinator_delivery: "acknowledged", updated_at: now });
    }
    this.logActivity(id, "acknowledged", input.message ? `协调员已确认收到：${input.message}` : "协调员已确认收到反馈", {
      version: task.version ?? 1, ...(target ? { delivery_id: target.id } : {}),
    });
    return { ok: true, value: this.task(id)! };
  }

  async retryFeedback(id: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const latest = task.feedback_history?.[task.feedback_history.length - 1];
    if (latest !== undefined) {
      this.updateFeedback(id, latest.id, { delivery_status: "queued", failure_reason: undefined });
      this.logActivity(id, "retry_feedback", "正在重发退回意见给协调员", { version: task.version ?? 1, delivery_id: latest.id });
    }
    const queue = this.doc.queue ?? [];
    if (!queue.some((q) => q.task_id === id)) {
      queue.push({
        task_id: id, team_id: task.team_id, version: task.version ?? 1,
        rework_note: latest?.note || task.rework_note || null,
        ...(latest ? { feedback_id: latest.id } : {}),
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
    if (this.pumping.has(teamId)) return;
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
        : [`收到后可先回执：ovis task ack ${task.id}${head.feedback_id ? ` --delivery ${head.feedback_id}` : ""}；只读调查后回交：ovis task submit-plan ${task.id} --file <plan.json>`]),
      `plan.json 字段：title, summary, refined_requirement, prompt（完整执行提示词）, constraints[], acceptance[], executor_id, machine, workspace, coordinator_response（可选，说明如何回应返工意见）, 以及必须原样回显的 requirement_id: "${task.id}", requirement_version: ${version}（版本对不上会被拒绝，防串需求）。`,
      `无法确定的关键事项写进 summary 说明，不要猜。回交后停下等用户确认。`,
    ].join("\n");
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
      this.doc.queue = this.doc.queue.filter((item) => item !== head);
      this.doc.active[teamId] = { task_id: task.id, version, started_at: now, mode: "acp", ...(head.feedback_id ? { feedback_id: head.feedback_id } : {}) };
      this.save();
      this.logActivity(task.id, "sending", `正在通过 ACP 协调员 ${coordinator.name} 发送完善请求`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
      const outcome = await this.acp.runPrompt({
        teamId, config: coordinator.acp, prompt, existingSessionId: task.acp_session_id ?? null,
        callbacks: {
          onSessionReady: ({ sessionId, reused, warnings }) => {
            const cur = this.task(task.id); if (cur === undefined) return;
            this.replace({ ...cur, acp_session_id: sessionId, coordinator_delivery: "delivered", coordinator_status: "working", coordinator_waiting_permission: null, updated_at: new Date().toISOString() });
            this.updateFeedback(task.id, head.feedback_id, { delivery_status: "delivered", delivered_at: new Date().toISOString(), delivery_receipt: `acp:${sessionId}`, target_mode: "acp", target_ref: coordinator.name });
            this.logActivity(task.id, "delivered", `已送达 ACP 会话 ${sessionId}${reused ? "（复用）" : "（新建）"}`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}), ...(warnings.length > 0 ? { detail: warnings.join(" | ") } : {}) });
          },
          onUpdate: ({ phase }) => {
            const cur = this.task(task.id); if (cur === undefined) return;
            const at = new Date().toISOString();
            this.updateFeedback(task.id, head.feedback_id, { delivery_status: phase, ...(phase === "acknowledged" ? { acknowledged_at: at } : { processing_at: at }) });
            if (phase === "acknowledged") this.logActivity(task.id, "acknowledged", "ACP 协调员已开始处理", { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
          },
          onPermissionWait: (desc) => {
            const cur = this.task(task.id); if (cur === undefined) return;
            this.replace({ ...cur, coordinator_waiting_permission: desc, coordinator_status: "blocked", updated_at: new Date().toISOString() });
            this.logActivity(task.id, "permission_wait", `ACP 协调员等待授权（最小权限策略已拒绝自动执行）：${desc}`, { version });
          },
        },
      });
      if (!outcome.ok) {
        const status: DeliveryStatus = outcome.timed_out ? "timeout" : "failed";
        const reason = outcome.reason ?? "ACP coordinator unavailable";
        this.updateFeedback(task.id, head.feedback_id, { delivery_status: status, failure_reason: reason });
        const cur = this.task(task.id);
        if (cur !== undefined && cur.state === "refining") {
          this.replace({ ...cur, coordinator_delivery: status, coordinator_status: "error", coordinator_waiting_permission: null, note: `ACP 协调员${outcome.timed_out ? "超时" : "调用失败"}：${redactSensitiveText(reason)}。反馈已保留，可重试或恢复协调员。`, updated_at: new Date().toISOString() });
        }
        this.logActivity(task.id, status === "timeout" ? "timeout" : "delivery_failed", `ACP 协调员${outcome.timed_out ? "超时" : "失败"}：${reason}`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
        this.finishActive(teamId, task.id);
        return;
      }
      const after = this.task(task.id);
      if (after !== undefined && after.state === "refining") {
        if (outcome.plan !== undefined) {
          const submitted = this.submitPlan(task.id, { ...outcome.plan, requirement_id: task.id, requirement_version: version });
          if (!submitted.ok) {
            this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: submitted.error.message });
            setNote(`ACP 协调员返回的方案未通过校验：${submitted.error.message}。请重试或退回修改。`);
            this.logActivity(task.id, "delivery_failed", `ACP 方案校验失败：${submitted.error.message}`, { version });
            this.finishActive(teamId, task.id);
          }
        } else {
          this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: "ACP coordinator did not return a structured JSON plan" });
          setNote("ACP 协调员已回应但未返回结构化 JSON 方案，可重试或切换回会话模式。");
          this.logActivity(task.id, "delivery_failed", "ACP 协调员未返回结构化 JSON 方案", { version });
          this.finishActive(teamId, task.id);
        }
      }
      return;
    }

    const sent = await this.sendToMember(coordinator, prompt, `prepare:${task.id}:v${version}${head.feedback_id ? `:${head.feedback_id}` : ""}`);
    if (!sent.ok) {
      const attempts = (this.prepareRetries.get(task.id) ?? 0) + 1;
      this.prepareRetries.set(task.id, attempts);
      const reason = sent.reason ?? "unavailable";
      this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: reason });
      const cur = this.task(task.id);
      if (cur !== undefined && cur.state === "refining") {
        this.replace({ ...cur, coordinator_delivery: "failed", note: `协调员 ${coordinator.name} 暂时联系不上（${redactSensitiveText(reason)}），反馈与需求已保留，恢复后自动继续或点击重发。`, updated_at: new Date().toISOString() });
      }
      this.logActivity(task.id, "delivery_failed", `投递失败（将自动重试）：${reason}`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
      if (attempts <= 120) {
        const timer = setTimeout(() => { void this.pump(teamId).catch(() => {}); }, 30_000);
        (timer as { unref?: () => void }).unref?.();
      }
      return;
    }
    this.prepareRetries.delete(task.id);
    this.doc.queue = this.doc.queue.filter((item) => item !== head);
    const chosenPane = sent.pane_id ?? coordinator.pane_id;
    const receipt = sent.receipt ?? (chosenPane ? `pane:${chosenPane}` : "session:sent");
    this.doc.active[teamId] = { task_id: task.id, version, started_at: new Date().toISOString(), mode: "session", ...(chosenPane ? { pane_id: chosenPane } : {}), ...(head.feedback_id ? { feedback_id: head.feedback_id } : {}) };
    this.updateFeedback(task.id, head.feedback_id, { delivery_status: "delivered", delivered_at: new Date().toISOString(), delivery_receipt: receipt, target_mode: "session", target_ref: chosenPane ?? coordinator.name });
    this.logActivity(task.id, "delivered", `已送达协调员 ${coordinator.name}（回执：${receipt}）`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
    this.save();
    const current = this.task(task.id);
    if (current !== undefined) this.replace({ ...current, note: null, coordinator_delivery: "delivered", updated_at: new Date().toISOString() });
    const watchdog = setInterval(() => {
      const active = this.doc.active?.[teamId];
      if (active === undefined || active.task_id !== task.id) { clearInterval(watchdog); return; }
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
        clearInterval(watchdog);
        const stuck = this.task(task.id);
        if (stuck !== undefined && stuck.state === "refining") {
          this.updateFeedback(task.id, active.feedback_id, { delivery_status: "timeout", failure_reason: "等待协调员回交超时" });
          this.replace({ ...stuck, coordinator_delivery: "timeout", note: "协调员这一轮超时未回交方案，已释放队列；反馈已保留，可点击重发。", updated_at: new Date().toISOString() });
          this.logActivity(task.id, "timeout", "等待协调员回交超时，已释放队列", { version, ...(active.feedback_id ? { delivery_id: active.feedback_id } : {}) });
        }
        this.finishActive(teamId, task.id);
      }
    }, 30_000);
    (watchdog as { unref?: () => void }).unref?.();
  }

  private async sendToMember(
    member: { machine: string; machine_id?: string; pane_id?: string; workspace_id?: string; workspace?: string; workspaces: readonly string[]; agent_id: string },
    text: string, idempotencyKey: string,
  ): Promise<{ ok: boolean; reason?: string; pane_id?: string; receipt?: string }> {
    if (this.sender === null) return { ok: false, reason: "no dispatch channel on this PC" };
    const localNames = this.sender.localMachineNames();
    const isLocal = localNames.length === 0 || localNames.includes(member.machine) || member.machine_id === "local";
    if (!isLocal) {
      const peer = (this.sender.peers?.() ?? []).find((item) => item.name === member.machine || item.id === member.machine_id);
      if (peer === undefined) return { ok: false, reason: `${member.machine} is not a connected peer PC` };
      try {
        const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/team/remote-send`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${peer.token}` },
          body: JSON.stringify({ pane_id: member.pane_id, workspace_id: member.workspace_id, workspace: member.workspace ?? member.workspaces[0], agent_id: member.agent_id, text, idempotency_key: idempotencyKey }),
        });
        const body = await response.json().catch(() => null) as { ok?: boolean; reason?: string; pane_id?: string; duplicate?: boolean } | null;
        if (response.ok && body?.ok) return { ok: true, ...(body.pane_id === undefined ? {} : { pane_id: body.pane_id }), receipt: body.duplicate ? `remote:${peer.name}:dup` : `remote:${peer.name}:${body.pane_id ?? "ok"}` };
        return { ok: false, reason: body?.reason ?? `peer answered ${response.status}` };
      } catch (error) { return { ok: false, reason: `peer unreachable: ${error instanceof Error ? error.message : String(error)}` }; }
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
    return sent.ok ? { ok: true, pane_id: paneId, receipt: `pane:${paneId}` } : sent;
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
      const next: TeamTask = { ...task, state: "needs_action", note: redactSensitiveText(note), updated_at: new Date().toISOString() };
      this.replace(next); this.logActivity(id, "needs_action", note, { version: task.version ?? 1 });
      return { ok: true, value: next };
    };
    if (this.sender === null) return needsAction("No dispatch channel on this PC yet.");
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === plan.executor_id);
    const targetAgent = plan.agent_id ?? executor?.agent_id ?? "agent";
    const sessionPolicy = plan.session_policy ?? executor?.session_policy ?? "reuse_idle";
    const launchCmd = formatLaunchCommand(plan.start_command ?? executor?.start_command, plan.launch_args);
    const localNames = this.sender.localMachineNames();
    if (localNames.length > 0 && !localNames.includes(plan.machine) && plan.machine_id !== "local") {
      if (executor === undefined) return needsAction("Executor is no longer a team member.");
      const sent = await this.sendToMember(
        { ...executor, agent_id: targetAgent, machine: plan.machine, ...(plan.machine_id === undefined ? {} : { machine_id: plan.machine_id }), ...(plan.pane_id === undefined ? {} : { pane_id: plan.pane_id }), ...(plan.workspace_id === undefined ? {} : { workspace_id: plan.workspace_id }), workspace: plan.workspace },
        this.executorPrompt(task, plan), `dispatch:${task.id}:v${plan.version}`,
      );
      if (!sent.ok) return needsAction(`Cross-PC dispatch to ${plan.machine} failed: ${sent.reason ?? "unavailable"}. Card kept; retry or edit target config.`);
      const next: TeamTask = { ...task, state: "dispatched", dispatched_at: new Date().toISOString(), note: null, dispatch_target: { machine: plan.machine, workspace: plan.workspace, ...(sent.pane_id === undefined ? {} : { pane_id: sent.pane_id }) }, updated_at: new Date().toISOString() };
      this.replace(next); this.logActivity(id, "dispatched", `已派发至 ${plan.machine} / ${plan.workspace}${sent.pane_id ? ` / ${sent.pane_id}` : ""}`, { version: task.version ?? 1 });
      return { ok: true, value: next };
    }
    let paneId = plan.pane_id ?? null;
    if (paneId !== null) {
      const status = this.sender.paneStatus(paneId);
      if (status === null) paneId = null;
      else if (status === "working" || status === "blocked") return needsAction(`Target session ${paneId} is ${status}; wait for it or pick another executor/session.`);
    }
    if (paneId === null && executor !== undefined && executor.pane_id !== undefined && executor.agent_id === targetAgent) {
      const status = this.sender.paneStatus(executor.pane_id);
      if (status !== null && status !== "working" && status !== "blocked") paneId = executor.pane_id;
    }
    if (paneId === null && executor !== undefined && (sessionPolicy === "reuse_idle" || (team?.preferences.reuse_idle_session ?? true))) {
      paneId = this.sender.idlePane(plan.workspace_id, plan.workspace, targetAgent);
    }
    if (paneId === null && executor !== undefined && (sessionPolicy === "create" || (team?.preferences.allow_new_session ?? true)) && this.sender.createSession !== undefined) {
      paneId = await this.sender.createSession(plan.workspace_id, plan.workspace, executor.name, launchCmd);
    }
    if (paneId === null) return needsAction(`No idle ${targetAgent} session in workspace ${plan.workspace} and none could be created; open one or edit target config.`);
    const sent = await this.sender.send(paneId, this.executorPrompt(task, plan));
    if (!sent.ok) return needsAction(sent.reason ?? "Could not send the prompt to the target session.");
    const next: TeamTask = { ...task, state: "dispatched", dispatched_at: new Date().toISOString(), note: null, dispatch_target: { machine: plan.machine, workspace: plan.workspace, pane_id: paneId }, updated_at: new Date().toISOString() };
    this.replace(next); this.logActivity(id, "dispatched", `已派发至 ${plan.machine} / ${plan.workspace} / ${paneId}${plan.model ? `（模型：${plan.model}）` : ""}`, { version: task.version ?? 1 });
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