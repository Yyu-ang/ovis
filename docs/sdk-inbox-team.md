# Inbox & Team Desk AI interfaces (issue #2)

SDK/MCP tools (via `ovis sdk list`, `ovis sdk call <tool>`, `ovis mcp`):
`inbox.summary`, `inbox.list` (view/type/machine/workspace/ai/requirement_id/q/archived/limit),
`inbox.read`, `inbox.mark`, `inbox.mark_all_read`, `inbox.delete`,
`team.teams_list`, `team.tasks_list` (team_id/state/q/archived), `team.task_read`
(stable card contract + linked_reports), `team.task_create`, `team.plan_submit`
(must echo requirement_id + requirement_version), `team.task_report`
(linked report; display only, never changes card state).

CLI: `ovis inbox summary|list|read|mark|mark-all-read`,
`ovis task read <REQ-id>`, `ovis task report <REQ-id> "..."`,
`ovis report "..." --requirement <REQ-id>` (standalone without it).
Dispatch reliability: `ovis task preflight <REQ-id>`,
`ovis task dispatch <REQ-id>`, `ovis task retry <REQ-id> [--target id] [--executor id] [--machine name] [--workspace name] [--model name] [--new-attempt]`.

HTTP: `/api/inbox/*`, `/api/team/*` as in apps/host/routes/{inbox,team}-routes.ts.
Team dispatch routes: `POST /api/team/tasks/:id/preflight` (live target check, no send),
`POST /api/team/tasks/:id/retry` (retries failed targets with optional user-confirmed target changes).
Each target records `dispatch_id`, `idempotency_key`, state (`pending|dispatching|succeeded|retryable_failed|needs_action`),
attempt, failure code/message/hints/time, and preflight checks; the task exposes `dispatch_summary`.
Dispatch in progress and uncertain delivery outcomes are recovered after a service restart as retryable failures.

## Auth scope (minimal viable)
Reuses the existing host credential: owner socket locally, or `OVIS_TOKEN`
(Bearer) / device token remotely. Read tools are marked readOnly in the surface
registry, so read-only MCP/SDK mode (`--read-only`) exposes only
inbox.summary/list/read and team.teams_list/tasks_list/task_read; writes need
operate access. Per-agent scoped credentials are not issued yet — anyone holding
the host token has full inbox/team access; treat it as an owner credential.
