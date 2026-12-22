### Fixed
- On a busy PC the supervisor no longer gives up on a bridge that is still starting: it waits 90 seconds
  for the startup health check instead of 20, and a start with nothing to fall back to is tried again
  three more times before Ovis exits. A bridge that actually failed still fails at once, and a saved
  release or update that starts slowly still falls back to the version that ran before.
