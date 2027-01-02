/**
 * The page an agent's control drives (browser-control.ts): a tab of the agent's browser, a Chrome (headless by default) this server
 * runs on this PC (AgentBrowser). The server speaks the Chrome DevTools Protocol to it over the pipe Chrome opens on its
 * file descriptors 3 and 4 (`--remote-debugging-pipe`), so no port is opened that another program on this PC could
 * reach. The page may be any web page, and goes wherever its links, redirects and windows take it.
 *
 * Each built-in browser instance (one panel, named by `PageOptions.instance`) keeps a profile of its own
 * (PanelBrowsers): its cookies, sign-ins and site storage are its alone, never another instance's and never the PC
 * user's own browser profile, and they stay on disk while the instance exists, so reopening it — after its browser
 * closed or the host restarted — finds it signed in as it was. Deleting the instance deletes its profile. A control
 * may ask for a fresh profile instead: its page then opens in a browser context of its own
 * (`Target.createBrowserContext`), empty, kept in memory and gone with the control. An instance's browser runs while
 * a control has a page in it and for a grace period after (so reopening is not a cold start every time), and is
 * asked to close over that pipe (`Browser.close`, so it writes its profile out and takes its lock off it) once that
 * period ends. The agent drives its one page; a window that page opens stays inside this browser, the page is brought back in
 * front of it, and it is closed with the page. An agent's own DevTools Protocol connection (agent-cdp.ts) gets sessions
 * of its own on its page (PageWire), beside the one the server draws the panel's frames on.
 *
 * Chrome's sandbox stays on. Where it cannot start (a container, a distribution that restricts user namespaces), the
 * control is refused unless the person running Ovis set OVIS_BROWSER_NO_SANDBOX=1.
 */
import { FrameRecovery } from "./frame-recovery.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readlinkSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { CONTROL_VIEWPORT, MAX_VIEWPORT, MIN_VIEWPORT, type ControlFrame, type PersonInput } from "../../../../packages/protocol/browser-control.ts";
import { MIRROR_BINDING, MIRROR_WORLD, mirrorScript } from "./dom-mirror.ts";

/** A message of the DevTools Protocol that answers nothing: an event of the browser, or with `sessionId` of a session. */
export interface CdpEvent { readonly method: string; readonly params: Record<string, unknown>; readonly sessionId?: string }
/** Chrome's answer to a call, as it gave it. */
export type CdpReply = { readonly result: Record<string, unknown> } | { readonly error: { readonly code: number; readonly message: string; readonly data?: unknown } };

/**
 * The page's DevTools Protocol for an agent's own connection to it (agent-cdp.ts, which decides what goes through):
 * sessions of the agent's own on the page, apart from the one this server draws the panel's frames on.
 */
export interface PageWire {
  readonly targetId: string;
  /** a new flat session on the page; its events come with its ID */
  attach(): Promise<string>;
  detach(sessionId: string): void;
  /**
   * A call on a session; `answer` hears Chrome's reply in its place among the events, before the next one is heard. The
   * function returned cancels it: no answer is heard for it after that.
   */
  forward(method: string, params: Record<string, unknown>, sessionId: string, answer: (reply: CdpReply) => void): () => void;
  /** stops the page that is on its way, whichever session asked for it */
  stopLoading(): void;
  /** hears every event of the browser, those of this server's own session included: the listener keeps its own */
  listen(listener: (event: CdpEvent) => void): () => void;
  /** the browser's `Browser.getVersion` */
  version(): Promise<Record<string, unknown>>;
  /** the page's `Target.getTargetInfo` */
  info(): Promise<Record<string, unknown>>;
}

export interface ControlledPage {
  readonly targetId: string;
  readonly wire: PageWire;
  url(): string;
  title(): string;
  /**
   * Waits for the page's load — or, with `wait: "domcontentloaded"`, only for its document, or with
   * `wait: "commit"`, only until the navigation commits: a heavy page is painted and usable long before its
   * document, let alone its load event, and its frames flow either way. Unless `signal` ends the wait first
   * (the person took the page)
   */
  navigate(url: string, signal?: AbortSignal, wait?: "load" | "domcontentloaded" | "commit"): Promise<void>;
  evaluate(script: string): Promise<unknown>;
  /** `beforePress` runs between the move and the press, and stops the click by throwing: the press is never sent */
  click(x: number, y: number, beforePress?: () => void): Promise<void>;
  type(text: string): Promise<void>;
  press(key: string): Promise<void>;
  scroll(dx: number, dy: number): Promise<void>;
  /** the viewport as a PNG, base64 */
  screenshot(): Promise<string>;
  /** an authorized tab: restart its rrweb recording so a fresh Meta + FullSnapshot is emitted */
  requestSnapshot?: (() => Promise<void>) | undefined;
  /** a co-browsed tab: the person's input addressed by rrweb mirror node id, run on that node in the original tab */
  personInput?: ((input: PersonInput) => Promise<void>) | undefined;
  /** lay the page out at the showing window's size instead of the starting size (issue #135) */
  setViewport?: ((width: number, height: number) => Promise<void>) | undefined;
  close(): void;
}

export interface PageEvents {
  /** each frame the browser draws of the page */
  readonly onFrame: (frame: ControlFrame) => void;
  /** one rrweb event recorded in the page, by the shared DOM-mirror recorder (dom-mirror.ts) */
  readonly onRrweb?: ((event: unknown) => void) | undefined;
  /** the page or its browser ended without being closed */
  readonly onExit: () => void;
}

export interface PageOptions {
  /** an empty profile of the page's own, gone with it, instead of the instance's profile */
  readonly fresh?: boolean | undefined;
  /** the built-in browser instance (its panel's ID) whose own profile the page uses; none is the shared legacy one */
  readonly instance?: string | undefined;
}

export type OpenPage = (events: PageEvents, options?: PageOptions) => Promise<ControlledPage>;

/** The one shared profile folder earlier releases kept, in Ovis's state folder; PanelBrowsers migrates it. */
export const AGENT_BROWSER_DIR = "agent-browser";
/** Where each instance's own profile lives, in Ovis's state folder: one folder per instance, named by its ID. */
export const AGENT_BROWSERS_DIR = "agent-browsers";
const LOAD_WAIT_MS = 30_000;
/**
 * How long the acknowledgement of a frame is held back. Chrome sends FRAMES_AHEAD frames that wait for theirs and drops
 * what it draws meanwhile, so this bounds how fast a page that scrolls or animates is shown. At 100 ms an animated page
 * measured about 26 frames a second with an 84 ms p95 frame gap through this path, which read as choppy motion; at 50 ms
 * it measured 45 frames a second with a 35 ms p95 gap (issue #130). At the page's own rate (up to 60) the frames'
 * decoding, here and in the window that shows them, took turns with the terminal and doubled its slowest key echoes, so
 * the acknowledgement is still held back rather than sent at once. At 25 ms the same fixture measured about 58 frames a
 * second with a 32 ms p95 gap and a 14 ms median scroll-to-frame latency, against 45 frames, 36 ms and 19 ms at 50 ms
 * (issue #143).
 */
const FRAME_GAP_MS = 25;
const FRAMES_AHEAD = 3;
// The frame is shown at panel size, often wider than the logical viewport and on a scaled
// display: at scale 1 and quality 60 it was upscaled into blur (issue #117). Rendering at
// twice the logical size keeps the same layout and input coordinates, with a sharper frame.
export const FRAME_SCALE = 2;
const FRAME = { format: "jpeg", quality: 82 };
const CALL_WAIT_MS = 30_000;
/** How long an agent's own call waits (agent-cdp.ts): its tool sets its own waits, which may be longer than this server's. */
const AGENT_CALL_WAIT_MS = 10 * 60_000;
/** How long a browser asked to close has to write its profile out before it is killed. */
const CLOSE_WAIT_MS = 5_000;
/** How long the last words of a browser that ended as it started are waited for: they say why it did. */
const LAST_WORDS_MS = 500;
/** What Chrome keeps in a profile while it runs on it: who has it, and the socket and cookie another start reaches it by. */
const PROFILE_LOCK = "SingletonLock";
const PROFILE_SOCKET = "SingletonSocket";
const PROFILE_COOKIE = "SingletonCookie";
/**
 * The code Chrome ends with when it leaves the profile to the browser that has it (its RESULT_CODE_PROFILE_IN_USE):
 * measured for a browser that runs on this PC, and for a lock that names another PC.
 */
const PROFILE_IN_USE = 21;

let chromeFound: { key: string; chrome: string | null } | null = null;

/** Where Chrome, Chromium, Edge or Brave is on this PC: OVIS_CHROME_PATH when set, else the usual places. */
export function findChrome(env: NodeJS.ProcessEnv = process.env): string | null {
  // asked on every browser start, and the PATH search behind it is not free on Windows: the answer only changes
  // with the settings it reads, so it is kept for those
  const key = JSON.stringify([process.platform, env["OVIS_CHROME_PATH"] ?? "", env["PATH"] ?? "", env["ProgramFiles"] ?? "", env["ProgramFiles(x86)"] ?? "", env["LOCALAPPDATA"] ?? "", env["HOME"] ?? ""]);
  if (chromeFound?.key === key) return chromeFound.chrome;
  const chrome = findChromeUncached(env);
  chromeFound = { key, chrome };
  return chrome;
}

function findChromeUncached(env: NodeJS.ProcessEnv): string | null {
  const named = env["OVIS_CHROME_PATH"];
  if (named) return existsSync(named) ? named : null;
  for (const name of ["google-chrome-stable", "google-chrome", "chromium-browser", "chromium", "brave-browser", "microsoft-edge", "chrome"]) {
    const found = Bun.which(name);
    if (found) return found;
  }
  const programs = [env["ProgramFiles"], env["ProgramFiles(x86)"], env["LOCALAPPDATA"]].filter((dir): dir is string => dir !== undefined);
  const places = process.platform === "darwin"
    ? ["Google Chrome.app/Contents/MacOS/Google Chrome", "Chromium.app/Contents/MacOS/Chromium", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Brave Browser.app/Contents/MacOS/Brave Browser"]
      .flatMap((app) => [join("/Applications", app), join(env["HOME"] ?? "", "Applications", app)])
    : process.platform === "win32"
      ? programs.flatMap((dir) => [join(dir, "Google", "Chrome", "Application", "chrome.exe"), join(dir, "Microsoft", "Edge", "Application", "msedge.exe")])
      : [];
  return places.find((place) => existsSync(place)) ?? null;
}

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" }, Tab: { code: "Tab", keyCode: 9 }, Space: { code: "Space", keyCode: 32, text: " " },
  Backspace: { code: "Backspace", keyCode: 8 }, Delete: { code: "Delete", keyCode: 46 }, Escape: { code: "Escape", keyCode: 27 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 }, ArrowUp: { code: "ArrowUp", keyCode: 38 }, ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 }, Home: { code: "Home", keyCode: 36 }, End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 }, PageDown: { code: "PageDown", keyCode: 34 },
};

interface Message { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code?: number; message: string; data?: unknown }; sessionId?: string }
type Listener = (params: Record<string, unknown>) => void;

/** The DevTools Protocol over Chrome's pipe: messages are JSON, each ended by a NUL byte; an event is heard by its session. */
class Pipe {
  private next = 0;
  private buffer = "";
  private readonly waiting = new Map<number, { answer(message: Message): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly listeners = new Map<string, Set<Listener>>();
  /** what hears every event, whatever its session (PageWire.listen) */
  private readonly taps = new Set<(event: CdpEvent) => void>();
  private ended: Error | null = null;

  constructor(private readonly output: Writable, input: Readable) {
    // a write to a browser that is already gone fails. Its end, heard next, is what refuses the calls: the failed write
    // is no error of the host's own
    output.on("error", () => undefined);
    input.setEncoding("utf8");
    input.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (let at = this.buffer.indexOf("\0"); at >= 0; at = this.buffer.indexOf("\0")) {
        const text = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        let message: Message;
        // Chrome is trusted, but one bad message must not take the host down: it is left out
        try { message = JSON.parse(text) as Message; } catch { continue; }
        this.receive(message);
      }
    });
  }

  private receive(message: Message): void {
    if (message.id !== undefined) {
      const call = this.waiting.get(message.id);
      if (call === undefined) return;
      this.waiting.delete(message.id);
      clearTimeout(call.timer);
      call.answer(message);
      return;
    }
    if (message.method === undefined) return;
    const params = message.params ?? {};
    if (this.taps.size > 0) {
      const event: CdpEvent = message.sessionId === undefined ? { method: message.method, params } : { method: message.method, params, sessionId: message.sessionId };
      for (const tap of [...this.taps]) tap(event);
    }
    for (const listener of [...this.listeners.get(`${message.sessionId ?? ""}\n${message.method}`) ?? []]) listener(params);
  }

  /** Sends a call; `answer` hears its answer, or the error that stands for one, as soon as it comes. Its number, or null. */
  private send(method: string, params: Record<string, unknown>, sessionId: string | undefined, waitMs: number, answer: (message: Message) => void): number | null {
    if (this.ended) {
      answer({ error: { message: this.ended.message } });
      return null;
    }
    const id = ++this.next;
    const timer = setTimeout(() => {
      this.waiting.delete(id);
      answer({ error: { message: `${method} got no answer` } });
    }, waitMs);
    this.waiting.set(id, { answer, timer });
    this.output.write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
    return id;
  }

  /** A call to the browser, or with `sessionId` to that page. */
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => this.send(method, params, sessionId, CALL_WAIT_MS, (message) => {
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result ?? {});
    }));
  }

  /**
   * An agent's own call (PageWire.forward): Chrome's answer as it gave it, heard before the events that follow it, as
   * a client of Chrome's own would hear them. The function returned drops the call, its wait with it.
   */
  forward(method: string, params: Record<string, unknown>, sessionId: string, answer: (reply: CdpReply) => void): () => void {
    const id = this.send(method, params, sessionId, AGENT_CALL_WAIT_MS, ({ error, result }) => answer(error
      ? { error: { code: error.code ?? -32000, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } }
      : { result: result ?? {} }));
    return () => {
      const call = id === null ? undefined : this.waiting.get(id);
      if (id === null || call === undefined) return;
      clearTimeout(call.timer);
      this.waiting.delete(id);
    };
  }

  /** Every event, whatever its session. */
  tap(listener: (event: CdpEvent) => void): () => void {
    this.taps.add(listener);
    return () => this.taps.delete(listener);
  }

  /** The browser's events, or with `sessionId` that page's. */
  on(method: string, listener: Listener, sessionId?: string): () => void {
    const key = `${sessionId ?? ""}\n${method}`;
    const set = this.listeners.get(key) ?? new Set();
    set.add(listener);
    this.listeners.set(key, set);
    return () => set.delete(listener);
  }

  end(error: Error): void {
    this.ended ??= error;
    for (const [id, call] of this.waiting) {
      clearTimeout(call.timer);
      this.waiting.delete(id);
      call.answer({ error: { message: error.message } });
    }
  }
}

/** The page's own events for one load: resolves at its `load` (or its document, with `wait`), rejects when it did not. */
function loaded(pipe: Pipe, sessionId: string, signal?: AbortSignal, wait: "load" | "domcontentloaded" | "commit" = "load"): { promise: Promise<void>; stop(): void } {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => reject(new Error("the page did not finish loading")), LOAD_WAIT_MS);
  const off = pipe.on(wait === "load" ? "Page.loadEventFired" : "Page.domContentEventFired", () => resolve(), sessionId);
  const abort = (): void => reject(new Error("the wait for the page was stopped"));
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const stop = (): void => { clearTimeout(timer); off(); signal?.removeEventListener("abort", abort); };
  void promise.then(stop, stop);
  return { promise, stop };
}

/** The agent's browser while it runs: its pipe, and the end of each page in it, heard when the browser ends on its own. */
interface Running {
  readonly pipe: Pipe;
  readonly gone: Promise<void>;
  readonly exits: Set<() => void>;
  /** asks it to close, and kills it if it has not within CLOSE_WAIT_MS */
  close(): void;
}

/** Where a link in the profile points, or null where there is none by that name. */
function linkIn(profile: string, name: string): string | null {
  try { return readlinkSync(join(profile, name)); } catch { return null; }
}

/** The lock Chrome writes on the profile it runs on: the PC's name, as `gethostname` gives it, and its own process number. */
const lockOf = (pid: number): string => `${hostname()}-${pid}`;

/**
 * Takes away what the browser `pid` left in the profile when it ended without closing (it was killed, or it crashed):
 * its lock, and the socket it kept for the profile, with that socket's folder in the temp folder. A browser that
 * closed took them away itself. Left there, they are the next start's to judge, by the PC's name and that process
 * number: under another name Chrome refuses the profile until someone deletes the lock, and a process of Chrome's own
 * name that has the number by then is waited on for 20 s and killed.
 *
 * Nothing is taken unless the lock reads as that browser's own, in full. Any other lock is another browser's, and so
 * are the socket and the cookie beside it: a browser on a PC that shares this folder may well have the same number.
 */
function clearLock(profile: string, pid: number): void {
  if (linkIn(profile, PROFILE_LOCK) !== lockOf(pid)) return;
  const socket = linkIn(profile, PROFILE_SOCKET);
  const folder = socket !== null && basename(socket) === PROFILE_SOCKET ? dirname(socket) : null;
  try {
    for (const name of [PROFILE_SOCKET, PROFILE_COOKIE, PROFILE_LOCK]) rmSync(join(profile, name), { force: true });
    if (folder !== null) for (const name of [PROFILE_SOCKET, PROFILE_COOKIE]) rmSync(join(folder, name), { force: true });
  } catch (error) {
    console.warn(`Could not clear what the agent's browser left in ${profile}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (folder === null) return;
  // the folder Chrome made for its socket held those two alone: with anything else in it, it is not this browser's to remove
  try { rmdirSync(folder); } catch { /* it stays */ }
}

/** A process-local override. Never pass credentials, paths or arbitrary flags through to Chrome. */
export function browserProxy(value = process.env["OVIS_BROWSER_PROXY"]): string | null {
  if (!value) return null;
  const url = URL.parse(value);
  if (!url || !["http:", "https:", "socks5:"].includes(url.protocol) || !url.hostname || url.username || url.password
    || url.search || url.hash || (url.pathname && url.pathname !== "/")) throw new Error("Invalid OVIS_BROWSER_PROXY.");
  return `${url.protocol}//${url.host}`;
}

/** Cold-start segments, for whoever is measuring them: OVIS_BROWSER_TIMING=1 logs each start and tab setup. */
const timing = (): boolean => process.env["OVIS_BROWSER_TIMING"] === "1";
const since = (from: number): number => Math.round(performance.now() - from);

async function startBrowser(profile: string): Promise<Running> {
  const began = performance.now();
  const chrome = findChrome();
  if (chrome === null) throw new Error("no Chrome, Chromium, Edge or Brave found (set OVIS_CHROME_PATH)");
  // the profile holds the agent's sign-ins: this user's alone, a folder made by an earlier release or by hand included
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(profile, 0o700);
  const proxy = browserProxy();
  const args = [
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    // An interactive host may opt in to the visible browser for normal sign-in and verification.
    ...(process.env["OVIS_BROWSER_HEADED"] === "1" ? [] : ["--headless=new"]),
    "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update", "--mute-audio",
    // every agent's page stays a page in front, whatever windows it opens: none of its input or drawing is held back
    "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling",
    `--window-size=${CONTROL_VIEWPORT.width},${CONTROL_VIEWPORT.height}`,
    // On Linux Chrome asks the desktop keyring for the key it locks cookies with, and starts no request until it has an
    // answer: a keyring that is locked, or that no one can unlock on a PC with no screen, held every page at about:blank
    // with each read and load timing out. The key is then Chrome's own, and the profile folder (0700) is what guards it.
    ...(process.platform === "linux" ? ["--password-store=basic"] : []),
    ...(process.env["OVIS_BROWSER_NO_SANDBOX"] === "1" ? ["--no-sandbox"] : []),
    "about:blank",
  ];
  const child: ChildProcess = spawn(chrome, args, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  // a process that could not be started reports `error` and may never report `exit`
  let failed: (Error & { code?: string }) | undefined;
  let code: number | null | undefined;
  const gone = new Promise<void>((resolve) => { child.once("exit", (exitCode) => { code = exitCode; resolve(); }); child.once("error", (error) => { failed = error; resolve(); }); });
  const [output, input] = [child.stdio[3], child.stdio[4]];
  if (output === null || output === undefined || input === null || input === undefined) {
    await gone;
    throw new Error(`the browser could not be started (${failed?.code ?? "no pipe"})`, { cause: failed });
  }
  let said = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { said = (said + chunk).slice(-4_000); });
  const saidAll = new Promise<void>((resolve) => { if (child.stderr) child.stderr.once("end", () => resolve()); else resolve(); });
  const pipe = new Pipe(output as Writable, input as Readable);
  const exits = new Set<() => void>();
  let closing = false;
  let ended = false;
  void gone.then(() => {
    ended = true;
    pipe.end(new Error("the browser ended"));
    if (child.pid !== undefined) clearLock(profile, child.pid);
    if (!closing) for (const exit of [...exits]) exit();
  });
  const close = (): void => {
    if (closing) return;
    closing = true;
    // Asked over its pipe, the browser closes as it does by hand: its profile is written out, and its lock and socket
    // go with it. A SIGTERM is a session's end to Chrome on Linux, which then leaves at once with both left behind,
    // and on Windows it ends the browser with nothing written.
    void pipe.call("Browser.close").catch(() => undefined);
    const killer = setTimeout(() => child.kill("SIGKILL"), CLOSE_WAIT_MS);
    killer.unref();
    void gone.then(() => clearTimeout(killer));
  };
  try {
    // its answer, or null from a browser that ended before it gave one: its end is what refuses the call. Target
    // discovery is asked in the same breath: the pipe carries the calls in order, so waiting for one answer before
    // sending the next only adds the wait between them
    const discovering = pipe.call("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);
    const started = await pipe.call("Target.getTargets").catch((error: unknown) => { if (ended) return null; throw error; });
    if (started === null) {
      // what it said last may still be on its way when its end is heard
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, LAST_WORDS_MS);
        void saidAll.then(() => { clearTimeout(timer); resolve(); });
      });
      if (/No usable sandbox/.test(said)) throw new Error("Chrome has no usable sandbox here; set OVIS_BROWSER_NO_SANDBOX=1 to run the agent's browser without one");
      // By that code Chrome left the profile to the browser that has it. Its own lock, had it written one, went as it
      // ended (clearLock): the lock on the profile is that browser's. Without the code a lock there says nothing: one
      // a browser of this PC left behind gives way to the next start, and is still there if that start failed first
      const theirs = code === PROFILE_IN_USE ? linkIn(profile, PROFILE_LOCK) : null;
      throw new Error(theirs === null ? "the browser ended as it started" : `another browser has the agent profile (its lock ${join(profile, PROFILE_LOCK)} reads ${theirs})`);
    }
    await discovering;
  } catch (error) {
    close();
    await gone;
    throw error;
  }
  if (timing()) console.warn(`[browser-timing] process+profile ready in ${since(began)}ms`);
  return { pipe, gone, exits, close };
}

/** A tab of the running browser for one control; `released` is told once it is closed. */
async function openTab(running: Running, { onFrame, onRrweb, onExit }: PageEvents, fresh: boolean, released: () => void): Promise<ControlledPage> {
  const { pipe } = running;
  const offs: (() => void)[] = [];
  /** the windows the page opened, and theirs: closed with it */
  const opened = new Set<string>();
  let context: string | undefined;
  let targetId = "";
  let sessionId = "";
  let closed = false;
  const exit = (): void => { if (!closed) onExit(); };
  const teardown = (): void => {
    if (closed) return;
    closed = true;
    running.exits.delete(exit);
    for (const off of offs) off();
    for (const id of [...opened, ...(targetId === "" ? [] : [targetId])]) void pipe.call("Target.closeTarget", { targetId: id }).catch(() => undefined);
    if (context !== undefined) void pipe.call("Target.disposeBrowserContext", { browserContextId: context }).catch(() => undefined);
  };
  try {
    if (fresh) context = (await pipe.call("Target.createBrowserContext"))["browserContextId"] as string;
    targetId = (await pipe.call("Target.createTarget", { url: "about:blank", ...(context === undefined ? {} : { browserContextId: context }) }))["targetId"] as string;
    // a window the page opens comes in front of it; the agent's page is brought back, as the one it drives
    offs.push(pipe.on("Target.targetCreated", (params) => {
      const info = params["targetInfo"] as { targetId: string; type: string; openerId?: string };
      if (info.type !== "page" || info.openerId === undefined || (info.openerId !== targetId && !opened.has(info.openerId))) return;
      opened.add(info.targetId);
      void pipe.call("Page.bringToFront", {}, sessionId).catch(() => undefined);
    }));
    // the page closed itself or crashed: there is no page left to drive
    const ended = (params: Record<string, unknown>): void => {
      opened.delete(params["targetId"] as string);
      if (params["targetId"] === targetId) exit();
    };
    offs.push(pipe.on("Target.targetDestroyed", ended), pipe.on("Target.targetCrashed", ended));
    sessionId = (await pipe.call("Target.attachToTarget", { targetId, flatten: true }))["sessionId"] as string;
    const call = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => pipe.call(method, params, sessionId);
    // The page lays out at the showing window's size (issue #135); until a window reports
    // one, and for an agent's page nobody shows, it keeps the starting size.
    let viewport: { width: number; height: number } = { ...CONTROL_VIEWPORT };
    const setView = () => call("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: FRAME_SCALE, mobile: false });
    // sent together, in this order over the pipe: each is independent, and awaiting one before sending the next
    // only serialises their waits on a cold start's critical path
    await Promise.all([
      call("Page.enable"),
      call("Runtime.enable"),
      call("Emulation.setFocusEmulationEnabled", { enabled: true }),
      setView(),
      call("Page.setLifecycleEventsEnabled", { enabled: true }).catch(() => undefined),
    ]);
    // The DOM mirror (issue #152): the shared recorder is injected into an isolated
    // world on every new document, so navigation and reload re-record a fresh
    // Meta + FullSnapshot by themselves. Its events return over a Runtime binding
    // added to each new mirror world as the browser announces it; the recorder
    // queues until the binding lands.
    let mirrorContext: number | undefined;
    const mirrorEvaluate = async (expression: string): Promise<unknown> => {
      const answer = await call("Runtime.evaluate", {
        expression, returnByValue: true, awaitPromise: true,
        ...(mirrorContext === undefined ? {} : { contextId: mirrorContext }),
      });
      if (answer["exceptionDetails"] !== undefined) throw new Error("the mirror refused the input");
      return (answer["result"] as { value?: unknown }).value;
    };
    offs.push(
      pipe.on("Runtime.executionContextCreated", (params) => {
        const context = params["context"] as { id: number; name?: string; auxData?: { frameId?: string; isDefault?: boolean } };
        // the mirror world exists in every frame; only the main frame's records
        if (context.name !== MIRROR_WORLD || context.auxData?.frameId !== targetId) return;
        mirrorContext = context.id;
        void call("Runtime.addBinding", { name: MIRROR_BINDING, executionContextId: context.id }).catch(() => undefined);
      }, sessionId),
      pipe.on("Runtime.executionContextDestroyed", (params) => {
        if (params["executionContextId"] === mirrorContext) mirrorContext = undefined;
      }, sessionId),
      pipe.on("Runtime.bindingCalled", (params) => {
        if (params["name"] !== MIRROR_BINDING || typeof params["payload"] !== "string") return;
        let events: unknown;
        try { events = JSON.parse(params["payload"]); } catch { return; }
        if (!Array.isArray(events)) return;
        for (const event of events) onRrweb?.(event);
      }, sessionId),
    );
    await call("Page.addScriptToEvaluateOnNewDocument", { source: mirrorScript(), worldName: MIRROR_WORLD });
    let url = "about:blank";
    let title = "";
    const look = async (): Promise<void> => {
      const answer = await call("Runtime.evaluate", { expression: "[location.href, document.title]", returnByValue: true });
      [url, title] = (answer["result"] as { value: [string, string] }).value;
    };
    // the browser tells of each change of the page's address and title (setDiscoverTargets), whoever made it: an agent's
    // own DevTools Protocol connection, or the page itself
    offs.push(pipe.on("Target.targetInfoChanged", (params) => {
      const info = params["targetInfo"] as { targetId: string; url?: unknown; title?: unknown };
      if (info.targetId !== targetId) return;
      if (typeof info.url === "string") url = info.url;
      if (typeof info.title === "string") title = info.title;
    }));
    let last = "";
    const show = (data: string, width: number, height: number): void => {
      if (data === last) return;
      last = data;
      onFrame({ data: `data:image/jpeg;base64,${data}`, width, height });
    };
    /** the frames that wait for their acknowledgement, and whether Chrome may have dropped what it drew after them */
    let waiting = 0;
    let crowded = false;
    const recovery = new FrameRecovery(2 * FRAME_GAP_MS, async () => {
      crowded = false;
      return (await call("Page.captureScreenshot", FRAME))["data"] as string;
    }, data => show(data, viewport.width * FRAME_SCALE, viewport.height * FRAME_SCALE));
    let mainPainted = false;
    offs.push(
      () => recovery.close(),
      pipe.on("Page.frameNavigated", ({ frame, type }) => {
        if ((frame as { id: string }).id !== targetId) return;
        mainPainted = false;
        crowded = false;
        recovery.navigate(type === "BackForwardCacheRestore");
      }, sessionId),
      pipe.on("Page.lifecycleEvent", ({ name, frameId }) => {
        if (name !== "firstPaint" || (mainPainted && frameId !== targetId)) return;
        mainPainted = true;
        recovery.paint();
      }, sessionId),
      pipe.on("Page.loadEventFired", () => recovery.loaded(), sessionId),
    );
    offs.push(pipe.on("Page.screencastFrame", (params) => {
      const data = params["data"] as string;
      const metadata = params["metadata"] as { deviceWidth: number; deviceHeight: number };
      waiting += 1;
      // frames that show nothing new take their places too; a busy server may never see three wait at once
      crowded ||= waiting === FRAMES_AHEAD || (waiting > 1 && data !== last);
      recovery.frame(data !== last, crowded);
      show(data, metadata.deviceWidth, metadata.deviceHeight);
      setTimeout(() => {
        waiting -= 1;
        void call("Page.screencastFrameAck", { sessionId: params["sessionId"] }).catch(() => undefined);
      }, FRAME_GAP_MS);
    }, sessionId));
    const startCast = () => call("Page.startScreencast", { ...FRAME, maxWidth: viewport.width * FRAME_SCALE, maxHeight: viewport.height * FRAME_SCALE });
    await startCast();
    running.exits.add(exit);
    const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) => call("Input.dispatchMouseEvent", { type, x, y, ...extra });
    const key = async (pressed: string): Promise<void> => {
      const named = KEYS[pressed];
      const down = named === undefined
        ? { key: pressed, text: pressed, unmodifiedText: pressed }
        : { key: pressed === "Space" ? " " : pressed, code: named.code, windowsVirtualKeyCode: named.keyCode, ...(named.text === undefined ? {} : { text: named.text, unmodifiedText: named.text }) };
      await call("Input.dispatchKeyEvent", { type: down.text === undefined ? "rawKeyDown" : "keyDown", ...down });
      await call("Input.dispatchKeyEvent", { type: "keyUp", ...down, text: undefined, unmodifiedText: undefined });
    };
    const wire: PageWire = {
      targetId,
      attach: async () => (await pipe.call("Target.attachToTarget", { targetId, flatten: true }))["sessionId"] as string,
      detach: (session) => {
        void pipe.call("Target.detachFromTarget", { sessionId: session }).catch(() => undefined);
        // a session that had set the view's size takes this server's with it as it ends
        void setView().catch(() => undefined);
      },
      forward: (method, params, session, answer) => pipe.forward(method, params, session, answer),
      stopLoading: () => void call("Page.stopLoading").catch(() => undefined),
      listen: (listener) => pipe.tap(listener),
      version: () => pipe.call("Browser.getVersion"),
      info: async () => (await pipe.call("Target.getTargetInfo", { targetId }))["targetInfo"] as Record<string, unknown>,
    };
    return {
      targetId,
      wire,
      url: () => url,
      title: () => title,
      async navigate(to, signal, wait) {
        const load = loaded(pipe, sessionId, signal, wait);
        // the person took the page: the load is stopped, and its answer (a slow server's headers) is not waited for
        const stopped = new Promise<never>((_, reject) => {
          const stop = (): void => { void call("Page.stopLoading").catch(() => undefined); reject(new Error("the wait for the page was stopped")); };
          if (signal?.aborted) stop();
          else signal?.addEventListener("abort", stop, { once: true });
        });
        stopped.catch(() => undefined);
        const asked = call("Page.navigate", { url: to });
        asked.catch(() => undefined);
        const answer = await Promise.race([asked, stopped]).catch((error: unknown) => { load.stop(); throw error; });
        if (typeof answer["errorText"] === "string" && answer["errorText"] !== "") {
          load.stop();
          await look().catch(() => undefined);
          throw new Error(answer["errorText"]);
        }
        // a change of the address within the same document fires no load, and a commit wait is already over:
        // the navigation has committed, which is all that was asked
        if (answer["loaderId"] === undefined || wait === "commit") load.stop();
        else await load.promise;
        await look();
      },
      async evaluate(script) {
        const answer = await call("Runtime.evaluate", { expression: script, returnByValue: true, awaitPromise: true });
        if (answer["exceptionDetails"] !== undefined) throw new Error("the page's script failed");
        return (answer["result"] as { value?: unknown }).value;
      },
      async click(x, y, beforePress) {
        await mouse("mouseMoved", x, y);
        beforePress?.();
        await mouse("mousePressed", x, y, { button: "left", clickCount: 1 });
        await mouse("mouseReleased", x, y, { button: "left", clickCount: 1 });
        await look().catch(() => undefined);
      },
      async type(text) {
        await call("Input.insertText", { text });
      },
      async press(pressed) {
        await key(pressed);
        await look().catch(() => undefined);
      },
      async scroll(dx, dy) {
        await mouse("mouseWheel", viewport.width / 2, viewport.height / 2, { deltaX: dx, deltaY: dy });
      },
      async screenshot() {
        return (await call("Page.captureScreenshot", { format: "png" }))["data"] as string;
      },
      async requestSnapshot() {
        await mirrorEvaluate("globalThis.__ovisMirror?.restart()");
      },
      // Node-addressed input from the replay: the recorder resolves the rrweb node
      // id in the page, and the act itself is trusted CDP input at that node where
      // the browser can give it (click, keys, text), so the page sees a real user.
      async personInput(input) {
        const action = JSON.stringify(input);
        if (input.kind === "click") {
          const at = await mirrorEvaluate(`globalThis.__ovisMirror?.nodeRect(${action})`) as { x: number; y: number } | null;
          if (!at) throw new Error("Unavailable");
          await mouse("mouseMoved", at.x, at.y);
          await mouse("mousePressed", at.x, at.y, { button: "left", clickCount: 1 });
          await mouse("mouseReleased", at.x, at.y, { button: "left", clickCount: 1 });
          await look().catch(() => undefined);
        } else if (input.kind === "scroll") {
          await mirrorEvaluate(`globalThis.__ovisMirror?.scrollAction(${action})`);
        } else if (input.kind === "text") {
          await mirrorEvaluate(`globalThis.__ovisMirror?.focus(${action})`);
          await call("Input.insertText", { text: input.text });
        } else if (input.kind === "press") {
          await mirrorEvaluate(`globalThis.__ovisMirror?.focus(${action})`);
          await key(input.key);
          await look().catch(() => undefined);
        }
      },
      async setViewport(width, height) {
        const next = {
          width: Math.min(MAX_VIEWPORT.width, Math.max(MIN_VIEWPORT.width, Math.round(width))),
          height: Math.min(MAX_VIEWPORT.height, Math.max(MIN_VIEWPORT.height, Math.round(height))),
        };
        if (next.width === viewport.width && next.height === viewport.height) return;
        viewport = next;
        await setView();
        // The cast was capped at the old size; restart it at the new one so frames are
        // drawn at the size the page now lays out at, not scaled from the old cap.
        await call("Page.stopScreencast").catch(() => undefined);
        await startCast();
      },
      close() {
        if (closed) return;
        teardown();
        released();
      },
    };
  } catch (error) {
    teardown();
    throw error;
  }
}

/**
 * The agent's browser on this PC, on the agent profile in `profile`: started for the first page asked of it and closed
 * after an optional grace period with no pages. A browser being closed is waited for before the next one starts, as both would take
 * the same profile.
 */
export class AgentBrowser {
  private current: Promise<Running> | null = null;
  private previous: Promise<void> = Promise.resolve();
  /** the pages open or being opened, in whichever browser */
  private pages = 0;

  private idle: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly profile: string, private readonly idleMs = 0) {}

  /**
   * Starts the browser now, with no page in it, so the first page asked for does not pay the process and profile
   * start (a cold start) on the click that opens it. It closes again after the idle grace period, as after a page.
   * A browser that cannot start is not an error here: the first page asked for is refused with the reason, as ever.
   */
  warm(): void {
    if (this.current !== null) return;
    void this.running().catch(() => undefined);
    this.releaseIdle();
  }

  private releaseIdle(): void {
    if (this.pages > 0 || this.current === null) return;
    if (this.idleMs > 0) {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => this.stop(), this.idleMs);
      this.idle.unref();
    } else this.stop();
  }

  private running(): Promise<Running> {
    if (this.current === null) {
      const starting = this.previous.then(() => startBrowser(this.profile));
      this.current = starting;
      // a browser that ended on its own, or never started, is not asked again
      void starting.then((running) => running.gone, () => undefined).then(() => { if (this.current === starting) this.current = null; });
    }
    return this.current;
  }

  private release(): void {
    this.pages -= 1;
    this.releaseIdle();
  }

  /** Host shutdown must flush the profile even when the last tab just closed. */
  stop(): void {
    clearTimeout(this.idle);
    if (!this.current) return;
    const closing = this.current;
    this.current = null;
    this.previous = closing.then((running) => { running.close(); return running.gone; }, () => undefined);
  }

  /** Closes the browser and waits until it is gone, so its profile can be removed or handed over. */
  async shutdown(): Promise<void> {
    this.stop();
    await this.previous;
  }

  readonly openPage: OpenPage = async (events, options) => {
    const began = performance.now();
    clearTimeout(this.idle);
    this.pages += 1;
    try {
      const page = await openTab(await this.running(), events, options?.fresh === true, () => this.release());
      if (timing()) console.warn(`[browser-timing] tab ready in ${since(began)}ms`);
      return page;
    } catch (error) {
      this.release();
      throw error;
    }
  };
}

const INSTANCE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Every built-in browser instance's own browser and profile, in Ovis's state folder: instance `<id>` runs on
 * `agent-browsers/<id>`, so two instances are two browsers — separate cookies, sign-ins and site storage, kept
 * while the instance exists and removed with it (`forget`). A page asked for with no instance uses the one shared
 * legacy profile (`agent-browser`), as earlier releases did for every page.
 *
 * The legacy profile holds the sign-ins made before instances had profiles of their own, so it is not thrown
 * away: `legacyInstance` — the oldest instance that already existed when this host started, or null where none
 * did — is the one instance that inherits it, by renaming it to that instance's folder the first time that
 * instance's browser is asked for (or, with no such instance, the first instance asked for at all). Every other
 * instance starts with a profile of its own, empty. Where the rename cannot be done (a browser of an earlier
 * host still has the folder), that instance simply keeps running on the legacy folder itself.
 */
export class PanelBrowsers {
  private readonly browsers = new Map<string, AgentBrowser>();
  private readonly forgetting = new Set<Promise<void>>();
  /** instances whose profile folder is being handed over (holdInstance): no page or prewarm starts a browser on it */
  private readonly held = new Set<string>();
  private stopped = false;
  private readonly legacy: AgentBrowser;
  /** the instance that inherited the legacy profile, once one has, and the folder it runs on; no other may */
  private claimed: { instance: string; profile: string } | null = null;

  constructor(private readonly stateDir: string, private readonly idleMs = 0, private readonly legacyInstance: string | null = null) {
    this.legacy = new AgentBrowser(join(stateDir, AGENT_BROWSER_DIR), idleMs);
  }

  /** The profile folder `instance` runs on, inheriting the legacy profile where this instance is the one to. */
  profileFor(instance: string): string {
    if (!INSTANCE_ID.test(instance)) throw new Error(`not a browser instance id: ${instance}`);
    const own = join(this.stateDir, AGENT_BROWSERS_DIR, instance);
    if (this.claimed?.instance === instance) return this.claimed.profile;
    if (existsSync(own) || this.claimed !== null) return own;
    if (this.legacyInstance !== null && this.legacyInstance !== instance) return own;
    const legacy = join(this.stateDir, AGENT_BROWSER_DIR);
    if (!existsSync(legacy)) return own;
    try {
      mkdirSync(join(this.stateDir, AGENT_BROWSERS_DIR), { recursive: true, mode: 0o700 });
      renameSync(legacy, own);
      this.claimed = { instance, profile: own };
      return own;
    } catch {
      // still held by an earlier host's browser: this instance runs on the legacy folder itself, and no other
      // instance is given it
      this.claimed = { instance, profile: legacy };
      return legacy;
    }
  }

  private browserFor(instance: string): AgentBrowser {
    let browser = this.browsers.get(instance);
    if (browser === undefined) {
      browser = new AgentBrowser(this.profileFor(instance), this.idleMs);
      this.browsers.set(instance, browser);
    }
    return browser;
  }

  readonly openPage: OpenPage = (events, options) => {
    if (options?.instance !== undefined && this.held.has(options.instance)) {
      return Promise.reject(new Error("This panel's browser profile is being replaced by an imported Chrome profile. Wait for the import to finish, then open the page again."));
    }
    return options?.instance === undefined ? this.legacy.openPage(events, options) : this.browserFor(options.instance).openPage(events, options);
  };

  /**
   * Holds `instance`'s profile folder against a new browser while it is handed over (chrome-profile-import.ts):
   * pages asked of it are refused and prewarming skips it, so nothing starts Chrome on a folder being replaced
   * under it. False where the instance is held already — one hand-over at a time. `releaseInstance` ends the hold.
   */
  holdInstance(instance: string): boolean {
    if (!INSTANCE_ID.test(instance) || this.held.has(instance)) return false;
    this.held.add(instance);
    return true;
  }

  releaseInstance(instance: string): void {
    this.held.delete(instance);
  }

  /** Starts `instance`'s browser ahead of its first page (AgentBrowser.warm), so opening it is not a cold start. */
  prewarm(instance: string): void {
    if (this.stopped || this.held.has(instance) || !INSTANCE_ID.test(instance)) return;
    this.browserFor(instance).warm();
  }

  /**
   * Closes `instance`'s browser and waits until it is gone, keeping its profile folder exactly as it is, so the
   * folder can be handed over — replaced by an imported Chrome profile (chrome-profile-import.ts, issue #153) —
   * and the next page asked of the instance starts a browser on whatever the folder then holds. Unlike `forget`
   * nothing is removed. An instance with no browser running is already shut down. A legacy claim the instance
   * held is let go with its browser: the folder it runs on next is its own `agent-browsers/<id>` (which an import
   * has just filled, or which inherits the legacy profile as `profileFor` would have it), never a legacy folder
   * an import did not touch.
   */
  async shutdownInstance(instance: string): Promise<void> {
    if (!INSTANCE_ID.test(instance)) return;
    const browser = this.browsers.get(instance);
    this.browsers.delete(instance);
    if (this.claimed?.instance === instance) this.claimed = null;
    if (browser !== undefined) await browser.shutdown();
  }

  /**
   * The instance is gone: its browser is closed and its profile removed, sign-ins and all, so nothing of it is
   * left for a later instance to inherit. The legacy profile goes with it where this instance was the one to
   * inherit it and had not yet.
   */
  forget(instance: string): Promise<void> {
    const done = this.forgetNow(instance);
    this.forgetting.add(done);
    void done.catch(() => undefined).finally(() => this.forgetting.delete(done));
    return done;
  }

  private async forgetNow(instance: string): Promise<void> {
    if (!INSTANCE_ID.test(instance)) return;
    const browser = this.browsers.get(instance);
    this.browsers.delete(instance);
    if (browser !== undefined) {
      await browser.shutdown();
      rmSync(browser.profile, { recursive: true, force: true });
      if (this.claimed?.instance === instance) this.claimed = null;
      return;
    }
    rmSync(join(this.stateDir, AGENT_BROWSERS_DIR, instance), { recursive: true, force: true });
    if (this.legacyInstance === instance && this.claimed === null) rmSync(join(this.stateDir, AGENT_BROWSER_DIR), { recursive: true, force: true });
  }

  /**
   * Host shutdown: every instance's browser is asked to close and waited for, so each profile is written out and
   * let go of before the host is gone — a browser left closing behind it would hold its profile against the next
   * host (and against anything removing the state folder).
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([this.legacy.shutdown(), ...[...this.browsers.values()].map((browser) => browser.shutdown()), ...this.forgetting]);
  }
}
