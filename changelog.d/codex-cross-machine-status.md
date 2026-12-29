### Fixed
- A Codex pane's status now shows across machines again. Herdr reads a Codex turn from the
  `Working` line the TUI paints, and Codex 0.180 paints that line in a shape herdr no longer
  matches, so the pane read idle for the whole turn and showed no finish. Ovis now reads the
  turn from the pane's rollout transcript (`task_started` / `task_complete`) and shows
  working, then done, on this machine and every connected one.
