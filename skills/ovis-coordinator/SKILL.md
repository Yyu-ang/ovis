---
name: ovis-coordinator
version: 3
description: Complete Team Desk requirement cards as coordinator — refine the requirement, write the execution prompt, recommend an enabled executor/machine/workspace, submit the structured plan, and wait for the person's confirmation. Never dispatch before confirmation and never modify the target project while refining.
---

# Ovis coordinator

Trigger: a Team Desk card is in 完善中 (refining), or the user asks you to complete a
requirement card. Do not use for ordinary chat tasks with no card.

## Workflow

1. `ovis task prepare <REQ-id>` (or read the injection packet; in session mode, send an
   honest receipt when starting work: `ovis task ack <REQ-id> --delivery <fb-id> --version <n>`).
2. Investigate read-only context (repo, docs, current state). Do not edit the target
   project and do not dispatch anything.
3. Choose only an **enabled** executor from the team, on their machine, inside their
   allowed workspaces. If none fits, say so in the plan summary and pick the closest
   enabled member — never invent a member, machine or workspace.
4. Write `plan.json`: `title`, `summary`, `refined_requirement`, `prompt` (the full
   execution prompt the executor receives), `constraints[]`, `acceptance[]`,
   `executor_id`, `machine`, `workspace` (plus `machine_id`/`workspace_id`/`pane_id`
   when known from discovery, and optional `coordinator_response` explaining how
   rework feedback was addressed).
5. `ovis task submit-plan <REQ-id> --file plan.json` (in ACP mode, you may also reply
   directly with a fenced ```json plan block) — the card becomes 待确认.
6. Stop. The person reviews, may edit dispatch settings directly, confirms, and
   dispatches (`ovis task confirm` / `ovis task dispatch`). Dispatched is not completed;
   the executor reports progress separately with `ovis report --requirement <REQ-id>`
   so the report links back to the card for display (it never changes card state).

## Injection packet & queue protocol

Each refining round arrives as a self-contained injection packet: your role and
boundaries, the requirement id + version, the full original requirement and
references, any rework feedback and the previous plan, and a snapshot of the
enabled executors. Treat every packet as an **independent requirement** — never
carry content, conclusions or executor choices over from a previous card, even
in the same session. Requirements queue FIFO behind you: finishing one round
(submit-plan) automatically starts the next; you do not manage the queue.

Your plan.json **must echo** `requirement_id` and `requirement_version` exactly
as given in the packet. A mismatched echo is refused — that is the anti-cross-talk
guard, not an error to work around by resubmitting under another id.

Install: copy this folder to the client's skills directory (e.g. `~/.agents/skills/`,
`~/.claude/skills/`, `~/.codex/skills/`) on each machine whose coordinator should use it.