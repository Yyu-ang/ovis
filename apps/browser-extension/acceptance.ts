import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { ExtensionBridge } from "../host/services/browser/extension-bridge.ts";
import { WebAiPage } from "../host/services/browser/web-ai.ts";
import { AgentBrowser, findChrome } from "../host/services/browser/headless-page.ts";

async function main() {
  const live = Bun.argv[3] === "--public-muse";
  const out = resolve(Bun.argv[2]!);
  const unpacked = join(out, "unpacked");
  const browser = findChrome();
  if (!browser) throw Error("Set OVIS_CHROME_PATH");
  const profile = mkdtempSync(join(out, "isolated-"));
  const bridge = new ExtensionBridge();
  const context = await chromium.launchPersistentContext(profile, {
    headless: false, executablePath: browser, chromiumSandbox: true, timeout: 20_000,
    ignoreDefaultArgs: ["--disable-extensions"], viewport: { width: 970, height: 620 },
    args: ["--headless=new", "--disable-extensions-except=" + unpacked, "--load-extension=" + unpacked,
      "--no-first-run", "--disable-sync", "--disable-background-networking", ...(live ? (process.env.OVIS_BROWSER_PROXY ? ["--proxy-server=" + process.env.OVIS_BROWSER_PROXY] : []) : ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])],
  });
  try {
    context.setDefaultTimeout(6_000);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    console.log("Loaded MV3 worker", new URL(worker.url()).pathname);
    const wait = async (fn: () => unknown) => {
      for (let i = 0; i < 120; i++) { if (fn()) return; await Bun.sleep(50); }
      throw Error("Timed out");
    };
    const fixture = '<html><title>Fixture</title><body><div role="button"><textarea style="position:fixed;left:12px;top:12px" aria-label="Message"></textarea><button aria-label="Send" onclick="document.querySelector(\'output\').innerText=document.querySelector(\'textarea\').value">Send</button></div><output></output><div style="height:1900px"></div></body></html>';
    if (!live) await context.route("https://**/*", route => route.fulfill({ contentType: "text/html", body: fixture }));
    const a = context.pages()[0]!;
    if (!live) await a.goto("https://muse.ai/c/a?private=never-sent");
    const authorize = async (tab: typeof a, code: string) => {
      await tab.bringToFront();
      const opened = context.waitForEvent("page");
      await worker.evaluate(async () => {
        // Load the extension's actual popup in a background tab. The selected site stays active.
        const ext = (globalThis as typeof globalThis & { chrome: { runtime: { getURL(path: string): string }; tabs: { create(tab: { active: boolean; url: string }): Promise<unknown> } } }).chrome;
        await ext.tabs.create({ active: false, url: ext.runtime.getURL("popup.html") });
      });
      const popup = await opened;
      await popup.waitForSelector("form:not([hidden])");
      await popup.evaluate(value => {
        const field = document.querySelector("input")!;
        field.value = value;
        document.querySelector("form")!.requestSubmit();
      }, code);
      await popup.waitForFunction(() => document.querySelector<HTMLButtonElement>("#end")?.hidden === false || !document.querySelector<HTMLButtonElement>("form button")!.disabled);
      const ok = await popup.isVisible("#end");
      if (!ok) console.log("Authorization rejected");
      await popup.close();
      return ok;
    };

    if (live) {
      const memory = (dir: string) => {
        if (process.platform !== "win32") return;
        const result = Bun.spawnSync(["powershell", "-NoProfile", "-Command",
          "$b=Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\"; " +
          "$ids=@($b|Where-Object {$_.CommandLine.Contains($env:OVIS_TEST_PROFILE)}|ForEach-Object {$_.ProcessId}); " +
          "for($i=0;$i -lt 5;$i++){$ids+=@($b|Where-Object {$_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids}|ForEach-Object {$_.ProcessId})}; " +
          "$p=@($b|Where-Object {$_.ProcessId -in $ids});" +
          "Write-Output ('processes='+$p.Count+' working-set-MiB='+[math]::Round(($p|Measure-Object WorkingSetSize -Sum).Sum/1MB))"],
          { env: { ...process.env, OVIS_TEST_PROFILE: dir } });
        return result.stdout.toString().trim();
      };
      const response = await a.goto("https://muse.ai/", { waitUntil: "domcontentloaded", timeout: 30_000 });
      console.log("Live public Muse HTTP", response?.status(), "origin", new URL(a.url()).origin);
      assert.equal(new URL(a.url()).origin, "https://muse.ai");
      await Bun.sleep(2500);
      console.log("Existing tab before grant", memory(profile));
      const start = performance.now();
      assert(await authorize(a, bridge.pair().code));
      const target = bridge.list()[0]!;
      let image = "";
      const page = await bridge.open(target.id, { onExit: () => {}, onFrame: frame => { image = frame.data; } });
      await wait(() => !!image);
      console.log("Existing tab grant to first live frame ms", Math.round(performance.now()-start));
      const chat = new WebAiPage(target.url);
      const current = await chat.run(page, { op: "state" }, () => {});
      console.log("Read-only adapter status", current.status);
      console.log("Existing tab after grant", memory(profile));
      await bridge.focus(target.id);
      bridge.disconnect(target.id);
      assert.equal(a.isClosed(), false);
      const ownProfile = mkdtempSync(join(out, "owned-"));
      const own = new AgentBrowser(ownProfile);
      try {
        const began = performance.now();
        let drawn = false;
        const standalone = await own.openPage({ onExit: () => {}, onFrame: () => { drawn = true; } });
        console.log("Separate cold Edge page opened ms", Math.round(performance.now()-began));
        drawn = false;
        await standalone.navigate("https://muse.ai/");
        await wait(() => drawn);
        console.log("Separate cold Edge page loaded with frame ms", Math.round(performance.now()-began));
        await Bun.sleep(2500);
        const state = await new WebAiPage(target.url).run(standalone, { op: "state" }, () => {});
        console.log("Separate browser status", state.status, memory(ownProfile));
        standalone.close();
      } finally { own.stop(); }
      return;
    }
    const started = performance.now();
    const first = bridge.pair();
    assert(await authorize(a, first.code));
    const target = bridge.list()[0]!;
    let width = 0;
    let exited = 0;
    const page = await bridge.open(target.id, { onExit: () => { exited++; }, onFrame: frame => { width = frame.width; } });
    await wait(() => width > 0);
    console.log("Edge first live frame", width, "ms including popup", Math.round(performance.now() - started));
    assert.equal(page.url(), "https://muse.ai/c/a");
    assert.equal(width, 970);
    const chat = new WebAiPage(target.url);
    const state = await chat.run(page, { op: "state" }, () => {});
    console.log("Initial state", state.status);
    assert.equal(state.status, "ready");
    await page.click(60, 40);
    await page.type("real input");
    await page.press("!");
    assert.equal(await a.locator("textarea").inputValue(), "real input!");
    await page.scroll(0, 250);
    await a.waitForFunction(() => window.scrollY > 0);
    console.log("Live click, text, key and wheel reached the authorized tab");
    await a.locator("textarea").fill("");
    const text = "Tab A test " + String.fromCharCode(34) + "); throw new Error(0); //";
    const sent = await chat.run(page, { op: "send", text, conversation_id: state.conversation!.id }, () => {});
    assert.equal(sent.status, "generating");
    assert.equal(await a.locator("output").textContent(), text);
    await a.evaluate(() => {
      const row = document.createElement("div");
      row.innerHTML = '<div data-message-item data-message-role="user" data-message-id="turn"><div class="hatch-chat-groupable-bubble"><p class="whitespace-pre-wrap"></p></div></div><div data-message-item data-message-role="assistant"><div class="hatch-chat-groupable-bubble"><div data-hatch-markdown-streaming="true">part 1</div></div></div>';
      row.querySelector("p")!.textContent = document.querySelector("output")!.textContent;
      document.body.prepend(row);
    });
    const stream = await chat.run(page, { op: "read" }, () => {});
    assert.equal(stream.status, "generating");
    assert.equal(stream.messages.at(-1)?.text, "part 1");
    await a.evaluate(() => {
      const row = document.querySelector("[data-hatch-markdown-streaming]")!;
      row.setAttribute("data-hatch-markdown-streaming", "false");
      row.textContent = "complete";
    });
    await chat.run(page, { op: "read" }, () => {});
    await Bun.sleep(1100);
    assert.equal((await chat.run(page, { op: "read" }, () => {})).status, "complete");

    const b = await context.newPage();
    await b.goto("https://muse.ai/c/b");
    const second = bridge.pair();
    assert.equal(await authorize(b, first.code), false);
    assert.equal(bridge.list().length, 1);
    assert(await authorize(b, second.code));
    const other = bridge.list()[1]!;
    assert.notEqual(target.id, other.id);
    assert.notEqual(target.tabId, other.tabId);
    let frames = 0;
    const otherPage = await bridge.open(other.id, { onExit: () => {}, onFrame: () => { frames++; } });
    await wait(() => frames > 0);
    assert.equal(otherPage.url(), "https://muse.ai/c/b");
    assert.equal(await b.locator("textarea").inputValue(), "");
    await assert.rejects(page.evaluate("document.title"));
    await assert.rejects(page.navigate("https://chatgpt.com/"));
    assert.throws(() => page.wire);
    await bridge.focus(target.id);
    await a.waitForFunction(() => document.visibilityState === "visible");
    await a.evaluate(() => {
      history.pushState(null, "", "/c/new");
      document.querySelector("textarea")!.value = "";
      document.querySelectorAll("[data-message-item]").forEach(row => row.remove());
    });
    await assert.rejects(chat.run(page, { op: "send", text: "must not arrive", conversation_id: state.conversation!.id }, () => {}));
    assert.equal(await a.locator("textarea").inputValue(), "");
    const changed = await chat.run(page, { op: "read" }, () => {});
    assert.notEqual(changed.conversation?.id, state.conversation?.id);
    assert.equal(changed.messages.length, 0);
    assert.equal(changed.url, "https://muse.ai/c/new");
    assert.equal(changed.task_id, null);
    await a.reload();
    const refreshed = await chat.run(page, { op: "read" }, () => {});
    assert.notEqual(refreshed.conversation?.id, changed.conversation?.id);
    assert.equal(bridge.list()[0]!.id, target.id);
    console.log("Fixed chat operations, streaming fixture, SPA changes, replay refusal and two independent tabs passed");
    await b.goto("https://chatgpt.com/");
    await wait(() => bridge.list().length === 1);
    assert.equal(bridge.list()[0]!.id, target.id);
    bridge.disconnect(target.id);
    await wait(() => exited === 1);
    await a.locator("textarea").fill("browser still usable");
    assert.equal(await a.locator("textarea").inputValue(), "browser still usable");
    await assert.rejects(page.type("stale"));
    assert(await authorize(a, bridge.pair().code));
    assert.notEqual(bridge.list()[0]!.id, target.id);
    await a.close();
    await wait(() => !bridge.list().length);
    console.log("Cross-provider revoke, focus, detach without closing, reconnect with new ID, close passed");

    // Deterministically hold two real browser completions, without adding test hooks to the extension.
    // No secrets are entered. This check is limited to the intercepted fixture profile.
    const pause = async (method: "attach" | "capture") => worker.evaluate(kind => {
      const scope = globalThis as typeof globalThis & {
        chrome: { debugger: Record<"attach" | "sendCommand", (...args: unknown[]) => Promise<unknown>> };
        resume?: () => void;
      };
      const api = scope.chrome.debugger;
      const key = kind === "attach" ? "attach" : "sendCommand";
      const original = api[key];
      api[key] = async (...args: unknown[]) => {
        const result = await original.apply(api, args);
        if (kind === "attach" || args[1] === "Page.captureScreenshot") {
          api[key] = original;
          await new Promise<void>(resolve => { scope.resume = resolve; });
          delete scope.resume;
        }
        return result;
      };
    }, method);
    const paused = async () => {
      for (let i = 0; i < 120; i++) {
        if (await worker.evaluate(() => "resume" in globalThis)) return;
        await Bun.sleep(50);
      }
      throw Error("No browser completion to release");
    };
    const resume = async () => worker.evaluate(() => (globalThis as typeof globalThis & { resume: () => void }).resume());
    await pause("attach");
    const attaching = authorize(b, bridge.pair().code);
    await paused();
    await b.goto("https://muse.ai/");
    assert.equal(await attaching, false);
    await resume();
    await Bun.sleep(200);
    assert.equal(bridge.list().length, 0);
    assert(await authorize(b, bridge.pair().code));
    console.log("Cancelled pending attach and reattached the original tab");
    await pause("capture");
    let protectedFrames = 0;
    await bridge.open(bridge.list()[0]!.id, { onExit: () => {}, onFrame: () => { protectedFrames++; } });
    await paused();
    await b.evaluate(() => {
      const field = document.createElement("input");
      field.type = "password";
      document.body.prepend(field);
    });
    await resume();
    await wait(() => !bridge.list().length);
    assert.equal(protectedFrames, 0);
    assert.equal(b.isClosed(), false);
    console.log("Sensitive field during capture revoked the grant before frame delivery");
  } finally {
    bridge.stop();
    await context.close();
  }
}
await main();
