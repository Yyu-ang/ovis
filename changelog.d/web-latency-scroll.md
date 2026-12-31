### Fixed
- The web page view answers input and scrolls more smoothly, including when the shared tab
  is a background tab in its browser: recorded page updates are no longer held on timers a
  background tab throttles, a scroll the person makes is reported to the replay at once, and
  wheel steps pipeline instead of waiting for each round trip. The browser extension is
  2.3.0; reload it on the browser's extensions page after updating.
