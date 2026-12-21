### Added
- AI report center (Agent Inbox): agents on any connected PC send a short report with
  `ovis report`, and it lands in one inbox — a header entry with an unread badge, a
  standalone `?inbox=1` page, and a 420x680 desktop window from the tray. Reports are
  capped at 100 visible characters, typed (delivery/progress/finding/decision/blocked/
  error), filterable, and jump back to the exact machine, workspace and pane. Remote
  reports persist on their own PC and sync incrementally over the existing SSH machine
  connection, so offline delivery, dedupe and recovery need no extra service.
