/**
 * The browser panel routes (packages/protocol/browser-panel.ts): the panels this server keeps for its PCs, opened,
 * shown and closed. The dispatcher's gate ran first: a watching device changes nothing here, and a change comes from
 * this app's own page. A server that manages no PCs has no panels and none of these routes.
 */
import {
  BROWSER_PANEL_ID, BROWSER_PANELS_PATH,
  type BrowserPanel, type BrowserPanelClosed, type BrowserPanelDisplay, type BrowserPanelList, type BrowserPanelOpened, type BrowserTabUpdate,
  type ChromeProfileImportResult, type ChromeProfilesList,
} from "../../../packages/protocol/browser-panel.ts";
import {
  ACT_SEGMENT, CONTROL_SEGMENT, HAND_BACK_SEGMENT, INPUT_SEGMENT, KEY_HEADER, MAX_TYPED_TEXT, RRWEB_SEGMENT, agentAction, personInput,
  type ActionResult, type BrowserControl, type ControlStarted, type ControlState, type RrwebBatch,
} from "../../../packages/protocol/browser-control.ts";
import { isWebAiUrl } from "../../../packages/protocol/web-ai.ts";
import { fromSdkCaller } from "../../../packages/protocol/delegation.ts";
import { LOCAL_MACHINE } from "../../../packages/protocol/machines.ts";
import { errorResponse } from "../herdr/worded-errors.ts";
import { deviceAuthorizationValue } from "../services/access/auth.ts";
import { isJsonObject, jsonResponse, setRequestRoute } from "../platform/http.ts";
import { ActionFailed, type BrowserControls } from "../services/browser/browser-control.ts";
import { BrowserPanelRefused, tabText, type BrowserPanels } from "../services/browser/browser-panels.ts";
import type { ChromeProfileImport } from "../services/browser/chrome-profile-import.ts";
import { MachineForwardError } from "../services/machines/port-forward.ts";
import { updateRequestAllowed } from "../services/updates/update-api.ts";
import { NO_ROUTE, type RouteAnswer, type RouteRequest } from "./route-request.ts";

const NO_STORE = { "cache-control": "no-store" };
const fail = (code: string, message: string, status: number): Response => jsonResponse({ error: { code, message } }, status, NO_STORE);
const OPEN_FIELDS = new Set(["machine_id", "pane_id", "url", "profile", "placement", "workspace_id", "connection_id"]);

function requireWindow(route: RouteRequest): void {
  if (!personCaller(route) || fromSdkCaller(route.request.headers) || route.permissions.readOnly) {
    throw new BrowserPanelRefused("browser_control_person_only");
  }
}

/**
 * Whether a request may be the person's side of a control (input, hand-back), never one that carries the agent's key or
 * names an SDK caller: an Ovis window's (its page's Origin, which admission checked), one through the relay, or one a
 * paired device signs with its own credential, as another Ovis that added this PC by its address passes on its
 * window's input (apps/host/services/machines/pc-browser-panels.ts). A program that forges one is not told apart.
 * `device: false`: the Ovis that passes the input on asks the window or the relay of its own callers, never a device
 * credential alone.
 */
export function personCaller({ request, ctx, pairedDevice }: Pick<RouteRequest, "request" | "ctx" | "pairedDevice">, { device = true } = {}): boolean {
  const { headers } = request;
  if (headers.has(KEY_HEADER) || fromSdkCaller(headers)) return false;
  if (ctx.peer.kind === "relay" || headers.has("origin")) return true;
  return device && pairedDevice !== null && deviceAuthorizationValue(request) !== undefined;
}

/** Whether a request comes from this PC itself, where its agents run (B1's test for a page of this PC's loopback). */
const fromHere = ({ ctx, loopback, forwarded }: RouteRequest): boolean => loopback && !forwarded && ctx.peer.kind !== "relay";

/**
 * Whether a request may be an agent's, which is told nothing of a page a person holds and does not close it under them:
 * one that names an SDK caller, or one from this PC that no window sent. A window's read carries no Origin, but the
 * app's client numbers each of its requests (apps/web/src/lib/api-request-id.ts).
 */
const agentCaller = (route: RouteRequest): boolean =>
  route.request.headers.has(KEY_HEADER) || fromSdkCaller(route.request.headers) ||
  (fromHere(route) && !personCaller(route) && !(route.request.method === "GET" &&
    (route.request.headers.get("sec-fetch-site") === "same-origin" || route.request.headers.has("x-request-id"))));

/**
 * `<id>/control[/act|/input|/hand-back]`: an agent's control of the panel's page. Starting and acting need no one's
 * approval: the agent names its pane on this PC, and each action carries the key the start returned.
 */
async function control(route: RouteRequest, panels: BrowserPanels, controls: BrowserControls, id: string, rest: readonly string[]): Promise<Response> {
  const { request, url, permissions } = route;
  const { method } = request;
  const key = request.headers.get(KEY_HEADER) ?? "";
  // the agent's side: agents run on this PC, so only a caller here
  const agentHere = (): void => { if (!fromHere(route)) throw new BrowserPanelRefused("browser_control_elsewhere"); };
  const person = (): void => { if (!personCaller(route)) throw new BrowserPanelRefused("browser_control_person_only"); };
  const body = async (): Promise<Record<string, unknown> | null> => {
    const value: unknown = await request.json().catch(() => null);
    return isJsonObject(value) ? value : null;
  };
  if (rest.length === 0) {
    setRequestRoute(`${BROWSER_PANELS_PATH}/:id/${CONTROL_SEGMENT}`);
    if (method === "GET") {
      const after = url.searchParams.get("after");
      const seq = after === null ? undefined : Number(after);
      if (seq !== undefined && !Number.isSafeInteger(seq)) return fail("invalid_query", "after is a whole number", 400);
      const state = await controls.state(id, seq, request.signal, agentCaller(route));
      // a device that only watches sees who holds the page and what was done, never the page
      // Same-origin GET fetches generally omit Origin. Keep agent-key requests out of the window path.
      const windowRead = personCaller(route) || (!request.headers.has(KEY_HEADER) && request.headers.get("sec-fetch-site") === "same-origin");
      if (state.control && panels.get(id).owners[0]?.placement === "standalone" &&
          (permissions.readOnly || !windowRead || fromSdkCaller(request.headers))) {
        return jsonResponse({ ...state, control: { ...state.control, url: "", title: "" } }, 200, NO_STORE);
      }
      return jsonResponse(state satisfies ControlState, 200, NO_STORE);
    }
    if (method === "POST") {
      const given = await body();
      if (given?.["op"] === "view" && Object.keys(given).length === 1) {
        person();
        const panel = panels.get(id);
        if (fromSdkCaller(request.headers) || panel.owners[0]?.placement !== "standalone" || panel.runs_in !== "pc" || isWebAiUrl(panel.url)) {
          throw new BrowserPanelRefused("browser_control_unavailable");
        }
        const { control } = await controls.start(id, id, false, "person");
        return jsonResponse({ control }, 200, NO_STORE);
      }
      agentHere();
      if (given === null || Object.keys(given).some((field) => field !== "pane_id" && field !== "fresh") || typeof given["pane_id"] !== "string" || given["pane_id"] === ""
        || (given["fresh"] !== undefined && typeof given["fresh"] !== "boolean")) {
        return fail("invalid_body", "Expected { pane_id } and, optionally, fresh", 400);
      }
      return jsonResponse(await controls.start(id, given["pane_id"], given["fresh"] === true) satisfies ControlStarted, 200, NO_STORE);
    }
    if (method !== "DELETE") return fail("method_not_allowed", "Use GET, POST or DELETE", 405);
    agentHere();
    controls.endByAgent(id, key);
    return jsonResponse({ ended: true }, 200, NO_STORE);
  }
  if (rest.length === 1 && rest[0] === RRWEB_SEGMENT) {
    setRequestRoute(`${BROWSER_PANELS_PATH}/:id/${CONTROL_SEGMENT}/${RRWEB_SEGMENT}`);
    if (method !== "GET") return fail("method_not_allowed", "Use GET", 405);
    // The recorded page is the person's to see: never an agent, an SDK caller or a watcher.
    const windowRead = personCaller(route) || (!request.headers.has(KEY_HEADER) && request.headers.get("sec-fetch-site") === "same-origin");
    if (!windowRead || permissions.readOnly || fromSdkCaller(request.headers)) {
      throw new BrowserPanelRefused("browser_control_person_only");
    }
    const after = url.searchParams.get("after");
    const seq = after === null ? undefined : Number(after);
    if (seq !== undefined && !Number.isSafeInteger(seq)) return fail("invalid_query", "after is a whole number", 400);
    // the asset hashes the window's cache already holds, so their data URLs are not sent again
    const have = new Set((url.searchParams.get("have") ?? "").split(".").filter((hash) => /^[0-9a-f]{16}$/.test(hash)).slice(0, 256));
    return jsonResponse(await controls.rrweb(id, seq, request.signal, have) satisfies RrwebBatch, 200, NO_STORE);
  }
  if (rest.length === 1 && rest[0] === "web-ai") {
    setRequestRoute(`${BROWSER_PANELS_PATH}/:id/${CONTROL_SEGMENT}/web-ai`);
    if (method !== "POST") return fail("method_not_allowed", "Use POST", 405);
    const window = !fromSdkCaller(request.headers) && personCaller(route);
    if (!window) agentHere();
    const given = await body();
    const op = given?.["op"];
    const pane = given?.["pane_id"];
    const task = given?.["task_id"];
    const timeout = given?.["timeout_ms"];
    const text = given?.["text"];
    const only = (...allowed: string[]): boolean => Object.keys(given ?? {}).every(field => field === "op" || allowed.includes(field));
    if (op === "select" && only("pane_id") && typeof pane === "string" && pane.trim()) {
      return jsonResponse(await controls.selectWebAi(id, pane, window), 200, NO_STORE);
    }
    const caller = window ? null : key;
    const conversation = given?.["conversation_id"];
    if (conversation !== undefined && !tabText(conversation)) return fail("invalid_body", "Invalid conversation", 400);
    const binding = typeof conversation === "string" ? { conversation_id: conversation } : {};
    if (op === "send" && only("text", "conversation_id") && typeof text === "string" && text.trim() && text.length <= MAX_TYPED_TEXT) {
      return jsonResponse(await controls.webAi(id, caller, { op, text, ...binding }, request.signal), 200, NO_STORE);
    }
    if (op === "wait" && only("task_id", "timeout_ms") && typeof task === "string" && task.length > 0 && task.length <= 128
      && (timeout === undefined || (typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 30_000))) {
      return jsonResponse(await controls.webAi(id, caller, { op, task_id: task, timeout_ms: timeout ?? 25_000 }, request.signal), 200, NO_STORE);
    }
    if ((op === "interrupt" || op === "reload") && only("conversation_id")) {
      return jsonResponse(await controls.webAi(id, caller, { op, ...binding }, request.signal), 200, NO_STORE);
    }
    const siteId = given?.["site_id"];
    if (op === "open" && window && only("site_id") && (siteId === null || (typeof siteId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(siteId)))) {
      return jsonResponse(await controls.webAi(id, caller, { op, site_id: siteId }, request.signal), 200, NO_STORE);
    }
    if (only() && (op === "state" || op === "read" || op === "takeOver" || op === "diagnostics")) {
      return jsonResponse(await controls.webAi(id, caller, { op }, request.signal), 200, NO_STORE);
    }
    return fail("invalid_body", "Invalid Web AI command.", 400);
  }
  if (rest.length > 1 || ![ACT_SEGMENT, INPUT_SEGMENT, HAND_BACK_SEGMENT].includes(rest[0]!)) return fail("not_found", "not found", 404);
  setRequestRoute(`${BROWSER_PANELS_PATH}/:id/${CONTROL_SEGMENT}/${rest[0]}`);
  if (method !== "POST") return fail("method_not_allowed", "Use POST", 405);
  if (rest[0] === HAND_BACK_SEGMENT) {
    person();
    return jsonResponse({ control: controls.handBack(id) } satisfies { control: BrowserControl }, 200, NO_STORE);
  }
  const given = await body();
  if (rest[0] === INPUT_SEGMENT) {
    person();
    const input = personInput(given?.["input"]);
    if (input === null || Object.keys(given ?? {}).length !== 1) return fail("invalid_body", "Expected { input }", 400);
    return jsonResponse({ control: await controls.input(id, input) } satisfies { control: BrowserControl }, 200, NO_STORE);
  }
  agentHere();
  const action = agentAction(given?.["action"]);
  if (action === null || Object.keys(given ?? {}).length !== 1) return fail("invalid_body", "Expected { action }", 400);
  return jsonResponse({ result: await controls.act(id, key, action) } satisfies { result: ActionResult }, 200, NO_STORE);
}

async function answer(route: RouteRequest, panels: BrowserPanels, controls: BrowserControls | null, chromeImport: ChromeProfileImport | null, rest: readonly string[]): Promise<Response> {
  const { request, url, ctx, permissions, loopback, forwarded } = route;
  const { method } = request;
  // A Web AI panel remembers the active conversation path when a window reads it.
  // Do not give that path to an agent through the panel roster during a hold.
  const visible = (panel: BrowserPanel): BrowserPanel =>
    isWebAiUrl(panel.url) && agentCaller(route) && controls?.heldByPerson(panel.id)
      ? { ...panel, url: new URL(panel.url).origin + "/" } : panel;
  if (rest.length === 0) {
    setRequestRoute(BROWSER_PANELS_PATH);
    if (method === "GET") return jsonResponse({ panels: panels.list(url.searchParams.get("machine_id") ?? undefined).map(visible) } satisfies BrowserPanelList, 200, NO_STORE);
    if (method !== "POST") return fail("method_not_allowed", "Use GET or POST", 405);
    const body: unknown = await request.json().catch(() => null);
    if (!isJsonObject(body) || Object.keys(body).some((key) => !OPEN_FIELDS.has(key)) || (body["placement"] === "standalone"
        ? body["pane_id"] !== undefined : typeof body["pane_id"] !== "string" || body["pane_id"] === "")
      || typeof body["url"] !== "string" || (body["machine_id"] !== undefined && (typeof body["machine_id"] !== "string" || body["machine_id"] === ""))
      || (body["profile"] !== undefined && typeof body["profile"] !== "string") || (body["placement"] !== undefined && body["placement"] !== "pane" && body["placement"] !== "standalone")) {
      return fail("invalid_body", "Expected url with pane_id or standalone placement", 400);
    }
    const workspaceId = body["workspace_id"];
    const connectionId = body["connection_id"];
    if ((connectionId !== undefined && !tabText(connectionId)) || (workspaceId !== undefined && !tabText(workspaceId))
      || ((connectionId !== undefined || workspaceId !== undefined) && body["placement"] !== "standalone")) {
      return fail("invalid_body", "Invalid standalone tab", 400);
    }
    if (connectionId !== undefined) requireWindow(route);
    const panel = await panels.open({
      workspaceId, connectionId,
      machineId: body["machine_id"] ?? LOCAL_MACHINE, paneId: typeof body["pane_id"] === "string" ? body["pane_id"] : "", url: body["url"], profile: body["profile"], placement: body["placement"],
    });
    return jsonResponse({ panel } satisfies BrowserPanelOpened, 200, NO_STORE);
  }
  if (rest.length === 2 && rest[0] === "extension"
    && (rest[1] === "pair" || rest[1] === "targets" || rest[1] === "share" || rest[1] === "revoke")) {
    setRequestRoute(`${BROWSER_PANELS_PATH}/extension/${rest[1]}`);
    if (method !== "POST") return fail("method_not_allowed", "Use POST", 405);
    requireWindow(route);
    if (rest[1] === "targets") {
      return jsonResponse({ targets: panels.targets(), devices: panels.devices() }, 200, NO_STORE);
    }
    if (rest[1] === "share" || rest[1] === "revoke") {
      const body: unknown = await request.json().catch(() => null);
      const field = rest[1] === "share" ? "target_id" : "device_id";
      if (!isJsonObject(body) || Object.keys(body).length !== 1 || !tabText(body[field])) {
        return fail("invalid_body", `Expected { ${field} }`, 400);
      }
      try {
        if (rest[1] === "share") return jsonResponse({ target: await panels.share(body[field] as string) }, 200, NO_STORE);
        panels.revokeDevice(body[field] as string);
        return jsonResponse({ ok: true }, 200, NO_STORE);
      } catch { throw new BrowserPanelRefused("extension_unavailable"); }
    }
    try { return jsonResponse(panels.extensions.pair(), 200, NO_STORE); }
    catch { throw new BrowserPanelRefused("extension_unavailable"); }
  }
  // The person's own Chrome profiles (issue #153), named before a panel ID is read from the path, as extension/*
  // is: chrome-profiles is no panel. The person's act alone: a window, never an agent, an SDK caller or a watcher.
  if (rest[0] === "chrome-profiles" && (rest.length === 1 || (rest.length === 2 && rest[1] === "import"))) {
    setRequestRoute(rest.length === 1 ? `${BROWSER_PANELS_PATH}/chrome-profiles` : `${BROWSER_PANELS_PATH}/chrome-profiles/import`);
    requireWindow(route);
    if (chromeImport === null) throw new BrowserPanelRefused("chrome_import_unavailable");
    if (rest.length === 1) {
      if (method !== "GET") return fail("method_not_allowed", "Use GET", 405);
      return jsonResponse(chromeImport.list() satisfies ChromeProfilesList, 200, NO_STORE);
    }
    if (method !== "POST") return fail("method_not_allowed", "Use POST", 405);
    const body: unknown = await request.json().catch(() => null);
    if (!isJsonObject(body) || Object.keys(body).some((field) => field !== "profile_dir" && field !== "panel_id" && field !== "confirm")
      || typeof body["profile_dir"] !== "string" || (body["panel_id"] !== undefined && typeof body["panel_id"] !== "string")) {
      return fail("invalid_body", "Step: read the import request. Cause: expected { profile_dir, confirm: true } and, optionally, panel_id. Next: send that shape, with a profile_dir from the chrome-profiles list.", 400);
    }
    const imported = await chromeImport.importProfile({ profile_dir: body["profile_dir"], panel_id: body["panel_id"], confirm: body["confirm"] });
    return jsonResponse(imported satisfies ChromeProfileImportResult, 200, NO_STORE);
  }
  const id = rest[0]!;
  if (!BROWSER_PANEL_ID.test(id)) return fail("not_found", "not found", 404);
  const action = rest[1];
  if (rest.length === 2 && (action === "tab" || action === "focus" || action === "delegate")) {
    setRequestRoute(`${BROWSER_PANELS_PATH}/:id/${action}`);
    if (method !== "POST") return fail("method_not_allowed", "Use POST", 405);
    requireWindow(route);
    if (action === "focus") {
      const connection = panels.get(id).connection;
      if (connection?.state !== "connected") throw new BrowserPanelRefused("extension_unavailable");
      try { await panels.extensions.focus(connection.id); }
      catch { throw new BrowserPanelRefused("extension_unavailable"); }
      return jsonResponse({ ok: true }, 200, NO_STORE);
    }
    const body: unknown = await request.json().catch(() => null);
    if (!isJsonObject(body)) return fail("invalid_body", "Expected an object", 400);
    if (action === "delegate") {
      const pane = body["pane_id"];
      if (!controls || Object.keys(body).length !== 1 || (pane !== null && !tabText(pane))) return fail("invalid_body", "Expected pane_id or null", 400);
      await controls.allowAgent(id, pane);
      return jsonResponse({ ok: true }, 200, NO_STORE);
    }
    const changes: BrowserTabUpdate = {};
    for (const [field, value] of Object.entries(body)) {
      if (field === "workspace_id" && (value === null || tabText(value))) changes.workspace_id = value;
      else if (field === "connection_id" && tabText(value)) changes.connection_id = value;
      else if (field === "label" && (value === "" || tabText(value))) changes.label = value;
      else return fail("invalid_body", "Invalid tab setting", 400);
    }
    if (!Object.keys(changes).length) return fail("invalid_body", "Empty tab update", 400);
    return jsonResponse({ panel: await panels.updateTab(id, changes) }, 200, NO_STORE);
  }
  if (rest[1] === CONTROL_SEGMENT && controls !== null) return control(route, panels, controls, id, rest.slice(2));
  if (rest.length > 2 || (rest.length === 2 && rest[1] !== "display")) return fail("not_found", "not found", 404);
  if (rest.length === 2) {
    setRequestRoute(`${BROWSER_PANELS_PATH}/:id/display`);
    if (method !== "POST") return fail("method_not_allowed", "Use POST", 405);
    const relay = ctx.peer.kind === "relay";
    const panel = panels.get(id);
    if (visible(panel) !== panel) throw new BrowserPanelRefused("browser_control_paused");
    const shown = await panels.display(id, { here: loopback && !forwarded && !relay, relay, owner: permissions.owner && updateRequestAllowed(request) }, request.signal);
    return jsonResponse(shown satisfies BrowserPanelDisplay, 200, NO_STORE);
  }
  setRequestRoute(`${BROWSER_PANELS_PATH}/:id`);
  if (method === "GET") return jsonResponse({ panel: visible(panels.get(id)) } satisfies BrowserPanelOpened, 200, NO_STORE);
  if (method !== "DELETE") return fail("method_not_allowed", "Use GET or DELETE", 405);
  if (controls?.heldByPerson(id) === true && agentCaller(route)) throw new BrowserPanelRefused("browser_control_paused");
  if (panels.get(id).connection) requireWindow(route);
  const closed = await panels.close(id, url.searchParams.get("tab_id") ?? undefined);
  // the tab that let go may be the one its agent drives from, and a panel no tab holds has no page to drive
  controls?.observe();
  return jsonResponse({ panel: closed } satisfies BrowserPanelClosed, 200, NO_STORE);
}

export function browserRoutes(route: RouteRequest): RouteAnswer | Promise<RouteAnswer> {
  const { pathname } = route;
  if (pathname !== BROWSER_PANELS_PATH && !pathname.startsWith(`${BROWSER_PANELS_PATH}/`)) return NO_ROUTE;
  const panels = route.ctx.services.browserPanels;
  if (panels === null) return NO_ROUTE;
  return answer(route, panels, route.ctx.services.browserControls, route.ctx.services.chromeProfileImport ?? null, pathname === BROWSER_PANELS_PATH ? [] : pathname.slice(BROWSER_PANELS_PATH.length + 1).split("/")).catch((error: unknown) => {
    if (error instanceof BrowserPanelRefused) return fail(error.code, error.message, error.status);
    if (error instanceof ActionFailed) return fail("browser_action_failed", error.message, 422);
    if (error instanceof MachineForwardError) return fail(error.code, error.message, 499);
    return errorResponse(error);
  });
}
