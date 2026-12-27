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
