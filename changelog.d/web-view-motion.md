### Fixed
- The Web view of a connected tab moves again: CSS animations (typing dots, spinners, shimmer)
  run instead of freezing on their first frame, streaming text and other page updates keep
  landing instead of stopping shortly after the view opens, and Web Animations are sampled from
  the tab and replayed. The built-in browser view also animates more smoothly (about 45 instead
  of 26 frames a second on an animated page).
