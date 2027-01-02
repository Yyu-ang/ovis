import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { ExtensionBridge, extensionPairingAddresses } from "../host/services/browser/extension-bridge.ts";
import { networkInterfaces } from "node:os";
import { formatExtensionPairingCode, parseExtensionPairingCode } from "../../packages/protocol/extension-pairing.ts";
import { WebAiPage } from "../host/services/browser/web-ai.ts";
import { AgentBrowser, findChrome } from "../host/services/browser/headless-page.ts";
import { imagePlugin } from "../web/src/components/rrweb-replay.ts";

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
    // Image kinds that broke in the replay (issue #148): relative src, srcset, <picture>,
    // a blob: image, an inline-style CSS background and a stylesheet background. The PNG
    // route below serves a 40x20 red image; the blob is a 40x20 blue canvas.
    const images = '<style>.sheetbg{background-image:url(/img/sheet.png);width:64px;height:32px}</style>'
      + '<div style="position:fixed;left:12px;top:90px">'
      + '<img id="img-rel" src="/img/rel.png" width="64" height="32" alt="">'
      + '<img id="img-srcset" src="/img/small.png" srcset="/img/small.png 1x, /img/rel.png 2x" width="64" height="32" alt="">'
      + '<picture><source srcset="/img/pic.png"><img id="img-pic" src="/img/pic.png" width="64" height="32" alt=""></picture>'
      + '<img id="img-blob" width="64" height="32" alt="">'
      + '<div id="img-bg" style="background-image:url(/img/bg.png);width:64px;height:32px"></div>'
      + '<div id="img-sheet" class="sheetbg"></div></div>'
      + '<script>const c=document.createElement("canvas");c.width=40;c.height=20;const x=c.getContext("2d");x.fillStyle="rgb(0,0,255)";x.fillRect(0,0,40,20);c.toBlob(b=>{document.getElementById("img-blob").src=URL.createObjectURL(b)})</script>';
    const fixture = '<html><title>Fixture</title><body><div role="button"><textarea style="position:fixed;left:12px;top:12px" aria-label="Message"></textarea><button aria-label="Send" onclick="document.querySelector(\'output\').innerText=document.querySelector(\'textarea\').value">Send</button></div><output></output><div id="waapi" style="width:20px;height:20px"></div><script>document.getElementById("waapi").animate([{transform:"translateX(0px)"},{transform:"translateX(120px)"}],{duration:800,iterations:Infinity,direction:"alternate"})</script>' + images + '<div style="height:1900px"></div></body></html>';
    // The ChatGPT shape the fixed operations read: author-role turns, a ProseMirror editor in a
    // form, and its send button. Both fixtures are intercepted locally; no account is involved.
    const chatgptFixture = '<html><title>Fixture</title><body><main>'
      + '<div data-message-author-role="user" data-message-id="u1"><div class="whitespace-pre-wrap">hello</div></div>'
      + '<div data-message-author-role="assistant"><div class="markdown">hi there</div></div></main>'
      + '<form><div class="ProseMirror" role="textbox" contenteditable="true" id="prompt-textarea" style="position:fixed;left:12px;top:120px;width:300px;height:60px"></div>'
      + '<button type="button" data-testid="send-button" aria-label="Send" onclick="document.querySelector(\'output\').innerText=document.querySelector(\'.ProseMirror\').innerText">Send</button></form>'
      + '<output></output><div style="height:1900px"></div></body></html>';
    const redPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACgAAAAUCAIAAABwJOjsAAAAJElEQVR4nO3NMQ0AAAwEofdvupVxCwk7uy3RrGKxWCwWi8WJB336HQ594lo5AAAAAElFTkSuQmCC", "base64");
    if (!live) await context.route("https://**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith("/img/")) return route.fulfill({ contentType: "image/png", body: redPng });
      return route.fulfill({
        contentType: "text/html",
        body: url.hostname === "chatgpt.com" ? chatgptFixture : fixture,
      });
    });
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
    if (!live) {
      await a.goto("https://muse.ai/c/a?private=never-sent");
      await a.waitForFunction(() => [...document.querySelectorAll("img")].every(img => img.complete && img.naturalWidth > 0));
    }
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
      // A reconnecting browser can report its tabs, drop, and report again while the
      // Host restarts; picking waits for a stable report instead of racing the first.
      for (let i = 0; i < 200; i++) {
        const entry = bridge.tabs().find(candidate => candidate.address === address);
        if (entry) {
          if (entry.shared) return true;
          try { await bridge.share(entry.id); return true; }
          catch { /* stale report; keep waiting for the next one */ }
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
      const page = await bridge.open(target.id, { onExit: () => {}, onRrweb: event => { if ((event as { type: number }).type === 2) snapshot = true; } });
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
        const standalone = await own.openPage({ onExit: () => {}, onRrweb: event => { if ((event as { type: number }).type === 2) drawn = true; } });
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
    const recordedEvents: unknown[] = [];
    const waapiTransforms = new Set<string>();
    let snapshot: unknown = null;
    const page = await bridge.open(target.id, { onExit: () => { exited++; }, onRrweb: event => {
      const e = event as { type: number; data: { width?: number; tag?: string; payload?: { transform?: string | null } } };
      recorded.push(e.type);
      recordedEvents.push(event);
      if (e.type === 4) width = e.data.width ?? 0;
      if (e.type === 2) snapshot = event;
      if (e.type === 5 && e.data.tag === "ovis-waapi" && e.data.payload?.transform) waapiTransforms.add(e.data.payload.transform);
    } });
    await wait(() => recorded.includes(2));
    // The fixture's Web Animation leaves no DOM mutation; the content script samples it into
    // rrweb custom events so the replay moves too (issue #130).
    await wait(() => waapiTransforms.size >= 3);
    console.log("WAAPI motion sampled into the recording, distinct transforms", waapiTransforms.size);
    // Images (issue #148): a streaming image added after the snapshot, then every image
    // kind must reach the replay as a data URL captured in the tab (or, for a stylesheet
    // background, at least an absolute URL) -- never relative or blob:, which cannot load
    // from the Ovis origin. Measured again in a real Replayer below, not only eyeballed.
    await a.evaluate(() => {
      const late = document.createElement("img");
      late.id = "img-late"; late.src = "/img/late.png"; late.width = 64; late.height = 32;
      late.style.cssText = "position:fixed;left:12px;top:330px";
      document.body.append(late);
      const rel = document.getElementById("img-rel") as HTMLImageElement;
      rel.src = "/img/changed.png";
    });
    const imagePatchFor = (id: number) => recordedEvents.some(event => {
      const e = event as { type: number; data?: { tag?: string; payload?: { id?: number; src?: string; backgroundImage?: string } } };
      return e.type === 5 && e.data?.tag === "ovis-image" && e.data.payload?.id === id
        && ((e.data.payload.src ?? "").startsWith("data:image/")
          || (e.data.payload.backgroundImage ?? "").includes("data:image/"));
    });
    const nodeOf = (label: string): Serialized => {
      const walk = (node: Serialized): Serialized | null => {
        if (node.attributes?.id === label) return node;
        for (const child of node.childNodes ?? []) { const found = walk(child); if (found) return found; }
        return null;
      };
      const found = walk((snapshot as { data: { node: Serialized } }).data.node);
      assert(found, `no node ${label} in rrweb snapshot`);
      return found;
    };
    const lateInStream = () => JSON.stringify(recordedEvents).includes('"img-late"')
      && recordedEvents.some(event => JSON.stringify(event).includes("data:image/"));
    for (let i = 0; i < 100 && !(imagePatchFor(nodeOf("img-bg").id) && imagePatchFor(nodeOf("img-sheet").id) && lateInStream()); i++) {
      await Bun.sleep(100);
    }
    for (const label of ["img-rel", "img-srcset", "img-pic", "img-blob"]) {
      const node = nodeOf(label);
      const src = node.attributes?.src ?? "";
      console.log("snapshot image", label, src.slice(0, 32), "srcset", node.attributes?.srcset ?? "(none)");
      assert(src.startsWith("data:image/") || imagePatchFor(node.id), `${label} did not reach the replay as a data URL: ${src.slice(0, 80)}`);
      assert(!node.attributes?.srcset || node.attributes.srcset.startsWith("data:"),
        `${label} kept a srcset that would outrank the captured image`);
    }
    const pictureSource = (() => {
      const walk = (node: Serialized): Serialized | null => {
        if (node.tagName === "source") return node;
        for (const child of node.childNodes ?? []) { const found = walk(child); if (found) return found; }
        return null;
      };
      return walk((snapshot as { data: { node: Serialized } }).data.node);
    })();
    assert(!pictureSource?.attributes?.srcset || pictureSource.attributes.srcset.startsWith("data:"),
      "picture source kept a srcset that would outrank the captured image");
    for (const label of ["img-bg", "img-sheet"]) {
      const node = nodeOf(label);
      console.log("snapshot background", label, (node.attributes?.style ?? "").slice(0, 80), "patch", imagePatchFor(node.id));
      assert((node.attributes?.style ?? "").includes("data:image/") || imagePatchFor(node.id),
        `${label} background did not reach the replay as a data URL`);
    }
    assert(lateInStream(), "late streaming image did not reach the replay as a data URL");
    // Replay the recorded stream with the real Replayer + image plugin and measure the
    // rendered images: natural size, rendered aspect and a sampled pixel.
    const replay = await context.newPage();
    try {
      await replay.goto("about:blank");
      await replay.addScriptTag({ path: join(import.meta.dir, "..", "..", "node_modules", "rrweb", "dist", "rrweb.umd.min.cjs") });
      const measured = await replay.evaluate(({ events, handlerSource }) => {
        const root = document.createElement("div");
        document.body.append(root);
        const handler = eval(`(${handlerSource})`);
        const Replayer = (globalThis as unknown as { rrweb: { Replayer: new (events: unknown[], config: unknown) => {
          startLive: (now: number) => void; addEvent: (event: unknown) => void; iframe?: HTMLIFrameElement;
        } } }).rrweb.Replayer;
        const replayer = new Replayer([], { root, liveMode: true, pauseAnimation: false, useVirtualDom: false, plugins: [{ handler }] });
        replayer.startLive(Date.now());
        for (const event of events as { timestamp: number }[]) replayer.addEvent({ ...event, timestamp: Date.now() });
        return new Promise(resolve => setTimeout(() => {
          const doc = replayer.iframe!.contentDocument!;
          const measure = (label: string) => {
            const img = doc.getElementById(label) as HTMLImageElement | null;
            if (!img) return { label, missing: true };
            const rect = img.getBoundingClientRect();
            let pixel: number[] = [];
            try {
              const canvas = document.createElement("canvas");
              canvas.width = 1; canvas.height = 1;
              const ctx = canvas.getContext("2d")!;
              ctx.drawImage(img, 0, 0, 1, 1);
              pixel = [...ctx.getImageData(0, 0, 1, 1).data];
            } catch { /* tainted or broken */ }
            return { label, src: img.src.slice(0, 32), natural: [img.naturalWidth, img.naturalHeight],
              rendered: [Math.round(rect.width), Math.round(rect.height)], pixel };
          };
          const bg = doc.getElementById("img-bg");
          const sheet = doc.getElementById("img-sheet");
          resolve({
            images: ["img-rel", "img-srcset", "img-pic", "img-blob", "img-late"].map(measure),
            bg: bg ? getComputedStyle(bg).backgroundImage.slice(0, 48) : "(missing)",
            sheet: sheet ? getComputedStyle(sheet).backgroundImage.slice(0, 48) : "(missing)",
          });
        }, 1200));
      }, { events: recordedEvents, handlerSource: imagePlugin.handler!.toString() });
      console.log("replay images", JSON.stringify(measured));
      const result = measured as { images: { label: string; natural?: number[]; rendered?: number[]; pixel?: number[] }[]; bg: string; sheet: string };
      for (const image of result.images) {
        assert(image.natural && image.natural[0]! > 0 && image.natural[1]! > 0, `${image.label} broken in replay`);
        assert.equal(image.rendered![0], 64, `${image.label} rendered width`);
        assert.equal(image.rendered![1], 32, `${image.label} rendered height (aspect)`);
        assert(image.pixel && image.pixel[3] === 255 && (image.pixel[0]! > 200 || image.pixel[2]! > 200),
          `${image.label} pixel not the fixture colour: ${image.pixel}`);
      }
      assert(result.bg.includes("data:image/"), `replay background not a data URL: ${result.bg}`);
      assert(result.sheet.includes("data:image/"), `replay stylesheet background not a data URL: ${result.sheet}`);
      await replay.screenshot({ path: join(out, "images-replay.png") });
      console.log("Images display in the rrweb replay: relative, srcset, picture, blob, backgrounds, late mutation");
    } finally {
      await replay.close();
    }
    console.log("Edge first rrweb full snapshot, meta width", width, "ms including popup", Math.round(performance.now() - started));
    assert.equal(page.url(), "https://muse.ai/c/a");
    assert.equal(width, 970);
    const chat = new WebAiPage(target.url);
    const state = await chat.run(page, { op: "state" }, () => {});
    console.log("Initial state", state.status);
    assert.equal(state.status, "ready");
    // Right end of the editor: the WAAPI fixture box sweeps the left end and would take the click.
    await page.click(198, 40);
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
    const otherPage = await bridge.open(other.id, { onExit: () => {}, onRrweb: event => { if ((event as { type: number }).type === 2) frames++; } });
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
    const gptPage = await bridge.open(gptTarget.id, { onExit: () => {}, onRrweb: event => {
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
    await bridge.open(bridge.list()[0]!.id, { onExit: () => {}, onRrweb: event => { if ((event as { type: number }).type === 2) snapshots++; } });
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
