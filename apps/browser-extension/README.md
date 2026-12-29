# Ovis Web AI tab connector

This desktop Manifest V3 extension shares **one explicitly selected tab** with Ovis on
the same computer. A phone connects through its authorized Ovis Host. It needs no
Android extension. Use a regular window on Edge or Chrome with the debugger API
enabled. An organization can disable extensions or debugging by policy.

## Install and connect

1. In the repository root run `bun apps/browser-extension/build.ts --out <folder>`.
   Use a fresh, private directory. The output is the unpacked extension. A distributed
   unpacked copy can be used directly. Keep the folder in place after installation.
2. On the **Host computer**, open `edge://extensions` or `chrome://extensions`,
   enable developer mode and load that folder using **Load unpacked**. Review the
   debugger permission. Pin Ovis Web AI to the toolbar.
3. Open Muse at https://muse.ai/ or ChatGPT at https://chatgpt.com/. Finish sign-in
   in the browser **before** sharing. In Ovis, use the new-tab menu to connect an
   existing browser and request a one-time code. Use only a code from your own Host.
4. Focus the exact browser tab to share. Click the extension, check the site, window
   and tab number, paste the code and click **Connect this tab**. A code expires
   after two minutes. In Ovis, select that authorized target. Use a new code per tab.
5. Use **Stop sharing** in the extension, cancel the browser debugger banner, or
   disconnect in Ovis. The original tab stays open. Reauthorize after browser or Host
   restart and explicitly select the desired tab again. IDs change on each grant.

## Privacy and capabilities

The debugger permission is powerful. Install only reviewed code. Authorized Ovis users
and agents can see and interact with the selected page, including after changing to
another conversation in the same tab. Do not share a private chat or enter passwords
while connected. Stop sharing before signing in or making any sensitive change.

The extension has no cookie/storage permission, content script, external message
entry point or general-purpose command channel. The Host opens a temporary, random
IPv4 loopback WebSocket listener for extension-origin requests with one-time grants.
There is no browser debugging TCP port. Actions address the granted tab ID. Moving to
another origin or encountering protected sign-in fields ends the grant. Normal reload
and same-site history changes retain the connection. Captures use the actual tab's
viewport, so its size and background throttling can affect responsiveness.

Web view renders successive frames and sends real clicks, text, keys and wheel input
to that tab. Browser chrome, native dialogs, file picking, embedded cross-origin
frames, drag gestures and protected fields need the original window. Chat view uses
the same fixed site operations as an Ovis-owned page. Site redesigns, verification
and virtualized history can restrict what it can read. ChatGPT is experimental.
Neither a successful extension install nor a public homepage load proves signed-in
chat support.

## Isolated checks

Build to `<out>/unpacked`, then run `bun apps/browser-extension/acceptance.ts <out>`.
The default test launches a fresh isolated Chromium profile and exercises the real
popup, debugger and bridge against intercepted test pages. It uses no user profile
or service account. Set `OVIS_CHROME_PATH` for a browser supporting unpacked
extension automation. Run `bun test apps/host/services/browser/extension-bridge.test.ts`
for admission and replay checks.

With explicit network permission add `--public-muse` to the acceptance command for
an unauthenticated read-only Muse check. On Windows it samples the working sets of
the isolated browser process trees. The existing tab is already loaded and the
separate browser starts cold. Report navigation time separately and do not interpret
these as equivalent network conditions or a general benchmark.
