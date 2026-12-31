### Added
- The browser extension now pairs once per browser instead of once per tab (#135). Pairing
  stores persistent, revocable trust between that browser profile and the Host; the browser
  reconnects on its own after either restarts, Ovis lists its Muse and ChatGPT tabs, and
  the person picks which tab to open — a different or newly opened tab never needs a new
  code. This works the same with the browser on another computer on the same private
  network. Trust can be removed from the extension ("Forget this Host") or in Ovis
  ("Remove paired browser"), which ends live sharing at once. The private-network-only
  listener, sealed frames and per-socket challenge against replay are unchanged.
- The web page view adapts to the Ovis window (#135), in both the extension co-browsing
  view and the built-in browser: resizing the window reflows the page at the new size —
  desktop window sizes and phone sizes alike — instead of scaling a fixed-size page.
  Clicks, typing and scrolling keep landing where the person points at each size.