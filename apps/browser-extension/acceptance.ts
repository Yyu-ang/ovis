import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { ExtensionBridge, extensionPairingAddresses } from "../host/services/browser/extension-bridge.ts";
import { networkInterfaces } from "node:os";
import { formatExtensionPairingCode, parseExtensionPairingCode } from "../../packages/protocol/extension-pairing.ts";
import { WebAiPage } from "../host/services/browser/web-ai.ts";
import { AgentBrowser, findChrome } from "../host/services/browser/headless-page.ts";

async function main() {
  const live = Bun.argv[3] === "--public-muse";
  const out = resolve(Bun.argv[2]!);
  const unpacked = join(out, "unpacked");
  const browser = findChrome();
  if (!browser) throw Error("Set OVIS_CHROME_PATH");
  const profile = mkdtempSync(join(out, "isolated-"));
  rmSync(join(out, "extension-trust.json"), { force: true });
  let bridge = new ExtensionBridge({ stateDir: out });
  const context = await chromium.launchPersistentContext(profile, {
    headless: false, executablePath: browser, chromiumSandbox: true, timeout: 20_000,
    ignoreDefaultArgs: ["--disable-extensions"], viewport: { width: 970, height: 620 },
    args: ["--headless=new", "--disable-extensions-except=" + unpacked, "--load-extension=" + unpacked,
      "--no-first-run", "--disable-sync", "--disable-background-networking", ...(live ? (process.env.OVIS_BROWSER_PROXY ? ["--proxy-server=" + process.env.OVIS_BROWSER_PROXY] : []) : ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1" + extensionPairingAddresses(networkInterfaces()).map(host => ", EXCLUDE " + host).join("")])],
  });
  try {
    context.setDefaultTimeout(6_000);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    console.log("Loaded MV3 worker", new URL(worker.url()).pathname);
    worker.on("console", message => console.log("worker:", message.text()));
    const wait = async (fn: () => unknown) => {
      for (let i = 0; i < 400; i++) { if (fn()) return; await Bun.sleep(50); }
      throw Error("Timed out");
    };
    const fixture = '<html><title>Fixture</title><body><div role="button"><textarea style="position:fixed;left:12px;top:12px" aria-label="Message"></textarea><button aria-label="Send" onclick="document.querySelector(\'output\').innerText=document.querySelector(\'textarea\').value">Send</button></div><output></output><div id="waapi" style="width:20px;height:20px"></div><script>document.getElementById("waapi").animate([{transform:"translateX(0px)"},{transform:"translateX(120px)"}],{duration:800,iterations:Infinity,direction:"alternate"})</script><div style="height:1900px"></div></body></html>';
    // The ChatGPT shape the fixed operations read: author-role turns, a ProseMirror editor in a
    // form, and its send button. Both fixtures are intercepted locally; no account is involved.
    const chatgptFixture = '<html><title>Fixture</title><body><main>'
      + '<div data-message-author-role="user" data-message-id="u1"><div class="whitespace-pre-wrap">hello</div></div>'
      + '<div data-message-author-role="assistant"><div class="markdown">hi there</div></div></main>'
      + '<form><div class="ProseMirror" role="textbox" contenteditable="true" id="prompt-textarea" style="position:fixed;left:12px;top:120px;width:300px;height:60px"></div>'
      + '<button type="button" data-testid="send-button" aria-label="Send" onclick="document.querySelector(\'output\').innerText=document.querySelector(\'.ProseMirror\').innerText">Send</button></form>'
      + '<output></output><div style="height:1900px"></div></body></html>';
    if (!live) await context.route("https://**/*", route => route.fulfill({
      contentType: "text/html",
      body: new URL(route.request().url()).hostname === "chatgpt.com" ? chatgptFixture : fixture,
    }));
    // rrweb mirror node ids from a FullSnapshot, as the replay names elements by them.
    interface Serialized { id: number; tagName?: string; attributes?: Record<string, string>; childNodes?: Serialized[] }
    const nodeIdOf = (snapshot: unknown, tag: string, label: string): number => {
      const walk = (node: Serialized): number => {
        if (node.tagName === tag && (node.attributes?.["aria-label"] === label || node.attributes?.id === label)) return node.id;
        for (const child of node.childNodes ?? []) { const found = walk(child); if (found) return found; }
        return 0;
      };
      const rootNode = (snapshot as { data: { node: Serialized } }).data.node;
      const id = walk(rootNode);
      assert(id > 0, `no ${tag} ${label} in rrweb snapshot`);
      return id;
    };
    const a = context.pages()[0]!;
    if (!live) await a.goto("https://muse.ai/c/a?private=never-sent");
    // Pair this browser once through the real popup, then pick tabs in Ovis (the bridge)
    // with no further code (issue #135).
    const pairBrowser = async (code: string) => {
      const opened = context.waitForEvent("page");
      await worker.evaluate(async () => {
        const ext = (globalThis as typeof globalThis & { chrome: { runtime: { getURL(path: string): string }; tabs: { create(tab: { active: boolean; url: string }): Promise<unknown> } } }).chrome;
        await ext.tabs.create({ active: false, url: ext.runtime.getURL("popup.html") });
      });
      const popup = await opened;
      await popup.waitForSelector("form");
      await popup.evaluate(value => {
        const field = document.querySelector("input")!;
        field.value = value;
        document.querySelector("form")!.requestSubmit();
      }, code);
      await popup.waitForFunction(() => {
        const text = document.querySelector("#status")?.textContent ?? "";
        return text.includes("Paired") || text.includes("已配对")
          || text.includes("Could not") || text.includes("无法");
      });
      const ok = await popup.evaluate(() => {
        const text = document.querySelector("#status")?.textContent ?? "";
        return (text.includes("Paired") || text.includes("已配对"))
          && !text.includes("Could not") && !text.includes("无法");
      });
      await popup.close();
      return ok;
    };
    const pickTab = async (tab: typeof a) => {
      const wanted = new URL(tab.url());
      const address = wanted.origin + wanted.pathname;
      for (let i = 0; i < 60; i++) {
        const entry = bridge.tabs().find(candidate => candidate.address === address);
        if (entry) {
          if (!entry.shared) await bridge.share(entry.id);
          return true;
        }
        await Bun.sleep(100);
      }
      return false;
    };
    const authorize = async (tab: typeof a, code?: string) => {
      await tab.bringToFront();
      if (code !== undefined && !(await pairBrowser(code))) return false;
      return pickTab(tab);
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
      let snapshot = false;
      const page = await bridge.open(target.id, { onExit: () => {}, onFrame: () => {}, onRrweb: event => { if ((event as { type: number }).type === 2) snapshot = true; } });
      await wait(() => snapshot);
      console.log("Existing tab grant to first rrweb full snapshot ms", Math.round(performance.now()-start));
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
    const recorded: number[] = [];
    const waapiTransforms = new Set<string>();
    let snapshot: unknown = null;
    const page = await bridge.open(target.id, { onExit: () => { exited++; }, onFrame: () => {}, onRrweb: event => {
      const e = event as { type: number; data: { width?: number; tag?: string; payload?: { transform?: string | null } } };
      recorded.push(e.type);
      if (e.type === 4) width = e.data.width ?? 0;
      if (e.type === 2) snapshot = event;
      if (e.type === 5 && e.data.tag === "ovis-waapi" && e.data.payload?.transform) waapiTransforms.add(e.data.payload.transform);
    } });
    await wait(() => recorded.includes(2));
    // The fixture's Web Animation leaves no DOM mutation; the content script samples it into
    // rrweb custom events so the replay moves too (issue #130).
    await wait(() => waapiTransforms.size >= 3);
    console.log("WAAPI motion sampled into the recording, distinct transforms", waapiTransforms.size);
    console.log("Edge first rrweb full snapshot, meta width", width, "ms including popup", Math.round(performance.now() - started));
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
    // Co-browsing by rrweb node id: the tab is 970 wide, the control viewport 1280, and the
    // coordinates sent here are deliberately wrong (0,0). Only the node id can land these.
    await a.evaluate(() => { window.scrollTo(0, 0); document.querySelector("textarea")!.value = ""; });
    const editorNode = nodeIdOf(snapshot, "textarea", "Message");
    const sendNode = nodeIdOf(snapshot, "button", "Send");
    await page.personInput!({ kind: "click", x: 0, y: 0, nodeId: editorNode, nodeTag: "TEXTAREA", fx: 0.5, fy: 0.5 });
    await page.personInput!({ kind: "text", text: "by node", nodeId: editorNode, nodeTag: "TEXTAREA" });
    await page.personInput!({ kind: "press", key: "!", nodeId: editorNode, nodeTag: "TEXTAREA" });
    assert.equal(await a.locator("textarea").inputValue(), "by node!");
    await page.personInput!({ kind: "scroll", dx: 0, dy: 300, nodeId: editorNode, nodeTag: "TEXTAREA" });
    await a.waitForFunction(() => window.scrollY > 0);
    await assert.rejects(page.personInput!({ kind: "click", x: 0, y: 0, nodeId: 999999, nodeTag: "BUTTON" }));
    await assert.rejects(page.personInput!({ kind: "click", x: 0, y: 0, nodeId: sendNode, nodeTag: "TEXTAREA" }));
    await page.personInput!({ kind: "click", x: 0, y: 0, nodeId: sendNode, nodeTag: "BUTTON", fx: 0.5, fy: 0.5 });
    assert.equal(await a.locator("output").textContent(), "by node!");
    console.log("Node-addressed click, text, key, scroll and send reached the Muse fixture tab");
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
    assert.equal(await pairBrowser(first.code), false);
    assert.equal(bridge.list().length, 1);
    assert(await authorize(b));
    const other = bridge.list()[1]!;
    assert.notEqual(target.id, other.id);
    assert.notEqual(target.tabId, other.tabId);
    let frames = 0;
    const otherPage = await bridge.open(other.id, { onExit: () => {}, onFrame: () => {}, onRrweb: event => { if ((event as { type: number }).type === 2) frames++; } });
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
    assert(await authorize(a));
    assert.notEqual(bridge.list()[0]!.id, target.id);
    await a.close();
    await wait(() => !bridge.list().length);
    console.log("Cross-provider revoke, focus, detach without closing, reconnect with new ID, close passed");

    // Cross-computer pairing (#124): a code naming only this machine's private address,
    // with loopback stripped, must still authorize through the real extension. That is the
    // path a browser on another computer on the same private network takes; it also proves
    // the manifest lets the worker dial a private address. Skipped where the machine has
    // no private address to name.
    const cross = parseExtensionPairingCode(bridge.pair().code)!;
    const privateHosts = cross.hosts.filter(host => host !== "127.0.0.1");
    if (privateHosts.length) {
      const remoteCode = formatExtensionPairingCode(privateHosts, cross.port, cross.token);
      assert(await authorize(b, remoteCode), "authorize through private address " + privateHosts.join(","));
      const remote = bridge.list().at(-1)!;
      console.log("Cross-computer pairing through private address passed:", privateHosts.join(","), "target host", remote.host);
      bridge.disconnect(remote.id);
      await wait(() => !bridge.list().length);
    } else {
      console.log("No private address on this machine; cross-computer pairing check skipped");
    }

    // ChatGPT fixture: picked with no code, chat operations and node addressing on the other site.
    assert(await authorize(b));
    const gptTarget = bridge.list().at(-1)!;
    let gptSnapshot: unknown = null;
    const gptPage = await bridge.open(gptTarget.id, { onExit: () => {}, onFrame: () => {}, onRrweb: event => {
      if ((event as { type: number }).type === 2) gptSnapshot = event;
    } });
    await wait(() => gptSnapshot !== null);
    const gptChat = new WebAiPage(gptTarget.url);
    const gptState = await gptChat.run(gptPage, { op: "state" }, () => {});
    assert.ok(gptState.status === "ready" || gptState.status === "complete", gptState.status);
    assert.equal(gptState.messages.at(-1)?.text, "hi there");
    const gptEditor = nodeIdOf(gptSnapshot, "div", "prompt-textarea");
    const gptSend = nodeIdOf(gptSnapshot, "button", "Send");
    await gptPage.personInput!({ kind: "click", x: 0, y: 0, nodeId: gptEditor, nodeTag: "DIV", fx: 0.5, fy: 0.5 });
    await gptPage.personInput!({ kind: "text", text: "gpt by node", nodeId: gptEditor, nodeTag: "DIV" });
    await b.waitForFunction(() => document.querySelector(".ProseMirror")?.textContent?.includes("gpt by node"));
    await gptPage.personInput!({ kind: "click", x: 0, y: 0, nodeId: gptSend, nodeTag: "BUTTON", fx: 0.5, fy: 0.5 });
    assert.equal(await b.locator("output").textContent(), "gpt by node");
    await b.evaluate(() => { document.querySelector(".ProseMirror")!.textContent = ""; });
    const gptSent = await gptChat.run(gptPage, { op: "send", text: "gpt chat op", conversation_id: gptState.conversation!.id }, () => {});
    assert.notEqual(gptSent.status, "blocked");
    assert.equal(await b.locator("output").textContent(), "gpt chat op");
    console.log("ChatGPT fixture state, chat send and node-addressed input passed");
    bridge.disconnect(gptTarget.id);
    await wait(() => !bridge.list().length);

    // Host restart: trust is read back from the state folder and the paired browser
    // reconnects on its own; its tab can be picked again with no code (#135).
    bridge.stop();
    bridge = new ExtensionBridge({ stateDir: out });
    assert.equal(bridge.pairedDevices().length, 1);
    await wait(() => bridge.pairedDevices()[0]?.online);
    assert(await authorize(b));
    assert.equal(bridge.list().length, 1);
    bridge.disconnect(bridge.list()[0]!.id);
    await wait(() => !bridge.list().length);
    console.log("Paired browser reconnected after Host restart and its tab was picked with no code");

    // A protected field appearing while rrweb records revokes the grant; the tab stays usable.
    if (!bridge.list().length) assert(await authorize(b));
    let snapshots = 0;
    await bridge.open(bridge.list()[0]!.id, { onExit: () => {}, onFrame: () => {}, onRrweb: event => { if ((event as { type: number }).type === 2) snapshots++; } });
    await wait(() => snapshots > 0);
    const host = b.url().includes("chatgpt") ? b : a;
    await host.evaluate(() => {
      const field = document.createElement("input");
      field.type = "password";
      document.body.prepend(field);
    });
    await wait(() => !bridge.list().length);
    assert.equal(host.isClosed(), false);
    console.log("Sensitive field during rrweb recording revoked the grant");
  } finally {
    bridge.stop();
    await context.close();
  }
}
await main();
