### Fixed
- The supervisor no longer stops a bridge that is still running but slow to answer its startup health
  check, however long it takes: it keeps waiting and says so in the log instead. Only a bridge that
  actually ends or refuses to start fails the start, and falls back as before.
