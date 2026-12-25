---
name: ovis-terminal
version: 3
description: Operate the Team Desk requirement center and the notification center (Inbox) from a terminal with the `ovis task`, `ovis report` and `ovis inbox` CLI commands. Use for a remote AI (e.g., connected via herdr-mcp) or any agent terminal that must read requirements, create tasks, refine and submit plans, confirm and dispatch, or report and read the notification center. Works without herdr-mcp changes and without the web panel.
---

# Ovis terminal

Trigger: you are a remote AI (e.g., connected via herdr-mcp) or any agent running in
a terminal, and you must operate the Team Desk requirement center or the notification
center (Inbox) through the `ovis` CLI instead of the web panel. Do not change
herdr-mcp; do not rely on the panel. Run these commands in a shell on the PC where
Ovis is installed; the `ovis` command is on `PATH` there.

## What this skill covers

- **读需求** — read requirements (`ovis task list`, `ovis task read`).
- **建单** — create a requirement (`ovis task create`).
- **完善回交** — refine a card and submit the plan (`ovis task prepare`,
  `ovis task submit-plan`), or return rework feedback (`ovis task return`).
- **派发** — confirm and dispatch (`ovis task confirm`, `ovis task dispatch`).
- **汇报** — report to the notification center (`ovis report`, `ovis task report`) and
  read/mark reports (`ovis inbox`).

Never dispatch before confirmation, never modify the target project while refining,
and keep report summaries short (see the rules at the end).

## Read a requirement (读需求)

List cards, filter by team, state, executor, machine, workspace or keyword:

```sh
ovis task list
ovis task list --team <team_id> --state refining --q <keyword> --limit 20
```

Read one card in full (includes the long `detail`):

```sh
ovis task read <REQ-id>
```

`ovis task list` prints summary fields; `ovis task read <REQ-id>` prints the full
card, the current plan and any linked reports.

## Create a task (建单)

Create a requirement card in a team. References are optional links:

```sh
ovis task create --team <team_id> "需求"
ovis task create --team <team_id> "需求" --ref https://github.com/org/repo/pull/123 --ref https://example.com/spec
```

The card starts in the refining state and is handed to the coordinator automatically.

## Refine and return a plan (完善回交)

Coordinator work: prepare the card (prints the injection packet), investigate
read-only, then submit a structured plan. See the `ovis-coordinator` skill for the
plan shape and rules:

```sh
ovis task prepare <REQ-id>
ovis task prepare <REQ-id> --print
ovis task submit-plan <REQ-id> --file plan.json
```

`plan.json` must echo `requirement_id` and `requirement_version` exactly as given
in the packet. The card becomes 待确认 (awaiting confirmation) after submit-plan.

Send a card back for rework with feedback:

```sh
ovis task return <REQ-id> --note "返工意见"
ovis task return <REQ-id> --note "返工意见" --tag rework --no-note
```

While refining: do not edit the target project and do not dispatch anything.

## Confirm and dispatch (派发)

Confirm a card with an optional executor/machine/workspace/pane override (the
person may edit these in the card too). Preflight checks readiness first:

```sh
ovis task preflight <REQ-id>
ovis task confirm <REQ-id>
ovis task confirm <REQ-id> --executor <member_id> --machine <name> --workspace <name> --pane <pane_id> --model <id> --session-policy reuse_idle
```

Dispatch the confirmed card (idempotent against double clicks and retries):

```sh
ovis task dispatch <REQ-id>
```

If a PC is offline the card waits with the reason shown; retry after it returns:

```sh
ovis task retry <REQ-id>
```

Never dispatch before confirmation.

## Report and read the notification center (汇报)

Report a result to the notification center (Inbox), optionally linked to a
requirement. Use `ovis report` standalone or `ovis task report` to link to a card:

```sh
ovis report "Ovis 看板功能已完成，可以验收。"
ovis report "两种技术方案需要确认。" --type decision --action
ovis report "分析完成，详见长报告。" --type finding --requirement <REQ-id> --detail-file report.md
ovis task report <REQ-id> "简短摘要" --type delivery
```

Read and manage the notification center:

```sh
ovis inbox summary
ovis inbox list
ovis inbox list --view pending --requirement <REQ-id>
ovis inbox read <report-id>
ovis inbox mark <report-id> --read --handled
ovis inbox mark-all-read
```

`ovis inbox list` returns summary fields only; `ovis inbox read <report-id>` and
`ovis task read <REQ-id>` include the long `detail`.

## Full flow example

A remote AI drives a requirement end to end through a terminal:

```sh
# 1. Read what is pending
ovis task list --state refining

# 2. Create a new requirement
ovis task create --team team-1 "给 Ovis 增加一个终端操作技能"

# 3. Refine and submit the plan (coordinator)
ovis task prepare REQ-abc123
# ... investigate read-only, write plan.json ...
ovis task submit-plan REQ-abc123 --file plan.json

# 4. Confirm and dispatch (after the person reviews the plan)
ovis task preflight REQ-abc123
ovis task confirm REQ-abc123 --executor alice --machine home-server --workspace ovis
ovis task dispatch REQ-abc123

# 5. Executor reports back; the report links to the card
ovis report "终端操作技能已完成，可以验收。" --type delivery --requirement REQ-abc123

# 6. Read the notification center
ovis inbox list --view pending --requirement REQ-abc123
ovis inbox read <report-id>
ovis inbox mark <report-id> --handled
```

## Rules

- Never dispatch before confirmation. Confirm first, then dispatch.
- While refining, do not edit the target project and do not dispatch anything.
- Report summaries must be at most 100 characters; put longer text in `--detail`
  or `--detail-file` (see the `ovis-report` skill for when and how to report).
- Linked reports carry a requirement id and appear on the card timeline, but never
  change card state.
- The `ovis` CLI must be on `PATH` on the PC (it ships with the Ovis install).
  This skill works from a terminal, not the web panel.
- Do not change herdr-mcp and do not depend on the panel.

## Installing this skill per client

Copy this folder (`skills/ovis-terminal/`) into the client skill directory on each
PC where agents should use it; the `ovis` command itself comes with the Ovis install
on that PC and needs no per-PC configuration.

- Claude Code: `~/.claude/skills/ovis-terminal/`
- Codex: `~/.codex/skills/ovis-terminal/`
- Hermes: the Hermes skills directory configured for the profile in use
- Pi / other agents with a skills folder: `<skills-dir>/ovis-terminal/`

Or install with the Ovis CLI:

```sh
ovis skill install ovis-terminal
ovis skill status
ovis skill update ovis-terminal
ovis skill uninstall ovis-terminal
```

Add `--ssh user@host` for another PC.

For clients without skill support, add one line to their standing instructions:
"When you need to operate the Team Desk requirement center or the notification
center from a terminal, use the `ovis task`, `ovis report` and `ovis inbox`
commands; read `ovis task read <REQ-id>` for a card and `ovis inbox read <id>`
for a report, and never dispatch before confirmation."
