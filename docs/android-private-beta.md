# Private Android Beta updates

## Install and migrate

The private Muse Beta 14 used package `sh.ovis.app.webai38`, versionCode 123643, signer SHA-256 `b496a21b8036dc41f42c335c6b1128f72138f0e32ccfc205cb3768ddbc508732`. Its update feed was empty. Obtain the first replacement through a trusted private channel. Verify the APK file digest, compare the certificate using `apksigner verify --verbose --print-certs` and check the package and increasing versionCode with `aapt dump badging`. Open the APK on the intended device and confirm **Update**.

Keep the existing installation and storage. An in-place upgrade preserves its sandbox including saved PCs. Play (`sh.ovis.app`), Nightly and ordinary Preview install separately and cannot inherit those settings. Keep the original app, and arrange explicit pairing only if the owner chooses to switch packages. A different signer on the same package requires a correctly signed replacement.

After first launch, long-press the app icon and choose **Check for updates** on launchers that support shortcuts. This works even when the PC is offline. The other entry is **Settings → About → Ovis**. The app also checks on foreground entry at most once every 30 minutes per process and offers a verified download. Choose Later to keep the current version.

Choose **Install** in the shortcut or **Restart to Update** in About. Review any Android request to allow installation from this app. If allowed, return, tap Install again and confirm the system installer. That permission can be revoked afterwards. Cancellation, loss of connectivity and failed verification leave the installed version intact. Retry after correcting the feed or network. To recover older code after installation, release a signed build with a higher versionCode. Do not clear data or force a downgrade.

## Operator procedure

After normal mobile web build and Android Capacitor sync, set the following process environment for the Gradle `:app:assemblePreview` task.

| Variable | Value |
| --- | --- |
| `OVIS_PREVIEW_NUMBER` | Monotonic number. Android versionCode adds 1000. |
| `OVIS_PREVIEW_FEED` | Fixed private HTTPS folder ending in a slash, e.g. `https://updates.example.org/android/`. No credentials, query, redirects or runtime override. |
| `OVIS_UPDATE_PUBLIC_KEY` | P-256 X.509 SubjectPublicKeyInfo DER in Base64. This enables the private package suffix. |
| `OVIS_UPDATE_TEST_CA` | Unset for distribution. Only a localhost test build may trust a dedicated Base64 DER server certificate here. The updater alone uses that trust store, with hostname verification. |

Keep both private keys outside the repository, logs, APK and served directory. Provision an independent P-256 signing key as a private PEM in a restricted operator directory. Keep its public key and source stable across versions. To rotate, distribute a new APK over the previous trusted channel or verify it manually.

Align and sign the APK with the original Android signing key. With a JDK on PATH, set `OVIS_UPDATE_KEY_FILE` to the manifest signing PEM, retain the public key setting and use the following from the repository root.

```
bun scripts/android-beta-feed.ts --tools <sdk-build-tools-dir> --apk <signed-apk> --previous <trusted-previous-apk> --out <new-private-directory>
```

The generator verifies both APKs with apksigner and aapt and writes only the content-named APK, `version.json` and `version.json.sig`. The detached signature is Base64 DER ECDSA with SHA-256 over the exact JSON bytes including the newline. The client verifies the signed manifest first, bounds downloads to 256 MiB, checks the digest and size, then checks archive package, signer and versions against the installed app and manifest.

Keep access restricted. Publish only those files with an atomic directory switch, preserving any separately signed `web/` subtree. The generator does not publish anything. A localhost emulator fixture needs an authorized reverse mapping and cannot serve a physical phone. For distribution use an operator-controlled accessible HTTPS root with system trust.

Check the preview JVM cases in UpdateTrustTest, BetaApkTest and PreviewUpdaterTest and the script and phone About tests. Verify corrupted metadata, damaged APK, retry, cancellation, upgrade, original installation time and saved PC selection on a designated emulator. Keep credentials out of evidence.

## Integrated private releases (#89)

In Settings → About, the phone update row shows the installed version and code, the latest signed release and its short notes, and download progress. After the download the app verifies the APK. **Restart to Update** asks Android to install that exact candidate. The private updater hashes the cached bytes again off the UI thread before handing them to Android. If permission settings open, return and choose Install again. The launcher shortcut also displays progress and works without an open PC page. Choose **Check for updates** again after a failure. Do not uninstall or clear storage.

Choose **Manage web updates** in the same row to check for signed shell updates, roll back to the bundled shell, or resume updates. The launcher’s **Web updates** action remains available when the page cannot render. The built-in shell handles the home and relay pages. A direct PC supplies its own frontend. See [web update operation and recovery](../apps/mobile/store/web-updates.md). Android 10 (API 29) is within the supported SDK range. Android still requires confirmation, including any per-source installation permission. A successful emulator run on a different API is not a physical Android 10 test.

Set `OVIS_BUNDLED_WEB_VERSION` when assembling a release to the positive web release number included in the APK. Keep it monotonic. The default 0 preserves local development builds. The release index requires a positive version and checks the APK-signed version stamp against the web manifest. For an existing index from APK 123644–123646 without this stamp, use the explicit verification-only option `--verify --legacy`. An older or equal signed shell, even if active or pending in local storage, cannot replace a newer built-in shell. Preserve the previous signing keys, package ID, origin and trusted HTTPS root. For an APK installation the operator must publish an increasing versionCode. For later web-only releases increment the web version above both the bundled version and the highest accepted version.

1. Build the Windows archive and the APK from the same clean Beta tag. Generate the private APK feed as above with `--notes <text-file>` for plain UTF-8 release notes (1–1200 UTF-16 code units). Existing clients ignore this optional signed field. Keep personal data and credentials out of release notes.
2. Generate the signed web feed with `python scripts/android-web-feed.py --out <android-feed> --version <bundled-version> --min-apk <minimum> --max-apk <maximum>` from the matching staged build. Pick a tested native compatibility range including the APK being released. Put Node on PATH.
3. Create a detached release index in a **new** private directory using `python scripts/private-beta-release.py --windows <archive.zip> --android <android-feed> --out <index-directory>`. The script compares the Windows executable digest, package protocol, clean build metadata, component signatures, sizes, hashes, Android compatibility, and every bundled asset. Use the signed outputs of the APK generator, which checks the installed predecessor signer and package before creating its manifest.
4. Repeat the same command with `--verify` and only the public key configured. Keep the index with the operator’s private artifacts. Existing apps continue to verify their respective component manifests. Never put the Windows archive, credentials, signing keys or build logs into the Android feed. The index signs an initial matched set. A later compatible standalone web update uses its own signed manifest.
