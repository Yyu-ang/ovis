import { expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserPanel } from "../../../../packages/protocol/browser-panel.ts";
import { withTempDir } from "../../../../packages/protocol/fs-test-helpers.ts";
import { BrowserPanelRefused, type BrowserPanels } from "./browser-panels.ts";
import { ChromeProfileImport, type ChromeProfileImportOptions } from "./chrome-profile-import.ts";
import type { ControlledPage, OpenPage } from "./headless-page.ts";

/** A Chrome User Data folder with three profiles on disk, a guest one, and names kept for two of the three. */
function chromeUserData(dir: string): string {
  const userData = join(dir, "User Data");
  for (const profile of ["Default", "Profile 1", "Profile 2", "Guest Profile"]) {
    mkdirSync(join(userData, profile, "Network"), { recursive: true });
    mkdirSync(join(userData, profile, "Local Storage", "leveldb"), { recursive: true });
    writeFileSync(join(userData, profile, "Preferences"), `preferences of ${profile}`);
    writeFileSync(join(userData, profile, "Network", "Cookies"), `cookies of ${profile}`);
    writeFileSync(join(userData, profile, "Local Storage", "leveldb", "000003.log"), "storage");
    for (const cache of ["Cache", "Code Cache", "GPUCache", join("Service Worker", "CacheStorage"), "Sessions", "Crashpad"]) {
      mkdirSync(join(userData, profile, cache), { recursive: true });
      writeFileSync(join(userData, profile, cache, "data"), "rebuildable");
    }
    writeFileSync(join(userData, profile, "SingletonLock"), "lock");
    writeFileSync(join(userData, profile, "lockfile"), "");
  }
  writeFileSync(join(userData, "Local State"), JSON.stringify({
    os_crypt: { encrypted_key: "not read here" },
    profile: { info_cache: {
      Default: { name: "Person 1", user_name: "person@example.com" },
      "Profile 1": { name: "Work", user_name: "" },
      "Profile 9": { name: "Gone", user_name: "gone@example.com" },
    } },
  }));
  return userData;
}

const panel = (id: string, over: Partial<BrowserPanel> = {}): BrowserPanel => ({
  id, machine_id: "local", url: "https://muse.ai/", runs_in: "pc", profile: "agent",
  owners: [{ tab_id: id, pane_id: id, placement: "standalone" }], opened_at: 1, ...over,
});

interface Harness {
  readonly service: ChromeProfileImport;
  readonly opened: unknown[];
  readonly shutDown: string[];
  readonly navigated: string[];
  readonly closed: () => number;
}

function harness(dir: string, over: Partial<ChromeProfileImportOptions> = {}, seen: unknown = { href: "https://muse.ai/", signIn: false, session: true }): Harness {
  const opened: unknown[] = [];
  const shutDown: string[] = [];
  const navigated: string[] = [];
  let closed = 0;
  const panels = {
    get: (id: string) => {
      if (id === "bp_existing1") return panel(id);
      if (id === "bp_viewer001") return panel(id, { runs_in: "viewer", profile: "viewer", url: "http://localhost:5173/" });
      throw new BrowserPanelRefused("browser_panel_closed");
    },
    open: async (given: unknown) => { opened.push(given); return panel("bp_created01"); },
  } as unknown as Pick<BrowserPanels, "get" | "open">;
  const openPage: OpenPage = async () => ({
    navigate: async (url: string) => { navigated.push(url); },
    evaluate: async () => seen,
    close: () => { closed += 1; },
  } as unknown as ControlledPage);
  const service = new ChromeProfileImport({
    stateDir: join(dir, "state"), panels, openPage,
    shutdownInstance: async (instance) => { shutDown.push(instance); },
    userDataDir: chromeUserData(dir), chromeRunning: () => false, verifyWaitMs: 60,
    ...over,
  });
  return { service, opened, shutDown, navigated, closed: () => closed };
}

const refused = async (run: Promise<unknown>): Promise<BrowserPanelRefused> => {
  try { await run; } catch (error) { return error as BrowserPanelRefused; }
  throw new Error("expected a refusal");
};

it("lists the Chrome profiles actually on disk, named as Chrome names them", () => withTempDir("ovis-chrome-import-", (dir) => {
  const { service } = harness(dir);
  expect(service.list()).toEqual({
    chrome_running: false, chrome_found: true,
    profiles: [
      { dir: "Default", name: "Person 1", user_name: "person@example.com" },
      { dir: "Profile 1", name: "Work", user_name: null },
      { dir: "Profile 2", name: "Profile 2", user_name: null },
    ],
  });
}));

it("says Chrome was not found where there is no User Data folder, and refuses the import", () => withTempDir("ovis-chrome-import-", async (dir) => {
  const { service } = harness(dir, { userDataDir: join(dir, "no chrome here") });
  expect(service.list()).toEqual({ chrome_running: false, chrome_found: false, profiles: [] });
  const error = await refused(service.importProfile({ profile_dir: "Default", confirm: true }));
  expect(error.code).toBe("chrome_not_found");
  expect(error.message).toContain("Next:");
}));

it("copies a profile into a panel's, keeping the old one as a backup and leaving caches and locks behind", () =>
  withTempDir("ovis-chrome-import-", async (dir) => {
    const { service, shutDown, navigated, closed } = harness(dir);
    const target = join(dir, "state", "agent-browsers", "bp_existing1");
    mkdirSync(join(target, "Default"), { recursive: true });
    writeFileSync(join(target, "Default", "old-sign-in"), "before");
    writeFileSync(join(target, "Local State"), "old local state");

    const result = await service.importProfile({ profile_dir: "Profile 1", panel_id: "bp_existing1", confirm: true });

    expect(result.panel_id).toBe("bp_existing1");
    expect(result.profile).toEqual({ dir: "Profile 1", name: "Work" });
    expect(result.verification.state).toBe("signed-in");
    expect(shutDown).toEqual(["bp_existing1"]);
    expect(navigated).toEqual(["https://muse.ai/"]);
    expect(closed()).toBe(1);
    // the previous profile is the backup, whole
    expect(result.backup).not.toBeNull();
    expect(result.backup!).toContain(".backup-bp_existing1-");
    expect(readFileSync(join(result.backup!, "Default", "old-sign-in"), "utf8")).toBe("before");
    expect(readFileSync(join(result.backup!, "Local State"), "utf8")).toBe("old local state");
    // Local State at the root, the chosen profile as Default, sign-in files across, caches and locks not
    expect(readFileSync(join(target, "Local State"), "utf8")).toContain("info_cache");
    expect(readFileSync(join(target, "Default", "Network", "Cookies"), "utf8")).toBe("cookies of Profile 1");
    expect(readFileSync(join(target, "Default", "Preferences"), "utf8")).toBe("preferences of Profile 1");
    expect(existsSync(join(target, "Default", "Local Storage", "leveldb", "000003.log"))).toBe(true);
    for (const left of ["Cache", "Code Cache", "GPUCache", "Service Worker", "Sessions", "Crashpad", "SingletonLock", "lockfile"]) {
      expect(existsSync(join(target, "Default", left))).toBe(false);
    }
  }));

it("opens a new standalone muse.ai panel where none is named, and reports a sign-in that did not come across", () =>
  withTempDir("ovis-chrome-import-", async (dir) => {
    const { service, opened } = harness(dir, {}, { href: "https://muse.ai/login", signIn: true, session: false });
    const result = await service.importProfile({ profile_dir: "Default", confirm: true });
    expect(opened).toEqual([{ machineId: "local", paneId: "", url: "https://muse.ai/", placement: "standalone" }]);
    expect(result.panel_id).toBe("bp_created01");
    expect(result.backup).toBeNull();
    expect(result.verification.state).toBe("needs-login");
    expect(result.verification.detail).toContain("encrypts");
    // the copy stays in place for the sign-in the person then makes in the panel
    expect(readFileSync(join(dir, "state", "agent-browsers", "bp_created01", "Default", "Network", "Cookies"), "utf8")).toBe("cookies of Default");
  }));

it("reports unknown, without undoing the copy, where the verification page shows neither state", () =>
  withTempDir("ovis-chrome-import-", async (dir) => {
    const { service, closed } = harness(dir, {}, { href: "https://muse.ai/", signIn: false, session: false });
    const result = await service.importProfile({ profile_dir: "Default", panel_id: "bp_existing1", confirm: true });
    expect(result.verification.state).toBe("unknown");
    expect(closed()).toBe(1);
    expect(existsSync(join(dir, "state", "agent-browsers", "bp_existing1", "Default", "Network", "Cookies"))).toBe(true);
  }));

it("puts the panel's previous profile back unchanged where the copy fails part-way", () =>
  withTempDir("ovis-chrome-import-", async (dir) => {
    const { service } = harness(dir, {
      copyProfile: (_from, to) => { writeFileSync(join(to, "half-copied"), "partial"); throw new Error("disk full"); },
    });
    const target = join(dir, "state", "agent-browsers", "bp_existing1");
    mkdirSync(join(target, "Default"), { recursive: true });
    writeFileSync(join(target, "Default", "old-sign-in"), "before");

    const error = await refused(service.importProfile({ profile_dir: "Default", panel_id: "bp_existing1", confirm: true }));

    expect(error.code).toBe("chrome_import_failed");
    expect(error.message).toContain("Step:");
    expect(error.message).toContain("disk full");
    expect(error.message).toContain("Next:");
    expect(readFileSync(join(target, "Default", "old-sign-in"), "utf8")).toBe("before");
    expect(existsSync(join(target, "Default", "half-copied"))).toBe(false);
    expect(existsSync(join(target, "Local State"))).toBe(false);
  }));

it("refuses while Chrome is running, without closing it or touching either profile", () =>
  withTempDir("ovis-chrome-import-", async (dir) => {
    const { service, opened, shutDown } = harness(dir, { chromeRunning: () => true });
    expect(service.list().chrome_running).toBe(true);
    const error = await refused(service.importProfile({ profile_dir: "Default", confirm: true }));
    expect(error.code).toBe("chrome_running");
    expect(error.message).toContain("close Chrome yourself");
    expect(opened).toEqual([]);
    expect(shutDown).toEqual([]);
    expect(existsSync(join(dir, "state", "agent-browsers"))).toBe(false);
  }));

it("refuses an import that was not confirmed", () => withTempDir("ovis-chrome-import-", async (dir) => {
  const { service, opened } = harness(dir);
  for (const confirm of [undefined, false, "true", 1]) {
    const error = await refused(service.importProfile({ profile_dir: "Default", confirm }));
    expect(error.code).toBe("chrome_import_not_confirmed");
  }
  expect(opened).toEqual([]);
}));

it("refuses a profile name that could reach outside the User Data folder", () => withTempDir("ovis-chrome-import-", async (dir) => {
  const { service, opened } = harness(dir);
  for (const profile_dir of ["../Default", "Default/../Profile 1", "..\\Default", "C:\\Users\\person\\Default", "/etc", "Guest Profile", "System Profile", "Profile 0", "Profile", ""]) {
    const error = await refused(service.importProfile({ profile_dir, confirm: true }));
    expect(error.code).toBe("chrome_profile_invalid");
  }
  const missing = await refused(service.importProfile({ profile_dir: "Profile 9", confirm: true }));
  expect(missing.code).toBe("chrome_profile_not_found");
  expect(opened).toEqual([]);
}));

it("refuses a panel with no built-in profile of its own on this PC", () => withTempDir("ovis-chrome-import-", async (dir) => {
  const { service, shutDown } = harness(dir);
  const viewer = await refused(service.importProfile({ profile_dir: "Default", panel_id: "bp_viewer001", confirm: true }));
  expect(viewer.code).toBe("chrome_import_unavailable");
  const closedPanel = await refused(service.importProfile({ profile_dir: "Default", panel_id: "bp_gone00001", confirm: true }));
  expect(closedPanel.code).toBe("browser_panel_closed");
  expect(shutDown).toEqual([]);
}));
