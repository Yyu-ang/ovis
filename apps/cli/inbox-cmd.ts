/** `ovis inbox ...` — read/mark the AI report inbox (issue #2). One JSON line out. */
export const INBOX_USAGE = `Usage: ovis inbox summary
       ovis inbox list [--view all|unread|pending] [--type <t>] [--machine <m>] [--workspace <w>] [--ai <a>] [--q <keyword>] [--requirement <REQ-id>] [--archived] [--order newest|oldest] [--limit <n>] [--offset <n>]
       ovis inbox read <report-id>
       ovis inbox mark <report-id> [--read|--unread] [--handled|--unhandled] [--archived|--unarchived]
       ovis inbox mark-all-read
Exit codes: 0 ok, 1 failed, 2 bad arguments.
`;
type Transport = (path: string, init?: RequestInit) => Promise<Response>;
export async function runInboxCommand(args: readonly string[], deps: { transport?: Transport; env?: Readonly<Record<string, string | undefined>>; stdout?: (t: string) => void; stderr?: (t: string) => void } = {}): Promise<number> {
  const stdout = deps.stdout ?? ((t: string) => process.stdout.write(t));
  const stderr = deps.stderr ?? ((t: string) => process.stderr.write(t));
  const [command, ...rest] = args;
  if (command === undefined || command === "--help" || command === "-h") { stdout(INBOX_USAGE); return 0; }
  let transport = deps.transport; let env = deps.env;
  if (transport === undefined || env === undefined) {
    const context = await import("./plugin-context.ts"); const server = await import("./plugin-server.ts");
    env ??= context.env; transport ??= (path, init) => server.serverFetch(path, init);
  }
  const token = (env["OVIS_TOKEN"] ?? "").trim() || undefined;
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await transport!(path, { ...init, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const done = (r: { status: number; body: unknown }) => { stdout(`${JSON.stringify(r.body)}\n`); return r.status >= 200 && r.status < 300 ? 0 : 1; };
  const flag = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  try {
    if (command === "summary") return done(await call("/api/inbox/summary"));
    if (command === "mark-all-read") return done(await call("/api/inbox/mark-all-read", { method: "POST", body: "{}" }));
    if (command === "list") {
      const q = new URLSearchParams();
      for (const [f, k] of [["--view", "view"], ["--type", "type"], ["--machine", "machine"], ["--workspace", "workspace"], ["--ai", "ai"], ["--q", "q"], ["--requirement", "requirement_id"], ["--order", "order"], ["--limit", "limit"], ["--offset", "offset"]] as const) { const v = flag(f); if (v) q.set(k, v); }
      if (rest.includes("--archived")) q.set("archived", "1");
      return done(await call(`/api/inbox/reports${q.size ? `?${q}` : ""}`));
    }
    if (command === "read") {
      if (!rest[0]) { stderr(INBOX_USAGE); return 2; }
      const r = await call(`/api/inbox/reports?archived=1&id=${encodeURIComponent(rest[0])}&include_detail=1`);
      const found = r.body?.reports?.find((x: any) => x.id === rest[0]);
      return done(found ? { status: 200, body: found } : { status: 404, body: { error: { code: "not_found" } } });
    }
    if (command === "mark") {
      if (!rest[0]) { stderr(INBOX_USAGE); return 2; }
      return done(await call("/api/inbox/mark", { method: "POST", body: JSON.stringify({ id: rest[0], read: rest.includes("--unread") ? false : rest.includes("--read") ? true : undefined, handled: rest.includes("--handled") ? true : rest.includes("--unhandled") ? false : undefined, archived: rest.includes("--archived") ? true : rest.includes("--unarchived") ? false : undefined }) }));
    }
    stderr(INBOX_USAGE); return 2;
  } catch (e) { stdout(`${JSON.stringify({ error: { code: "failed", message: String(e) } })}\n`); return 1; }
}
