/**
 * Importing the person's own Chrome profile into a panel's built-in browser profile (issue #153;
 * packages/protocol/browser-panel.ts states the contract). A panel's browser profile is normally its own and
 * never the person's (headless-page.ts); this is the one deliberate, person-confirmed exception, so a muse.ai
 * panel can start with the sign-in the person already has in Chrome instead of asking them to sign in again in a
 * browser they cannot see.
 *
 * What is copied is files, never contents read here: Chrome's `Local State` (which holds the key its cookies are
 * encrypted with) to the panel profile's root, and the chosen profile folder to its `Default/`, minus caches,
 * session-restore, lock and crash data. Cookie and password contents are not read, logged or answered; the only
 * Chrome file read is `Local State`'s profile names, for the list. Whether the sign-in survives the move is not
 * promised: Chrome encrypts cookies for this PC and user (and newer Chrome binds some to the Chrome install
 * itself), so the import is verified by opening muse.ai in the panel's browser once and saying plainly what was
 * seen. The panel's previous profile is renamed aside first and put back if the copy does not finish.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  BROWSER_PANEL_ID, type ChromeProfileImportResult, type ChromeProfilesList,
} from "../../../../packages/protocol/browser-panel.ts";
import { LOCAL_MACHINE } from "../../../../packages/protocol/machines.ts";
import { isJsonObject } from "../../platform/http.ts";
import { BrowserPanelRefused, type BrowserPanels } from "./browser-panels.ts";
import { AGENT_BROWSERS_DIR, type ControlledPage, type OpenPage } from "./headless-page.ts";

/** The page an import is verified on, and a new panel opens: the sign-in this feature exists to carry across. */
export const CHROME_IMPORT_VERIFY_URL = "https://muse.ai/";

/**
 * The only profile folders an import may name: Chrome's own `Default` and `Profile <n>`. Anything else — a path,
 * `../`, `Guest Profile`, `System Profile` — is refused before it is joined to anything, so a name can never
 * reach outside the User Data folder.
 */
const PROFILE_DIR = /^(?:Default|Profile [1-9]\d*)$/;

/**
 * What a copy leaves behind, by folder or file name at any depth: caches Chrome rebuilds, the session it would
 * restore, its locks, and crash data. Everything else — cookies, Local Storage, IndexedDB, preferences,
 * extensions — is the profile, and comes across.
 */
const LEFT_BEHIND = new Set([
  "Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "ShaderCache",
  "GrShaderCache", "GraphiteDawnCache", "CacheStorage", "Service Worker", "Sessions", "Crashpad",
  "Current Session", "Current Tabs", "Last Session", "Last Tabs", "lockfile",
]);
const leftBehind = (name: string): boolean =>
  LEFT_BEHIND.has(name) || name.startsWith("Singleton") || name.startsWith("BrowserMetrics") || name.endsWith(".pma");

/** This PC's Chrome User Data folder, where its platform keeps it; null where no home folder is known. */
export function defaultChromeUserDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "win32") {
    const local = env["LOCALAPPDATA"];
    return local ? join(local, "Google", "Chrome", "User Data") : join(homedir(), "AppData", "Local", "Google", "Chrome", "User Data");
  }
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "Google", "Chrome");
  return join(homedir(), ".config", "google-chrome");
}

/**
 * Whether Chrome is running on `userDataDir`. The lock Chrome leaves in that folder is the evidence that names
 * this User Data folder rather than any Chrome on the PC — Ovis's own panel browsers run an installed Chrome too,
 * and must not read as the person's Chrome being open. A lock alone is not enough, as a crashed Chrome leaves one
 * behind, so it is believed only with a Chrome process to match: on Windows a `chrome.exe` in the process list
 * (the lock there is `lockfile`, held open while Chrome runs), elsewhere the pid the `SingletonLock` symlink
 * names, where it can be read. Where the process check itself cannot be made, the lock is believed: refusing an
 * import that could have run costs a retry, copying a live profile costs the profile.
 */
export function chromeRunningOn(userDataDir: string): boolean {
  const lock = ["SingletonLock", "lockfile"].map((name) => join(userDataDir, name)).find((path) => existsSync(path));
  if (lock === undefined) return false;
  if (process.platform === "win32") {
    try {
      const listed = execFileSync("tasklist", ["/FI", "IMAGENAME eq chrome.exe", "/NH"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
      return /chrome\.exe/i.test(listed);
    } catch { return true; }
  }
  try {
    const pid = Number(readlinkSync(lock).split("-").at(-1));
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: the pid the lock names is gone, so the lock is a crashed Chrome's leavings
    return (error as NodeJS.ErrnoException).code !== "ESRCH" && (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export interface ChromeProfileImportOptions {
  /** Ovis's state folder: panel profiles live in its `agent-browsers/<panel id>` (headless-page.ts) */
  readonly stateDir: string;
  readonly panels: Pick<BrowserPanels, "get" | "open">;
  /** opens a page in a panel's browser, for the verification (PanelBrowsers.openPage) */
  readonly openPage: OpenPage;
  /** closes a panel's browser keeping its profile (PanelBrowsers.shutdownInstance) */
  readonly shutdownInstance: (instance: string) => Promise<void>;
  /** holds a panel's profile folder against a new browser during the copy (PanelBrowsers.holdInstance) */
  readonly holdInstance?: ((instance: string) => boolean) | undefined;
  readonly releaseInstance?: ((instance: string) => void) | undefined;
  /** Chrome's User Data folder; left out, this PC's own is looked for. Null: there is none to find. */
  readonly userDataDir?: string | null | undefined;
  /** whether Chrome is running on that folder; left out, chromeRunningOn decides */
  readonly chromeRunning?: (() => boolean) | undefined;
  /** the profile copy itself, for a test that makes it fail part-way; left out, fs.cpSync with the filter above */
  readonly copyProfile?: ((from: string, to: string) => void) | undefined;
  readonly now?: (() => number) | undefined;
  /** how long verification waits for the page to settle, and between looks; left out, a person's page load */
  readonly verifyWaitMs?: number | undefined;
}

interface KeptProfile { dir: string; name: string; user_name: string | null }

export class ChromeProfileImport {
  private readonly userDataDir: string | null;
  private readonly now: () => number;
  /** panels an import is running for: one hand-over of a profile folder at a time */
  private readonly importing = new Set<string>();

  constructor(private readonly options: ChromeProfileImportOptions) {
    this.userDataDir = options.userDataDir === undefined ? defaultChromeUserDataDir() : options.userDataDir;
    this.now = options.now ?? Date.now;
  }

  private get chromeFound(): boolean {
    return this.userDataDir !== null && existsSync(this.userDataDir) && statSync(this.userDataDir).isDirectory();
  }

  private running(): boolean {
    if (!this.chromeFound) return false;
    return this.options.chromeRunning ? this.options.chromeRunning() : chromeRunningOn(this.userDataDir!);
  }

  /** The profiles actually on disk, named as Chrome names them in `Local State` where it kept a name. */
  private profiles(): KeptProfile[] {
    if (!this.chromeFound) return [];
    const kept = this.infoCache();
    let entries: string[];
    try { entries = readdirSync(this.userDataDir!); } catch { return []; }
    return entries
      .filter((dir) => PROFILE_DIR.test(dir))
      .filter((dir) => { try { return statSync(join(this.userDataDir!, dir)).isDirectory(); } catch { return false; } })
      .sort((a, b) => (a === "Default" ? -1 : b === "Default" ? 1 : Number(a.slice(8)) - Number(b.slice(8))))
      .map((dir) => ({ dir, name: kept.get(dir)?.name ?? dir, user_name: kept.get(dir)?.user_name ?? null }));
  }

  /** `Local State`'s profile.info_cache, names and accounts only; unreadable or absent, no names are kept. */
  private infoCache(): Map<string, { name: string; user_name: string | null }> {
    const names = new Map<string, { name: string; user_name: string | null }>();
    if (!this.chromeFound) return names;
    try {
      const state: unknown = JSON.parse(readFileSync(join(this.userDataDir!, "Local State"), "utf8"));
      const cache = isJsonObject(state) && isJsonObject(state["profile"]) ? state["profile"]["info_cache"] : null;
      if (!isJsonObject(cache)) return names;
      for (const [dir, info] of Object.entries(cache)) {
        if (!PROFILE_DIR.test(dir) || !isJsonObject(info)) continue;
        const name = typeof info["name"] === "string" && info["name"] !== "" ? info["name"] : dir;
        const user = typeof info["user_name"] === "string" && info["user_name"] !== "" ? info["user_name"] : null;
        names.set(dir, { name, user_name: user });
      }
    } catch { /* a Local State Chrome has not written yet, or one that cannot be read: folders still list */ }
    return names;
  }

  list(): ChromeProfilesList {
    return { chrome_running: this.running(), chrome_found: this.chromeFound, profiles: this.profiles() };
  }

  /**
   * Copies `profileDir` into `panelId`'s profile — a new standalone muse.ai panel where none is named — and
   * verifies the sign-in on muse.ai. Every refusal before the copy leaves both profiles as they were; a copy
   * that does not finish puts the panel's previous profile back. Verification failing undoes nothing: the copy
   * is in place either way, and its answer says what was seen.
   */
  async importProfile(given: { profile_dir: unknown; panel_id?: unknown; confirm: unknown }): Promise<ChromeProfileImportResult> {
    if (given.confirm !== true) throw new BrowserPanelRefused("chrome_import_not_confirmed");
    if (typeof given.profile_dir !== "string" || !PROFILE_DIR.test(given.profile_dir)) {
      throw new BrowserPanelRefused("chrome_profile_invalid",
        `Step: check the Chrome profile to import. Cause: ${JSON.stringify(given.profile_dir)} is not a Default or Profile <n> folder name. Next: pick a profile from the list and import that.`);
    }
    const profileDir = given.profile_dir;
    if (!this.chromeFound) throw new BrowserPanelRefused("chrome_not_found");
    const profile = this.profiles().find((kept) => kept.dir === profileDir);
    if (profile === undefined) {
      throw new BrowserPanelRefused("chrome_profile_not_found",
        `Step: find the Chrome profile to import. Cause: ${profileDir} is not a profile folder in ${this.userDataDir}. Next: read the profile list again and pick one it shows.`);
    }
    if (!existsSync(join(this.userDataDir!, "Local State"))) {
      throw new BrowserPanelRefused("chrome_import_failed",
        "Step: check Chrome's Local State before copying. Cause: it is missing, and it holds the key the profile's cookies are encrypted with, so the copy could not be signed in. Next: open Chrome once so it writes Local State, close it, and try again.");
    }
    if (this.running()) throw new BrowserPanelRefused("chrome_running");

    const panelId = await this.panelFor(given.panel_id);
    if (this.importing.has(panelId) || (this.options.holdInstance !== undefined && !this.options.holdInstance(panelId))) {
      throw new BrowserPanelRefused("chrome_import_busy");
    }
    this.importing.add(panelId);
    let backup: string | null = null;
    try {
      backup = await this.replaceProfile(panelId, profileDir);
    } finally {
      this.importing.delete(panelId);
      this.options.releaseInstance?.(panelId);
    }
    const verification = await this.verify(panelId);
    return { panel_id: panelId, profile: { dir: profile.dir, name: profile.name }, backup, verification };
  }

  /** The panel named, checked to have a built-in profile of its own here, or a new standalone muse.ai panel. */
  private async panelFor(given: unknown): Promise<string> {
    if (given === undefined || given === null) {
      const panel = await this.options.panels.open({
        machineId: LOCAL_MACHINE, paneId: "", url: CHROME_IMPORT_VERIFY_URL, placement: "standalone",
      });
      return panel.id;
    }
    if (typeof given !== "string" || !BROWSER_PANEL_ID.test(given)) {
      throw new BrowserPanelRefused("chrome_import_unavailable",
        "Step: find the panel to import into. Cause: panel_id does not name a panel. Next: name an open site panel of this PC, or leave panel_id out for a new muse.ai panel.");
    }
    const panel = this.options.panels.get(given); // a closed panel is refused as browser_panel_closed
    if (panel.machine_id !== LOCAL_MACHINE || panel.runs_in !== "pc" || panel.profile !== "agent" || panel.connection !== undefined) {
      throw new BrowserPanelRefused("chrome_import_unavailable",
        `Step: find the panel to import into. Cause: panel ${given} is drawn ${panel.runs_in === "pc" ? "by a paired browser" : "by the window itself"}, so it has no built-in browser profile on this PC. Next: import into a site panel of this PC, or leave panel_id out for a new muse.ai panel.`);
    }
    return panel.id;
  }

  /**
   * The copy itself, with the panel's browser stopped and held: its previous profile is renamed aside (the same
   * disk, so the rename is one step), the Chrome profile copied in, and the previous one put back — the partial
   * copy removed first — where any of that does not finish. Answers where the previous profile was kept.
   */
  private async replaceProfile(panelId: string, profileDir: string): Promise<string | null> {
    const browsersDir = join(this.options.stateDir, AGENT_BROWSERS_DIR);
    const target = join(browsersDir, panelId);
    await this.options.shutdownInstance(panelId);
    mkdirSync(browsersDir, { recursive: true, mode: 0o700 });
    let backup: string | null = null;
    if (existsSync(target)) {
      backup = join(browsersDir, `.backup-${panelId}-${this.now()}`);
      for (let n = 2; existsSync(backup); n += 1) backup = join(browsersDir, `.backup-${panelId}-${this.now()}-${n}`);
      try { renameSync(target, backup); } catch (error) {
        throw new BrowserPanelRefused("chrome_import_failed", `Step: keep the panel's previous profile as a backup before copying. Cause: ` + (error instanceof Error ? error.message : String(error)) + `. Next: nothing was copied or replaced; close the panel's browser, check the disk, and try again.`);
      }
    }
    try {
      mkdirSync(join(target, "Default"), { recursive: true, mode: 0o700 });
      cpSync(join(this.userDataDir!, "Local State"), join(target, "Local State"));
      const from = join(this.userDataDir!, profileDir);
      if (this.options.copyProfile) this.options.copyProfile(from, join(target, "Default"));
      // dereference: a link in the profile is copied as what it points at, never as a link back into the person's Chrome
      else cpSync(from, join(target, "Default"), { recursive: true, dereference: true, filter: (src) => !leftBehind(basename(src)) });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      try {
        rmSync(target, { recursive: true, force: true });
        if (backup !== null) renameSync(backup, target);
      } catch {
        throw new BrowserPanelRefused("chrome_import_failed",
          `Step: copy the Chrome profile into panel ${panelId}, then put its previous profile back. Cause: the copy failed (${cause}) and the previous profile could not be moved back. Next: it is kept at ${backup ?? "no backup, as the panel had no profile"}; move it back to ${target} by hand, close Chrome, and try again.`);
      }
      throw new BrowserPanelRefused("chrome_import_failed",
        `Step: copy the Chrome profile into panel ${panelId}. Cause: ${cause}. Next: the panel's previous profile was put back unchanged; close Chrome, check the disk has room, and import into panel ${panelId} again.`);
    }
    return backup;
  }

  /**
   * muse.ai opened once in the panel's browser: signed in where the page settles away from a sign-in address
   * with a signed-in page's own furniture and no sign-in entry, needing a sign-in where it lands on one or offers
   * one, and unknown where neither can be told — a page that would not load, or one that shows neither. The page
   * is closed either way; nothing here undoes the copy.
   */
  private async verify(panelId: string): Promise<ChromeProfileImportResult["verification"]> {
    let page: ControlledPage | null = null;
    try {
      page = await this.options.openPage({ onRrweb: () => undefined, onExit: () => undefined }, { instance: panelId });
      await page.navigate(CHROME_IMPORT_VERIFY_URL);
      const waitMs = this.options.verifyWaitMs ?? 8_000;
      const deadline = Date.now() + waitMs;
      for (;;) {
        const seen = await page.evaluate(SEEN_SCRIPT).catch(() => null);
        const verdict = verdictOf(seen);
        if (verdict !== null) return verdict;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(10, waitMs / 16))));
      }
      return { state: "unknown", detail: `Step: verify the sign-in on ${CHROME_IMPORT_VERIFY_URL}. Cause: the page settled neither on a sign-in page nor on a signed-in one that could be told apart. Next: open the panel and look; if it asks you to sign in, the imported cookies may be encrypted for the Chrome install or version they came from, and signing in once in the panel is the way through.` };
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      return { state: "unknown", detail: `Step: verify the sign-in on ${CHROME_IMPORT_VERIFY_URL}. Cause: the verification page could not be read (${cause}). Next: open the panel and look; the imported profile is in place either way.` };
    } finally {
      page?.close();
    }
  }
}

/** What the verification page shows of itself, read in the page: its address, a sign-in entry, signed-in furniture. */
const SEEN_SCRIPT = `(() => {
  const text = (el) => (el.textContent || "").trim().toLowerCase();
  const signIn = [...document.querySelectorAll('a[href*="/login"], a[href*="/auth"], button, a')]
    .some((el) => /^(sign in|log in|login)$/.test(text(el)) || /\\/(login|auth)(\\/|$|\\?)/.test(el.getAttribute("href") || ""));
  const session = document.querySelector(
    '[data-testid*="avatar" i], [data-testid*="user-menu" i], [data-testid*="profile" i], ' +
    'button[aria-label*="account" i], button[aria-label*="profile" i], a[href*="/settings"], img[alt*="avatar" i]') !== null;
  return { href: location.href, signIn, session };
})()`;

function verdictOf(seen: unknown): ChromeProfileImportResult["verification"] | null {
  if (!isJsonObject(seen) || typeof seen["href"] !== "string") return null;
  let path = "";
  try { path = new URL(seen["href"]).pathname; } catch { return null; }
  if (/\/(login|auth)(\/|$)/.test(path) || seen["signIn"] === true) {
    if (seen["session"] === true && !/\/(login|auth)(\/|$)/.test(path)) return null; // both shown: not told apart yet
    return { state: "needs-login", detail: `Step: verify the sign-in on ${CHROME_IMPORT_VERIFY_URL}. Cause: the page asked for a sign-in, so the imported cookies did not sign the panel in — Chrome encrypts some cookies for the install or version they came from, and those do not survive a copy. Next: sign in once in the panel; the imported profile keeps that sign-in from then on.` };
  }
  if (seen["session"] === true) {
    return { state: "signed-in", detail: `${CHROME_IMPORT_VERIFY_URL} opened signed in in the panel's browser; the imported Chrome profile carried the sign-in across.` };
  }
  return null;
}

