/**
 * An agent's control of a browser panel's page (packages/protocol/browser-panel.ts): an agent in a pane of this PC
 * drives the page, by reading it, clicking, typing, scrolling and taking screenshots, through the server
 * (apps/host/services/browser/browser-control.ts). No one is asked first: the person sees what the agent does in the
 * panel and takes the page over by using it.
 *
 * What a control is, stated on every record:
 * - `runs_in: "pc"`: the page the agent drives is a headless browser the server runs on this PC, not the window that
 *   shows the panel. The panel shows that browser's page while the control lasts, a site that refuses to be framed
 *   included.
 * - `profile`: `agent`, this panel's own built-in browser profile in Ovis's state folder, one per panel: what is
 *   signed in to there stays signed in for that panel's next control, and no other panel sees it. `fresh`: an empty
 *   profile asked for at the start, gone with the control. Neither the viewer's cookies and sign-ins nor the PC
 *   user's own browser profile are used, and the agent never reaches another tab: one control is one page
 *   (`target_id`).
 * - `agent`: the pane that started it. Only the key that start returned drives it (the server keeps its sha256).
 * The panel shows the page as a DOM mirror (rrweb events, `RrwebBatch`), recorded in the page
 * itself by the shared recorder: the built-in browser's page and an authorized existing tab
 * mirror the same way, and no screencast is drawn. Canvas and video, which a DOM mirror cannot
 * carry, are marked degraded in the recording and shown as placeholders, never as frames.
 * - `holder`: who has the page now. `person` from the moment the person uses the page in the panel until they hand it
 *   back or leave it alone for `PERSON_HOLD_MS`, or from the moment they take it until they hand it back, however long
 *   that is. Meanwhile the agent can neither act on the page nor learn what is on it: its actions, reads and
 *   screenshots are refused (`browser_control_paused`), the ones under way included, and none is queued for later.
 * The control ends with that pane, with the panel, or when the agent ends it. One agent drives a page at a time.
 *
 * Who may do what:
 * - The agent's side (start, act, end) is answered only for a caller on this PC: its own loopback, not forwarded,
 *   not through the relay (`browser_control_elsewhere`), as agents run here. The pane it names is taken at its word,
 *   as everywhere in Ovis; the key ties every later action to the start.
 * - The page may be any web page: `navigate` takes any http(s) address without a user name or password
 *   (`browser_not_web` for any other), and the page follows links, redirects and the windows it opens anywhere.
 * - The person's side (input, hand-back) is answered only for a request with an Origin header, as an Ovis window's
 *   are, or one through the relay, and never one that carries the agent's key or names an SDK caller
 *   (`browser_control_person_only`). A program that forges a window's request is not told apart from a window. A device
 *   that drives this PC, through the relay or over the network too, sees the page's mirror and may take it over, as it
 *   may type into its terminals; a device that only watches sees who holds the page and what was done, never the page.
 * - While the person holds the page, a caller that may be an agent (one that names an SDK caller, or a program on this
 *   PC that is no window) reads of the control who holds it and since when, with no address, title or mirror. No agent
 *   ends the control, starts a new one or closes the panel then (`browser_control_paused`).
 *
 * The agent may also speak the Chrome DevTools Protocol to its page, for a tool that drives a browser by it
 * (Playwright's `connectOverCDP`): the start answers `cdp`, a WebSocket address on this PC's loopback, a listener of
 * the server's own that neither the relay nor any other device reaches. It is let in as the agent's side is, from
 * this PC itself, with the key in KEY_HEADER and no Origin. The connection sees one browser holding one page, the
 * control's, on a session of its own beside the server's (apps/host/services/browser/agent-cdp.ts): its cookie reads
 * are refused and network events reach it without cookies (a script it runs in the page sees what `document.cookie`
 * shows), it sends no file, opens no other page and keeps the page's CONTROL_VIEWPORT. While the person holds the page
 * every command is answered with an error naming `browser_control_paused`, the ones under way included, no event comes
 * and a new connection is refused. It closes once the page is the agent's again, as what the tool knew of the page is
 * old by then and it connects anew, and when the control ends.
 */
import { browserPanelUrl } from "./browser-panel.ts";

/**
 * `<panel>/control`: GET reads (`?after=<seq>` waits for a change), POST starts,
 * DELETE ends.
 */
export const CONTROL_SEGMENT = "control";
/** `<panel>/control/act`: one agent action, with the key in KEY_HEADER. */
export const ACT_SEGMENT = "act";
/** `<panel>/control/input`: the person's input in the panel; the page is theirs from then on. */
export const INPUT_SEGMENT = "input";
/** `<panel>/control/hand-back`: the person gives the page back to the agent. */
export const HAND_BACK_SEGMENT = "hand-back";
/** `<panel>/control/rrweb`: the page's rrweb event stream (`RrwebBatch`), long-polled with `?after=`. */
export const RRWEB_SEGMENT = "rrweb";
export const KEY_HEADER = "x-ovis-browser-key";

/** How long a page the person only used stays theirs after their last input, unless they hand it back sooner. */
export const PERSON_HOLD_MS = 10_000;
/** How long a read with `after` waits for a change before it answers with what is there. */
export const CONTROL_WAIT_MS = 25_000;
/**
 * The page's starting size, in CSS pixels, in the headless browser. A window showing the page
 * reports its own size (a `viewport` person input) and the page lays out at that size instead,
 * so resizing the window resizes the page rather than scaling a fixed picture (issue #135).
 * With no window showing it, an agent's page keeps this size.
 */
export const CONTROL_VIEWPORT = { width: 1280, height: 800 } as const;
/** The largest page size a window may ask for; larger windows are clamped to it. */
export const MAX_VIEWPORT = { width: 3840, height: 2160 } as const;
/** The smallest page size a window may ask for; smaller windows are clamped to it. */
export const MIN_VIEWPORT = { width: 240, height: 240 } as const;

export const MAX_READ_TEXT = 20_000;
export const MAX_READ_ELEMENTS = 200;
export const MAX_TYPED_TEXT = 4_096;
/** the longest selector `click`, `type` and `read` take; a read names no element by a longer one */
export const MAX_SELECTOR = 1_000;

export type ControlHolder = "agent" | "person";

export interface ControlAgent {
  tab_id: string;
  pane_id: string;
  terminal_id?: string;
}

/** What was last done to the page, and by whom: the panel says it. Typed text is never repeated, only its length. */
export interface ControlAction {
  by: ControlHolder;
  kind: "navigate" | "read" | "click" | "type" | "press" | "scroll" | "screenshot" | "take-over" | "hand-back";
  /** the element clicked or typed into, as the page names it (its label or text), or the address opened */
  target?: string;
  chars?: number;
  at: number;
}

export interface BrowserControl {
  panel_id: string;
  machine_id: string;
  runs_in: "pc";
  profile: "agent" | "fresh";
  agent: ControlAgent;
  /** the one page (a CDP target) the control drives */
  target_id: string;
  holder: ControlHolder;
  /**
   * while the person uses it: when the page goes back to the agent unless they act again (server clock, ms); absent for
   * a page they took, which is theirs until they hand it back
   */
  person_until?: number;
  url: string;
  title: string;
  last_action: ControlAction | null;
  started_at: number;
}

/**
 * GET `<panel>/control/rrweb?after=<seq>`: rrweb events (https://github.com/rrweb-io/rrweb) recorded in the
 * page by the shared DOM-mirror recorder -- in an authorized existing tab by the extension, in the
 * built-in browser by injection -- for live replay in the Web view. `seq` counts every event the host
 * accepted for this panel; a read answers the events after `after`, waiting up to CONTROL_WAIT_MS for
 * more, with superseded scroll and animation samples already coalesced away. `reset` means the events
 * start again from a Meta and FullSnapshot pair (a new recording, a reload, or a cursor the host no
 * longer holds): discard the old replay before applying them. Events are opaque here; only the replay
 * validates their shape.
 *
 * Image data URLs travel once per client: in the events they are replaced by `ovis-asset:<hash>`
 * references, and `assets` carries the data URL of each referenced hash the client did not name in
 * its `have` list (the hashes its bounded cache already holds). A reference the client cannot
 * resolve is answered by re-reading from a reset with an empty `have`.
 */
export interface RrwebBatch {
  seq: number;
  reset: boolean;
  events: unknown[];
  /** data URLs by asset hash, for the references in `events` the client did not already hold */
  assets?: Record<string, string>;
  /** canvas/video nodes the latest snapshot marked degraded: shown as placeholders, counted */
  degraded?: { canvas: number; video: number };
  /** this batch's size on the wire, gzipped as the route answers it: the panel's bandwidth readout */
  bytes?: number;
}

/** GET `<panel>/control`: `seq` grows with every change of the control. The page itself is the rrweb stream. */
export interface ControlState {
  seq: number;
  control: BrowserControl | null;
}

/**
 * POST `<panel>/control` asks for the agent's pane, and `fresh` for an empty profile instead of the agent profile; the
 * key comes back once and is needed for every action.
 */
export interface StartControlRequest { pane_id: string; fresh?: boolean }
export interface ControlStarted {
  control: BrowserControl;
  key: string;
  /** the page's own DevTools Protocol; absent where the server could not listen for it */
  cdp?: ControlCdp;
}

/** `ws://127.0.0.1:<port>/cdp/<panel>`: the page's DevTools Protocol, for the key sent in `header` (KEY_HEADER). */
export interface ControlCdp { url: string; header: typeof KEY_HEADER }
/** The path of a panel's DevTools Protocol on the server's own loopback listener, before the panel's ID. */
export const CDP_PATH = "/cdp/";

/** An element a read found that can be clicked or typed into; `selector` names it to `click` and `type`. */
export interface PageElement {
  selector: string;
  tag: string;
  role?: string;
  name: string;
  type?: string;
  href?: string;
}

export interface PageRead {
  url: string;
  title: string;
  text: string;
  /** the text was cut at MAX_READ_TEXT characters */
  cut: boolean;
  elements: PageElement[];
}

export type AgentAction =
  | { kind: "navigate"; url: string }
  | { kind: "read"; selector?: string }
  | { kind: "click"; selector: string }
  | { kind: "click"; x: number; y: number }
  | { kind: "type"; text: string; selector?: string; submit?: boolean }
  | { kind: "press"; key: string }
  | { kind: "scroll"; dx?: number; dy: number }
  | { kind: "screenshot" };

export type ActionResult =
  | { kind: "read"; page: PageRead }
  | { kind: "screenshot"; mime: "image/png"; data: string }
  | { kind: "done"; url: string; title: string };

/** The person's input in the panel, in the page's own CSS pixels. */
/**
 * Where in the recorded page the person acted, for a co-browsed tab (the rrweb replay): the rrweb
 * mirror node id of the element under the pointer (or last clicked, for typing), its tag name as a
 * stale-id guard, and for a click the point inside that element as fractions of its box. The
 * recorder resolves the id in the page (record.mirror) and acts on that node, so the
 * replay's size never shifts a click onto a neighbour. Absent only for input that names no
 * node, which the built-in page takes by coordinates in CONTROL_VIEWPORT.
 */
export interface PersonNode { nodeId: number; nodeTag: string; fx?: number; fy?: number }

export type PersonInput =
  /** the size of the window showing the page; the page lays out at it. Not a takeover. */
  | { kind: "viewport"; width: number; height: number }
  | ({ kind: "click"; x: number; y: number } & Partial<PersonNode>)
  | ({ kind: "scroll"; dx: number; dy: number } & Partial<PersonNode>)
  | ({ kind: "press"; key: string } & Partial<PersonNode>)
  | ({ kind: "text"; text: string } & Partial<PersonNode>);

/** Keys `press` sends by name; any other key is one character. */
export const NAMED_KEYS = ["Enter", "Tab", "Space", "Backspace", "Delete", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"] as const;

/** one character: one code point, as `press` sends it */
export const ONE_CHARACTER = /^.$/su;
const isKey = (key: unknown): key is string => typeof key === "string" && ((NAMED_KEYS as readonly string[]).includes(key) || ONE_CHARACTER.test(key));
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isPoint = (x: unknown, y: unknown): boolean =>
  typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < MAX_VIEWPORT.width && y < MAX_VIEWPORT.height;
const isViewport = (width: unknown, height: unknown): boolean =>
  typeof width === "number" && typeof height === "number" && Number.isFinite(width) && Number.isFinite(height)
  && width >= MIN_VIEWPORT.width && width <= MAX_VIEWPORT.width && height >= MIN_VIEWPORT.height && height <= MAX_VIEWPORT.height;
const isDelta = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 100_000;
const isSelector = (value: unknown): value is string => isText(value, MAX_SELECTOR);
const record = (value: unknown): Record<string, unknown> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const only = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

/** An address the agent may open: any web page, as a panel's page is (browserPanelUrl). */
export const controlUrl = (given: unknown): string | null => typeof given === "string" ? browserPanelUrl(given) : null;

/** The action as the wire carries it, or null for anything else. */
export function agentAction(value: unknown): AgentAction | null {
  const action = record(value);
  switch (action?.["kind"]) {
    case "navigate": return only(action, ["kind", "url"]) && typeof action["url"] === "string" && action["url"] !== "" ? { kind: "navigate", url: action["url"] } : null;
    case "read":
      if (!only(action, ["kind", "selector"]) || (action["selector"] !== undefined && !isSelector(action["selector"]))) return null;
      return action["selector"] === undefined ? { kind: "read" } : { kind: "read", selector: action["selector"] as string };
    case "click":
      if (only(action, ["kind", "selector"]) && isSelector(action["selector"])) return { kind: "click", selector: action["selector"] };
      return only(action, ["kind", "x", "y"]) && isPoint(action["x"], action["y"]) ? { kind: "click", x: action["x"] as number, y: action["y"] as number } : null;
    case "type": {
      const { text, selector, submit } = action;
      if (!only(action, ["kind", "text", "selector", "submit"]) || !isText(text, MAX_TYPED_TEXT) || (selector !== undefined && !isSelector(selector)) || (submit !== undefined && typeof submit !== "boolean")) return null;
      return { kind: "type", text, ...(selector === undefined ? {} : { selector: selector as string }), ...(submit === undefined ? {} : { submit }) };
    }
    case "press": return only(action, ["kind", "key"]) && isKey(action["key"]) ? { kind: "press", key: action["key"] } : null;
    case "scroll": {
      const { dx = 0, dy } = action;
      return only(action, ["kind", "dx", "dy"]) && isDelta(dx) && isDelta(dy) ? { kind: "scroll", dx, dy } : null;
    }
    case "screenshot": return only(action, ["kind"]) ? { kind: "screenshot" } : null;
    default: return null;
  }
}

const NODE_KEYS = ["nodeId", "nodeTag", "fx", "fy"];
const isFraction = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
/** The node part of a person's input, or null when it names no node, or undefined when it is malformed. */
function personNode(input: Record<string, unknown>): PersonNode | null | undefined {
  const { nodeId, nodeTag, fx, fy } = input;
  if (nodeId === undefined && nodeTag === undefined && fx === undefined && fy === undefined) return null;
  if (!Number.isSafeInteger(nodeId) || (nodeId as number) <= 0
    || typeof nodeTag !== "string" || !/^[A-Z][A-Z0-9-]{0,31}$/.test(nodeTag)
    || (fx !== undefined && !isFraction(fx)) || (fy !== undefined && !isFraction(fy))
    || (fx === undefined) !== (fy === undefined)) return undefined;
  return { nodeId: nodeId as number, nodeTag, ...(fx === undefined ? {} : { fx, fy: fy as number }) };
}

/** The person's input as the wire carries it, or null for anything else. */
export function personInput(value: unknown): PersonInput | null {
  const input = record(value);
  if (input === null) return null;
  const node = personNode(input);
  if (node === undefined) return null;
  const at = node === null ? {} : node;
  switch (input["kind"]) {
    case "viewport": return node === null && only(input, ["kind", "width", "height"]) && isViewport(input["width"], input["height"])
      ? { kind: "viewport", width: Math.round(input["width"] as number), height: Math.round(input["height"] as number) } : null;
    case "click": return only(input, ["kind", "x", "y", ...NODE_KEYS]) && isPoint(input["x"], input["y"]) ? { kind: "click", x: input["x"] as number, y: input["y"] as number, ...at } : null;
    case "scroll": return only(input, ["kind", "dx", "dy", ...NODE_KEYS]) && isDelta(input["dx"]) && isDelta(input["dy"]) ? { kind: "scroll", dx: input["dx"], dy: input["dy"], ...at } : null;
    case "press": return only(input, ["kind", "key", ...NODE_KEYS]) && isKey(input["key"]) ? { kind: "press", key: input["key"], ...at } : null;
    case "text": return only(input, ["kind", "text", ...NODE_KEYS]) && isText(input["text"], MAX_TYPED_TEXT) ? { kind: "text", text: input["text"], ...at } : null;
    default: return null;
  }
}
