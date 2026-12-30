### Fixed
- The browser extension can now connect a tab from another computer on the same private
  network (#124). The one-time pairing code names the Host's private addresses, the
  extension tries each of them instead of assuming the Host is its own computer, and the
  panel offers a copy button for the longer code. The bridge listens only on loopback and
  private addresses while a code or link lives, peers must be on the same kind of private
  network, and the token never crosses the network: frames are sealed under a key derived
  from it with a per-socket challenge against replay. Same-computer pairing, including a
  pre-existing extension over loopback, keeps working.
