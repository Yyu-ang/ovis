import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  teamConfigFrom, teamPlanFrom,
  type TeamConfig, type TeamTask, type TeamTaskPlan,
} from "../../../../packages/protocol/team-desk.ts";
import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";

export interface TeamDispatchSender {
  /** Send the confirmed prompt to a pane on this PC. Returns false when the pane is busy/gone. */
  send(paneId: string, prompt: string): Promise<{ ok: boolean; reason?: string }>;
  /** Agent status of a pane on this PC ("working" | "blocked" | "idle" | "done" | null when unknown/gone). */
  paneStatus(paneId: string): string | null;
  /** An idle agent pane for the executor in the workspace, when session_policy reuses one. */
  idlePane(workspaceId: string | undefined, workspace: string, agentId: string): string | null;
  readonly localMachineNames: () => readonly string[];
}

type Fail = { readonly ok: false; readonly status: number; readonly error: { readonly code: string; readonly message: string } };
export type TeamOutcome<T> = { readonly ok: true; readonly value: T } | Fail;
const fail = (status: number, code: string, message: string): Fail => ({ ok: false, status, error: { code, message } });

interface TeamDocument { version: 1; teams: TeamConfig[]; tasks: TeamTask[] }

/** Durable Team Desk store: teams + requirement cards in one JSON file under the state dir. */
export class TeamStore {
  private readonly path: string;
  private doc: TeamDocument;
  private readonly sender: TeamDispatchSender | null;

  constructor(stateDir: string, sender: TeamDispatchSender | null = null) {
    this.path = join(stateDir, "team-desk.json");
    this.sender = sender;
    this.doc = this.read();
  }

  private read(): TeamDocument {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<TeamDocument>;
      if (parsed.version === 1 && Array.isArray(parsed.teams) && Array.isArray(parsed.tasks)) {
        return {
          version: 1,
          teams: parsed.teams.map(teamConfigFrom).filter((item): item is TeamConfig => item !== null),
          tasks: parsed.tasks as TeamTask[],
        };
      }
    } catch { /* first run */ }
    return { version: 1, teams: [], tasks: [] };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.doc, null, 2));
    renameSync(tmp, this.path);
  }

  state(): { teams: TeamConfig[]; tasks: TeamTask[] } {
    return { teams: this.doc.teams, tasks: this.doc.tasks.filter((task) => task.archived_at === null) };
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
      dispatch_target: null, note: null, archived_at: null, created_at: now, updated_at: now,
    };
    this.doc.tasks.push(task);
    this.save();
    return { ok: true, value: task };
  }

  private task(id: string): TeamTask | undefined {
    return this.doc.tasks.find((item) => item.id === id);
  }

  getTask(id: string): TeamTask | null {
    return this.task(id) ?? null;
  }

  /** Coordinator submits the completed plan. Validated against the team's enabled executors/workspaces. */
  submitPlan(id: string, value: unknown): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return fail(409, "already_dispatched", "A dispatched card cannot take a new plan");
    const plan = teamPlanFrom(value, (task.plan?.version ?? 0) + 1);
    if (plan === null) return fail(400, "invalid_plan", "Expected title, summary, refined_requirement, prompt, executor_id, machine, workspace");
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === plan.executor_id && member.enabled);
    if (executor === undefined) return fail(400, "executor_unknown", `Executor ${plan.executor_id} is not an enabled member of team ${task.team_id}`);
    if (executor.workspaces.length > 0 && !executor.workspaces.includes(plan.workspace)
      && !(plan.workspace_id !== undefined && executor.workspaces.includes(plan.workspace_id))) {
      return fail(400, "workspace_not_allowed", `Workspace ${plan.workspace} is outside ${executor.name}'s allowed workspaces`);
    }
    const next: TeamTask = { ...task, plan, state: "awaiting_confirm", confirmed_version: null, note: null, updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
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

  returnToCoordinator(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return fail(409, "already_dispatched", "A dispatched card cannot go back");
    const next: TeamTask = { ...task, state: "refining", confirmed_version: null, updated_at: new Date().toISOString() };
    this.replace(next);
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
    const localNames = this.sender.localMachineNames();
    if (localNames.length > 0 && !localNames.includes(plan.machine) && plan.machine_id !== "local") {
      return needsAction(`Executor is on ${plan.machine}; dispatch from that PC's Ovis (cross-PC dispatch not wired yet).`);
    }
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === plan.executor_id);
    let paneId = plan.pane_id ?? null;
    if (paneId !== null) {
      const status = this.sender.paneStatus(paneId);
      if (status === null) paneId = null;
      else if (status === "working" || status === "blocked") {
        return needsAction(`Target session ${paneId} is ${status}; wait for it or pick another executor/session.`);
      }
    }
    if (paneId === null && executor !== undefined && executor.session_policy === "reuse_idle") {
      paneId = this.sender.idlePane(plan.workspace_id, plan.workspace, executor.agent_id);
    }
    if (paneId === null) {
      return needsAction(`No idle ${executor?.agent_id ?? "agent"} session in workspace ${plan.workspace}; open one or pick another executor.`);
    }
    const sent = await this.sender.send(paneId, plan.prompt);
    if (!sent.ok) return needsAction(sent.reason ?? "Could not send the prompt to the target session.");
    const next: TeamTask = {
      ...task, state: "dispatched", dispatched_at: new Date().toISOString(), note: null,
      dispatch_target: { machine: plan.machine, workspace: plan.workspace, pane_id: paneId },
      updated_at: new Date().toISOString(),
    };
    this.replace(next);
    return { ok: true, value: next };
  }

  private replace(task: TeamTask): void {
    const at = this.doc.tasks.findIndex((item) => item.id === task.id);
    if (at >= 0) this.doc.tasks[at] = task;
    this.save();
  }
}
