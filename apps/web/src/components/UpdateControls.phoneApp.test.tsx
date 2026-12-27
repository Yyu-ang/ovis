import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";

import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { PreviewAppUpdate } from "./UpdateControls.tsx";

/**
 * The Android app's HerdrShell.previewUpdate (HerdrShellPlugin, PreviewUpdater), answered as the native side does: a
 * build with a feed answers its phase, its name and, in the Nightly, Get beta updates as the channel, kept across calls.
 */
function androidApp(build: { name?: string; feed: boolean; nightly: boolean; candidate?: string }) {
  const calls: Record<string, unknown>[] = [];
  let betaUpdates = true;
  const state = () => ({
    version: "1.0.12-nightly.5540",
    phase: build.candidate ? "ready" : build.feed ? "latest" : "off",
    ...(build.candidate ? { candidate: build.candidate, update: "1.0.14-preview.122645" } : {}),
    ...(build.name === undefined ? {} : { name: build.name }),
    ...(build.feed && build.nightly ? { channel: betaUpdates ? "beta" : "stable" } : {}),
  });
  const capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => "android",
    PluginHeaders: [{ name: "HerdrShell", methods: [{ name: "previewUpdate" }] }],
    nativePromise: async (_plugin: string, _method: string, options: Record<string, unknown> = {}) => {
      calls.push(options);
      if (options.action === "channel" && build.nightly) betaUpdates = options.channel === "beta";
      return state();
    },
  };
  return { capacitor, calls };
}

let page: Page;
beforeEach(() => { page = openPage(); });
afterEach(async () => {
  await page.close();
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

const mount = async (capacitor: object) => {
  Object.assign(globalThis, { Capacitor: capacitor });
  await page.render(createElement(SettingsProvider, null, createElement(PreviewAppUpdate)));
  // the app's first answer
  await act(async () => {});
};
const betaSwitch = () => page.container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Get beta updates"]');
const section = () => page.container.querySelector('[data-section="preview-app-update"]');

describe("the Android app's own updates in About", () => {
  it("shows the Nightly by its name with Get beta updates on by default", async () => {
    await mount(androidApp({ name: "Ovis Nightly", feed: true, nightly: true }).capacitor);
    expect(section()?.getAttribute("aria-label")).toBe("Ovis Nightly");
    expect(page.container.textContent).toContain("Running v1.0.12-nightly.5540");
    expect(betaSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  it("turns Get beta updates off and on in the app, and follows the app's answer", async () => {
    const { capacitor, calls } = androidApp({ name: "Ovis Nightly", feed: true, nightly: true });
    await mount(capacitor);
    await act(async () => { betaSwitch()!.click(); });
    expect(calls.at(-1)).toEqual({ action: "channel", channel: "stable" });
    expect(betaSwitch()?.getAttribute("aria-checked")).toBe("false");
    await act(async () => { betaSwitch()!.click(); });
    expect(calls.at(-1)).toEqual({ action: "channel", channel: "beta" });
    expect(betaSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  it("has no switch in the preview build, which an app from before the name is", async () => {
    await mount(androidApp({ name: "Ovis Preview", feed: true, nightly: false }).capacitor);
    expect(section()?.getAttribute("aria-label")).toBe("Ovis Preview");
    expect(betaSwitch()).toBeNull();
    await page.close();
    page = openPage();
    await mount(androidApp({ feed: true, nightly: false }).capacitor);
    expect(section()?.getAttribute("aria-label")).toBe("Ovis Preview");
    expect(betaSwitch()).toBeNull();
  });

  it("installs only the candidate advertised for the displayed update", async () => {
    const candidate = "ovis-preview-digest.apk";
    const { capacitor, calls } = androidApp({ feed: true, nightly: false, candidate });
    await mount(capacitor);
    const button = [...page.container.querySelectorAll("button")].find((node) => node.textContent === "Restart to Update");
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
    expect(calls.at(-1)).toEqual({ action: "install", candidate });
  });

  it("shows verified release metadata and dispatches only the fixed web management action", async () => {
    const { capacitor, calls } = androidApp({ name: "Ovis Beta", feed: true, nightly: false });
    const native = capacitor.nativePromise;
    await mount({ ...capacitor, nativePromise: async (...args: Parameters<typeof native>) => ({
      ...await native(...args), code: 123647, webUpdates: true, notes: "<b>Signed text</b>", latest: "Beta 17 (123648)",
    }) });
    expect(section()?.textContent).toContain("123647");
    expect(section()?.textContent).toContain("Published version Beta 17 (123648)");
    expect(section()?.textContent).toContain("<b>Signed text</b>");
    const manage = [...page.container.querySelectorAll("button")].find(node => node.textContent === "Manage web updates");
    await act(async () => { manage!.click(); });
    expect(calls.at(-1)).toEqual({ action: "web" });
  });

  it("reads progress during a single download and stops polling after verification", async () => {
    const { capacitor, calls } = androidApp({ feed: true, nightly: false });
    const native = capacitor.nativePromise;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let phase = "idle";
    await mount({ ...capacitor, nativePromise: async (...args: Parameters<typeof native>) => {
      const raw = await native(...args);
      if (args[2]?.action === "check") {
        phase = "downloading";
        await pending;
        phase = "ready";
      }
      return { ...raw, phase, percent: 63, update: "17" };
    } });
    await act(async () => { page.container.querySelector("button")!.click(); });
    await act(async () => { await Bun.sleep(520); });
    expect(section()?.textContent).toContain("63%");
    await act(async () => { finish(); });
    expect(section()?.textContent).toContain("Restart to Update");
    const count = calls.length;
    await act(async () => { await Bun.sleep(520); });
    expect(calls.length).toBe(count);
    expect(calls.filter(call => call.action === "check")).toHaveLength(1);
  });

  it("draws nothing in the store app, which has no feed", async () => {
    await mount(androidApp({ name: "Ovis", feed: false, nightly: false }).capacitor);
    expect(section()).toBeNull();
    expect(betaSwitch()).toBeNull();
  });
});
