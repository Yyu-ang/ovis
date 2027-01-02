import { expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { ControlFrame } from "../../../../packages/protocol/browser-control.ts";
import { withEnv, withTempDir } from "../../../../packages/protocol/fs-test-helpers.ts";
import { AgentCdp } from "./agent-cdp.ts";
import { AGENT_BROWSER_DIR, AGENT_BROWSERS_DIR, AgentBrowser, PanelBrowsers } from "./headless-page.ts";

it("refuses at once a browser that cannot be started, rather than waiting on it, and tries again for the next page", () => withTempDir("ovis-headless-", async (dir) => {
  const chrome = join(dir, "chrome");
  writeFileSync(chrome, "#!/bin/sh\n");
  chmodSync(chrome, 0o600);
  await withEnv({ OVIS_CHROME_PATH: chrome }, async () => {
    const profile = join(dir, "agent-browser");
    // a folder left open to others, by an earlier release or by hand
    mkdirSync(profile, { mode: 0o755 });
    chmodSync(profile, 0o755);
    const browser = new AgentBrowser(profile);
    const exits: string[] = [];
    const open = () => browser.openPage({ onFrame: () => undefined, onExit: () => exits.push("exit") }).then(() => null, (error: unknown) => error as Error & { cause?: { code?: string } });
    for (const failure of [await open(), await open()]) {
      // Windows cannot resolve the extensionless shell fixture to an executable.
      const code = process.platform === "win32" ? "ENOENT" : "EACCES";
      expect(failure?.message).toBe(`the browser could not be started (${code})`);
      expect(failure?.cause?.code).toBe(code);
    }
    expect(exits).toEqual([]);
    // the agent's sign-ins are this user's alone
    if (process.platform !== "win32") expect(statSync(profile).mode & 0o777).toBe(0o700);
  });
}));

/**
 * A browser as the launcher meets one, on the pipe Chrome speaks on (commands on its descriptor 3, answers on 4). As
 * Chrome on Linux was measured to do, it keeps a lock in its profile, which names the PC and its own process, and a
 * socket in a folder of the temp folder while it runs, takes both away when it is asked to close or its pipe ends, and
 * leaves both behind when a signal ends it. A lock an earlier one left gives way to its own, unless it names another
 * PC or a process that runs on this one: the browser then ends as it starts, with Chrome's code for a profile that
 * another browser has (21). It writes the arguments it was started with, what it found of an earlier browser as it
 * started, each call it heard (with the session it named) and a SIGTERM to `heard.log` beside the profile. Each attach
 * opens a session of its own, whose events (a screencast's frames, Runtime.enable's context) come with its ID. A script
 * is the number of times it changes the page (`5`) or has it drawn again as it was (`5 same`), each a frame of its own:
 * as Chrome was measured to do, it drops those it draws while three wait for their acknowledgement, and a screenshot has
 * it draw the page as it is once more.
 * OVIS_FAKE_BROWSER: `no-sandbox` and `leaves` end it as it starts, whatever lock is there; `hangs` keeps it running when
 * it is asked to close or sent a SIGTERM; a call's name ends it at that call, as a crash would.
 */
const FAKE_BROWSER = String.raw`
const { appendFileSync, createReadStream, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync, writeSync } = require("node:fs");
const { hostname } = require("node:os");
const { dirname, join } = require("node:path");
const profile = process.argv.find((arg) => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
const how = process.env.OVIS_FAKE_BROWSER;
const note = (line) => appendFileSync(join(dirname(profile), "heard.log"), line + "\n");
const links = ["SingletonLock", "SingletonSocket", "SingletonCookie"];
note("args " + JSON.stringify(process.argv.slice(2)));
note("found " + JSON.stringify({ profile: readdirSync(profile).filter((name) => links.includes(name)), temp: readdirSync(process.env.TMPDIR) }));
if (how === "no-sandbox") { process.stderr.write("[1:1:FATAL:zygote_host_impl_linux.cc(128)] No usable sandbox!\n"); process.exit(1); }
if (how === "leaves") process.exit(0);
const runs = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
let held = null;
try { held = readlinkSync(join(profile, "SingletonLock")); } catch {}
if (held !== null && (held.slice(0, held.lastIndexOf("-")) !== hostname() || runs(Number(held.slice(held.lastIndexOf("-") + 1))))) process.exit(21);
for (const name of links) rmSync(join(profile, name), { force: true });
const folder = mkdtempSync(join(process.env.TMPDIR, "org.chromium.Chromium."));
writeFileSync(join(folder, "SingletonSocket"), "");
symlinkSync("cookie", join(folder, "SingletonCookie"));
symlinkSync(hostname() + "-" + process.pid, join(profile, "SingletonLock"));
symlinkSync(join(folder, "SingletonSocket"), join(profile, "SingletonSocket"));
symlinkSync("cookie", join(profile, "SingletonCookie"));
const closed = () => {
  for (const name of links) rmSync(join(profile, name), { force: true });
  rmSync(folder, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGTERM", () => { note("SIGTERM"); if (how !== "hangs") process.exit(0); });
const answers = {
  "Target.createTarget": { targetId: "page-1" },
  "Target.getTargetInfo": { targetInfo: { targetId: "page-1", type: "page", title: "", url: "about:blank", attached: true, browserContextId: "context-1" } },
  "Browser.getVersion": { protocolVersion: "1.3", product: "HeadlessChrome/140.0.7339.0", revision: "@1", userAgent: "HeadlessChrome/140.0.7339.0", jsVersion: "14.0" },
  "Runtime.evaluate": { result: { type: "undefined" } },
};
let sessions = 0;
const send = (message) => writeSync(4, JSON.stringify(message) + "\0");
let changes = 0;
const picture = (sessionId) => Buffer.from(sessionId + (changes > 0 ? " change " + changes : "")).toString("base64");
// each session's screencast, by the frames that wait for their acknowledgement
const casts = new Map();
const draw = (sessionId) => {
  const waiting = casts.get(sessionId);
  if (waiting === 3) return;
  casts.set(sessionId, waiting + 1);
  send({ method: "Page.screencastFrame", params: { data: picture(sessionId), sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 800 } }, sessionId });
};
let buffer = "";
const input = createReadStream(null, { fd: 3, encoding: "utf8" });
input.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\0"); at >= 0; at = buffer.indexOf("\0")) {
    const { id, method, params, sessionId } = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    // a call on a session names it, and a detach the session it ends
    note(method + (sessionId ? " @" + sessionId : "") + (method === "Target.detachFromTarget" ? " " + params.sessionId : ""));
    if (method === how) process.kill(process.pid, "SIGKILL");
    if (method === "Browser.close" && how === "hangs") continue;
    // each session's events come with its ID: a frame for a screencast, a context for Runtime.enable before its answer
    if (method === "Runtime.enable" && sessionId) send({ method: "Runtime.executionContextCreated", params: { context: { id: 1 } }, sessionId });
    // a call Chrome leaves unanswered, as a promise that never settles leaves Runtime.awaitPromise
    if (method === "Runtime.awaitPromise") continue;
    if (method === "Page.captureScreenshot") {
      for (const session of casts.keys()) draw(session);
      send({ id, result: { data: picture(sessionId) } });
      continue;
    }
    send({ id, result: method === "Target.attachToTarget" ? { sessionId: "session-" + ++sessions } : answers[method] ?? {} });
    // a navigation of any session changes the page's target: its address, and the title of the page it opened
    if (method === "Page.navigate") send({ method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "page-1", type: "page", url: params.url, title: "Opened " + params.url, attached: true } } });
    if (method === "Page.startScreencast") { casts.set(sessionId, 0); draw(sessionId); }
    if (method === "Page.screencastFrameAck" && casts.has(sessionId)) casts.set(sessionId, casts.get(sessionId) - 1);
    if (method === "Runtime.evaluate") {
      const [times, same] = params.expression.split(" ");
      for (let left = Number(times); left > 0; left--) {
        if (same === undefined) changes += 1;
        for (const session of casts.keys()) draw(session);
      }
    }
    if (method === "Browser.close") closed();
  }
});
input.on("end", closed);
`;

const EVENTS = { onFrame: () => undefined, onExit: () => undefined };
const LINKS = ["SingletonCookie", "SingletonLock", "SingletonSocket"];

interface Leftovers { profile: string[]; temp: string[] }

interface FakeBrowser {
  browser: AgentBrowser;
  /** what the profile and the temp folder hold of a browser now */
  left: () => Leftovers;
  /** what each browser found of an earlier one as it started, the first one first */
  found: () => Leftovers[];
  heard: () => string[];
  /** who has the profile, as its lock says */
  lock: () => string | null;
  /** puts another browser's lock on the profile, in place of the one that is there */
  hold: (theirs: string) => void;
  /** waits until the browser closed last is gone: the next start waits for it, and its own browser ends as it starts */
  gone: () => Promise<void>;
}

function withFakeBrowser(how: string, run: (fake: FakeBrowser) => Promise<void>): Promise<void> {
  return withTempDir("ovis-headless-", (dir) => {
    const chrome = join(dir, "chrome"), script = join(dir, "browser.js"), temp = join(dir, "tmp"), profile = join(dir, "agent-browser");
    writeFileSync(script, FAKE_BROWSER);
    // exec: the launcher's child is the browser itself, as Chrome's own launcher script makes it
    writeFileSync(chrome, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(chrome, 0o755);
    mkdirSync(temp);
    const log = join(dir, "heard.log"), lock = join(profile, "SingletonLock");
    const browser = new AgentBrowser(profile);
    const heard = (): string[] => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "") : [];
    return withEnv({ OVIS_CHROME_PATH: chrome, OVIS_FAKE_BROWSER: how, TMPDIR: temp }, () => run({
      browser, heard,
      left: () => ({ profile: readdirSync(profile).filter((name) => LINKS.includes(name)).sort(), temp: readdirSync(temp) }),
      found: () => heard().filter((line) => line.startsWith("found ")).map((line) => JSON.parse(line.slice("found ".length)) as Leftovers),
      lock: () => { try { return readlinkSync(lock); } catch { return null; } },
      hold: (theirs) => { mkdirSync(profile, { recursive: true }); rmSync(lock, { force: true }); symlinkSync(theirs, lock); },
      gone: async () => {
        process.env["OVIS_FAKE_BROWSER"] = "leaves";
        await browser.openPage(EVENTS).catch(() => undefined);
      },
    }));
  });
}

it.skipIf(process.platform === "win32")("closes the browser over its pipe, with no signal, so that it leaves nothing in the profile or the temp folder for the next one", () => withFakeBrowser("", async ({ browser, left, found, heard, gone }) => {
  (await browser.openPage(EVENTS)).close();
  // the next browser starts once the one before it is gone: what it finds is what that one left
  const next = await browser.openPage(EVENTS);
  expect(found()[1]).toEqual({ profile: [], temp: [] });
  expect(heard().filter((line) => line === "Browser.close" || line === "SIGTERM")).toEqual(["Browser.close"]);
  next.close();
  await gone();
  expect(heard().filter((line) => line === "Browser.close" || line === "SIGTERM")).toEqual(["Browser.close", "Browser.close"]);
  expect(left()).toEqual({ profile: [], temp: [] });
}));

it.skipIf(process.platform === "win32")("gives an agent's own connection a session of its own on the page: it hears none of the panel's frames, and the panel none of its events", () => withFakeBrowser("", async ({ browser, heard, gone }) => {
  const frames: ControlFrame[] = [];
  const page = await browser.openPage({ onFrame: (frame) => frames.push(frame), onExit: () => undefined });
  const sent: { id?: number; method?: string; sessionId?: string; result?: unknown; error?: { code: number } }[] = [];
  const agent = new AgentCdp(page.wire, { did: () => undefined }, { send: (text) => sent.push(JSON.parse(text)), close: () => undefined });
  /** waits, for at most 2 s, until `done` says the agent was sent what it waits for */
  const told = async (done: () => boolean): Promise<void> => {
    for (let tries = 0; tries < 200 && !done(); tries++) await Bun.sleep(10);
  };
  const answered = (id: number) => told(() => sent.some((message) => message.id === id));
  agent.handle(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } }));
  await answered(1);
  // the server's own session is the first; the agent's is another
  const own = sent.find((message) => message.method === "Target.attachedToTarget") as { params: { sessionId: string; targetInfo: { browserContextId: string } } } | undefined;
  expect(own?.params.sessionId).toBe("session-2");
  expect(own?.params.targetInfo.browserContextId).toBe("context-1");
  agent.handle(JSON.stringify({ id: 2, method: "Runtime.enable", sessionId: "session-2" }));
  agent.handle(JSON.stringify({ id: 3, method: "Page.startScreencast", params: { format: "jpeg" }, sessionId: "session-2" }));
  agent.handle(JSON.stringify({ id: 4, method: "Page.stopScreencast", sessionId: "session-1" }));
  await answered(3);
  await told(() => sent.some((message) => message.method === "Page.screencastFrame"));
  // the server's session is refused at once; the agent's own answers come in their place among its events
  expect(sent.map((message) => message.id ?? `${message.method} ${message.sessionId ?? ""}`)).toEqual([
    "Target.attachedToTarget ", 1, 4, "Runtime.executionContextCreated session-2", 2, 3, "Page.screencastFrame session-2",
  ]);
  expect(sent.find((message) => message.id === 4)?.error?.code).toBe(-32001);
  // the panel's frames are the server's session's alone
  expect(frames.map((frame) => frame.data)).toEqual([`data:image/jpeg;base64,${Buffer.from("session-1").toString("base64")}`]);
  agent.close();
  page.close();
  await gone();
  const calls = heard().filter((line) => !line.startsWith("args ") && !line.startsWith("found "));
  expect(calls).toContain("Page.startScreencast @session-2");
  // a session that ends undoes the size of the view it may have set: the server sets its own again
  expect(calls.slice(calls.indexOf("Target.detachFromTarget session-2")).slice(0, 2)).toEqual(["Target.detachFromTarget session-2", "Emulation.setDeviceMetricsOverride @session-1"]);
  expect(calls).not.toContain("Page.stopScreencast @session-1");
}));

it.skipIf(process.platform === "win32")("shows a page that rests as it is, though Chrome dropped its last changes, and asks for it only after frames that came close together", () => withFakeBrowser("", async ({ browser, heard, gone }) => {
  const frames: string[] = [];
  const page = await browser.openPage({ onFrame: ({ data }) => frames.push(Buffer.from(data.slice("data:image/jpeg;base64,".length), "base64").toString()), onExit: () => undefined });
  const calls = (method: string): number => heard().filter((line) => line === `${method} @session-1`).length;
  /** waits until the browser heard `count` acknowledgements, and what the server sent with the last of them */
  const acknowledged = async (count: number): Promise<void> => {
    for (let tries = 0; tries < 200 && calls("Page.screencastFrameAck") < count; tries++) await Bun.sleep(10);
    await page.evaluate("0");
  };
  await acknowledged(1);
  await page.evaluate("1");
  await acknowledged(2);
  expect(frames).toEqual(["session-1", "session-1 change 1"]);
  expect(calls("Page.captureScreenshot")).toBe(0);
  await page.evaluate("5");
  // the three that waited, and the one drawn for the screenshot, which is shown once
  await acknowledged(6);
  expect(frames.slice(2)).toEqual(["session-1 change 2", "session-1 change 3", "session-1 change 4", "session-1 change 6"]);
  expect(calls("Page.captureScreenshot")).toBe(1);
  // the change after three frames that showed nothing new is dropped too
  await page.evaluate("3 same");
  await page.evaluate("1");
  await acknowledged(10);
  expect(frames.slice(6)).toEqual(["session-1 change 7"]);
  expect(calls("Page.captureScreenshot")).toBe(2);
  page.close();
  await gone();
}));

it.skipIf(process.platform === "win32")("follows the page's address and title as Chrome tells of them, after a navigation of an agent's own connection too", () => withFakeBrowser("", async ({ browser, gone }) => {
  const page = await browser.openPage(EVENTS);
  const session = await page.wire.attach();
  const answered = Promise.withResolvers<void>();
  page.wire.forward("Page.navigate", { url: "https://example.com/next" }, session, () => answered.resolve());
  await answered.promise;
  for (let tries = 0; tries < 200 && page.url() !== "https://example.com/next"; tries++) await Bun.sleep(10);
  expect([page.url(), page.title()]).toEqual(["https://example.com/next", "Opened https://example.com/next"]);
  page.close();
  await gone();
}));

it.skipIf(process.platform === "win32")("drops an agent's call it was told to cancel: no answer comes for it, not even the browser's end", () => withFakeBrowser("", async ({ browser, gone }) => {
  const page = await browser.openPage(EVENTS);
  const session = await page.wire.attach();
  const heard: string[] = [];
  const cancel = page.wire.forward("Runtime.awaitPromise", { promiseObjectId: "1" }, session, () => heard.push("cancelled"));
  page.wire.forward("Runtime.awaitPromise", { promiseObjectId: "2" }, session, (reply) => heard.push("error" in reply ? reply.error.message : "answered"));
  cancel();
  page.close();
  await gone();
  expect(heard).toEqual(["the browser ended"]);
}));

it.skipIf(process.platform === "win32")("takes away the lock and the socket folder a browser that ended on its own left behind, before it says that the page is gone", () => withFakeBrowser("Page.captureScreenshot", async ({ browser, left }) => {
  const exited = Promise.withResolvers<Leftovers>();
  const page = await browser.openPage({ onFrame: () => undefined, onExit: () => exited.resolve(left()) });
  expect(left().profile).toEqual(LINKS);
  await page.screenshot().catch(() => undefined);
  expect(await exited.promise).toEqual({ profile: [], temp: [] });
  page.close();
}));

for (const [whose, other] of [
  ["a browser of the same process number on another PC", (pid: number) => `another-pc-${pid}`],
  ["another process on this PC", (pid: number) => `${hostname()}-${pid + 1}`],
] as const) it.skipIf(process.platform === "win32")(`takes nothing away when its browser ends on a profile that ${whose} has taken`, () => withFakeBrowser("Page.captureScreenshot", async ({ browser, left, lock, hold }) => {
  const exited = Promise.withResolvers<Leftovers & { lock: string | null }>();
  const page = await browser.openPage({ onFrame: () => undefined, onExit: () => exited.resolve({ lock: lock(), ...left() }) });
  // by the time this browser ends, the lock on the profile is the other's, with the socket and the cookie beside it
  const theirs = other(Number(lock()?.split("-").at(-1)));
  hold(theirs);
  const held = { lock: theirs, ...left() };
  expect(held.profile).toEqual(LINKS);
  await page.screenshot().catch(() => undefined);
  expect(await exited.promise).toEqual(held);
  page.close();
}));

it.skipIf(process.platform === "win32")("kills a browser that does not close when it is asked to, once that one has had its time to, and takes away what it left", () => withFakeBrowser("hangs", async ({ browser, found, gone }) => {
  const page = await browser.openPage(EVENTS);
  const asked = performance.now();
  page.close();
  // the 5 s a browser has to close in, and twice as long again for a busy PC to hear of its end and start the next one
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error("the browser that does not close is still there after 15 s")), 15_000);
  await Promise.race([gone(), late.promise]).finally(() => clearTimeout(timer));
  // it had its time to write its profile out
  expect(performance.now() - asked).toBeGreaterThanOrEqual(4_000);
  expect(found()[1]).toEqual({ profile: [], temp: [] });
}), 30_000);

it.skipIf(process.platform !== "linux")("starts Chrome on Linux with a key of its own for the profile's cookies, never waiting on the desktop keyring", () => withFakeBrowser("", async ({ browser, heard, gone }) => {
  (await browser.openPage(EVENTS)).close();
  await gone();
  const started = heard().filter((line) => line.startsWith("args ")).map((line) => JSON.parse(line.slice("args ".length)) as string[]);
  expect(started.length).toBeGreaterThan(0);
  for (const args of started) expect(args).toContain("--password-store=basic");
}));

it.skipIf(process.platform === "win32")("names the setting that runs the browser without a sandbox where Chrome said it has none", () => withFakeBrowser("no-sandbox", async ({ browser }) => {
  const failure = await browser.openPage(EVENTS).then(() => null, (error: unknown) => error as Error);
  expect(failure?.message).toContain("OVIS_BROWSER_NO_SANDBOX=1");
}));

for (const [whose, theirs] of [
  ["a browser on another PC", "another-pc-4242"],
  ["a process that runs on this PC", `${hostname()}-${process.pid}`],
] as const) it.skipIf(process.platform === "win32")(`names the lock of ${whose} where Chrome left the profile to it, and leaves that lock there`, () => withFakeBrowser("", async ({ browser, lock, hold }) => {
  hold(theirs);
  const failure = await browser.openPage(EVENTS).then(() => null, (error: unknown) => error as Error);
  expect(failure?.message).toContain(theirs);
  expect(lock()).toBe(theirs);
}));

it.skipIf(process.platform === "win32")("does not blame a lock that lies on the profile for a start that failed for another reason", () => withFakeBrowser("leaves", async ({ browser, lock, hold }) => {
  hold("another-pc-4242");
  const failure = await browser.openPage(EVENTS).then(() => null, (error: unknown) => error as Error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure?.message).not.toContain("another-pc-4242");
  expect(lock()).toBe("another-pc-4242");
}));

it("gives each instance a profile of its own, and removes it with the instance", () => withTempDir("ovis-panels-", async (dir) => {
  const browsers = new PanelBrowsers(dir, 0, null);
  const one = browsers.profileFor("bp_one");
  const two = browsers.profileFor("bp_two");
  expect(one).toBe(join(dir, AGENT_BROWSERS_DIR, "bp_one"));
  expect(two).toBe(join(dir, AGENT_BROWSERS_DIR, "bp_two"));
  expect(one).not.toBe(two);
  mkdirSync(one, { recursive: true });
  writeFileSync(join(one, "Cookies"), "one");
  mkdirSync(two, { recursive: true });
  writeFileSync(join(two, "Cookies"), "two");
  await browsers.forget("bp_one");
  expect(existsSync(one)).toBe(false);
  // the other instance's profile is untouched
  expect(readFileSync(join(two, "Cookies"), "utf8")).toBe("two");
  expect(() => browsers.profileFor("../escape")).toThrow();
}));

it("hands the one shared legacy profile to the oldest kept instance alone, sign-ins and all", () => withTempDir("ovis-panels-", async (dir) => {
  const legacy = join(dir, AGENT_BROWSER_DIR);
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "Cookies"), "signed-in");
  const browsers = new PanelBrowsers(dir, 0, "bp_oldest");
  // a newer instance asked for first starts empty; it does not inherit the shared sign-ins
  expect(browsers.profileFor("bp_newer")).toBe(join(dir, AGENT_BROWSERS_DIR, "bp_newer"));
  expect(existsSync(join(dir, AGENT_BROWSERS_DIR, "bp_newer", "Cookies"))).toBe(false);
  const inherited = browsers.profileFor("bp_oldest");
  expect(inherited).toBe(join(dir, AGENT_BROWSERS_DIR, "bp_oldest"));
  expect(readFileSync(join(inherited, "Cookies"), "utf8")).toBe("signed-in");
  expect(existsSync(legacy)).toBe(false);
  // asked again, it is still that instance's profile
  expect(browsers.profileFor("bp_oldest")).toBe(inherited);
}));

it("hands the legacy profile to the first instance where none was kept, and to no second one", () => withTempDir("ovis-panels-", async (dir) => {
  const legacy = join(dir, AGENT_BROWSER_DIR);
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "Cookies"), "signed-in");
  const browsers = new PanelBrowsers(dir, 0, null);
  expect(readFileSync(join(browsers.profileFor("bp_first"), "Cookies"), "utf8")).toBe("signed-in");
  expect(existsSync(join(browsers.profileFor("bp_second"), "Cookies"))).toBe(false);
}));

it("removes the legacy profile with the instance that was to inherit it, before it ever opened", () => withTempDir("ovis-panels-", async (dir) => {
  const legacy = join(dir, AGENT_BROWSER_DIR);
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "Cookies"), "signed-in");
  const browsers = new PanelBrowsers(dir, 0, "bp_oldest");
  await browsers.forget("bp_oldest");
  expect(existsSync(legacy)).toBe(false);
}));

it("shuts an instance's browser down keeping its profile, and holds the folder against a new browser meanwhile", () => withTempDir("ovis-panels-", async (dir) => {
  const browsers = new PanelBrowsers(dir, 0, null);
  const profile = browsers.profileFor("bp_imported");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "Cookies"), "kept");
  // no browser was running: shutting down is already done, and the profile is exactly as it was
  await browsers.shutdownInstance("bp_imported");
  expect(readFileSync(join(profile, "Cookies"), "utf8")).toBe("kept");
  // held, no page starts a browser on a folder being replaced, and a second hold is refused
  expect(browsers.holdInstance("bp_imported")).toBe(true);
  expect(browsers.holdInstance("bp_imported")).toBe(false);
  await expect(browsers.openPage(EVENTS, { instance: "bp_imported" })).rejects.toThrow("being replaced");
  browsers.releaseInstance("bp_imported");
  expect(browsers.holdInstance("bp_imported")).toBe(true);
  browsers.releaseInstance("bp_imported");
  expect(readFileSync(join(profile, "Cookies"), "utf8")).toBe("kept");
}));
