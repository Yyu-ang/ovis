/**
 * Named route tables shared between request admission and the relay / local handlers.
 */
export const RELAY_CONTROLS = {
  offer: "/api/relay/offer", keep: "/api/relay/offer/keep",
  start: "/api/relay/start", stop: "/api/relay/stop", reset: "/api/relay/reset-identity",
  direct: "/api/relay/direct",
} as const;

/** The Tailscale changes this PC's own window alone may ask for (dispatch.ts ownWindow): serve Ovis on the tailnet, open the app. */
export const TAILSCALE_CONTROLS = { serve: "/api/access/tailscale/serve", open: "/api/access/tailscale/open" } as const;

// P5: driving the terminal on this PC, not administering its relay or other PCs.
export const LOCAL_DRIVE_POSTS: readonly string[] = [
  "pane/input", "pane/keys", "pane/find", "pane/scroll", "pane/rename", "pane/close", "pane/image",
  "pane/split", "pane/zoom", "pane/swap", "pane/move", "pane/resize", "pane/clear", "pane/focus",
  "pane/prompt/answer", "layout/ratio", "workspace/create", "workspace/rename", "workspace/close",
  "pane/model",
  "workspace/move", "workspace/directories", "workspace/pr/merge", "worktree/create", "worktree/open",
  "worktree/remove", "tab/create", "tab/rename", "tab/close", "tab/move", "tab/move-to-workspace",
  "agent/rename", "sessions/resume", "plugin/action", "seen", "connection-diagnostics",
  "agent-catalog/install", "agent-catalog/sign-in", "usage/statusline", "usage/login", "usage/login/code",
  "usage/login/cancel", "usage/accounts", "cliproxy/login", "cliproxy/callback", "voice/transcribe", "telemetry",
].map(path => `/api/${path}`);


export const DISPATCH_MUTATIONS = {
  POST: [
    ...Object.values(RELAY_CONTROLS), ...LOCAL_DRIVE_POSTS,
    "/api/devices/pair", "/api/devices/pair/start", "/api/devices/pair/cancel", "/api/devices/revoke-all", "/api/devices/joins/seen",
    "/api/devices/tailnet-nodes/block", "/api/devices/tailnet-nodes/answer",
    "/api/account/link", "/api/account/enroll", "/api/account/introduce", "/api/account/records",
    "/api/account/relay-account", "/api/account/one-press", "/api/account/move", "/api/account/pc-proof", "/api/account/ssh-add", "/api/alerts/webhook", "/api/alerts/webhook/test",
    "/api/push/subscribe", "/api/push/status", "/api/push/test", "/api/runtime",
    "/api/runtime/move", "/api/runtime/move/install", "/api/runtime/move-suggestion", "/api/runtime/move/stop", "/api/runtime/move/stop-all", "/api/runtime/move/end-previous", "/api/runtime/move/reopen",
    "/api/updates/install", "/api/updates/check", "/api/updates/cancel", "/api/herdr/update",
    "/api/account/lock", "/api/account/unlock", "/api/account/forget", "/api/account/confirm", "/api/account/confirm-page", "/api/account/leave",
    "/api/usage/peer",
    "/api/inbox/reports", "/api/inbox/mark", "/api/inbox/mark-all-read", "/api/inbox/delete", "/api/inbox/preferences",
    "/api/team/remote-send", "/api/team/teams", "/api/team/tasks",
    "/api/team/tasks/:id/plan", "/api/team/tasks/:id/confirm", "/api/team/tasks/:id/dispatch", "/api/team/tasks/:id/return",
    "/api/team/tasks/:id/archive", "/api/team/tasks/:id/prepare", "/api/team/tasks/:id/queue-cancel", "/api/team/tasks/:id/queue-up", "/api/team/tasks/:id/delete",
    "/api/auth", "/api/portal/start", "/api/portal/stop", "/api/portal/invite",
    ...Object.values(TAILSCALE_CONTROLS),
  ],
  PUT: ["/api/alerts/webhook", "/api/fs/text", "/api/preferences", "/api/cliproxy", "/api/voice/config"],
  PATCH: ["/api/devices/:id"],
  DELETE: ["/api/devices/:id", "/api/alerts/webhook", "/api/push/subscribe", "/api/runtime/move", "/api/team/teams/:id",
    "/api/auth", "/api/usage/accounts", "/api/cliproxy", "/api/cliproxy/login"],
} as const;

export function dispatchMutationRegistered(method: string, pathname: string): boolean {
  const devicePrefix = "/api/devices/";
  const deviceId = pathname.startsWith(devicePrefix) ? pathname.slice(devicePrefix.length) : "";
  const row = /^[0-9a-f]{16}$/.test(deviceId) ? "/api/devices/:id" : pathname;
  return Object.entries(DISPATCH_MUTATIONS).some(([verb, paths]) => verb === method && paths.some(path => path === row));
}

export const DISPATCH_READS: ReadonlySet<string> = new Set([
  "machines", "preferences", "seen", "session", "session/passive", "sessions/history", "health", "system", "herdr-ui", "devices", "access",
  "account/introduction", "account/status", "push", "relay", "updates", "updates/notes", "updates/installed", "runtime/move", "runtime/move-suggestion",
  "usage", "usage/statusline", "usage/login", "usage/login/prompt", "voice", "fonts", "cliproxy", "cliproxy/login", "telemetry",
  "inbox/reports", "inbox/summary", "inbox/sync", "inbox/notifications", "inbox/preferences",
  "team/state", "team/tasks/:id",
  "agents", "agents/models", "agent-catalog", "integrations", "plugins/actions", "plugin/action", "agent/commands",
  "pane/read", "pane/scroll", "pane/selection", "pane/commands", "pane/files", "pane/docs",
  "pane/conversation", "pane/conversation/search", "pane/conversation/image", "pane/conversation/tool-output",
  "pane/summary", "pane/omo-tasks", "pane/background-agent", "pane/plan", "pane/artifacts", "pane/btw", "pane/prompt", "pane/model",
  "workspace/directories", "workspace/diff/files", "workspace/diff/file", "workspace/diff/refs",
  "workspace/git/log", "workspace/git/branches", "workspace/git/show", "workspace/pr", "workspace/pr/log",
  "worktree/list", "worktree/inventory", "fs/stat", "fs/file", "fs/favicon", "fs/text",
].map(path => `/api/${path}`));
