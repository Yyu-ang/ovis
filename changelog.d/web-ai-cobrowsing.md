### Changed
- The Web view of a connected Muse or ChatGPT tab is now true co-browsing: clicks, scrolls,
  typing and keys name the replayed element by its rrweb node id and run on that same node in
  the original tab, so different window sizes no longer shift a click onto a neighbour. Typing
  after clicking the replay also reaches the tab again (the replay no longer steals focus).
