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
  /** Peer PCs reachable through the existing machine channel (same endpoints inbox sync uses). */
  peers?: () => readonly { readonly id: string; readonly name: string; readonly url: string; readonly token: string }[];
  /** Create a fresh tab/session in a workspace and optionally start the agent; returns its pane id. */
  createSession?: (workspaceId: string | undefined, workspace: string, label: string, startCommand: string | undefined) => Promise<string | null>;
}

type Fail = { readonly ok: false; readonly status: number; readonly error: { readonly code: string; readonly message: string } };
export type TeamOutcome<T> = { readonly ok: true; readonly value: T } | Fail;
const fail = (status: number, code: string, message: string): Fail => ({ ok: false, status, error: { code, message } });

interface TeamDocument { version: 1; teams: TeamConfig[]; tasks: TeamTask[]; remote_keys?: string[] }

/** Durable Team Desk store: teams + requirement cards in one JSON file under the state dir. */
export class TeamStore {
  private readonly path: string;
  private doc: TeamDocument;
  private readonly sender: TeamDispatchSender | null;
  private readonly prepareRetries = new Map<string, number>();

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

  state(includeArchived = false): { teams: TeamConfig[]; tasks: TeamTask[] } {
    return { teams: this.doc.teams, tasks: this.doc.tasks.filter((task) => includeArchived || task.archived_at === null) };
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
      dispatch_target: null, note: null, archived_at: null, created_at: now, updated_at: now,
    };
    this.doc.tasks.push(task);
    this.save();
    void this.prepare(task.id).catch(() => { /* note is recorded by prepare itself */ });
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
   * Hand a refining card to the team's coordinator session automatically: the
   * coordinator investigates read-only and submits the structured plan back with
   * `ovis task submit-plan`. Local pane via herdr, remote PC via the peer channel.
   * Busy/offline coordinator leaves the card refining with an explanatory note.
   */
  async prepare(id: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return fail(409, "already_dispatched", "A dispatched card needs no coordinator");
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const coordinator = team?.coordinator ?? null;
    const note = (text: string): TeamOutcome<TeamTask> => {
      const current = this.task(id) ?? task;
      if (current.state !== "refining" || current.plan !== null) return { ok: true, value: current };
      const next: TeamTask = { ...current, state: "refining", note: text, updated_at: new Date().toISOString() };
      this.replace(next);
      return { ok: true, value: next };
    };
    if (team === undefined || coordinator === null || !coordinator.enabled) {
      return note("No enabled coordinator in the team config yet — add one in Team configuration.");
    }
    const prompt = [
      `You are the Team Desk coordinator for team "${team.name}". Refine requirement ${task.id}; do NOT dispatch it and do NOT modify the target project before the person confirms.`,
      `Requirement: ${task.requirement}`,
      ...(task.references.length > 0 ? [`References: ${task.references.join(" | ")}`] : []),
      `Team executors (recommend only an enabled one, workspace within its allowed list): ${JSON.stringify(team.executors.filter((m) => m.enabled))}`,
      `Investigate read-only context as needed, then submit the structured plan (never chat text) with: ovis task submit-plan ${task.id} --file <plan.json>`,
      `Plan JSON fields: title, summary, refined_requirement, prompt (complete execution prompt), constraints[], acceptance[], executor_id, machine, workspace (plus machine_id/workspace_id/pane_id when known).`,
      `If something material cannot be determined, say so in the plan summary instead of guessing. Then stop and wait for confirmation.`,
    ].join("\n");
    const sent = await this.sendToMember(coordinator, prompt, `prepare:${task.id}:${task.updated_at}`);
    if (!sent.ok) {
      const attempts = (this.prepareRetries.get(id) ?? 0) + 1;
      this.prepareRetries.set(id, attempts);
      if (attempts <= 40) {
        const timer = setTimeout(() => { void this.prepare(id).catch(() => {}); }, 30_000);
        (timer as { unref?: () => void }).unref?.();
      }
      return note(`Coordinator ${coordinator.name} not reached: ${sent.reason ?? "unavailable"}. Retrying automatically.`);
    }
    this.prepareRetries.delete(id);
    const current = this.task(id) ?? task;
    if (current.state !== "refining" || current.plan !== null) return { ok: true, value: current };
    const next: TeamTask = { ...current, state: "refining", note: null, updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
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
        plan.prompt, `dispatch:${task.id}:v${plan.version}`,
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
