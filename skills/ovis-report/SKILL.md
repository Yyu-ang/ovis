---
name: ovis-report
version: 2
description: Send a short proactive report (with optional long detail) to the Ovis AI report center (Agent Inbox) when a task is delivered, blocked, needs a decision, hits an error, or finds something the user should see without opening the session. Use from any agent session running under Ovis/herdr on any connected PC.
---

# Ovis report

Agents report to the user through one command, the same on every PC:

```sh
ovis report "Ovis 看板功能已完成，可以验收。"
ovis report "两种技术方案需要确认。" --type decision --action
ovis report "发现主要性能瓶颈集中在数据传输。" --type finding
ovis report "分析完成，详见长报告。" --type finding --detail-file report.md
ovis report --context
ovis report "需求已完成，可以验收。" --requirement REQ-xxxxxxxx
```

## When to report

- `delivery`: work is finished and ready to check.
- `progress`: a long task reached a meaningful milestone (sparingly).
- `finding`: something important was discovered that the user should know.
- `decision`: the user must choose before work can continue (add `--action`).
- `blocked`: work cannot continue without outside help (add `--action`).
- `error`: something failed in a way the user should see.

## When not to report

- Ordinary status changes, routine tool output, or every small step.
- Routine logs, raw stack traces, or unverified content. Put useful detail in the
  optional long detail rather than bloating the short summary.
- Anything you have not verified. Never report a result you did not check.

## Rules

- The visible summary — machine, workspace, AI name, body and jump text — must fit
  in 100 characters. Over the limit the command fails with an explicit error;
  shorten the body, never rely on truncation. Optional long detail (up to 20000
  characters) uses `--detail <text>` or `--detail-file <path>` (alias
  `--body-file`); keep the body a short point and put the longer explanation in
  detail. Missing/empty/over-long detail fails cleanly before posting.
- One report, one point. Say what happened and what, if anything, the user
  should do next.
- Source (machine / workspace / AI / pane) is detected from the herdr session.
  Run `ovis report --context` to see what will be attached. If detection fails,
  pass `--machine/--workspace/--ai/--pane` explicitly; the command refuses to
  guess rather than misattribute a report.
- The result is JSON: `delivered`, `queued` (host unreachable; stored locally
  and sent when the host returns), `duplicate`, or `failed`, with exit codes
  0/1/2. `queued` is not delivered — do not claim the user has seen it.
- Standalone reports carry no requirement id. When you are executing a Team
  Desk requirement, add `--requirement <REQ-id>` so the report links to that
  card for display; linking never updates the card's state automatically.
  Queued reports and reports synced from another PC still link once delivered.
- List/notification output shows only the short summary; to read a report's long
  detail use `ovis inbox read <id>` (or `ovis task read <REQ-id>` for linked reports).
- Repeating the same report is deduplicated; use `--dedupe-key` for a stable
  identity across retries.

## Installing this skill per client

Copy this folder (`skills/ovis-report/`) into the client's skill directory on
each PC where agents should report; the `ovis` command itself comes with the
Ovis install on that PC and needs no per-PC configuration.

- Claude Code: `~/.claude/skills/ovis-report/`
- Codex: `~/.codex/skills/ovis-report/`
- Hermes: the Hermes skills directory configured for the profile in use
- Pi / other agents with a skills folder: `<skills-dir>/ovis-report/`

For clients without skill support, add one line to their standing instructions:
"When work is delivered, blocked, needs a decision, or fails, run
`ovis report "<one short sentence>" --type <delivery|decision|blocked|error|finding|progress>`."
