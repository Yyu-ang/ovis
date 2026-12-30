### Changed
- Web Muse / Web ChatGPT sessions, whether a connected existing tab or the built-in browser,
  now share one shell: the pane chat/terminal toggle (its chat side shows the web page, its
  terminal side the chat), the existing chat page for messages, and a remembered page zoom that
  fits the panel without enlarging the page past its own size. Web sessions are listed under
  their host in the sidebar, like workspaces. The tab strip dropdown and the sidebar + open the
  same new-session options. The built-in browser renders at twice its logical size with a
  higher-quality frame, so its page is no longer upscaled into blur.- Web sessions on phones: the connected-tab replica now scrolls on a touch drag (tap still clicks), the page-zoom control gets a full touch target, and the chat composer avoids focus zoom on coarse pointers (#117).
