---
name: ovis-report
version: 5
description: Send a short, result-first proactive report (with optional long detail) to the Ovis notification center (Agent Inbox) when a task is delivered, blocked, needs a decision or PR review, hits an error, or finds something the user must know. Use from any agent session running under Ovis/herdr on any connected PC.
---

# Ovis report

`ovis report` sends one short report to the user Ovis notification center (Inbox). Lead with what the
user needs to know: is the work done, what came out of it, and what must the user do next. Value comes
first; the 100-character limit only keeps the summary scannable.

```sh
ovis report "Ovis 看板功能已完成，可以验收。"
ovis report "两种技术方案需要确认。" --type decision --action
ovis report "发现主要性能瓶颈集中在数据传输。" --type finding
ovis report "分析完成，详见长报告。" --type finding --detail-file report.md
ovis report --context
ovis report "需求已完成，可以验收。" --requirement REQ-xxxxxxxx
```

## Report the result, not the process

- One sentence says the result or current problem. Put the outcome first and numbers (PR, issue,
  requirement) in a secondary position, only where they help the user act.
- Say what progress the assigned project made and whether it is solved. If solved, give the PR
  number and the real next step (for example, review the PR). If something was deployed, name
  where it is deployed and what was done.
- Remove filler ("I completed the following work", "related operations were performed", "please review the above"), internal steps, command
  logs, repeated metadata and routine status updates. Do not turn every internal step into a notice.
- Keep the summary inside 100 characters so it states what was done, what is blocked and what the
  user needs to do.
- Never report unverified, unfinished or failed work as success. A failure or blocker must say what
  is blocked; a simple finished task may be one sentence with no extra suggestion.
- Omit `--next` when there is no real suggestion, and never add links or requirement associations
  that are unrelated to this result.

## Examples (use real numbers and links, not the sample ids)

| Situation | Report |
| --- | --- |
| PR ready for review | `ovis report "PR #42 is ready for review." --type decision --action --next "Check test results and key code changes first" --link "View PR=https://github.com/OWNER/REPO/pull/42"` |
| Simple task finished | `ovis report "Issue task completed: #18." --type delivery` |
| Delivery with artifact | `ovis report "Data analysis complete; result report generated." --type delivery --action --next "Open the report and confirm the findings" --link "Open report=https://example.test/report"` |
| Dispatch blocked | `ovis report "Dispatch blocked: target workspace unavailable." --type blocked --next "Pick an available workspace and retry"` |
| Build failed | `ovis report "Build failed: 3 type errors." --type error --next "Fix type errors before rebuilding"` |
| Decision needed | `ovis report "Confirmation needed: keep or remove the legacy API?" --type decision --next "Choose keep or remove for the legacy API"` |
| Team Desk requirement solved | `ovis report "问题已解决，PR #42 待审核。" --requirement REQ-xxxxxxxx --type decision --action --next "审核 PR #42"` |
| Team Desk requirement deployed | `ovis report "已部署到 beta，三台机器 revision 一致。" --requirement REQ-xxxxxxxx --type delivery` |

## When not to report

- Ordinary status changes, routine tool output, or every small step.
- Routine logs, raw stack traces, or unverified content. Put useful detail in the
  optional long detail rather than bloating the short summary.
- Anything you have not verified. Never report a result you did not check.

## Types and when to report

- `delivery`: work is finished or an important artifact is ready. Use `--action` only when the user
  should check or acknowledge it; a plain delivery does not push a desktop notification by default.
- `decision`: the user must choose, approve or review (including a PR ready for review). Needs action.
- `blocked`: work cannot continue without the user (unavailable workspace, permission, missing input).
  Needs action.
- `error`: something failed in a way the user should see. Needs action.
- `finding`: an important discovery the user should know, not routine output.
- `progress`: sparingly, only a meaningful milestone in a long task.

Do not report ordinary status changes, routine tool output, internal progress or pure dispatch
success. Important blockers, decisions and PR reviews must not be suppressed as noise. Repeated
identical reports are deduplicated; use `--dedupe-key` for a stable identity across retries, and
`--id` when retrying the same report.

## Summary limit and structured fields

- The visible summary (machine + workspace + AI + body + jump label) must be at most 100 characters;
  the command fails rather than truncating. Shorten the body, not the useful facts.
- Optional long detail (up to 20000 characters) uses `--detail <text>` or `--detail-file <path>`
  (alias `--body-file`); keep the body a short point and put the longer explanation in detail.
  Missing/empty/over-long detail fails cleanly before posting. List/notification output shows
  only the short summary; read the long detail with `ovis inbox read <id>` (or
  `ovis task read <REQ-id>` for linked reports).
- `--next <text>` is an optional next-step suggestion shown separately from the summary (at most 80
  characters). Add it only when there is a concrete next action grounded in this result, such as
  checking a PR, choosing a workspace or inspecting an artifact. It never executes anything. Omit it
  for simple completion, progress or findings; never emit a template next step just to fill the card.
- `--link "<label>=<url>"` adds a real quick action (PR, Issue, artifact or report URL); repeatable up
  to 5, http/https only, and not counted in the 100-character summary. Never invent or guess links;
  omit when the real URL is unknown.

## Source, outcome and links

- Source (machine / workspace / AI / pane) is detected from the herdr session. Run
  `ovis report --context` to see what will be attached. If detection fails, pass
  `--machine/--workspace/--ai/--pane` explicitly; the command refuses to guess rather than misattribute.
- Cross-PC sync is pull-based: each connected PC's Ovis polls the others' reports every few seconds. If a report
  does not appear on another PC, `ovis inbox summary` there names each peer's last sync outcome (`sync`: `ok`, or
  `failed` with the error, e.g. `http_401`); `center_sync: "pending"` alone never proves the center received it.
- The result is JSON: `delivered`, `updated` (the requirement's one notice was updated in place),
  `queued` (host unreachable; stored locally and sent when the host returns), `duplicate`, or
  `failed`, with exit codes 0/1/2. `queued` is not delivered - do not claim the user has seen it.
- Standalone reports carry no requirement id. When executing a Team Desk requirement, add
  `--requirement <REQ-id>` so the report links to that card. An action report on a dispatched
  requirement returns the card to needs_action for the user; it never auto-approves or dispatches.
  Queued reports and reports synced from another PC still link once delivered.
- A Team Desk requirement keeps one active notification: later `--requirement` reports update that
  linked notification in place and reset it to unread/pending instead of adding duplicates; the
  update also reaches connected PCs when it syncs. Archive the old report first if a separate new
  notice is really needed.
- The notification center keeps unhandled items in its default Pending view. Marking a report read
  does not resolve an action item; it leaves Pending only after the user marks it handled or archived.

## Installing this skill per client

Copy this folder (`skills/ovis-report/`) into the client skill directory on each PC where agents
should report; the `ovis` command itself comes with the Ovis install on that PC and needs no per-PC
configuration.

- Claude Code: `~/.claude/skills/ovis-report/`
- Codex: `~/.codex/skills/ovis-report/`
- Hermes: the Hermes skills directory configured for the profile in use
- Pi / other agents with a skills folder: `<skills-dir>/ovis-report/`

For clients without skill support, add one line to their standing instructions:
"When work is delivered, blocked, needs a decision or PR review, or fails, run
`ovis report \"<result-first sentence>\" --type <delivery|decision|blocked|error|finding|progress>`
and add `--next` or `--link` only for a real next action or a real URL."
