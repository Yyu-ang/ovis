/**
 * `ovis task ...` — Team Desk CLI. Thin client over `/api/team/*`; same token/URL handling as
 * `ovis report`. Never bypasses the confirm step.
 *   ovis task create --team <id> "需求" [--ref <link>]...
 *   ovis task prepare <REQ-id> [--print]
 *   ovis task submit-plan <REQ-id> --file <plan.json>
 */
import { readFileSync } from "node:fs";
import { REPORT_DETAIL_MAX_CHARS, REPORT_MAX_LINKS, REPORT_MAX_NEXT_STEP_CHARS, isReportType, reportLinkFrom } from "../../packages/protocol/inbox.ts";

export const TASK_USAGE = `Usage: ovis task list [--team <team_id>] [--state <state>] [--executor <member_id>] [--machine <m>] [--workspace <w>] [--q <keyword>] [--archived] [--limit <n>] [--offset <n>]
       ovis task options [--machine <name_or_id>]
       ovis task create --team <team_id> "需求" [--ref <link>]...
       ovis task prepare <REQ-id> [--print]
       ovis task submit-plan <REQ-id> --file <plan.json>
       ovis task confirm <REQ-id> [--executor <member_id>] [--machine <name>] [--workspace <name>] [--pane <pane_id>] [--agent <id>] [--model <id>] [--session-policy reuse_idle|create] [--start-command <cmd>] [--env-ref <ref>] [--file <override.json>]
       ovis task preflight <REQ-id>
       ovis task dispatch <REQ-id>
       ovis task retry <REQ-id> [--target <target_id>] [--executor <member_id>] [--machine <name>] [--workspace <name>] [--pane <pane_id>] [--model <name>] [--new-attempt]
       ovis task team --file <team.json>
       ovis task test-coordinator (--team <team_id> | --file <coordinator.json>)
       ovis task return <REQ-id> [--note "返工意见"] [--tag <tag>]... [--no-note]
       ovis task ack <REQ-id> [--delivery <id>] [--version <n>] [--message "..."]
       ovis task retry-feedback <REQ-id> [--delivery <id>]
       ovis task permission <REQ-id> --id <perm-id> (--option <opt-id> | --action allow|deny|cancel)
       ovis task archive|queue-cancel|queue-up|delete <REQ-id>
       ovis task read <REQ-id>
       ovis task report <REQ-id> "简短摘要" [--type delivery|progress|finding|decision|blocked|error] [--action] [--next <建议>] [--link <label>=<url>]... [--detail <text> | --detail-file <path> | --body-file <path>] [--machine <m>] [--workspace <w>] [--ai <a>]
Prints one JSON line. Exit codes: 0 ok, 1 failed, 2 bad arguments.
`;

export const TASK_HELP = `${TASK_USAGE}\nTeam Desk requirement cards: refine, confirm, then dispatch.\n`;

export interface TaskCliDeps {
  readonly transport?: (path: string, init?: RequestInit) => Promise<Response>;
  readonly env?: Readonly<Record<string, string | undefined>>;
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
  const token = deps.token ?? ((env["OVIS_TOKEN"] ?? "").trim() || undefined);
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
      case "list": {
        const q = new URLSearchParams();
        for (const [f, k] of [["--team", "team_id"], ["--state", "state"], ["--executor", "executor_id"], ["--machine", "machine"], ["--workspace", "workspace"], ["--q", "q"], ["--limit", "limit"], ["--offset", "offset"]] as const) { const v = flag(f); if (v) q.set(k, v); }
        if (rest.includes("--archived")) q.set("archived", "1");
        return done(await call(`/api/team/state${q.size ? `?${q}` : ""}`));
      }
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
