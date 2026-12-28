### Fixed
- A coordinator that picks a fleet template id now generates the executor from the template's
  current machine, model, agent, thinking level and purpose instead of reusing a stale
  generated member after the fleet list was edited.
