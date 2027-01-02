import { afterEach, beforeEach, expect, it } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { ChromeImportDialog, type ChromeImportApi, type ChromeImportResult, type ChromeProfiles } from "./ChromeImportDialog.tsx";

let page: Page;
beforeEach(() => {
  page = openPage("http://127.0.0.1:7317/");
  Object.defineProperty(page.window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  page.window.localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" }));
});
afterEach(async () => { await page.close(); });

const profiles = [
  { dir: "Default", name: "Person 1", user_name: "one@example.com" },
  { dir: "Profile 1", name: "Work", user_name: "work@example.com" },
  { dir: "Profile 2", name: "School", user_name: null },
];
const listing = (patch: Partial<ChromeProfiles> = {}): ChromeProfiles => ({ chrome_running: false, chrome_found: true, profiles, ...patch });
const imported = (state: ChromeImportResult["verification"]["state"]): ChromeImportResult => ({
  panel_id: "panel-1", profile: { dir: "Profile 1", name: "Work" }, backup: "C:\\backup\\Profile 1",
  verification: { state, detail: state === "signed-in" ? "" : "cookie expired" },
});

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")];
const button = (text: string) => buttons().find(item => item.textContent?.includes(text));
const click = async (text: string) => { await act(async () => { button(text)!.click(); }); };
const settle = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

async function render(api: ChromeImportApi, initialStep: "source" | "import" = "import", calls: string[] = []) {
  await page.render(<SettingsProvider>
    <ChromeImportDialog initialStep={initialStep} api={api}
      hostSessions={[{ id: "host-1", label: "Muse · abc12" }]}
      onClose={() => calls.push("close")}
      onPickLocalTab={() => calls.push("local")}
      onOpenHostSession={id => calls.push("host:" + id)}
      onNewHostSession={() => calls.push("host:new")}
      onOpenPanel={id => calls.push("panel:" + id)} />
  </SettingsProvider>);
  await settle();
}

it("lists the three detected Chrome profiles with name, account and dir (#153)", async () => {
  await render({ listProfiles: async () => listing(), importProfile: async () => imported("signed-in") });
  for (const profile of profiles) {
    expect(button(profile.name)?.textContent).toContain(profile.dir);
    if (profile.user_name) expect(button(profile.name)?.textContent).toContain(profile.user_name);
    expect(button(profile.name)?.disabled).toBe(false);
  }
});

it("warns and disables importing while Chrome is running (#153)", async () => {
  await render({ listProfiles: async () => listing({ chrome_running: true }), importProfile: async () => imported("signed-in") });
  expect(document.body.textContent).toContain("Chrome is running. Close Chrome first");
  for (const profile of profiles) expect(button(profile.name)?.disabled).toBe(true);
});

it("imports only after the warnings are confirmed, then opens the signed-in panel (#153)", async () => {
  const calls: string[] = [];
  const asked: string[] = [];
  await render({
    listProfiles: async () => listing(),
    importProfile: async dir => { asked.push(dir); return imported("signed-in"); },
  }, "import", calls);
  await click("Work");
  expect(document.body.textContent).toContain("copies every site sign-in in Work");
  expect(document.body.textContent).toContain("Nothing is uploaded");
  expect(document.body.textContent).toContain("drift apart");
  expect(document.body.textContent).toContain("backed up first");
  expect(document.body.textContent).toContain("Deleting the panel later deletes");
  expect(button("Import profile")?.disabled).toBe(true);
  const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => { checkbox.click(); });
  expect(button("Import profile")?.disabled).toBe(false);
  await click("Import profile");
  await settle();
  expect(asked).toEqual(["Profile 1"]);
  expect(document.body.textContent).toContain("Imported and signed in");
  expect(document.body.textContent).toContain("Backup of the original profile:");
  await click("Open session");
  expect(calls).toEqual(["panel:panel-1"]);
  await click("Import another profile");
  await settle();
  expect(button("Person 1")).toBeDefined();
  expect(button("School")).toBeDefined();
});

it("says plainly when the sign-in did not carry over (#153)", async () => {
  const calls: string[] = [];
  await render({ listProfiles: async () => listing(), importProfile: async () => imported("needs-login") }, "import", calls);
  await click("Work");
  const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => { checkbox.click(); });
  await click("Import profile");
  await settle();
  expect(document.body.textContent).toContain("Imported — sign-in needed");
  expect(document.body.textContent).toContain("sign-in did not carry over");
  expect(document.body.textContent).toContain("cookie expired");
  await click("Open session to sign in again");
  expect(calls).toEqual(["panel:panel-1"]);
});

it("offers the three forwarding sources side by side, mirror state stated (#152)", async () => {
  const calls: string[] = [];
  await render({ listProfiles: async () => listing(), importProfile: async () => imported("signed-in") }, "source", calls);
  expect(document.body.textContent).toContain("Unified mirroring is still in progress; for now, each source opens in the current mode.");
  expect(button("Local browser tab")).toBeDefined();
  expect(document.body.textContent).toContain("Host environment");
  expect(button("Muse · abc12")).toBeDefined();
  expect(button("New Web Muse session")).toBeDefined();
  expect(button("Import Chrome profile…")).toBeDefined();
  await click("Muse · abc12");
  expect(calls).toEqual(["host:host-1"]);
});

it("goes from the source step to the local tab picker or the import list (#152/#153)", async () => {
  const calls: string[] = [];
  await render({ listProfiles: async () => listing(), importProfile: async () => imported("signed-in") }, "source", calls);
  await click("Import Chrome profile…");
  await settle();
  expect(button("Person 1")).toBeDefined();
  await click("Back");
  await click("Local browser tab");
  expect(calls).toEqual(["local"]);
});
