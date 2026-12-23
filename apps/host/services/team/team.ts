import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  teamConfigFrom, teamPlanFrom,
  type TeamConfig, type TeamTask, type TeamTaskPlan,
} from "../../../../packages/protocol/team-desk.ts";
import { REPORT_NEEDS_ACTION_TYPES } from "../../../../packages/protocol/inbox.ts";
import type { InboxReport } from "../../../../packages/protocol/inbox.ts";
import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";

export interface TeamDispatchSender {
  /** Send the confirmed prompt to a pane on this PC. Returns false when the pane is busy/gone. */
  send(paneId: string, prompt: string): Promise<{ ok: boolean; reason?: string }>;
  /** Agent status of a pane on this PC ("working" | "blocked" | "idle" | "done" | null when unknown/gone). */
  paneStatus(paneId: string): string | null;
  /** An idle agent pane for the executor in the workspace, when session_policy reuses one. */
  idlePane(workspaceId: string | undefined, workspace: string, agentId: string): string | null;
  readonly localMachineNames: () => readonly string[];
  /** Peer PCs reachable through the existing machine channel (same endpoints inbox sync uses). */
  peers?: () => readonly { readonly id: string; readonly name: string; readonly url: string; readonly token: string }[];
  /** Create a fresh tab/session in a workspace and optionally start the agent; returns its pane id. */
  createSession?: (workspaceId: string | undefined, workspace: string, label: string, startCommand: string | undefined) => Promise<string | null>;
}

type Fail = { readonly ok: false; readonly status: number; readonly error: { readonly code: string; readonly message: string } };
export type TeamOutcome<T> = { readonly ok: true; readonly value: T } | Fail;
const fail = (status: number, code: string, message: string): Fail => ({ ok: false, status, error: { code, message } });

export interface TeamTaskQuery {
  readonly include_archived?: boolean;
  readonly team_id?: string;
  readonly state?: string;
  readonly executor_id?: string;
  readonly machine?: string;
  readonly workspace?: string;
  readonly q?: string;
  readonly limit?: number;
  readonly offset?: number;
}

interface QueueItem { task_id: string; team_id: string; version: number; rework_note: string | null; enqueued_at: string }
interface ActivePrepare { task_id: string; version: number; started_at: string; pane_id?: string; resent?: boolean }
interface TeamDocument {
  version: 1; teams: TeamConfig[]; tasks: TeamTask[]; remote_keys?: string[];
  /** FIFO coordinator queue (persisted): one active refine per team, the rest wait their turn. */
  queue?: QueueItem[];
  active?: Record<string, ActivePrepare>;
}

/** Durable Team Desk store: teams + requirement cards in one JSON file under the state dir. */
export class TeamStore {
  private readonly path: string;
  private doc: TeamDocument;
  private readonly sender: TeamDispatchSender | null;
  private readonly prepareRetries = new Map<string, number>();
  private readonly pumping = new Set<string>();

  constructor(stateDir: string, sender: TeamDispatchSender | null = null) {
    this.path = join(stateDir, "team-desk.json");
    this.sender = sender;
    this.doc = this.read();
    this.doc.queue ??= [];
    this.doc.active ??= {};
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
    if (this.doc.queue.length > 0) {
      const timer = setTimeout(() => { for (const team of this.doc.teams) void this.pump(team.id).catch(() => {}); }, 5_000);
      (timer as { unref?: () => void }).unref?.();
    }
  }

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

  private logActivity(id: string, kind: string, text: string, extra: { report_id?: string; report_type?: string } = {}): void {
    const task = this.task(id); if (task === undefined) return;
    const activity = [...(task.activity ?? []), { at: new Date().toISOString(), kind, text, ...extra }].slice(-60);
    this.replace({ ...task, activity });
  }

  /** Append a linked inbox report to a card's timeline without changing its state, plan or version. */
  recordReport(report: { readonly id: string; readonly type: string; readonly body: string; readonly requirement_id?: string }): void {
    if (report.requirement_id === undefined) return;
    const task = this.task(report.requirement_id);
    if (task === undefined) return;
    this.logActivity(task.id, "report", `[${report.type}] ${report.body}`, { report_id: report.id, report_type: report.type });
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
          const paneId = isActive ? (active.pane_id ?? team?.coordinator?.pane_id ?? null) : null;
          return { ...task, version: task.version ?? 1, queue_position: positions.get(task.id) ?? null,
            coordinator_status: isActive && paneId !== null && this.sender !== null ? this.sender.paneStatus(paneId) : null,
            coordinator_pane_id: paneId, refine_sent_at: isActive ? active.started_at : null };
        }),
      queue: this.doc.queue ?? [],
    };
  }

  /** Filtered, paginated requirement cards for AI interfaces; card shape matches state(). */
  listTasks(query: TeamTaskQuery = {}): { teams: TeamConfig[]; tasks: TeamTask[]; queue: QueueItem[]; total: number } {
    const full = this.state(query.include_archived === true);
    const keyword = query.q?.trim().toLowerCase();
    const matched = full.tasks.filter((task) => {
      if (query.team_id !== undefined && task.team_id !== query.team_id) return false;
      if (query.state !== undefined && task.state !== query.state) return false;
      if (query.executor_id !== undefined && task.plan?.executor_id !== query.executor_id) return false;
      if (query.machine !== undefined && task.plan?.machine !== query.machine && task.plan?.machine_id !== query.machine && task.dispatch_target?.machine !== query.machine) return false;
      if (query.workspace !== undefined && task.plan?.workspace !== query.workspace && task.plan?.workspace_id !== query.workspace && task.dispatch_target?.workspace !== query.workspace) return false;
      if (keyword !== undefined && keyword !== "" && !JSON.stringify(task).toLowerCase().includes(keyword)) return false;
      return true;
    });
    const offset = query.offset !== undefined && Number.isSafeInteger(query.offset) && query.offset > 0 ? query.offset : 0;
    const limit = query.limit !== undefined && Number.isSafeInteger(query.limit) && query.limit > 0 ? query.limit : undefined;
    const tasks = limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + limit);
    return { teams: full.teams, tasks, queue: full.queue, total: matched.length };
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

  /**
   * A linked report that needs user action (blocked/error/decision or explicit action) returns a
   * dispatched card to needs_action so it re-enters the default pending view. Display reports
   * never move a card otherwise, and this only ever affects the linked requirement.
   */
  applyReport(report: Pick<InboxReport, "requirement_id" | "action" | "type" | "body">): void {
    if (report.requirement_id === undefined) return;
    const task = this.task(report.requirement_id);
    if (task === undefined || task.archived_at !== null || task.state !== "dispatched") return;
    const urgent = report.action === true || REPORT_NEEDS_ACTION_TYPES.has(report.type);
    if (!urgent) return;
    const next: TeamTask = {
      ...task, state: "needs_action", note: report.body, updated_at: new Date().toISOString(),
    };
    this.replace(next);
    this.logActivity(task.id, "report", `关联汇报需要处理：${report.body}`);
  }

  /** Coordinator submits the completed plan. Validated against the team's enabled executors/workspaces. */
  submitPlan(id: string, value: unknown): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched" && task.plan !== null && task.confirmed_version === task.plan.version) {
      // A rework round may replace a dispatched plan only after returnToCoordinator bumped the version.
      if ((value as Record<string, unknown>).requirement_version === undefined) {
        return fail(409, "already_dispatched", "A dispatched card cannot take a new plan; return it for rework first");
      }
    }
    const echo = value as Record<string, unknown>;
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
    const linked: TeamTaskPlan = { ...plan, requirement_id: id, requirement_version: expectedVersion };
    const next: TeamTask = { ...task, plan: linked, state: "awaiting_confirm", confirmed_version: null, note: null, updated_at: new Date().toISOString() };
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

  /** The person confirms (optionally overriding executor/workspace); only then may it dispatch. */
  confirm(id: string, override: { executor_id?: string | undefined; workspace?: string | undefined; workspace_id?: string | undefined; pane_id?: string | undefined }): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.plan === null) return fail(409, "no_plan", "No completed plan to confirm yet");
    if (task.state === "dispatched") return { ok: true, value: task };
    let plan: TeamTaskPlan = task.plan;
    if (override.executor_id !== undefined || override.workspace !== undefined) {
      const team = this.doc.teams.find((item) => item.id === task.team_id);
      const executor = team?.executors.find((member) => member.id === (override.executor_id ?? plan.executor_id) && member.enabled);
      if (executor === undefined) return fail(400, "executor_unknown", "Chosen executor is not an enabled team member");
      plan = {
        ...plan, executor_id: executor.id, machine: executor.machine,
        ...(executor.machine_id === undefined ? {} : { machine_id: executor.machine_id }),
        workspace: override.workspace ?? plan.workspace,
        ...(override.workspace_id === undefined ? {} : { workspace_id: override.workspace_id }),
        ...(override.pane_id === undefined ? {} : { pane_id: override.pane_id }),
        version: plan.version + 1,
      };
    }
    const next: TeamTask = { ...task, plan, state: "awaiting_dispatch", confirmed_version: plan.version, updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
  }

  returnToCoordinator(id: string, reworkNote?: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const note = reworkNote?.trim() ? reworkNote.trim().slice(0, 4000) : (task.rework_note ?? null);
    const queue = this.doc.queue ?? [];
    const queued = queue.find((item) => item.task_id === id);
    if (queued !== undefined) {
      // Already waiting: merge the rework feedback into its queue slot, never queue twice.
      queued.rework_note = note;
      queued.version = (task.version ?? 1) + 1;
      const next: TeamTask = { ...task, state: "refining", version: queued.version, rework_note: note, confirmed_version: null, updated_at: new Date().toISOString() };
      this.replace(next);
      return { ok: true, value: next };
    }
    const active = this.doc.active?.[task.team_id];
    const version = (task.version ?? 1) + 1;
    const next: TeamTask = {
      ...task, state: "refining", version, rework_note: note, confirmed_version: null,
      dispatched_at: null, updated_at: new Date().toISOString(),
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

  /** Send text to a member's session: local pane, idle pane in its workspace, or the peer PC that owns it. */
  private async sendToMember(
    member: { machine: string; machine_id?: string; pane_id?: string; workspace_id?: string; workspace?: string; workspaces: readonly string[]; agent_id: string },
    text: string,
    idempotencyKey: string,
  ): Promise<{ ok: boolean; reason?: string; pane_id?: string }> {
    if (this.sender === null) return { ok: false, reason: "no dispatch channel on this PC" };
    const localNames = this.sender.localMachineNames();
    const isLocal = localNames.length === 0 || localNames.includes(member.machine) || member.machine_id === "local";
    if (!isLocal) {
      const peer = (this.sender.peers?.() ?? []).find((item) => item.name === member.machine || item.id === member.machine_id);
      if (peer === undefined) return { ok: false, reason: `${member.machine} is not a connected peer PC` };
      try {
        const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/team/remote-send`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${peer.token}` },
          body: JSON.stringify({
            pane_id: member.pane_id, workspace_id: member.workspace_id,
            workspace: member.workspace ?? member.workspaces[0], agent_id: member.agent_id,
            text, idempotency_key: idempotencyKey,
          }),
        });
        const body = await response.json().catch(() => null) as { ok?: boolean; reason?: string; pane_id?: string } | null;
        if (response.ok && body?.ok) return body.pane_id === undefined ? { ok: true } : { ok: true, pane_id: body.pane_id };
        return { ok: false, reason: body?.reason ?? `peer answered ${response.status}` };
      } catch (error) {
        return { ok: false, reason: `peer unreachable: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    let paneId = member.pane_id ?? null;
    if (paneId !== null) {
      const status = this.sender.paneStatus(paneId);
      if (status === null) paneId = null;
      else if (status === "working" || status === "blocked") return { ok: false, reason: `session ${paneId} is ${status}` };
    }
    if (paneId === null) {
      paneId = this.sender.idlePane(member.workspace_id, member.workspace ?? member.workspaces[0] ?? "", member.agent_id);
    }
    if (paneId === null) return { ok: false, reason: `no idle ${member.agent_id} session found` };
    const chosenStatus = this.sender.paneStatus(paneId);
    if (chosenStatus === "working" || chosenStatus === "blocked") return { ok: false, reason: `session ${paneId} is ${chosenStatus}` };
    const sent = await this.sender.send(paneId, text);
    return sent.ok ? { ok: true, pane_id: paneId } : sent;
  }

  /**
   * A peer PC asks this PC to deliver text to a local session (cross-PC dispatch /
   * coordinator prepare). Idempotency keys are remembered so retries never re-send.
   */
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
    if (paneId === null && value.agent_id !== undefined) {
      paneId = this.sender.idlePane(value.workspace_id, value.workspace ?? "", value.agent_id);
    }
    if (paneId === null) return { ok: false, reason: "no idle target session on this PC" };
    const sent = await this.sender.send(paneId, value.text);
    if (!sent.ok) return sent;
    if (key !== undefined) {
      this.doc.remote_keys = [...(this.doc.remote_keys ?? []), key].slice(-500);
      this.save();
    }
    return { ok: true, pane_id: paneId };
  }

  /**
   * Dispatch the confirmed plan version exactly once. Busy session → needs_action
   * (never force input); repeat calls after dispatch return the same card.
   */
  async dispatch(id: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return { ok: true, value: task };
    if (task.plan === null || task.confirmed_version === null || task.confirmed_version !== task.plan.version) {
      return fail(409, "not_confirmed", "Confirm the completed plan before dispatching");
    }
    const plan = task.plan;
    const needsAction = (note: string): TeamOutcome<TeamTask> => {
      const next: TeamTask = { ...task, state: "needs_action", note, updated_at: new Date().toISOString() };
      this.replace(next);
      return { ok: true, value: next };
    };
    if (this.sender === null) return needsAction("No dispatch channel on this PC yet.");
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === plan.executor_id);
    const localNames = this.sender.localMachineNames();
    if (localNames.length > 0 && !localNames.includes(plan.machine) && plan.machine_id !== "local") {
      if (executor === undefined) return needsAction("Executor is no longer a team member.");
      const sent = await this.sendToMember(
        { ...executor, machine: plan.machine, ...(plan.machine_id === undefined ? {} : { machine_id: plan.machine_id }),
          ...(plan.pane_id === undefined ? {} : { pane_id: plan.pane_id }),
          ...(plan.workspace_id === undefined ? {} : { workspace_id: plan.workspace_id }), workspace: plan.workspace },
        this.executorPrompt(task, plan), `dispatch:${task.id}:v${plan.version}`,
      );
      if (!sent.ok) return needsAction(`Cross-PC dispatch to ${plan.machine} failed: ${sent.reason ?? "unavailable"}. Card kept; retry after reconnecting.`);
      const next: TeamTask = {
        ...task, state: "dispatched", dispatched_at: new Date().toISOString(), note: null,
        dispatch_target: { machine: plan.machine, workspace: plan.workspace, ...(sent.pane_id === undefined ? {} : { pane_id: sent.pane_id }) },
        updated_at: new Date().toISOString(),
      };
      this.replace(next);
      return { ok: true, value: next };
    }
    let paneId = plan.pane_id ?? null;
    if (paneId !== null) {
      const status = this.sender.paneStatus(paneId);
      if (status === null) paneId = null;
      else if (status === "working" || status === "blocked") {
        return needsAction(`Target session ${paneId} is ${status}; wait for it or pick another executor/session.`);
      }
    }
    if (paneId === null && executor !== undefined && executor.pane_id !== undefined) {
      const status = this.sender.paneStatus(executor.pane_id);
      if (status !== null && status !== "working" && status !== "blocked") paneId = executor.pane_id;
    }
    if (paneId === null && executor !== undefined
      && (executor.session_policy === "reuse_idle" || (team?.preferences.reuse_idle_session ?? true))) {
      paneId = this.sender.idlePane(plan.workspace_id, plan.workspace, executor.agent_id);
    }
    if (paneId === null && executor !== undefined
      && (executor.session_policy === "create" || (team?.preferences.allow_new_session ?? true))
      && this.sender.createSession !== undefined) {
      paneId = await this.sender.createSession(plan.workspace_id, plan.workspace, executor.name, executor.start_command);
      if (paneId !== null && executor.start_command === undefined) {
        // No launch command configured: the prompt itself is the first input of the new session.
      }
    }
    if (paneId === null) {
      return needsAction(`No idle ${executor?.agent_id ?? "agent"} session in workspace ${plan.workspace} and none could be created; open one or pick another executor.`);
    }
    const sent = await this.sender.send(paneId, this.executorPrompt(task, plan));
    if (!sent.ok) return needsAction(sent.reason ?? "Could not send the prompt to the target session.");
    const next: TeamTask = {
      ...task, state: "dispatched", dispatched_at: new Date().toISOString(), note: null,
      dispatch_target: { machine: plan.machine, workspace: plan.workspace, pane_id: paneId },
      updated_at: new Date().toISOString(),
    };
    this.replace(next);
    return { ok: true, value: next };
  }

  /** Self-contained executor injection: role, requirement, acceptance, and the linked report-back command. */
  private executorPrompt(task: TeamTask, plan: TeamTaskPlan): string {
    return [
      `[Ovis 执行者注入包] 你是团队需求 ${task.id}（第 ${task.version ?? 1} 版）的执行者。这是独立需求，与其他需求无关。`,
      `原始需求：${task.requirement}`,
      `验收要求：${plan.acceptance.join("；") || "见执行提示词"}`,
      `回报方式：完成/进展/阻塞时用 ovis report "简短内容" --requirement ${task.id} 回报（交付用 --type delivery，需要用户决策用 --type decision --action，并用 --next 给具体下一步、--link "查看 PR=https://..." 附真实链接）；不要只在会话里说。`,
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
