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

HTTP: `/api/inbox/*`, `/api/team/*` as in apps/host/routes/{inbox,team}-routes.ts.

## Notification center (issues #11 / #14 / #15)
Reports carry a short result-first summary (machine + workspace + AI + body + jump label <= 100
chars) plus optional structured fields: `next_step` (<= 80 chars, shown separately, omit when there
is no real next action) and `links` (up to 5 `{label, url}` http/https quick actions for PR / Issue /
artifact). CLI flags: `ovis report ... --next "Check test results" --link "View PR=https://..."` and
`ovis task report <REQ-id> ... --action --next ... --link ...`. `inbox.list?view=pending` returns
unhandled, non-archived items (read-but-unhandled stays; handled leaves), ordered with action items
and linked deliveries first. `inbox.summary` counts `pending` (unhandled) and `needs_action`
separately. An action report linked to a dispatched Team Desk card returns the card to
`needs_action`; other reports never change card state. Team Desk UI defaults to active cards
(refining / awaiting_confirm / awaiting_dispatch / needs_action), with dispatched and archived cards
available under All.

## Auth scope (minimal viable)
Reuses the existing host credential: owner socket locally, or `OVIS_TOKEN`
(Bearer) / device token remotely. Read tools are marked readOnly in the surface
registry, so read-only MCP/SDK mode (`--read-only`) exposes only
inbox.summary/list/read and team.teams_list/tasks_list/task_read; writes need
operate access. Per-agent scoped credentials are not issued yet — anyone holding
the host token has full inbox/team access; treat it as an owner credential.
