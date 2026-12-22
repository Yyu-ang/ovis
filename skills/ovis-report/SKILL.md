---
name: ovis-report
version: 3
description: Send a short, result-first proactive report to the Ovis notification center (Agent Inbox) when a task is delivered, blocked, needs a decision or PR review, hits an error, or finds something the user must know. Use from any agent session running under Ovis/herdr on any connected PC.
---

# Ovis report

`ovis report` sends one short report to the user Ovis notification center (Inbox). Lead with what the
user needs to know: is the work done, what came out of it, and what must the user do next. Value comes
first; the 100-character limit only keeps the summary scannable.

## Report the result, not the process

- One sentence says the result or current problem. Add a real PR/Issue number, artifact or decision
  only when it helps the user act.
- Remove filler ("我完成了以下工作", "已进行相关操作", "请您查看上述内容"), internal steps, command
  logs, repeated metadata and routine status updates. Do not turn every internal step into a notice.
- Never report unverified, unfinished or failed work as success. A failure or blocker must say what
  is blocked; a simple finished task may be one sentence with no extra suggestion.

## Examples (use real numbers and links, not the sample ids)

| Situation | Report |
| --- | --- |
| PR ready for review | `ovis report "PR #42 已就绪，可以审阅。" --type decision --action --next "先检查测试结果和关键代码变更" --link "查看 PR=https://github.com/OWNER/REPO/pull/42"` |
| Simple task finished | `ovis report "提交 Issue 任务已完成：#18。" --type delivery` |
| Delivery with artifact | `ovis report "数据分析完成，结果报告已生成。" --type delivery --action --next "打开报告并确认结论" --link "打开报告=https://example.test/report"` |
| Dispatch blocked | `ovis report "派发阻塞：目标工作区不可用。" --type blocked --next "选择可用工作区后重试"` |
| Build failed | `ovis report "构建失败：类型检查有 3 个错误。" --type error --next "先修复类型错误再重新构建"` |
| Decision needed | `ovis report "需要确认是否保留旧接口。" --type decision --next "选择保留或删除旧接口"` |
| Team Desk requirement | `ovis report "需求已完成，可以验收。" --requirement REQ-xxxxxxxx --type delivery` |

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
- The result is JSON: `delivered`, `queued` (host unreachable; stored locally and sent when the host
  returns), `duplicate`, or `failed`, with exit codes 0/1/2. `queued` is not delivered - do not claim
  the user has seen it.
- Standalone reports carry no requirement id. When executing a Team Desk requirement, add
  `--requirement <REQ-id>` so the report links to that card. An action report on a dispatched
  requirement returns the card to needs_action for the user; it never auto-approves or dispatches.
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
