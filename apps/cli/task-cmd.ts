/**
 * `ovis task ...` — Team Desk CLI. Thin client over `/api/team/*`; same token/URL handling as
 * `ovis report`. Never bypasses the confirm step.
 *   ovis task create --team <id> "需求" [--ref <link>]...
 *   ovis task prepare <REQ-id> [--print]
 *   ovis task submit-plan <REQ-id> --file <plan.json>
 */
import { readFileSync } from "node:fs";

export const TASK_USAGE = `Usage: ovis task list
       ovis task options [--machine <name_or_id>]
       ovis task create --team <team_id> "需求" [--ref <link>]...
       ovis task prepare <REQ-id> [--print]
       ovis task submit-plan <REQ-id> --file <plan.json>
       ovis task confirm <REQ-id> [--executor <member_id>] [--machine <name>] [--workspace <name>] [--pane <pane_id>] [--agent <id>] [--model <id>] [--session-policy reuse_idle|create] [--start-command <cmd>] [--env-ref <ref>] [--file <override.json>]
       ovis task dispatch <REQ-id>
       ovis task team --file <team.json>
       ovis task test-coordinator (--team <team_id> | --file <coordinator.json>)
       ovis task return <REQ-id> [--note "返工意见"] [--tag <tag>]... [--no-note]
       ovis task ack <REQ-id> [--delivery <id>] [--version <n>] [--message "..."]
       ovis task retry-feedback <REQ-id> [--delivery <id>]
       ovis task permission <REQ-id> --id <perm-id> (--option <opt-id> | --action allow|deny|cancel)
       ovis task archive|queue-cancel|queue-up|delete <REQ-id>
       ovis task read <REQ-id>
       ovis task report <REQ-id> "汇报内容" [--type delivery|progress|finding|decision|blocked|error]
`;

export interface TaskCliDeps {
  readonly transport?: (path: string, init?: RequestInit) => Promise<Response>;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly token?: string;
}

export async function runTaskCommand(
  args: readonly string[],
  deps: TaskCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = deps.stderr ?? ((text: string) => { process.stderr.write(text); });
  const token = deps.token ?? process.env["OVIS_TOKEN"];
  let transport = deps.transport;
  if (transport === undefined) {
    const base = (process.env["OVIS_URL"] || "http://127.0.0.1:7317").replace(/\/$/, "");
    transport = (path, init) => fetch(`${base}${path}`, init);
  }
  const [command, ...rest] = args;
  const call = async (path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> => {
    const response = await transport!(path, {
      ...init,
      headers: (() => { const h = new Headers(init.headers); h.set("content-type", "application/json"); if (token !== undefined) h.set("authorization", `Bearer ${token}`); return h; })(),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const flag = (name: string): string | undefined => {
    const at = rest.indexOf(name);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  const flags = (name: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === name && rest[i + 1] !== undefined) { out.push(rest[i + 1]!); i++; }
    }
    return out;
  };
  const done = (result: { status: number; body: unknown }): number => {
    stdout(`${JSON.stringify(result.body)}\n`);
    return result.status >= 200 && result.status < 300 ? 0 : 1;
  };
  try {
    switch (command) {
      case "list":
        return done(await call("/api/team/state"));
      case "options": {
        const machine = flag("--machine");
        const q = machine ? `?machine=${encodeURIComponent(machine)}` : "";
        return done(await call(`/api/team/options${q}`));
      }
      case "test-coordinator": {
        const teamId = flag("--team");
        const file = flag("--file");
        if (teamId === undefined && file === undefined) { stderr(TASK_USAGE); return 2; }
        const payload = file !== undefined
          ? { coordinator: JSON.parse(readFileSync(file, "utf8")) as unknown }
          : { team_id: teamId };
        return done(await call("/api/team/coordinator/test", { method: "POST", body: JSON.stringify(payload) }));
      }
      case "read": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        const task = await call(`/api/team/tasks/${encodeURIComponent(rest[0])}`);
        if (task.status !== 200) return done(task);
        const linked = await call(`/api/inbox/reports?archived=1&requirement_id=${encodeURIComponent(rest[0])}`);
        const reports = linked.body && typeof linked.body === "object" && "reports" in linked.body
          ? (linked.body as { reports?: unknown[] }).reports ?? []
          : [];
        return done({ status: 200, body: { task: task.body, linked_reports: reports } });
      }
      case "report": {
        const words = rest.slice(1).filter((w, i, a) => w !== "--type" && a[i - 1] !== "--type");
        if (rest[0] === undefined || words.length === 0) { stderr(TASK_USAGE); return 2; }
        const type = flag("--type") ?? "progress";
        const bodyText = words.join(" ");
        return done(await call("/api/inbox/reports", {
          method: "POST",
          body: JSON.stringify({ agent_id: process.env["OVIS_AGENT"] || "cli", source: "cli", type, title: bodyText.slice(0, 80), body: bodyText, requirement_id: rest[0] }),
        }));
      }
      case "create": {
        const team = flag("--team");
        const refs: string[] = [];
        const words: string[] = [];
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "--team") { i++; continue; }
          if (rest[i] === "--ref") { if (rest[i + 1] !== undefined) refs.push(rest[++i]!); continue; }
          words.push(rest[i]!);
        }
        if (team === undefined || words.length === 0) { stderr(TASK_USAGE); return 2; }
        return done(await call("/api/team/tasks", { method: "POST", body: JSON.stringify({ team_id: team, requirement: words.join(" "), references: refs }) }));
      }
      case "prepare": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        if (!rest.includes("--print")) {
          return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/prepare`, { method: "POST", body: "{}" }));
        }
        const state = await call("/api/team/state");
        if (state.status !== 200) return done(state);
        const doc = state.body as { teams: { id: string; executors: unknown[] }[]; tasks: { id: string; team_id: string }[] };
        const task = doc.tasks.find((item) => item.id === rest[0]);
        if (task === undefined) { stdout(`{"error":{"code":"task_unknown","message":"Unknown task"}}\n`); return 1; }
        const team = doc.teams.find((item) => item.id === task.team_id);
        return done({ status: 200, body: { task, team, instruction: "Complete into plan JSON (title, summary, refined_requirement, prompt, constraints[], acceptance[], executor_id, machine, workspace) and run: ovis task submit-plan <REQ-id> --file <plan.json>. Never dispatch before the person confirms." } });
      }
      case "submit-plan": {
        const file = flag("--file");
        if (rest[0] === undefined || file === undefined) { stderr(TASK_USAGE); return 2; }
        const plan = JSON.parse(readFileSync(file, "utf8")) as unknown;
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/plan`, { method: "POST", body: JSON.stringify(plan) }));
      }
      case "confirm": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        const file = flag("--file");
        const fromFile = file !== undefined ? JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> : {};
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/confirm`, {
          method: "POST",
          body: JSON.stringify({
            ...fromFile,
            ...(flag("--executor") === undefined ? {} : { executor_id: flag("--executor") }),
            ...(flag("--machine") === undefined ? {} : { machine: flag("--machine") }),
            ...(flag("--workspace") === undefined ? {} : { workspace: flag("--workspace") }),
            ...(flag("--pane") === undefined ? {} : { pane_id: flag("--pane") }),
            ...(flag("--agent") === undefined ? {} : { agent_id: flag("--agent") }),
            ...(flag("--model") === undefined ? {} : { model: flag("--model") }),
            ...(flag("--session-policy") === undefined ? {} : { session_policy: flag("--session-policy") }),
            ...(flag("--start-command") === undefined ? {} : { start_command: flag("--start-command") }),
            ...(flag("--env-ref") === undefined ? {} : { env_ref: flag("--env-ref") }),
          }),
        }));
      }
      case "dispatch":
      case "delete":
      case "archive":
      case "queue-cancel":
      case "queue-up": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/${command}`, { method: "POST", body: "{}" }));
      }
      case "retry-feedback": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        const delivery = flag("--delivery");
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/retry-feedback`, {
          method: "POST",
          body: JSON.stringify(delivery === undefined ? {} : { delivery_id: delivery }),
        }));
      }
      case "return": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        const tags = flags("--tag");
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/return`, {
          method: "POST",
          body: JSON.stringify({
            note: flag("--note"),
            ...(tags.length > 0 ? { tags } : {}),
            ...(rest.includes("--no-note") ? { no_note_explicit: true } : {}),
          }),
        }));
      }
      case "ack": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        const versionRaw = flag("--version");
        const version = versionRaw === undefined ? undefined : Number(versionRaw);
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/ack`, {
          method: "POST",
          body: JSON.stringify({
            delivery_id: flag("--delivery"),
            ...(version === undefined ? {} : { version }),
            message: flag("--message"),
          }),
        }));
      }
      case "permission": {
        const permId = flag("--id");
        const optionId = flag("--option");
        const action = flag("--action");
        if (rest[0] === undefined || permId === undefined || (optionId === undefined && action === undefined)) {
          stderr(TASK_USAGE); return 2;
        }
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/permission`, {
          method: "POST",
          body: JSON.stringify({ permission_id: permId, ...(optionId === undefined ? {} : { option_id: optionId }), ...(action === undefined ? {} : { action }) }),
        }));
      }
      case "team": {
        const file = flag("--file");
        if (file === undefined) { stderr(TASK_USAGE); return 2; }
        const team = JSON.parse(readFileSync(file, "utf8")) as unknown;
        return done(await call("/api/team/teams", { method: "POST", body: JSON.stringify(team) }));
      }
      case undefined:
      default:
        stderr(TASK_USAGE);
        return 2;
    }
  } catch (error) {
    stdout(`${JSON.stringify({ error: { code: "failed", message: error instanceof Error ? error.message : String(error) } })}\n`);
    return 1;
  }
}
