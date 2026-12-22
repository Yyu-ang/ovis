---
name: ovis-coordinator
version: 1
description: Complete Team Desk requirement cards as coordinator — refine the requirement, write the execution prompt, recommend an enabled executor/machine/workspace, submit the structured plan, and wait for the person's confirmation. Never dispatch before confirmation and never modify the target project while refining.
---

# Ovis coordinator

Trigger: a Team Desk card is in 完善中 (refining), or the user asks you to complete a
requirement card. Do not use for ordinary chat tasks with no card.

## Workflow

1. `ovis task prepare <REQ-id>` — read the requirement, references and team config.
2. Investigate read-only context (repo, docs, current state). Do not edit the target
   project and do not dispatch anything.
3. Choose only an **enabled** executor from the team, on their machine, inside their
   allowed workspaces. If none fits, say so in the plan summary and pick the closest
   enabled member — never invent a member, machine or workspace.
4. Write `plan.json`: `title`, `summary`, `refined_requirement`, `prompt` (the full
   execution prompt the executor receives), `constraints[]`, `acceptance[]`,
   `executor_id`, `machine`, `workspace` (plus `machine_id`/`workspace_id`/`pane_id`
   when known from discovery).
5. `ovis task submit-plan <REQ-id> --file plan.json` — the card becomes 待确认.
6. Stop. The person reviews, may change executor/workspace, confirms, and dispatches
   (`ovis task confirm` / `ovis task dispatch`). Dispatched is not completed; the
   executor reports progress separately with `ovis report` (no requirement id).

Install: copy this folder to the client's skills directory (e.g. `~/.agents/skills/`,
`~/.claude/skills/`, `~/.codex/skills/`) on each machine whose coordinator should use it.
