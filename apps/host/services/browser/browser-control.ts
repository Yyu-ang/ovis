/**
 * Agents' control of browser panels (packages/protocol/browser-control.ts). An agent in a pane of this PC starts a
 * control of a panel of this PC: the server opens the panel's page in the agent's browser (headless-page.ts) and
 * answers with a key, of which it keeps only the sha256. Every action names that key.
 *
 * The person comes first. Their input in the panel makes the page theirs at once, before it is sent to the page; an
 * agent action is checked against that right before each thing it sends (a click, a part of the text typed, a step of
 * a scroll), with no await in between, so once the person has the page the agent sends nothing more to it. Actions
 * run one at a time per page, the person's included, in the order they came.
 *
 * While a person holds the page its agent is told nothing of it either: a read, a screenshot and what came of an action
 * under way are refused as a click is. A page they took (`take`) is theirs until they give it back (`handBack`); one
 * they only used goes back by itself, PERSON_HOLD_MS after their last input.
 *
 * The agent may also speak the DevTools Protocol to its page (agent-cdp.ts), on a loopback listener of this server's own
 * (agent-cdp-server.ts) that the start names. A connection is let in for the control's key alone, gives nothing but
 * refusals while a person holds the page, and closes as the page goes back to the agent, and with the control.
 *
 * A control ends with its agent's pane, with the panel and with this server.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  CONTROL_WAIT_MS, KEY_HEADER, MAX_READ_ELEMENTS, MAX_READ_TEXT, PERSON_HOLD_MS, controlUrl,
  type ActionResult, type AgentAction, type BrowserControl, type ControlAction, type ControlAgent,
  type ControlStarted, type ControlState, type PageRead, type PersonInput, type RrwebBatch,
} from "../../../../packages/protocol/browser-control.ts";
import { isWebAiUrl, webAiProvider, type WebAiCommand, type WebAiSelected, type WebAiState } from "../../../../packages/protocol/web-ai.ts";
import { WebAiFailure, WebAiPage, webAiAddress, webAiDiagnostics } from "./web-ai.ts";
import { LOCAL_MACHINE, type Machine } from "../../../../packages/protocol/machines.ts";
import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { AgentCdp, type CdpSocket } from "./agent-cdp.ts";
import { AgentCdpServer, type CdpConnection } from "./agent-cdp-server.ts";
import { BrowserPanelRefused, type BrowserPanels } from "./browser-panels.ts";
import type { ControlledPage, OpenPage } from "./headless-page.ts";
import { findElementScript, readPageScript } from "./page-scripts.ts";
import { coalesceEvents, extractAssets } from "./mirror-stream.ts";

/** Characters typed at once, and pixels scrolled at once: the person's input is honoured between two of them. */
const TYPE_CHUNK = 32;
const SCROLL_STEP = 120;
const MAX_SCROLL_STEPS = 100;

export interface BrowserControlsOptions {
  panels: BrowserPanels;
  onWebAi?: ((id: string, site: "Muse" | "ChatGPT", status: "done" | "blocked", worked: number) => Promise<void>) | undefined;
  machines(): readonly Machine[];
  /** this PC's roster read now, for a pane the kept one does not show yet */
  localSnapshot?: (() => Promise<SessionSnapshot>) | undefined;
  openPage: OpenPage;
  now?: (() => number) | undefined;
  newKey?: (() => string) | undefined;
  /** agents' own DevTools Protocol connections to their pages, on a loopback listener that runs while a control is left */
  cdp?: boolean | undefined;
}

interface Control {
  readonly ready: ReturnType<typeof Promise.withResolvers<boolean>>;
  readonly panelId: string;
  agent: ControlAgent;
  readonly standalone: boolean;
  readonly attachment?: string;
  /** an empty profile of its own instead of the agent profile */
  readonly fresh: boolean;
  keyHash: Buffer;
  webAi?: WebAiPage;
  alert?: { visit: string; task: string | null; started: number; timer?: ReturnType<typeof setTimeout> } | undefined;
  readonly startedAt: number;
  page: ControlledPage | null;
  holder: BrowserControl["holder"];
  /** when the person's hold ends by itself: Infinity for a page they took, which they give back */
  personUntil: number;
  lastAction: ControlAction | null;
  /** the page's actions in turn: each one starts once the one before it has ended */
  lane: Promise<unknown>;
  /** counts the person's takes and inputs: an agent action admitted before one of them sends and tells nothing after it */
  turn: number;
  /** the agent's action running now, which the person's input stops waiting for (a slow page load) */
  inflight: AbortController | null;
  ended: boolean;
  release: ReturnType<typeof setTimeout> | undefined;
  /** the agent's own DevTools Protocol connections to the page (agent-cdp.ts), closed with the control */
  readonly cdp: Map<CdpSocket, AgentCdp>;
}

interface Watched {
  seq: number; waiters: Set<() => void>;
  /** rrweb events of the page since its last Meta + FullSnapshot; `rrBase` is the seq of the first */
  rrEvents: unknown[]; rrSeq: number; rrBase: number; rrBytes: number; rrMeta: unknown; rrWaiters: Set<() => void>;
  /** canvas/video nodes the latest snapshot marked degraded */
  rrDegraded: { canvas: number; video: number };
}

const hash = (key: string): Buffer => createHash("sha256").update(key).digest();
const sameAgent = (a: ControlAgent, b: ControlAgent): boolean =>
  a.terminal_id !== undefined || b.terminal_id !== undefined ? a.terminal_id === b.terminal_id : a.pane_id === b.pane_id && a.tab_id === b.tab_id;

/** What an action could not do (`browser_action_failed`), in this server's words: the page's are not repeated. */
export class ActionFailed extends Error {}

export class BrowserControls {
  private readonly controls = new Map<string, Control>();
  private readonly watched = new Map<string, Watched>();
  /** one count for every panel, so a panel's `seq` never goes back once its entry was dropped and made again */
  private changes = 0;
  /** the server is stopping: a start that resumes after it opens no browser */
  private stopped = false;
  private readonly now: () => number;
  private readonly newKey: () => string;
  private readonly cdp: AgentCdpServer | null;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: BrowserControlsOptions) {
    this.now = options.now ?? Date.now;
    this.newKey = options.newKey ?? (() => randomBytes(32).toString("base64url"));
    this.cdp = options.cdp === true ? new AgentCdpServer((panelId, key, socket) => this.connectCdp(panelId, key, socket)) : null;
    // the panels let a panel go on their own too (a tab no roster ever showed, once their wait is over): its control
    // goes with it. Only the panel is checked here; a pane is checked against a roster as it comes (observe)
    this.unsubscribe = options.panels.subscribe(() => {
      for (const control of [...this.controls.values()]) {
        try {
          const link = options.panels.get(control.panelId).connection;
          if (link?.id !== control.attachment || link?.state === "disconnected") this.end(control);
        } catch { this.end(control); }
      }
    });
  }

  private watch(panelId: string): Watched {
    let watched = this.watched.get(panelId);
    if (watched === undefined) {
      watched = { seq: this.changes, waiters: new Set(), rrEvents: [], rrSeq: 0, rrBase: 1, rrBytes: 0, rrMeta: null, rrWaiters: new Set(), rrDegraded: { canvas: 0, video: 0 } };
      this.watched.set(panelId, watched);
    }
    return watched;
  }

  private changed(panelId: string): void {
    const watched = this.watch(panelId);
    watched.seq = ++this.changes;
    for (const wake of [...watched.waiters]) wake();
  }

  private local(): Machine | undefined {
    return this.options.machines().find((machine) => machine.id === LOCAL_MACHINE);
  }

  /** The pane as this PC's roster shows it, from a read taken now when the kept roster does not show it yet. */
  private async pane(paneId: string): Promise<ControlAgent> {
    let pane = this.local()?.snapshot?.panes.find((candidate) => candidate.pane_id === paneId);
    if (pane === undefined && this.options.localSnapshot) pane = (await this.options.localSnapshot()).panes.find((candidate) => candidate.pane_id === paneId);
    if (pane === undefined) throw new BrowserPanelRefused("pane_not_found");
    return { tab_id: pane.tab_id, pane_id: pane.pane_id, ...(pane.terminal_id ? { terminal_id: pane.terminal_id } : {}) };
  }

  /** Whether the panel or the agent's pane is gone from this PC's roster. A roster not read counts as still there. */
  private agentLeft(control: Control): boolean {
    try {
      if (this.options.panels.get(control.panelId).owners[0]?.placement === "standalone") return false;
    } catch { return true; }
    const local = this.local();
    const panes = local?.state === "connected" ? local.snapshot?.panes : undefined;
    if (panes === undefined) return false;
    return !panes.some((candidate) => sameAgent(control.agent, { tab_id: candidate.tab_id, pane_id: candidate.pane_id, ...(candidate.terminal_id ? { terminal_id: candidate.terminal_id } : {}) }));
  }

  /**
   * Starts the agent's control of the panel, for the agent in `paneId`, any pane of this PC; `fresh` gives the page an
   * empty profile of its own instead of the agent profile. Another agent's live control is not taken over; the same
   * agent starting again gets a new key and the old one ends, unless a person holds the page.
   */
  async start(panelId: string, paneId: string, fresh = false, select?: "person" | "agent"): Promise<ControlStarted> {
    const initial = this.options.panels.get(panelId);
    if (initial.machine_id !== LOCAL_MACHINE) throw new BrowserPanelRefused("browser_control_unavailable");
    const standalone = initial.owners[0]?.placement === "standalone";
    if (standalone && paneId !== panelId) throw new BrowserPanelRefused("browser_control_not_yours");
    // Standalone IDs identify tabs, never agents. Only the signed-in window can attach, without a driver key.
    if (standalone && select !== "person") throw new BrowserPanelRefused("browser_control_person_only");
    const agent = standalone ? { pane_id: panelId, tab_id: panelId } : await this.pane(paneId);
    if (this.stopped) throw new BrowserPanelRefused("browser_control_unavailable");
    // read again after the wait for the roster: the panel may be gone by now
    const panel = this.options.panels.get(panelId);
    if (panel.connection?.state === "disconnected") throw new BrowserPanelRefused("extension_unavailable");
    const held = this.controls.get(panelId);
    if (held !== undefined) {
      if (select === "person") {
        // A remount may find the control before its first navigation has completed.
        if (!await held.ready.promise || held.ended) throw new BrowserPanelRefused("browser_control_ended");
        return { control: this.shown(held), key: "" };
      }
      if (!sameAgent(held.agent, agent) && !this.agentLeft(held)) throw new BrowserPanelRefused("browser_control_held");
      if (select === "agent" && sameAgent(held.agent, agent)) {
        // Selecting a conversation must not navigate it, release a person's hold or expose a previous key.
        const key = this.newKey();
        held.keyHash = hash(key);
        // Cancel the old agent's remaining input chunks without interrupting the person's input.
        if (held.holder === "agent") held.turn++;
        for (const socket of [...held.cdp.keys()]) socket.close("browser_control_ended");
        return { control: this.shown(held, true), key };
      }
      if (this.heldByPerson(panelId)) throw new BrowserPanelRefused("browser_control_paused");
      this.end(held);
    }
    const key = this.newKey();
    const control: Control = {
      ...(isWebAiUrl(panel.url) ? { webAi: new WebAiPage(panel.url) } : {}),
      standalone, ...(panel.connection ? { attachment: panel.connection.id } : {}),
      ready: Promise.withResolvers<boolean>(), panelId, agent, fresh, keyHash: hash(key), startedAt: this.now(), page: null, holder: "agent", personUntil: 0, lastAction: null,
      lane: Promise.resolve(), turn: 0, inflight: null, ended: false, release: undefined, cdp: new Map(),
    };
    // kept before the first await: a second agent asking meanwhile finds it held
    this.controls.set(panelId, control);
    this.changed(panelId);
    let page: ControlledPage;
    try {
      const open: OpenPage = panel.connection
        ? events => this.options.panels.extensions.open(panel.connection!.id, events)
        : this.options.openPage;
      page = await open({
        onRrweb: (event) => {
          if (this.controls.get(panelId) !== control) return;
          this.recordRrweb(panelId, control, event);
        },
        // the page or its browser crashed or was killed: there is no page left to drive
        onExit: () => this.end(control),
        // the panel is the instance: its page runs in that instance's own profile, never another panel's
      }, { fresh, instance: panelId });
    } catch (error) {
      if (this.controls.get(panelId) === control) this.end(control);
      console.warn(`Could not start a browser for an agent's control: ${error instanceof Error ? error.message : String(error)}`);
      throw new BrowserPanelRefused("browser_control_unavailable");
    }
    if (control.ended) {
      page.close();
      throw new BrowserPanelRefused("browser_control_ended");
    }
    control.page = page;
    // The attached page already has a live document, history and draft. Never issue a navigation to bind it.
    if (!panel.connection) await this.turn(control, async () => {
      const stop = new AbortController();
      control.inflight = stop;
      // only the navigation's commit is waited for, not its document or load: a heavy page is painted and usable
      // long before either, and holding the start (and with it the window's first read) for the load event was
      // most of a cold open's wait. The mirror is already flowing; what the page still loads, it loads in view,
      // and a read of it says "loading" until it is ready.
      try { await page.navigate(panel.url, stop.signal, "commit"); } catch { /* the page says why itself (a dev server not up yet): the control stands */ }
      this.did(control, "navigate", { target: panel.url });
      control.inflight = null;
    });
    // its pane, its panel or its browser went while the page loaded: no key for a control that is gone
    if (control.ended) throw new BrowserPanelRefused("browser_control_ended");
    this.changed(panelId);
    control.ready.resolve(true);
    const cdp = standalone ? null : this.cdp?.url(panelId) ?? null;
    return { control: this.shown(control, select !== "person"), key, ...(cdp === null ? {} : { cdp: { url: cdp, header: KEY_HEADER } }) };
  }

  /** Whether a person holds the panel's page now: an agent neither closes the panel nor starts anew under them. */
  heldByPerson(panelId: string): boolean {
    const control = this.controls.get(panelId);
    if (control === undefined) return false;
    this.lapse(control);
    return control.holder === "person";
  }

  /** The control as a window is shown it, or as its `agent` is told it: not where the page is, while a person holds it. */
  private shown(control: Control, agent = false): BrowserControl {
    this.lapse(control);
    const page = agent && control.holder === "person" ? null : control.page;
    return {
      panel_id: control.panelId, machine_id: LOCAL_MACHINE, runs_in: "pc", profile: control.fresh ? "fresh" : "agent", agent: control.agent,
      target_id: page?.targetId ?? "", holder: control.holder,
      ...(control.holder === "person" && control.personUntil !== Infinity ? { person_until: control.personUntil } : {}),
      url: control.webAi ? webAiAddress(page?.url() ?? "") : page?.url() ?? "", title: page?.title() ?? "", last_action: !page && control.lastAction?.kind !== "take-over" ? null : control.lastAction, started_at: control.startedAt,
    };
  }

  /** The page is the person's from this call on, until `until`; one they took stays theirs whatever they do in it. */
  private hold(control: Control, until: number): void {
    this.lapse(control);
    if (control.holder === "agent") {
      control.holder = "person";
      control.lastAction = { by: "person", kind: "take-over", at: this.now() };
      for (const tool of control.cdp.values()) tool.pause();
    }
    control.turn += 1;
    control.inflight?.abort();
    if (control.personUntil !== Infinity) control.personUntil = until;
    clearTimeout(control.release);
    if (control.personUntil !== Infinity) {
      // the panel hears when the page goes back to the agent, though nothing else changes then
      control.release = setTimeout(() => this.lapse(control), PERSON_HOLD_MS + 50);
      control.release.unref?.();
    }
    this.changed(control.panelId);
  }

  /** The hold of a page they only used lapses once the person has left it alone long enough; whoever waits on the panel hears it. */
  private lapse(control: Control): void {
    if (control.holder === "person" && this.now() >= control.personUntil) this.giveBack(control);
  }

  private giveBack(control: Control): void {
    control.holder = "agent";
    control.personUntil = 0;
    clearTimeout(control.release);
    // a tool heard nothing since the person took the page, and what it knew of it is old: it connects anew
    for (const socket of [...control.cdp.keys()]) socket.close("The page is yours again. Connect anew.");
    this.changed(control.panelId);
  }

  /** The control `key` drives; refused when no control is left, or the key is another's. */
  private keyed(panelId: string, key: string): Control {
    const control = this.controls.get(panelId);
    if (control === undefined) throw new BrowserPanelRefused("browser_control_ended");
    if (control.standalone && (!control.agent.terminal_id || !this.grantLive(control))) throw new BrowserPanelRefused("browser_control_not_yours");
    const given = hash(key);
    if (!timingSafeEqual(given, control.keyHash)) throw new BrowserPanelRefused("browser_control_not_yours");
    return control;
  }

  /**
   * Throws unless the agent may use the page and hear of it now, for an action admitted at `turn`. Synchronous: what
   * follows it in the same turn sends at once. An action the person interrupted stays stopped, even once their hold has
   * lapsed.
   */
  private agentTurn(control: Control, turn: number): ControlledPage {
    if (control.ended || control.page === null) throw new BrowserPanelRefused("browser_control_ended");
    this.lapse(control);
    if (control.holder === "person" || control.turn !== turn) throw new BrowserPanelRefused("browser_control_paused");
    return control.page;
  }

  private turn<T>(control: Control, run: () => Promise<T>): Promise<T> {
    const result = control.lane.then(run);
    control.lane = result.catch(() => undefined);
    return result;
  }

  async act(panelId: string, key: string, action: AgentAction): Promise<ActionResult> {
    const control = this.keyed(panelId, key);
    if (control.standalone) throw new BrowserPanelRefused("browser_control_person_only");
    // any web page, as a panel's page is; never a file, a browser page or a script
    if (action.kind === "navigate" && controlUrl(action.url) === null) throw new BrowserPanelRefused("browser_not_web");
    const { turn } = control;
    this.agentTurn(control, turn);
    const result = await this.turn(control, async () => {
      if (control.webAi) this.keyed(panelId, key);
      const stop = new AbortController();
      control.inflight = stop;
      try {
        // done or failed, what came of it would tell what is on a page the person took meanwhile
        return await this.perform(control, action, turn, stop.signal).finally(() => { this.agentTurn(control, turn); });
      } catch (error) {
        if (error instanceof BrowserPanelRefused || error instanceof ActionFailed) throw error;
        if (control.ended) throw new BrowserPanelRefused("browser_control_ended");
        throw new ActionFailed("The page did not do it.");
      } finally {
        if (control.inflight === stop) control.inflight = null;
      }
    });
    if (control.webAi) this.keyed(panelId, key);
    this.agentTurn(control, turn);
    this.changed(panelId);
    return result;
  }

  private did(control: Control, kind: ControlAction["kind"], extra: Omit<ControlAction, "by" | "kind" | "at"> = {}): void {
    // one the person interrupted is not shown as done: their take-over is what was last done
    if (control.inflight?.signal.aborted) return;
    control.lastAction = { by: "agent", kind, ...extra, at: this.now() };
  }

  private async perform(control: Control, action: AgentAction, turn: number, signal: AbortSignal): Promise<ActionResult> {
    const page = this.agentTurn(control, turn);
    const done = (): ActionResult => ({ kind: "done", url: page.url(), title: page.title() });
    switch (action.kind) {
      case "read": {
        const read = await page.evaluate(readPageScript(action.selector ?? null, MAX_READ_TEXT, MAX_READ_ELEMENTS)) as PageRead | { error: string };
        if ("error" in read) throw new ActionFailed(`No element matches ${action.selector}.`);
        this.did(control, "read");
        return { kind: "read", page: read };
      }
      case "screenshot": {
        const data = await page.screenshot();
        this.did(control, "screenshot");
        return { kind: "screenshot", mime: "image/png", data };
      }
      case "navigate":
        await page.navigate(action.url, signal).catch(() => {
          // the person took the page while it loaded: that is why the wait ended
          this.agentTurn(control, turn);
          throw new ActionFailed(`The page at ${action.url} did not load.`);
        });
        this.did(control, "navigate", { target: action.url });
        return done();
      case "click": {
        if ("selector" in action) {
          const name = await this.clickElement(control, page, action.selector, turn);
          this.did(control, "click", { target: name });
        } else {
          await page.click(action.x, action.y, () => this.agentTurn(control, turn));
          this.did(control, "click");
        }
        return done();
      }
      case "type": {
        const name = action.selector === undefined ? undefined : await this.clickElement(control, page, action.selector, turn);
        for (let at = 0; at < action.text.length; at += TYPE_CHUNK) {
          this.agentTurn(control, turn);
          await page.type(action.text.slice(at, at + TYPE_CHUNK));
        }
        if (action.submit === true) {
          this.agentTurn(control, turn);
          await page.press("Enter");
        }
        this.did(control, "type", { chars: action.text.length, ...(name === undefined ? {} : { target: name }) });
        return done();
      }
      case "press":
        await page.press(action.key);
        this.did(control, "press", { target: action.key });
        return done();
      case "scroll": {
        const dx = action.dx ?? 0;
        const steps = Math.min(MAX_SCROLL_STEPS, Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(action.dy)) / SCROLL_STEP)));
        for (let step = 0; step < steps; step++) {
          this.agentTurn(control, turn);
          await page.scroll(dx / steps, action.dy / steps);
        }
        this.did(control, "scroll");
        return done();
      }
    }
  }

  /** Clicks the element `selector` names, at its centre once it is scrolled into view and nothing covers it; its name. */
  private async clickElement(control: Control, page: ControlledPage, selector: string, turn: number): Promise<string> {
    const found = await page.evaluate(findElementScript(selector)) as { x: number; y: number; name: string } | { error: string };
    if ("error" in found) throw new ActionFailed(found.error === "covered" ? `Another element covers ${selector}.` : found.error === "hidden" ? `${selector} is not shown.` : `No element matches ${selector}.`);
    this.agentTurn(control, turn);
    await page.click(found.x, found.y, () => this.agentTurn(control, turn));
    return found.name;
  }

  private rotateGrant(control: Control, agent: ControlAgent): void {
    control.agent = agent;
    control.turn++;
    control.keyHash = hash(this.newKey());
    this.changed(control.panelId);
  }

  /** A person can lend the Web AI task API, never generic input, navigation or DevTools. No grant survives close. */
  async allowAgent(panelId: string, paneId: string | null): Promise<void> {
    const control = this.controls.get(panelId);
    if (!control?.standalone || !control.webAi || !control.page) throw new BrowserPanelRefused("browser_control_ended");
    const before = control.keyHash;
    const agent = paneId === null ? { pane_id: panelId, tab_id: panelId } : await this.pane(paneId);
    if (control.ended || before !== control.keyHash) throw new BrowserPanelRefused("browser_control_ended");
    if (paneId !== null && (!agent.terminal_id || paneId === panelId)) throw new BrowserPanelRefused("pane_not_found");
    this.rotateGrant(control, agent);
  }

  private grantLive(control: Control): boolean {
    const local = this.local();
    return local?.state === "connected" && !!local.snapshot?.panes.some(pane =>
      pane.pane_id === control.agent.pane_id && pane.terminal_id === control.agent.terminal_id);
  }

  async selectWebAi(panelId: string, paneId: string, person: boolean): Promise<WebAiSelected> {
    const panel = this.options.panels.get(panelId);
    if (!isWebAiUrl(panel.url)) throw new BrowserPanelRefused("browser_not_web");
    if (!person && panel.owners[0]?.placement === "standalone") {
      const active = this.controls.get(panelId);
      if (paneId === panelId) throw new BrowserPanelRefused("browser_control_person_only");
      if (!active?.agent.terminal_id || paneId !== active.agent.pane_id || !this.grantLive(active)) throw new BrowserPanelRefused("browser_control_not_yours");
      const key = this.newKey();
      active.keyHash = hash(key);
      if (active.holder === "agent") active.turn++;
      return { control: this.shown(active, true), key };
    }
    if (!panel.owners.some(owner => owner.pane_id === paneId)) throw new BrowserPanelRefused("browser_control_not_yours");
    const { control, key } = await this.start(panelId, paneId, false, person ? "person" : "agent");
    return person ? { control } : { control, key };
  }

  async webAi(panelId: string, key: string | null, command: WebAiCommand, signal?: AbortSignal): Promise<WebAiState> {
    const panel = this.options.panels.get(panelId);
    if (!isWebAiUrl(panel.url)) throw new BrowserPanelRefused("browser_not_web");
    const control = key === null ? this.controls.get(panelId) : this.keyed(panelId, key);
    if (key !== null && control?.standalone && (command.op === "reload" || command.op === "takeOver" || command.op === "open")) {
      throw new BrowserPanelRefused("browser_control_person_only");
    }
    const diagnostics = webAiDiagnostics();
    if (panel.connection) {
      diagnostics.browser = panel.connection.browser;
      diagnostics.proxy = "External browser settings";
    }
    if (key !== null && control && !signal?.aborted) {
      if (command.op === "takeOver" && control.page) this.hold(control, Infinity);
      if (this.heldByPerson(panelId)) {
        if (command.op !== "state" && command.op !== "diagnostics" && command.op !== "takeOver") {
          throw new BrowserPanelRefused("browser_control_paused");
        }
        return {
          diagnostics, control: this.shown(control, true), messages: [], task_id: null,
          url: "", status: "blocked", detail: "A person holds the page.",
        };
      }
    }
    if (command.op === "diagnostics") {
      const lost = panel.connection?.state === "disconnected";
      return {
        diagnostics, control: control ? this.shown(control) : null, messages: [], task_id: null, url: panel.url,
        status: !lost && diagnostics.browser ? "loading" : "error",
        detail: lost ? "Reconnect the browser extension." : diagnostics.browser ? "" : "No Chrome, Chromium, Edge or Brave found.",
      };
    }
    if (!control?.page || !control.webAi || signal?.aborted) throw new BrowserPanelRefused("browser_control_ended");
    if (control.standalone && (command.op === "send" || command.op === "interrupt") && !command.conversation_id) {
      throw new ActionFailed("Read the current conversation before acting.");
    }
    const page = control.page;
    const changes = command.op === "send" || command.op === "interrupt" || command.op === "reload" || command.op === "open";
    if (command.op === "takeOver") this.hold(control, Infinity);
    else if (changes && key === null) this.hold(control, this.now() + PERSON_HOLD_MS);
    const turn = control.turn;
    const check = (): void => {
      if (control.ended || signal?.aborted) throw new BrowserPanelRefused("browser_control_ended");
      if (key !== null) this.keyed(panelId, key);
      if (key !== null) this.agentTurn(control, turn);
      if (!changes) return;
      if (command.op !== "reload" && command.op !== "open" && webAiProvider(page.url()) !== webAiProvider(panel.url)) {
        throw new ActionFailed("Return to the original Web AI site before acting.");
      }
      if (key === null && turn !== control.turn) throw new BrowserPanelRefused("browser_control_paused");
    };
    const session = control.webAi;
    const deadline = Date.now() + (command.op === "wait" ? command.timeout_ms ?? 25_000 : 0);
    check();
    for (;;) {
      // Wait outside the page lane so that a person or interrupt can always get in.
      const result = await this.turn(control, async () => {
        check();
        try { return await session.run(page, command, check, key === null); }
        catch (error) {
          check();
          if (error instanceof BrowserPanelRefused) throw error;
          throw new ActionFailed(error instanceof WebAiFailure ? error.message : "Unable to read the Web AI page. Check Web view and reload if necessary.");
        }
      });
      if (control.ended) throw new BrowserPanelRefused("browser_control_ended");
      // A selection can replace the key while the browser is returning its transcript.
      check();
      this.observeTurn(control, result);
      this.options.panels.rememberConversation(panelId, result.url);
      if (changes) {
        control.lastAction = { by: key === null ? "person" : "agent", at: this.now(),
          ...(command.op === "send" ? { kind: "type", chars: command.text.length } : { kind: command.op === "reload" ? "navigate" : "click" }) };
        this.changed(panelId);
      }
      if (command.op === "wait") {
        if (result.task_id !== command.task_id) throw new ActionFailed("This task no longer belongs to the current conversation.");
        if (result.status === "generating" || result.status === "loading") {
          const left = deadline - Date.now();
          if (left <= 0) throw new BrowserPanelRefused("web_ai_timeout");
          await Bun.sleep(Math.min(500, left));
          continue;
        }
      }
      return { ...result, url: webAiAddress(result.url), diagnostics, control: this.shown(control) };
    }
  }

  /**
   * The person takes the page: it is theirs from this call on until they give it back (`handBack`). Whoever calls it has
   * made sure that a person asks, as for `input` and `handBack`.
   */
  take(panelId: string): BrowserControl {
    const control = this.controls.get(panelId);
    if (control === undefined || control.page === null) throw new BrowserPanelRefused("browser_control_ended");
    this.hold(control, Infinity);
    return this.shown(control);
  }

  /**
   * The person's input in the panel. The page is theirs from this call on, before anything is sent: an agent action
   * still running sends nothing after this, and the input goes to the page once that action has stopped.
   */
  async input(panelId: string, input: PersonInput, allowed?: () => boolean): Promise<BrowserControl> {
    const control = this.controls.get(panelId);
    if (control === undefined || control.page === null) throw new BrowserPanelRefused("browser_control_ended");
    const check = () => {
      if (control.ended || (allowed && !allowed())) throw new BrowserPanelRefused("browser_control_ended");
    };
    check();
    const page = control.page;
    // A window reporting its size is not using the page: the page lays out at that size
    // (issue #135) and whoever holds it keeps it. A co-browsed tab has no viewport to set;
    // its replay adapts in the window instead.
    if (input.kind === "viewport") {
      await page.setViewport?.(input.width, input.height).catch(() => undefined);
      return this.shown(control);
    }
    this.hold(control, this.now() + PERSON_HOLD_MS);
    try {
      await this.turn(control, async () => {
        check();
        try {
          // A co-browsed tab takes the input by rrweb node id; the agent browser's page by coordinates.
          if (input.nodeId !== undefined && page.personInput) { check(); await page.personInput(input); }
          else switch (input.kind) {
            case "click": await page.click(input.x, input.y, check); break;
            case "scroll": await page.scroll(input.dx, input.dy); break;
            case "press": await page.press(input.key); break;
            case "text": await page.type(input.text); break;
          }
        } catch (error) {
          check();
          if (error instanceof BrowserPanelRefused) throw error;
          throw control.ended ? new BrowserPanelRefused("browser_control_ended") : new ActionFailed("The page did not take the input.");
        }
      });
    } finally {
      this.changed(panelId);
    }
    return this.shown(control);
  }

  handBack(panelId: string): BrowserControl {
    const control = this.controls.get(panelId);
    if (control === undefined) throw new BrowserPanelRefused("browser_control_ended");
    if (control.holder === "person") {
      control.lastAction = { by: "person", kind: "hand-back", at: this.now() };
      this.giveBack(control);
    }
    return this.shown(control);
  }

  endByAgent(panelId: string, key: string): void {
    const control = this.keyed(panelId, key);
    if (control.standalone) throw new BrowserPanelRefused("browser_control_person_only");
    this.agentTurn(control, control.turn);
    this.end(control);
  }

  /**
   * An agent's own DevTools Protocol connection to the page of the control `key` drives (agent-cdp.ts), refused as an
   * action is: for a key that is not the control's, a control that has ended or a page a person holds. What it did
   * shows in the panel as an action does.
   */
  connectCdp(panelId: string, key: string, socket: CdpSocket): CdpConnection {
    const control = this.keyed(panelId, key);
    if (control.standalone) throw new BrowserPanelRefused("browser_control_person_only");
    const page = this.agentTurn(control, control.turn);
    const session = new AgentCdp(page.wire, {
      did: (kind, extra = {}) => {
        // a reload names no address: the page's own is the one it opened
        this.did(control, kind, kind === "navigate" && extra.target === undefined ? { ...extra, target: page.url() } : extra);
        this.changed(panelId);
      },
    }, socket);
    control.cdp.set(socket, session);
    return {
      handle: (text) => session.handle(text),
      closed: () => {
        control.cdp.delete(socket);
        session.close();
      },
    };
  }

  // Continue a known generation while the phone sleeps. A different visit must never finish its alert.
  private observeTurn(control: Control, state: Pick<WebAiState, "status" | "conversation" | "task_id" | "url">): void {
    const notify = this.options.onWebAi;
    if (!notify || !control.standalone) return;
    const previous = control.alert;
    clearTimeout(previous?.timer);
    control.alert = undefined;
    const visit = state.conversation?.id;
    if (!visit) return;
    const same = previous?.visit === visit && previous.task === state.task_id;
    const started = same ? previous.started : this.now();
    const worked = this.now() - started;
    if (state.status === "generating" || (same && state.status === "loading")) {
      if (worked >= 600_000) return;
      const timer = setTimeout(() => {
        if (!control.ended) void this.webAi(control.panelId, null, { op: "state" }).catch(() => {});
      }, 3000);
      timer.unref();
      control.alert = { visit, task: state.task_id, started, timer };
    } else if (same && (state.status === "complete" || state.status === "blocked")) {
      const site = webAiProvider(state.url) === "muse" ? "Muse" : "ChatGPT";
      void notify(control.panelId, site, state.status === "complete" ? "done" : "blocked", worked).catch(() => {});
    }
  }

  private end(control: Control): void {
    if (control.ended) return;
    control.ended = true;
    clearTimeout(control.alert?.timer);
    control.ready.resolve(false);
    clearTimeout(control.release);
    if (this.controls.get(control.panelId) === control) this.controls.delete(control.panelId);
    for (const socket of [...control.cdp.keys()]) socket.close("browser_control_ended");
    // no control is left to name its address: the next start listens again
    if (this.controls.size === 0) this.cdp?.idle();
    control.page?.close();
    const watched = this.watch(control.panelId);
    watched.rrEvents = []; watched.rrBytes = 0; watched.rrMeta = null; watched.rrBase = watched.rrSeq + 1;
    watched.rrDegraded = { canvas: 0, video: 0 };
    for (const wake of [...watched.rrWaiters]) wake();
    this.changed(control.panelId);
  }

  /**
   * One rrweb event from the page's recorder. A Meta (type 4) + FullSnapshot (type 2) pair restarts the
   * buffer, so a window that joins late replays from the newest full page, not from the tab's history.
   * A buffer that outgrows its cap asks the tab for a fresh recording instead of dropping incrementals
   * a replay would need.
   */
  private recordRrweb(panelId: string, control: Control, event: unknown): void {
    const watched = this.watch(panelId);
    const type = (event as { type?: unknown }).type;
    if (type === 4) watched.rrMeta = event;
    const custom = event as { data?: { tag?: unknown; payload?: { canvas?: unknown; video?: unknown } } };
    if (type === 5 && custom.data?.tag === "ovis-degraded") {
      watched.rrDegraded = {
        canvas: typeof custom.data.payload?.canvas === "number" ? custom.data.payload.canvas : 0,
        video: typeof custom.data.payload?.video === "number" ? custom.data.payload.video : 0,
      };
    }
    if (type === 2) {
      watched.rrEvents = watched.rrMeta === null ? [] : [watched.rrMeta];
      watched.rrBytes = 0;
      watched.rrBase = watched.rrSeq + 1 - watched.rrEvents.length;
    }
    watched.rrEvents.push(event);
    watched.rrSeq += 1;
    watched.rrBytes += JSON.stringify(event).length;
    if (watched.rrBytes > 24 * 1024 * 1024 && type !== 2) {
      watched.rrEvents = []; watched.rrBytes = 0; watched.rrBase = watched.rrSeq + 1;
      void control.page?.requestSnapshot?.().catch(() => undefined);
    }
    for (const wake of [...watched.rrWaiters]) wake();
  }

  /**
   * The rrweb events of the panel's page after `after`, waiting up to CONTROL_WAIT_MS for more.
   * A cursor the buffer no longer holds (or none) answers from the last Meta + FullSnapshot with `reset`.
   * Superseded samples are coalesced away and image data URLs travel once per client
   * (mirror-stream.ts); `have` names the asset hashes the client's cache already holds.
   * Only a window may ask (the route checks); an agent is never told the page this way.
   */
  async rrweb(panelId: string, after?: number, signal?: AbortSignal, have: ReadonlySet<string> = new Set()): Promise<RrwebBatch> {
    this.options.panels.get(panelId);
    const watched = this.watch(panelId);
    const ready = (): boolean => after === undefined || watched.rrSeq > after || after >= watched.rrSeq && watched.rrEvents.length === 0 && this.controls.get(panelId) === undefined;
    if (!ready() && signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        const wake = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", wake); watched.rrWaiters.delete(wake); resolve(); };
        const timer = setTimeout(wake, CONTROL_WAIT_MS);
        watched.rrWaiters.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
    const reset = after === undefined || after < watched.rrBase - 1 || after > watched.rrSeq;
    const slice = reset ? [...watched.rrEvents] : watched.rrEvents.slice(after - watched.rrBase + 1);
    const { events, assets } = extractAssets(coalesceEvents(slice), have);
    const batch: RrwebBatch = {
      seq: watched.rrSeq, reset, events,
      ...(Object.keys(assets).length === 0 ? {} : { assets }),
      degraded: watched.rrDegraded,
    };
    // The route gzips answers past a kilobyte; the readout wants wire bytes, so
    // measure the same gzip here rather than reporting the JSON's length.
    const json = JSON.stringify(batch);
    batch.bytes = json.length > 1024 ? Bun.gzipSync(json).length : json.length;
    return batch;
  }

  /**
   * The control of the panel as it is now; with `after`, once it differs from the one numbered `after`, or after
   * CONTROL_WAIT_MS. A panel that is closed is refused, so a window stops asking. An `agent` that asks is told who holds
   * the page, and nothing of the page while a person does.
   */
  async state(panelId: string, after?: number, signal?: AbortSignal, agent = false): Promise<ControlState> {
    this.options.panels.get(panelId);
    const watched = this.watch(panelId);
    if (after !== undefined && watched.seq <= after && signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        const wake = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", wake); watched.waiters.delete(wake); resolve(); };
        const timer = setTimeout(wake, CONTROL_WAIT_MS);
        watched.waiters.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
    const control = this.controls.get(panelId);
    if (control === undefined && watched.waiters.size === 0) this.watched.delete(panelId);
    // shown first: a hold it finds lapsed is a change of its own, counted in the seq answered
    const shown = control === undefined ? null : this.shown(control, agent);
    return { seq: watched.seq, control: shown };
  }

  /** Ends each control whose panel or agent pane is gone. */
  observe(): void {
    for (const control of [...this.controls.values()]) {
      if (this.agentLeft(control)) this.end(control);
      else if (control.standalone && control.agent.terminal_id && !this.grantLive(control)) {
        this.rotateGrant(control, { pane_id: control.panelId, tab_id: control.panelId });
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe();
    for (const control of [...this.controls.values()]) this.end(control);
    this.cdp?.stop();
    for (const watched of this.watched.values()) for (const wake of [...watched.waiters, ...watched.rrWaiters]) wake();
  }
}
