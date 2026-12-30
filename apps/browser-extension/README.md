# Ovis Web AI tab connector

This desktop Manifest V3 extension shares **one explicitly selected tab** with an Ovis
Host on the same computer, or on another computer on the same private network. A phone connects through its authorized Ovis Host. It needs no
Android extension. Use a regular window on Edge or Chrome. An organization can disable extensions by policy.

## Install and connect

1. In the repository root run `bun apps/browser-extension/build.ts --out <folder>`.
   Use a fresh, private directory. The output is the unpacked extension. A distributed
   unpacked copy can be used directly. Keep the folder in place after installation.
2. On the **browser computer** (the Host computer, or another computer on the same
   private network as the Host), open `edge://extensions` or `chrome://extensions`,
   enable developer mode and load that folder using **Load unpacked**. Review the
   scripting permission and the two site permissions. Pin Ovis Web AI to the toolbar.
3. Open Muse at https://muse.ai/ or ChatGPT at https://chatgpt.com/. Finish sign-in
   in the browser **before** sharing. In Ovis, use the new-tab menu to connect an
   existing browser and request a one-time code. Use only a code from your own Host.
   The code names the Host's private addresses, so it can be pasted into the extension
   on the other computer as-is; both computers must be on the same private network.
4. Focus the exact browser tab to share. Click the extension, check the site, window
   and tab number, paste the code and click **Connect this tab**. A code expires
   after two minutes. In Ovis, select that authorized target. Use a new code per tab.
5. Use **Stop sharing** in the extension or disconnect in Ovis. The original tab stays open. Reauthorize after browser or Host
   restart and explicitly select the desired tab again. IDs change on each grant.

## Privacy and capabilities

The scripting permission is powerful. Install only reviewed code. Authorized Ovis users
and agents can see and interact with the selected page, including after changing to
another conversation in the same tab. Do not share a private chat or enter passwords
while connected. Stop sharing before signing in or making any sensitive change.

The extension has no cookie/storage permission, no static content script, no external message
entry point and no general-purpose command channel. On connect it injects one bundled content
script into the authorized tab only; that script records the page with
[rrweb](https://github.com/rrweb-io/rrweb) (DOM mutations and inline styles) and executes the
fixed chat/input operations. The Host opens a temporary, random-port WebSocket listener
on its loopback and private IPv4 addresses only (never a public address) for
extension-origin requests with one-time grants. A peer must be on the same kind of
private network as the address it dialed. The one-time token never crosses the network:
frames are sealed under a key derived from it, with a per-socket challenge against
replay, so the page stream is not readable on the private network either.
There is no browser debugging TCP port. Actions address the granted tab ID. Moving to
another origin or encountering protected sign-in fields ends the grant. Normal reload
and same-site history changes retain the connection. Recording uses the actual tab's viewport, so its size and background throttling can affect
responsiveness. Password and one-time-code fields are blocked from the recording, and a
protected field appearing while sharing ends the grant.

Web view replays the rrweb stream live in Ovis — close to the original page, with selectable
DOM structure rather than video pixels — and sends clicks, text, keys and wheel input back to
that tab addressed by rrweb node id, where they run as DOM events on that same node in the
original page, whatever size either window is. Both sides operate one page; this is
co-browsing, not a picture of it. There is no embedded browser and no screencast. Browser chrome, native dialogs, file picking, embedded cross-origin
frames, drag gestures and protected fields need the original window. Chat view uses
the same fixed site operations as an Ovis-owned page. Site redesigns, verification
and virtualized history can restrict what it can read. ChatGPT is experimental.
Neither a successful extension install nor a public homepage load proves signed-in
chat support.

Motion replays with the page: CSS animations and transitions run in the replay, streaming text
and other DOM changes land as they happen, and running Web Animations (`element.animate()`) are
sampled in the tab (transform and opacity, 20 times a second) and applied to the mirrored
element. Canvas drawing does not replay — a canvas shows as it was when recorded — and neither
do pseudo-element Web Animations or Web Animation properties other than transform and opacity.

## Isolated checks

Build to `<out>/unpacked`, then run `bun apps/browser-extension/acceptance.ts <out>`.
The default test launches a fresh isolated Chromium profile and exercises the real
popup, content script and bridge against intercepted test pages. It uses no user profile
or service account. Set `OVIS_CHROME_PATH` for a browser supporting unpacked
extension automation. Run `bun test apps/host/services/browser/extension-bridge.test.ts`
for admission and replay checks.

With explicit network permission add `--public-muse` to the acceptance command for
an unauthenticated read-only Muse check. On Windows it samples the working sets of
the isolated browser process trees. The existing tab is already loaded and the
separate browser starts cold. Report navigation time separately and do not interpret
these as equivalent network conditions or a general benchmark.
