/**
 * `ovis task ...` — Team Desk （团队需求中心） from the terminal.
 * prepare prints a requirement + team for the coordinator; submit-plan sends the
 * coordinator's completed plan; confirm/dispatch are the person's gates (dispatch
 * before confirm is refused by the host, and repeat dispatch is idempotent).
 */
import { readFileSync } from "node:fs";
import { REPORT_DETAIL_MAX_CHARS, REPORT_MAX_LINKS, REPORT_MAX_NEXT_STEP_CHARS, isReportType, reportLinkFrom } from "../../packages/protocol/inbox.ts";

export const TASK_USAGE = `Usage: ovis task list [--team <team_id>] [--state <state>] [--executor <member_id>] [--machine <m>] [--workspace <w>] [--q <keyword>] [--archived] [--limit <n>] [--offset <n>]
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
       ovis task report <REQ-id> "简短摘要" [--type delivery|progress|finding|decision|blocked|error] [--action] [--next <建议>] [--link <label>=<url>]... [--detail <text> | --detail-file <path> | --body-file <path>] [--machine <m>] [--workspace <w>] [--ai <a>]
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
    const headers = new Headers(init.headers);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    if (token !== undefined && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
    const response = await transport!(path, { ...init, headers });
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
      case "list": {
        const q = new URLSearchParams();
        for (const [f, k] of [["--team", "team_id"], ["--state", "state"], ["--executor", "executor_id"], ["--machine", "machine"], ["--workspace", "workspace"], ["--q", "q"], ["--limit", "limit"], ["--offset", "offset"]] as const) { const v = flag(f); if (v) q.set(k, v); }
        if (rest.includes("--archived")) q.set("archived", "1");
        return done(await call(`/api/team/state${q.size ? `?${q}` : ""}`));
      }
      case "read": {
        if (rest[0] === undefined) { stderr(TASK_USAGE); return 2; }
        const task = await call(`/api/team/tasks/${encodeURIComponent(rest[0])}`);
        if (task.status !== 200) return done(task);
        const linked = await call(`/api/inbox/reports?archived=1&requirement_id=${encodeURIComponent(rest[0])}&include_detail=1`);
        return done({ status: 200, body: { task: task.body, linked_reports: (linked.body as any)?.reports ?? [] } });
      }
      case "report": {
        const result = await runTaskReport(rest, call);
        if ("parseError" in result) { stderr(`${result.parseError}\n${TASK_USAGE}`); return 2; }
        return done(result);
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

type TaskCall = (path: string, init?: RequestInit) => Promise<{ status: number; body: unknown }>;

async function runTaskReport(rest: readonly string[], call: TaskCall): Promise<{ parseError: string } | { status: number; body: unknown }> {
  const id = rest[0];
  if (id === undefined || id.startsWith("--")) return { parseError: "ovis task report needs a requirement id" };
  const values: Record<string, string> = {};
  const valueFlags = new Set(["--type", "--detail", "--detail-file", "--body-file", "--machine", "--workspace", "--ai", "--next"]);
  const links: { label: string; url: string }[] = [];
  const words: string[] = [];
  let action = false;
  for (let i = 1; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--action") { action = true; continue; }
    if (!arg.startsWith("-")) { words.push(arg); continue; }
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (name === "--link") {
      const raw = eq > 0 ? arg.slice(eq + 1) : rest[i + 1];
      if (raw === undefined || raw === "" || (eq < 0 && raw.startsWith("-"))) return { parseError: "ovis task report: --link needs <label>=<url>" };
      if (eq < 0) i++;
      const at = raw.indexOf("=");
      const link = at > 0 ? reportLinkFrom({ label: raw.slice(0, at), url: raw.slice(at + 1) }) : null;
      if (link === null) return { parseError: "ovis task report: --link needs a short label and an http(s) url" };
      if (links.length >= REPORT_MAX_LINKS) return { parseError: `ovis task report: at most ${REPORT_MAX_LINKS} --link entries` };
      links.push(link);
      continue;
    }
    if (!valueFlags.has(name)) return { parseError: `ovis task report: unknown flag ${name}` };
    const value = eq > 0 ? arg.slice(eq + 1) : rest[i + 1];
    if (value === undefined || value === "" || (eq < 0 && value.startsWith("-"))) return { parseError: `ovis task report: ${name} needs a value` };
    if (eq < 0) i++;
    if (values[name] !== undefined) return { parseError: `ovis task report: ${name} was repeated` };
    values[name] = value;
  }
  const body = words.join(" ").trim();
  if (body === "") return { parseError: "ovis task report needs a short summary" };
  const type = values["--type"] ?? "progress";
  if (!isReportType(type)) return { parseError: `ovis task report: unknown type ${type}` };
  const detailInline = values["--detail"];
  if (values["--detail-file"] !== undefined && values["--body-file"] !== undefined) return { parseError: "ovis task report: use only one of --detail, --detail-file or --body-file" };
  const detailFile = values["--detail-file"] ?? values["--body-file"];
  if (detailInline !== undefined && (values["--detail-file"] !== undefined || values["--body-file"] !== undefined)) return { parseError: "ovis task report: use only one of --detail, --detail-file or --body-file" };
  let detail = detailInline;
  if (detailFile !== undefined) {
    try { detail = readFileSync(detailFile, "utf8"); } catch (error) {
      return { status: 400, body: { error: { code: "detail_file_unreadable", message: error instanceof Error ? error.message : String(error) } } };
    }
  }
  if (detail !== undefined && detail.trim() === "") return { status: 400, body: { error: { code: "detail_empty", message: "report detail is empty" } } };
  if (detail !== undefined && detail.length > REPORT_DETAIL_MAX_CHARS) return { status: 400, body: { error: { code: "report_detail_too_long", message: `detail exceeds ${REPORT_DETAIL_MAX_CHARS} characters` } } };
  const nextStep = values["--next"];
  if (nextStep !== undefined && Array.from(nextStep).length > REPORT_MAX_NEXT_STEP_CHARS) return { parseError: `ovis task report: --next must be at most ${REPORT_MAX_NEXT_STEP_CHARS} characters` };
  const result = await call("/api/inbox/reports", { method: "POST", body: JSON.stringify({ machine: values["--machine"] ?? "local", workspace: values["--workspace"] ?? "team", ai: values["--ai"] ?? "pi", type, body, action: action || type === "decision" || type === "blocked" || type === "error", requirement_id: id, ...(detail === undefined ? {} : { detail }), ...(nextStep === undefined ? {} : { next_step: nextStep }), ...(links.length > 0 ? { links } : {}) }) });
  return { status: result.status, body: result.body };
}
