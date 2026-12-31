### Fixed
- The Web AI conversation rail no longer empties, and "Waiting for the conversation to
  load." no longer sticks, after moving or resizing the window or switching conversations
  (#137). The site collapses or unmounts its own sidebar at narrow sizes and while a switch
  remounts the page, so Ovis now keeps the last known Muse/ChatGPT conversation list
  (always including the current conversation, with its title read even from a hidden
  sidebar) instead of showing none, and the loading wait resolves for the same conversation,
  on title evidence, or after a bounded wait.
