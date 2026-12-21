### Fixed
- A pane mirrored where herdr cannot attach a terminal no longer shows "Terminal ended" in chat or the
  terminal when a `pane.read` fails with a temporary connection error; the mirror retries the read
  and keeps the pane open.
