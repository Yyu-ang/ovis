# Inbox & Team Desk AI interfaces (issue #2)

Interface layer only: exposes the existing Inbox (AI report center) and Team Desk
(requirement center) HTTP APIs through the Ovis SDK, MCP server and CLI. It reuses
the existing tool registration, host auth, storage and cursor/event endpoints; it
does not add a second permission system or messaging framework.

## SDK / MCP tools

Discover with `ovis sdk list` (or MCP `tools/list`) and call with
`ovis sdk call <tool> '{...}'` (or MCP `tools/call`). All tools accept optional
`machineId`; when set, the existing machine proxy routes the call to that PC.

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

## Notification center (issues #11 / #14 / #15)
Reports carry a short result-first summary (machine + workspace + AI + body + jump label <= 100
chars) plus optional structured fields: `next_step` (<= 80 chars, shown separately, omit when there
is no real next action) and `links` (up to 5 `{label, url}` http/https quick actions for PR / Issue /
artifact). CLI flags: `ovis report ... --next "Check test results" --link "View PR=https://..."` and
`ovis task report <REQ-id> ... --action --next ... --link ...`. `inbox.list?view=pending` returns
unhandled, non-archived items (read-but-unhandled stays; handled leaves), ordered with action items
and linked deliveries first. `inbox.summary` counts `pending` (unhandled) and `needs_action`
separately. An action report linked to a dispatched Team Desk card returns the card to
`needs_action`; other reports never change card state. A report with `requirement_id` (or
`ovis task report`) keeps one active notice per requirement on every PC: a later report updates
that notice in place (`outcome: "updated"`, new `seq`, `updated_at`, unread/pending again),
peers upsert the same notice id when it syncs, and older duplicate active notices fold into the
newest one. Team Desk UI defaults to active cards
(refining / awaiting_confirm / awaiting_dispatch / needs_action), with dispatched and archived cards
available under All.

### Inbox (`category: inbox`)

| tool | access | input / result |
| --- | --- | --- |
| `inbox.summary` | read | `{}` -> `{unread, pending, needs_action, last_seq}` |
| `inbox.list` | read | filters below -> `{reports, unread, pending, total}` (summaries, no `detail`) |
| `inbox.read` | read | `{id}` -> one report including its long `detail` |
| `inbox.mark` | write | `{id, read?, handled?, archived?}` |
| `inbox.mark_all_read` | write | `{}` |
| `inbox.delete` | write | `{id}` |
| `inbox.archive` | write | `{id, archived?}` (default true; false restores) |
| `inbox.notifications` | read | `{after?}` -> `{reports, cursor}` (summaries, no `detail`) |
| `inbox.preferences_get` | read | `{}` -> notification preferences |
| `inbox.preferences_set` | write | `{enabled?, types?, machines?, workspaces?, ais?}` |

`inbox.list` filters: `view` (`all|unread|pending`), `type`, `machine`,
`workspace`, `ai`, `requirement_id`, `q` (case-insensitive keyword over report
fields), `archived`, `order` (`newest` default, `oldest`), `limit` (1..500),
`offset` (>=0). `total` is the matched count before slicing.

`inbox.notifications` reuses `/api/inbox/notifications?after=<cursor>`: poll with
the last returned cursor (or the inbox sync cursor `last_seq`) instead of a new
push transport. The host keeps its existing notification filtering/preferences.
List and notification responses omit `detail` by default; read one report with
`inbox.read` to get its long detail.

### Team Desk (`category: team`)

| tool | access | input / result |
| --- | --- | --- |
| `team.teams_list` | read | `{}` -> `{teams}` |
| `team.tasks_list` | read | filters below -> `{teams, tasks, queue, total}` |
| `team.task_read` | read | `{id}` -> `{task, linked_reports}` (linked reports include long `detail`) |
| `team.task_create` | write | `{team_id, requirement, references?}` |
| `team.plan_submit` | write | `{id, plan}`; plan must echo `requirement_id` + `requirement_version` |
| `team.task_report` | write | `{id, body, detail?, next_step?, links?, type?, workspace?, ai?, machine?, action?}` |

`team.tasks_list` filters: `team_id`, `state`, `executor_id`, `machine`,
`workspace`, `q`, `archived`, `limit` (1..500), `offset` (>=0). `total` is the
matched count before slicing. `team.task_read` returns the stable card contract
(`requirement`, `references`, `plan`, `state`, `version`, `queue_position`,
`dispatch_target`, `note`, `activity`) plus reports linked by `requirement_id`.

Linked reports appear in `task.activity` as `{kind: "report", text, report_id,
report_type, at}` and in `linked_reports`. Linking happens once when a report is
delivered, drained from the offline queue, or imported by peer sync (when it carries
`requirement_id`). The timeline link itself never changes card plan or version;
the one state effect is the notification-center rule above: an action report on a
dispatched card returns it to `needs_action`. Other transitions still use the
existing plan/confirm/dispatch endpoints and person confirmation rules.

## Short summary + long report

Every report keeps a short visible summary (`body`): machine + workspace + AI +
body + jump label must stay within 100 characters (`REPORT_MAX_CHARS`), never
truncated. Optional `detail` carries the long body up to 20,000 characters
(`REPORT_DETAIL_MAX_CHARS`); it is stored, synced, searchable by `q`, and returned
with the report, but is not counted toward the visible summary. The CLI accepts
`--detail <text>`, `--detail-file <path>` or its alias `--body-file <path>`
(UTF-8); more than one is a usage error. The dedupe key includes `detail`.

List, notification and timeline responses omit `detail` by default to keep them
small. HTTP callers can pass `include_detail=1` to `GET /api/inbox/reports` or
`GET /api/inbox/notifications`; single-report reads use `id=<report-id>` with
`include_detail=1`. `inbox.read`, `ovis inbox read`, `team.task_read` and
`ovis task read` already include the long detail where applicable. The Web UI
currently renders only the short summary; inline long-detail rendering remains
an open UI item.

## CLI

- `ovis inbox summary|list|read|mark|mark-all-read`
  - `ovis inbox read <id>` and `ovis task read <id>` include long `detail` (report or linked reports); list/notification output is summary-only.
  - `ovis inbox list [--view all|unread|pending] [--type <t>] [--machine <m>] [--workspace <w>] [--ai <a>] [--q <kw>] [--requirement <REQ-id>] [--archived] [--order newest|oldest] [--limit <n>] [--offset <n>]`
  - `ovis inbox mark <id> [--read|--unread] [--handled|--unhandled] [--archived|--unarchived]`
- `ovis task list [--team <id>] [--state <s>] [--executor <member>] [--machine <m>] [--workspace <w>] [--q <kw>] [--archived] [--limit <n>] [--offset <n>]`
- `ovis task read <REQ-id>` -> card + `linked_reports`
- `ovis task report <REQ-id> "简短摘要" [--type delivery|progress|finding|decision|blocked|error] [--action] [--next <text>] [--link <label>=<url>]... [--detail <text> | --detail-file <path> | --body-file <path>] [--machine <m>] [--workspace <w>] [--ai <a>]`
- `ovis report "简短摘要" [--type ...] [--action] [--next <text>] [--link <label>=<url>]... [--detail <text> | --detail-file <path> | --body-file <path>] [--requirement <REQ-id>]`
CLI prints one JSON line; exit codes: 0 ok, 1 failed, 2 bad arguments. Missing,
empty or over-long detail files fail before posting (`detail_file_unreadable`,
`detail_empty`, `report_detail_too_long`).

## HTTP endpoints (existing host routes)

- Inbox: `GET /api/inbox/summary`, `GET|POST /api/inbox/reports`,
  `GET /api/inbox/sync?after=`, `GET /api/inbox/notifications?after=`,
  `GET|POST /api/inbox/preferences`, `POST /api/inbox/mark`,
  `POST /api/inbox/mark-all-read`, `POST /api/inbox/delete`,
  `POST /api/inbox/delete-bulk` (`{ ids: string[] }`, returns `{ deleted }`),
  `POST /api/inbox/delete-read` (removes every read report, returns `{ deleted }`).
  `GET /api/inbox/reports` returns summaries without `detail` by default; pass
  `include_detail=1` to include it, and combine `id=<report-id>` (with
  `archived=1` to include archived reports) to read one report.
  `GET /api/inbox/notifications` also omits `detail` unless `include_detail=1`.
  `POST /api/inbox/reports` and mark responses return the complete report.
- Team: `GET /api/team/state` (adds filter/pagination query parameters; without
  them returns the original full state), `GET /api/team/tasks/:id`,
  `POST /api/team/tasks`, `POST /api/team/tasks/:id/plan|confirm|dispatch|...`.
- Report `detail` max 20000 is validated on the host (400 `invalid_report`);
  visible summary max 100 remains 422 `report_too_long`. Invalid list filters
  return 400 (`invalid_filter` / malformed inbox filter).

All inbox and team paths are registered in the host machine route table, so calls
forwarded to another PC through the existing machine proxy keep the same auth and
watch/read-only policy.

## Concrete calls

```sh
ovis sdk call inbox.summary '{}'
ovis sdk call inbox.list '{"view":"pending","q":"jump","order":"oldest","limit":20}'
ovis sdk call inbox.notifications '{"after":0}'
ovis sdk call inbox.archive '{"id":"report-0001"}'
ovis sdk call team.tasks_list '{"team_id":"main","state":"refining","executor_id":"exec1","limit":20,"offset":0}'
ovis sdk call team.task_read '{"id":"REQ-abcd1234"}'
ovis sdk call team.task_report '{"id":"REQ-abcd1234","body":"进度：已完成","detail":"完整说明..."}'
ovis inbox list --q jump --order oldest --limit 20
ovis inbox read report-0001
ovis task read REQ-abcd1234
ovis task report REQ-abcd1234 "进度：已完成" --detail-file plan.md
ovis report "看板功能已完成，可以验收。" --requirement REQ-abcd1234
```

## Auth and read-only boundary

No new auth or per-agent scope system is introduced. Calls reuse the existing host
credential: owner socket locally, or `OVIS_TOKEN` (Bearer) / device token
remotely. The existing surface `readOnly` policy is respected: in read-only
MCP/SDK mode (`--read-only`) only `inbox.summary`, `inbox.list`, `inbox.read`,
`inbox.notifications`, `inbox.preferences_get`, `team.teams_list`,
`team.tasks_list` and `team.task_read` are offered/allowed; archive, mark,
preferences writes and task mutations/reports are refused before dispatch.
Trusted agents with the existing operate credential keep normal permissions.

Open items (intentionally outside this interface-layer change): inline long-detail
rendering in the Web UI, per-agent scoped credentials, and true push/webhook
subscriptions. The change reuses the existing token/device auth, machine proxy and
cursor polling endpoints instead of adding parallel scope or communication layers.

