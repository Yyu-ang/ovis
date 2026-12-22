/**
 * `ovis task ...` — Team Desk （团队需求中心） from the terminal.
 * prepare prints a requirement + team for the coordinator; submit-plan sends the
 * coordinator's completed plan; confirm/dispatch are the person's gates (dispatch
 * before confirm is refused by the host, and repeat dispatch is idempotent).
 */
import { readFileSync } from "node:fs";

export const TASK_USAGE = `Usage: ovis task list
       ovis task create --team <team_id> "需求" [--ref <link>]...
       ovis task prepare <REQ-id>
       ovis task submit-plan <REQ-id> --file <plan.json>
       ovis task confirm <REQ-id> [--executor <member_id>] [--workspace <name>] [--pane <pane_id>] [--model <name>]
       ovis task preflight <REQ-id>
       ovis task dispatch <REQ-id>
       ovis task retry <REQ-id> [--target <target_id>] [--executor <member_id>] [--machine <name>] [--workspace <name>] [--pane <pane_id>] [--model <name>] [--new-attempt]
       ovis task team --file <team.json>
       ovis task return <REQ-id> [--note "返工意见"]
       ovis task archive|queue-cancel|queue-up|delete <REQ-id>
       ovis task read <REQ-id>
       ovis task report <REQ-id> "汇报内容" [--type delivery|progress|finding|decision|blocked|error]
Prints one JSON line. Exit codes: 0 ok, 1 failed, 2 bad arguments.
`;
export const TASK_HELP = `${TASK_USAGE}\nTeam Desk requirement cards: refine, confirm, then dispatch.\n`;

type Transport = (path: string, init?: RequestInit) => Promise<Response>;

export async function runTaskCommand(
  args: readonly string[],
  deps: { transport?: Transport; env?: Readonly<Record<string, string | undefined>>; stdout?: (t: string) => void; stderr?: (t: string) => void } = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const [command, ...rest] = args;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") { stdout(TASK_HELP); return 0; }
  let transport = deps.transport;
  let env = deps.env;
  if (transport === undefined || env === undefined) {
    const context = await import("./plugin-context.ts");
    const server = await import("./plugin-server.ts");
    env ??= context.env;
    transport ??= (path, init) => server.serverFetch(path, init);
  }
  const token = (env["OVIS_TOKEN"] ?? "").trim() || undefined;
  const call = async (path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> => {
    const response = await transport!(path, {
      ...init,
      headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...(init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : Array.isArray(init.headers) ? Object.fromEntries(init.headers) : init.headers ?? {}) },
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const flag = (name: string): string | undefined => {
    const at = rest.indexOf(name);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  const done = (result: { status: number; body: unknown }): number => {
    stdout(`${JSON.stringify(result.body)}\n`);
    return result.status >= 200 && result.status < 300 ? 0 : 1;
  };
  try {
    switch (command) {
      case "list":
        return done(await call("/api/team/state"));
      case "read": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        const task = await call(`/api/team/tasks/${encodeURIComponent(rest[0])}`);
        if (task.status !== 200) return done(task);
        const linked = await call(`/api/inbox/reports?archived=1&requirement_id=${encodeURIComponent(rest[0])}`);
        return done({ status: 200, body: { task: task.body, linked_reports: (linked.body as any)?.reports ?? [] } });
      }
      case "report": {
        const words = rest.slice(1).filter((w, i, a) => w !== "--type" && a[i - 1] !== "--type");
        if (rest[0] === undefined || words.join(" ").trim() === "") { stderr(TASK_USAGE); return 2; }
        return done(await call("/api/inbox/reports", { method: "POST", body: JSON.stringify({ machine: "local", workspace: "team", ai: "pi", type: flag("--type") ?? "progress", body: words.join(" "), action: false, requirement_id: rest[0] }) }));
      }
      case "create": {
        const team = flag("--team");
        const refs: string[] = [];
        const words: string[] = [];
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "--team") i++;
          else if (rest[i] === "--ref") { if (rest[i + 1]) refs.push(rest[i + 1]!); i++; }
          else words.push(rest[i]!);
        }
        if (team === undefined || words.join(" ").trim() === "") { stderr(TASK_USAGE); return 2; }
        return done(await call("/api/team/tasks", { method: "POST", body: JSON.stringify({ team_id: team, requirement: words.join(" "), references: refs }) }));
      }
      case "prepare": {
        // Hand the card to the coordinator session (host sends the refining prompt);
        // --print only shows the requirement + team without contacting anyone.
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        if (!rest.includes("--print")) {
          return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/prepare`, { method: "POST", body: "{}" }));
        }
        const state = await call("/api/team/state");
        if (state.status !== 200) return done(state);
        const data = state.body as { teams: unknown[]; tasks: { id: string; team_id: string }[] };
        const task = data.tasks.find((item) => item.id === rest[0]);
        if (task === undefined) { stdout(`${JSON.stringify({ error: { code: "task_unknown", message: `Unknown task ${rest[0]}` } })}\n`); return 1; }
        const team = (data.teams as { id: string }[]).find((item) => item.id === task.team_id);
        stdout(`${JSON.stringify({ task, team })}\n`);
        return 0;
      }
      case "submit-plan": {
        const file = flag("--file");
        if (rest[0] === undefined || file === undefined) { stderr(TASK_USAGE); return 2; }
        const plan = JSON.parse(readFileSync(file, "utf8")) as unknown;
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/plan`, { method: "POST", body: JSON.stringify(plan) }));
      }
      case "confirm": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/confirm`, {
          method: "POST",
          body: JSON.stringify({ executor_id: flag("--executor"), workspace: flag("--workspace"), pane_id: flag("--pane"), model: flag("--model") }),
        }));
      }
      case "preflight": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/preflight`, { method: "POST", body: "{}" }));
      }
      case "retry": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/retry`, {
          method: "POST",
          body: JSON.stringify({
            target_id: flag("--target"), executor_id: flag("--executor"),
            machine: flag("--machine"), workspace: flag("--workspace"),
            pane_id: flag("--pane"), model: flag("--model"),
            ...(rest.includes("--new-attempt") ? { new_attempt: true } : {}),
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
      case "return": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        return done(await call(`/api/team/tasks/${encodeURIComponent(rest[0])}/return`, {
          method: "POST", body: JSON.stringify({ note: flag("--note") }),
        }));
      }
      case "team": {
        const file = flag("--file");
        if (file === undefined) { stderr(TASK_USAGE); return 2; }
        const team = JSON.parse(readFileSync(file, "utf8")) as unknown;
        return done(await call("/api/team/teams", { method: "POST", body: JSON.stringify(team) }));
      }
      default:
        stderr(TASK_USAGE);
        return 2;
    }
  } catch (error) {
    stdout(`${JSON.stringify({ error: { code: "failed", message: error instanceof Error ? error.message : String(error) } })}\n`);
    return 1;
  }
}
