### Fixed
- The web page view scrolls with one finger on a phone, in both the shared-tab view and
  the agent browser's page: a tap still clicks, a drag locks to its axis so it never
  drifts into the drawer swipe, scroll reports coalesce to one a frame, and a flick
  glides. The drawer no longer takes a stroke that starts on the web page.
- The inline chat scrolls smoothly with one finger: an unchanged poll no longer
  re-renders the whole transcript, turns keep their identity while their words stand,
  and off-screen turns skip layout and paint.
- A shared tab that sits in the background of its browser now loads its sidebar and
  history lists: scrolling from Ovis notifies the page and chains between containers,
  sharing nudges its scroll containers once, the tab is not discarded while shared,
  and while it is shared and hidden its observers and animation frames keep running
  (a page that keys presence or read receipts off visibility will behave as if the tab
  were visible; focus is not spoofed). The browser extension is 2.4.0; reload it on
  the browser's extensions page after updating.
