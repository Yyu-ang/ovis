### Changed
- Team desk configuration was rebuilt around the normal flow: workspace and target
  machine come first, advanced fields are no longer folded, blank member names fill in
  from the agent and workspace, and a member can set its model and thinking level for
  dispatches. Saving now explains a half-filled row instead of failing with a raw parser
  error, and creating a new session is the default session policy; reusing an idle session
  is opt-in.
- "Executor" is now called "Fleet" across the team desk. Requirements and reports share
  one page with requirement and report tabs, cards show their progress and latest report,
  and `needs_action` cards get a prominent banner; dispatch failures the coordinator can fix go
  back to it automatically, and a report-center notification appears only when a person must decide.
- Requirement cards keep three user-facing lifecycle groups (pending, active, done) while
  the detailed internal state stays on the card.
