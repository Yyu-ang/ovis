# Android private Preview web updates

A user needs one signed APK with this updater before they can receive web updates. The private
Preview must be built with a bundled shell, a fixed HTTPS folder in `OVIS_PREVIEW_FEED` and
`OVIS_UPDATE_PUBLIC_KEY` containing the standard Base64 of the P-256 public SPKI DER.
The native APK updater and web updater share that trust root. The app ID is
`sh.ovis.app.webai38`. Only the hosted shell served by BundledShell (home and relay) changes.
A direct PC still serves its own page. Capacitor plugins, permissions, the native connection
screens, bridge rules, content security policy, origin and trust keys still require an APK.

## Prepare a release

Build from a reviewed checkout. Use the same hosted origin and bundled mode as the target APK.
The origin comes from the build's hosted-origin.properties, defaulting to https://app.ovis.sh.
Check the revision in apps/mobile/bundled-shell/shell-provenance.json before signing. Example
from the repo root on PowerShell, with Python 3.10+, Bun and Node on PATH and a fresh output folder.

```powershell
$env:OVIS_APP_SHELL = 'bundled'
Push-Location apps/mobile
bun run build:web
Pop-Location
python scripts/android-web-feed.py --out ../feed --version 1 --min-apk 123644 --max-apk 123699
```

Set `OVIS_UPDATE_KEY_FILE` only on the trusted signing machine to the path of the private PEM
matching `OVIS_UPDATE_PUBLIC_KEY`. The tool verifies the key and signature locally. Keep secrets
outside the checkout and feed. The tool never uploads files. Use `--unsigned-test` only for local
JVM tests. An unsigned package cannot load in the app.

The output's web/ folder belongs under the private HTTPS feed root alongside the APK manifest.
Publish the immutable SHA-256 named ZIP first, then switch version.json and version.json.sig
together. The latter holds standard Base64 of the SHA256withECDSA DER signature covering the
exact JSON bytes including their final LF. Redirects are refused. A mismatched publication is
ignored. Never send keys, logs, local paths or login state in the package.

Use an independent increasing positive web version up to 2147483647. Set the inclusive APK
versionCode range only to builds you tested. Format ovis-android-web-v1 requires the exact app
and origin, bridge 1 and API 1. Advance those contract versions in both the tool and a new APK
when compatibility changes. To revert a bad deployment for everyone, sign known-good resources
with a higher web version. A rejected trial is never automatically retried at the same version.

## Activation and recovery

The app checks on foreground entry, at most once per 30 minutes in a running process after a
successful check and once per minute after failure. It keeps working offline. New data stays
in app-private no-backup storage. Every archive must fit 64 MiB compressed and expanded and
4096 files. The app checks the SHA-256 digest, entry names, CRCs and required entry points,
then atomically publishes a pending receipt. It never extracts an archive. Each WebView serves
one pinned archive or the embedded APK under the existing origin, CSP and bridge restrictions.
There is no page API that can set the server, install code or bypass verification.

On the next launch that opens the bundled shell, the app consumes the trial before use.
It checks the signature, target and file digest again before serving any downloaded copy.
The native trial check waits for a rendered root with the relay's explicit mounted marker,
no boot placeholder and no crash or load-failure page. While a trial is active the updater
defers newer packages, including downloads that began before this trial. A main-frame failure or opening timeout restarts with the last confirmed version.
Process death before confirmation also leaves the last good version selected for the next
launch. A corrupt active copy falls back to the previous compatible copy, then the APK.
This tests startup only. Problems after startup may still need a manual rollback.

Long-press the launcher icon and choose **Web updates**. **Check now** checks the configured
source immediately. Save work and reopen the app after staging. **Roll back and pause** restarts
with the embedded APK and disables web downloads. **Resume and restart** re-enables the saved
confirmed release and future checks. These controls are native, work offline and require a tap.
On a test emulator without launcher shortcuts, open the same dialog with
`adb shell am start -a sh.ovis.app.webai38.WEB_UPDATES -n sh.ovis.app.webai38/sh.ovis.app.MainActivity`.
Observe staging, trial, confirmation and recovery with `adb logcat -s OvisWeb:I`.

## Verification

For the JVM suite, set `OVIS_WEB_TEST_DIR` to the absolute generated web/ directory. The
real-archive test signs that manifest with an ephemeral in-memory test key. Run
`gradle :app:testPreviewUnitTest --tests sh.ovis.app.WebBundleStoreTest --tests sh.ovis.app.BundledShellTest --tests sh.ovis.app.HomeTest`
from apps/mobile/android after syncing Capacitor. Test a real device separately with one
compatible update, an offline restart, an altered signature and a damaged ZIP at higher versions,
then a correctly signed test build whose root never mounts. Check that the last confirmed shell
returns, the rejected version never loops and the launcher rollback still works offline.

## Distribution boundary

Private sideloaded Preview only. Release, Play, Nightly, debug, hosted-only builds and builds
without the private verification key have no web update channel. Google Play restricts
self-updates and external executable downloads. Its interpreted-code exception does not give
blanket approval for a JavaScript bridge. Review the applicable distribution rules before
changing the build gate. See [Google Play Device and Network Abuse](https://support.google.com/googleplay/android-developer/answer/16559646?hl=en)
and [Android dynamic code loading risks](https://developer.android.com/privacy-and-security/risks/dynamic-code-loading).
