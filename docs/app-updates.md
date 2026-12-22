# App updates

How the server finds and installs its own updates. For using them, see [update usage](guide.md#updates).

## Boundaries

Which process owns an update, by how Ovis was started:

- **Rust launcher** (`crates/ovis-launcher`): plugin `start` runs it first where a verified
  `bin/ovis-launcher` is installed. It asks `apps/host/launch-plan.ts` for the release, state folders and
  environment, starts and health-checks the bridge, restarts it after a crash, and rolls an update
  back when it fails to start. The updater then runs inside the bridge (`apps/host/services/updates/launcher-updates.ts`),
  and the two talk over `apps/host/platform/launcher-channel.ts`. With `OVIS_NATIVE_LAUNCHER=0`, when the
  launcher is missing, or when it exits before the bridge answers its health check, the TypeScript
  launcher below runs instead. A launcher that stays up without the bridge answering in time is a
  failed start, with no fallback.
- **TypeScript launcher** (`bun run start`, and the Rust launcher's fallback): `apps/host/managed.ts`
  runs `apps/host/supervisor.ts`, which owns the bridge process and health-checked rollback.
  `apps/host/services/updates/updater.ts` owns the Git and build commands, source guards, release selection and
  persistence. Only the supervisor runs discovery timers. `bun run server` is unmanaged.
- **Compiled server** that `install.sh` put in place, on Linux and macOS: `apps/host/services/updates/binary-updates.ts`
  downloads a signed release beside the running one and hands it to the launcher. On the fork's Windows
  x64 `beta` channel, a package release updates itself from the rolling prebuilt package release
  (below) instead of `herdr plugin update`; other Windows installs keep the installer.
- **Desktop app**: electron-updater (`apps/desktop/src/updates.ts`), not the supervisor.

`apps/host/services/updates/update-api.ts` serves `/api/updates*`, `packages/protocol/update.ts` defines the status contract,
`apps/host/services/updates/release-notes.ts` reads a release's notes, and `apps/web/src/lib/updates.ts` with `UpdateControls.tsx`
draws them in the client.

Invariants:

- The browser cannot choose an executable, directory, remote or revision: an install names the
  offered release, and the bridge refuses any other.
- `/api/updates*` uses the token gate; its POSTs require a custom header and reject cross-site
  browser requests.
- An update never rewrites the source checkout: it builds in a separate folder. A source checkout
  updates only when it is clean and on `main` (or is herdr's plugin checkout), and the target must
  descend from it.
- A failed check or build keeps the serving bridge running, and a candidate that fails its startup
  health check is replaced by the previous build.
  When both the candidate and the previous build fail to start (herdr unavailable, for example), the
  failure stays in the supervisor log and needs normal service recovery.
- Every admitted device reads why an update failed (`UpdateStatus.error`), a watch-only one included. It holds
  only sentences written for it (`apps/host/platform/shown-failure.ts`, `SHOWN_REFUSALS` in
  `apps/host/platform/start-refusal.ts`), which name no path, address or other server. Any other error stays
  in full on the PC's console, and the app says which step failed and where to look.
- Only the launcher (`apps/host/managed.ts`) runs from the source checkout, so a launcher change needs a
  restart from an updated checkout (plugin reinstall or `git pull`).

`apps/host/services/updates/updater.test.ts` and `apps/host/api.contract.test.ts` hold these. `bun scripts/update-browser-qa.ts`
runs a real update in a browser against a private Git remote.

## Prebuilt Windows beta packages

The fork's Windows x64 beta channel uses a prebuilt package update path for workstations that run a source
checkout on branch `beta` or an already installed package release. It reuses GitHub Actions and the rolling
prerelease `beta-packages` in `Yyu-ang/ovis`; no update server or local compiler is needed.

- `.github/workflows/beta-windows.yml` runs on pushes to `beta` (and by hand). On `windows-latest` it computes
  `X.Y.(Z+1)-beta.<run_number>` from `package.json`, creates the local tag `beta/v<version>`, runs `bun run build`,
  and stages `ovis-server.exe`, `dist/`, integrations, release notes and `ovis-package.json` with
  `scripts/beta-package.ts`. The `publish` job uploads the versioned archive before replacing
  `ovis-beta-package.json`.
- Workstations read `https://github.com/Yyu-ang/ovis/releases/download/beta-packages/ovis-beta-package.json`
  (override with `OVIS_PACKAGE_FEED` for local verification), check the manifest and platform asset, and download the
  archive only when the version is newer. `apps/host/services/updates/package-updates.ts` checks the archive size
  and SHA-256, rejects archive entries outside the staging folder (absolute paths, `..`, colon/stream names or
  links), verifies the marker's version/revision/platform/components, the compiled binary SHA-256, `dist/build.json`
  and `dist/index.html`, then atomically records `current.json`. A failed download or verification deletes the
  staging folder and leaves the running release and data untouched.
- Package releases are started by their own `ovis-server.exe` (`apps/host/managed.ts` and `supervisor.ts`), while
  config, sessions, requirement/notification history and workspace data stay in the existing state directory. The
  supervisor keeps the previous release and rolls back if the new bridge does not answer; installations run
  through the same update API/UI, showing version, notes, download size and progress, with per-machine control of
  when to install. Updates that need a restart are handed over between supervisors without an unannounced kill.
- `OVIS_PACKAGE_UPDATES=0` disables the backend; `OVIS_PACKAGE_UPDATES=1` forces it on any Windows x64 branch for
  local verification. The manifest is fetched over HTTPS (redirects must stay HTTPS); its SHA-256 and size fields
  bind the downloaded archive to the fork's GitHub release, and no signing key is reused from upstream.
- Only `windows-x64` is built today; other platforms keep their existing install/update paths. Native platform
  binaries and OS/mobile updates are not replaced by this mechanism.