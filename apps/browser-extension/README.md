# Ovis Web AI browser connector

This desktop Manifest V3 extension pairs **once per browser profile** with an Ovis Host
on the same computer, or on another computer on the same private network. After pairing,
the browser reconnects on its own and Ovis lists its Muse and ChatGPT tabs; the person
picks which tab to open, and opening a different or newly opened tab never needs a new
code. A phone connects through its authorized Ovis Host and needs no extension. Use a
regular window on Edge or Chrome. An organization can disable extensions by policy.

## Install and pair

1. In the repository root run `bun apps/browser-extension/build.ts --out <folder>`.
   Use a fresh, private directory. The output is the unpacked extension. A distributed
   unpacked copy can be used directly. Keep the folder in place after installation.
2. On the **browser computer** (the Host computer, or another computer on the same
   private network as the Host), open `edge://extensions` or `chrome://extensions`,
   enable developer mode and load that folder using **Load unpacked**. Review the
   permissions: scripting (record a picked tab), tabs (list Muse / ChatGPT tabs for
   picking), storage (keep the pairing), alarms (reconnect). Pin Ovis Web AI to the
   toolbar.
3. Open Muse at https://muse.ai/ or ChatGPT at https://chatgpt.com/ and finish
   sign-in in the browser **before** sharing. In Ovis, use the new-tab menu to connect an
   existing browser and request a one-time code. Use only a code from your own Host.
   The code names the Host's private addresses, so it can be pasted into the extension
   on the other computer as-is; both computers must be on the same private network.
4. Click the extension in any tab, paste the code and click **Pair this browser**. A
   code expires after two minutes. That is the only pairing: from then on Ovis lists
   this browser's Muse and ChatGPT tabs and you pick which one to open, each time.
5. To end trust, click **Forget this Host** in the extension, or **Remove paired
   browser** in Ovis. Either ends live sharing at once and pairing is needed again.
   **Stop sharing this tab** in the extension, or disconnecting in Ovis, ends one tab's
   sharing and leaves the pairing and the original tab alone.
## Privacy and capabilities

The scripting and tabs permissions are powerful. Install only reviewed code. A paired
Host can see the titles and addresses (origin and path, never query strings) of this
browser's Muse and ChatGPT tabs, so Ovis can offer them for picking. A tab's page is
shared only after the person picks it in Ovis; authorized Ovis users and agents can then
see and interact with that page, including after changing to another conversation in
the same tab. Do not share a private chat or enter passwords while connected. Stop
sharing before signing in or making any sensitive change.

The extension has no cookie permission, no static content script, no external message
entry point and no general-purpose command channel. When a tab is picked it injects one
bundled content script into that tab only; that script records the page with
[rrweb](https://github.com/rrweb-io/rrweb) (DOM mutations and inline styles) and
executes the fixed chat/input operations. The Host listens on its loopback and private
IPv4 addresses only (never a public address, never 0.0.0.0), on the port pairing first
used, while a code, a shared tab or a paired browser exists. A peer must be on the same
kind of private network as the address it dialed. The one-time token and the trust
secret never cross the network: frames are sealed under a key derived from them, with a
per-socket challenge against replay, so the tab list and page stream are not readable
on the private network either. Trust records live in the Host's state folder and in
this browser profile's extension storage; removing the pairing deletes them. There is
no browser debugging TCP port. Actions address the picked tab. Moving to another origin
or encountering protected sign-in fields ends that tab's sharing. Normal reload and
same-site history changes retain it. Password and one-time-code fields are blocked from
the recording, and a protected field appearing while sharing ends it.
Web view replays the rrweb stream live in Ovis — close to the original page, with
selectable DOM structure rather than video pixels — and sends clicks, text, keys and
wheel input back to that tab addressed by rrweb node id, where they run as DOM events
on that same node in the original page, whatever size either window is. The replay
adapts to the Ovis window: it takes the window's size and the page's own responsive
layout reflows in it, on desktop window sizes and phone sizes alike, instead of a
fixed-size page being scaled. (Layout the site drives from JavaScript rather than CSS
still follows the original tab, whose size does not change.) Both sides operate one
page; this is co-browsing, not a picture of it. There is no embedded browser and no
screencast. Browser chrome, native dialogs, file picking, embedded cross-origin
frames, drag gestures and protected fields need the original window. Chat view uses
the same fixed site operations as an Ovis-owned page. Site redesigns, verification
and virtualized history can restrict what it can read. ChatGPT is experimental.
Neither a successful extension install nor a public homepage load proves signed-in
chat support.

Images display in the replay as they do in the tab. Relative, `blob:` and
session-bound image URLs cannot load from the Ovis origin, so the content script
captures each recorded image in the tab itself — `<img>` (including `srcset` and
`<picture>`), CSS backgrounds, video posters and SVG images, in the first snapshot
and as streaming or lazy images arrive — as a data URL capped at about 512 KiB and
1024 pixels on a side, aspect preserved. An image whose pixels the tab cannot read
(cross-origin without CORS) is sent as its absolute URL instead, which public and
signed URLs still load from. Captured images travel in the same sealed stream as the
rest of the page; no new permission is involved.

Motion replays with the page: CSS animations and transitions run in the replay,
streaming text and other DOM changes land as they happen, and running Web Animations
(`element.animate()`) are sampled in the tab (transform and opacity, 20 times a
second) and applied to the mirrored element. Canvas drawing does not replay — a canvas
shows as it was when recorded — and neither do pseudo-element Web Animations or Web
Animation properties other than transform and opacity.

## Isolated checks

Build to `<out>/unpacked`, then run `bun apps/browser-extension/acceptance.ts <out>`.
The default test launches a fresh isolated Chromium profile and exercises the real
popup, content script and bridge against intercepted test pages, including pairing
once, picking several tabs without another code, and reconnecting after a restart.
It uses no user profile or service account. Set `OVIS_CHROME_PATH` for a browser
supporting unpacked extension automation. Run
`bun test apps/host/services/browser/extension-bridge.test.ts` for admission, trust
and replay checks.