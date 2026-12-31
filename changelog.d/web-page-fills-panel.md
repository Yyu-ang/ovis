### Fixed
- The web page view fills its panel edge to edge with no black borders around the
  page (#140), in both the extension co-browsing view and the built-in browser, on
  desktop and phone sizes. At a chosen zoom the page reflows at the panel size
  divided by the zoom and still fills the panel, instead of sitting at its
  recorded size with letterbox around it; as a popup, a live web page fills the
  whole window instead of a centered card.
