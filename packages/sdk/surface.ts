import type { z } from "zod";
import { KEY_HEADER } from "../protocol/browser-control.ts";
import type { PromptAnswer } from "../protocol/pane-prompt.ts";
import type { UsageProviderId } from "../protocol/usage.ts";
import { OvisError } from "./errors.ts";
import { encodeBase64 } from "./files.ts";
import type { MachineClient, MachinesApi } from "./machine-client.ts";
import type { NativeClient } from "./core.ts";
import type { OvisTransport } from "./transport.ts";
import { machinePath } from "../protocol/machines.ts";
import { REPORT_NEEDS_ACTION_TYPES } from "../protocol/inbox.ts";
import { requestJson, sendJson } from "./transport.ts";
import {
  OVIS_SDK_SURFACE,
  getSurfaceSchema,
  type JsonSchemaObject,
  type OvisSurfaceEntry,
  type SurfaceInputFor,
  type SurfaceAccess,
  type SurfaceCategory,
  type SurfaceToolName,
} from "./surface-registry.ts";

export {
  OVIS_SDK_SURFACE,
  type JsonSchemaObject,
  type OvisSurfaceEntry,
  type SurfaceInputFor,
  type SurfaceAccess,
  type SurfaceCategory,
  type SurfaceToolName,
};

export interface InvokeSurfaceOptions {
  readonly allowedTools?: ReadonlySet<string>;
  readonly readOnly?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Structural client interface accepted by `invokeSurface` (satisfied by `OvisClient`). */
export interface OvisSurfaceClient extends Pick<NativeClient,
  "sessions" | "exec" | "tasks" | "jobs" | "terminals" | "workspaces" | "files" | "usage" | "browser" | "webAi"> {
  readonly transport?: OvisTransport;
  readonly machines: MachinesApi;
  machine(id: string): MachineClient;
}

const SURFACE_BY_NAME: ReadonlyMap<string, OvisSurfaceEntry> = new Map(
  OVIS_SDK_SURFACE.map((entry) => [entry.name, entry]),
);

function isSurfaceToolName(toolName: string): toolName is SurfaceToolName {
  return SURFACE_BY_NAME.has(toolName);
}

/** Returns true iff `entry` is strictly passive and permitted in read-only mode. */
export function isSurfaceEntryReadOnly(entry: OvisSurfaceEntry): boolean {
  return entry.access === "read" && entry.readOnly !== false;
}

export function getSurfaceEntry(toolName: string): OvisSurfaceEntry | undefined {
  return SURFACE_BY_NAME.get(toolName);
}

export function listSurfaceEntries(filter?: {
  readonly category?: SurfaceCategory | undefined;
  readonly access?: SurfaceAccess | undefined;
  readonly readOnly?: boolean | undefined;
}): readonly OvisSurfaceEntry[] {
  if (filter === undefined) return OVIS_SDK_SURFACE;
  return OVIS_SDK_SURFACE.filter(
    (entry) =>
      (filter.category === undefined || entry.category === filter.category) &&
      (filter.access === undefined || entry.access === filter.access) &&
      (filter.readOnly === undefined || isSurfaceEntryReadOnly(entry) === filter.readOnly),
  );
}

export interface SurfaceFilter {
  readonly readOnly?: boolean;
  readonly only?: readonly string[];
  readonly exclude?: readonly string[];
}

/** Matches a tool entry against an exact name (`sessions.list`), domain wildcard (`sessions.*`), or category (`sessions`). */
export function matchesToolPattern(entry: OvisSurfaceEntry, rawPattern: string): boolean {
  const pattern = rawPattern.trim();
  if (pattern.length === 0) return false;
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return entry.name.startsWith(pattern.slice(0, -1));
  }
  if (!pattern.includes(".")) {
    return entry.category === pattern || entry.name.startsWith(`${pattern}.`);
  }
  return entry.name === pattern;
}

/** Filters `OVIS_SDK_SURFACE` according to `--read-only`, `--only`, and `--exclude`. */
export function filterSurfaceEntries(options: SurfaceFilter = {}): readonly OvisSurfaceEntry[] {
  const only = options.only?.filter((item) => item.trim().length > 0) ?? [];
  const exclude = options.exclude?.filter((item) => item.trim().length > 0) ?? [];
  return OVIS_SDK_SURFACE.filter((entry) => {
    if (options.readOnly === true && !isSurfaceEntryReadOnly(entry)) return false;
    if (only.length > 0 && !only.some((pattern) => matchesToolPattern(entry, pattern))) return false;
    if (exclude.length > 0 && exclude.some((pattern) => matchesToolPattern(entry, pattern))) return false;
    return true;
  });
}

/** One policy controls both discovery and execution, even if the caller mutates its filter later. */
export function createSurface(client: OvisSurfaceClient, filter: SurfaceFilter = {}) {
  const entries = filterSurfaceEntries(filter);
  const allowedTools = new Set(entries.map(entry => entry.name));
  const readOnly = filter.readOnly === true;
  return {
    entries,
    call(toolName: string, input: unknown = {}, signal?: AbortSignal) {
      return invokeSurface(client, toolName, input, { readOnly, allowedTools, signal });
    },
  };
}

function asObjectInput(input: unknown, toolName: string): Record<string, unknown> {
  if (input === undefined || input === null) return Object.create(null) as Record<string, unknown>;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new OvisError({
      kind: "usage",
      code: "invalid_arguments",
      message: `Input for ${toolName} must be a JSON object.`,
    });
  }
  // Copy own keys without recursing through potentially deep, not-yet-validated JSON.
  const root = Object.create(null) as Record<string, unknown>;
  const copies = new WeakMap<object, object>([[input, root]]);
  const pending: [object, object][] = [[input, root]];
  for (const [source, target] of pending) {
    for (const [key, value] of Object.entries(source)) {
      let copy: unknown = value;
      if (value !== null && typeof value === "object") {
        copy = copies.get(value);
        if (copy === undefined) {
          const child: object = Array.isArray(value) ? new Array(value.length) : Object.create(null);
          copies.set(value, child);
          pending.push([value, child]);
          copy = child;
        }
      }
      Object.defineProperty(target, key, { value: copy, enumerable: true, writable: true, configurable: true });
    }
  }
  return root;
}

function formatIssuePath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      out += `[${segment}]`;
    } else {
      const key = String(segment);
      out += out.length > 0 ? `.${key}` : key;
    }
  }
  return out;
}

function valueAtPath(root: Record<string, unknown>, path: readonly PropertyKey[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      if (typeof segment !== "number") return undefined;
      current = current[segment];
    } else {
      const key = String(segment);
      current = Object.hasOwn(current, key) ? (current as Record<string, unknown>)[key] : undefined;
    }
  }
  return current;
}

function isMissingRequiredIssue(issue: z.ZodError["issues"][number], args: Record<string, unknown>): boolean {
  if (issue.code !== "invalid_type" && issue.code !== "invalid_union" && issue.code !== "invalid_value") return false;
  const lastSegment = issue.path[issue.path.length - 1];
  return typeof lastSegment === "string" && valueAtPath(args, issue.path) === undefined;
}

function zodErrorToOvisError(error: z.ZodError, args: Record<string, unknown>, toolName: string): OvisError {
  // Top-level unknown options always report `unknown_option` ahead of missing required fields.
  const topUnknown = error.issues.find((issue) => issue.code === "unrecognized_keys" && issue.path.length === 0);
  if (topUnknown !== undefined && topUnknown.code === "unrecognized_keys") {
    const keys = topUnknown.keys.map((k) => `"${k}"`).join(", ");
    return new OvisError({
      kind: "usage",
      code: "unknown_option",
      message: `${toolName} does not allow unexpected property ${keys}.`,
    });
  }

  // Missing required fields take precedence over type/bounds issues on sibling fields.
  const missing = error.issues.find((issue) => isMissingRequiredIssue(issue, args));
  if (missing !== undefined) {
    const pathStr = formatIssuePath(missing.path);
    return new OvisError({
      kind: "usage",
      code: "missing_argument",
      message: `${toolName} requires "${pathStr}".`,
    });
  }

  const issue = error.issues[0];
  if (issue === undefined) {
    return new OvisError({
      kind: "usage",
      code: "invalid_arguments",
      message: `Invalid arguments for ${toolName}.`,
    });
  }

  const pathStr = formatIssuePath(issue.path);
  const label = pathStr.length > 0 ? `"${pathStr}"` : "input";

  if (issue.code === "unrecognized_keys") {
    const firstKey = issue.keys[0] ?? "";
    const propPath = pathStr.length > 0 ? `${pathStr}.${firstKey}` : firstKey;
    return new OvisError({
      kind: "usage",
      code: "invalid_arguments",
      message: `${toolName} does not allow unexpected property "${propPath}".`,
    });
  }

  return new OvisError({
    kind: "usage",
    code: "invalid_arguments",
    message: `${toolName} argument ${label}: ${issue.message}`,
  });
}

type ValidatedSurfaceInput = {
  [Name in SurfaceToolName]: readonly [toolName: Name, args: SurfaceInputFor<Name>];
}[SurfaceToolName];

function validateSurfaceInput(
  toolName: SurfaceToolName,
  input: unknown,
): ValidatedSurfaceInput {
  const cleaned = asObjectInput(input, toolName);
  const parsed = getSurfaceSchema(toolName).safeParse(cleaned);
  if (!parsed.success) {
    throw zodErrorToOvisError(parsed.error, cleaned, toolName);
  }
  // The schema was selected by this exact name. Preserve the correlation across dispatch.
  return [toolName, parsed.data] as ValidatedSurfaceInput;
}

function decodeSurfaceFileRead(bytes: Uint8Array): { readonly encoding: "utf8" | "base64"; readonly content: string } {
  if (!bytes.includes(0)) {
    try {
      return {
        encoding: "utf8",
        // ignoreBOM keeps a leading byte-order mark in the text, so the bytes round-trip
        content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      };
    } catch {
      // Binary or truncated/invalid UTF-8 bytes must stay base64-encoded rather than mislabelled as utf8.
    }
  }
  return {
    encoding: "base64",
    content: encodeBase64(bytes),
  };
}

/**
 * Validates and dispatches a declarative Ovis SDK tool invocation (for `ovis sdk` and `ovis mcp`).
 * Enforces `readOnly`, unknown tool names, unknown input keys, required arguments, and `machineId` scoping.
 */
export async function invokeSurface(
  client: OvisSurfaceClient,
  requestedToolName: string,
  input: unknown = {},
  options?: InvokeSurfaceOptions,
): Promise<unknown> {
  const entry = SURFACE_BY_NAME.get(requestedToolName);
  if (entry === undefined || !isSurfaceToolName(requestedToolName)) {
    throw new OvisError({
      kind: "not_found",
      code: "unknown_tool",
      message: `Unknown Ovis SDK tool "${requestedToolName}".`,
      hint: "List available tools from OVIS_SDK_SURFACE.",
      details: { toolName: requestedToolName },
    });
  }
  if (options?.readOnly === true && !isSurfaceEntryReadOnly(entry)) {
    throw new OvisError({
      kind: "forbidden",
      code: "read_only",
      message: `Tool "${requestedToolName}" is not permitted in read-only mode.`,
      details: { toolName: requestedToolName, access: entry.access, readOnly: false },
    });
  }

  if (options?.allowedTools !== undefined && !options.allowedTools.has(requestedToolName)) {
    throw new OvisError({
      kind: "forbidden",
      code: "tool_filtered",
      message: `Tool "${requestedToolName}" is disabled by server tool filter policy.`,
      details: { toolName: requestedToolName },
    });
  }

  const [toolName, args] = validateSurfaceInput(requestedToolName, input);

  const signal = options?.signal;
  const machineId = Object.hasOwn(entry.inputSchema.properties, "machineId") && "machineId" in args && Object.hasOwn(args, "machineId")
    ? args.machineId
    : undefined;
  const target = machineId !== undefined && machineId !== "local" ? client.machine(machineId) : client;
  switch (toolName) {
    // machines.*
    case "machines.exec":
      return target.exec({
        argv: args.argv,
        cwd: args.cwd,
        timeoutSeconds: args.timeoutSeconds,
        signal,
      });
    case "machines.list": {
      const verifySourceBoot = args.verifySourceBoot;
      if (options?.readOnly === true && verifySourceBoot !== undefined) {
        throw new OvisError({
          kind: "forbidden",
          code: "read_only",
          message: 'machines.list option "verifySourceBoot" is blocked in read-only mode.',
          details: { toolName, option: "verifySourceBoot" },
        });
      }
      return client.machines.list({
        verifySourceBoot,
        compact: args.compact,
        signal,
      });
    }

    case "jobs.start":
      return target.jobs.start({
        key: args.key,
        argv: args.argv,
        cwd: args.cwd,
        signal,
      });
    case "jobs.list":
      return target.jobs.list({ signal });
    case "jobs.read":
      return target.jobs.get(args.id).result({ signal });
    case "jobs.wait":
      return target.jobs.get(args.id).wait({ waitMs: args.waitMs, signal });
    case "jobs.cancel":
      return target.jobs.get(args.id).cancel({ signal });

    case "tasks.start":
    case "tasks.assign": {
      const task = {
        from: args.from,
        key: args.key,
        prompt: args.prompt,
        parentId: args.parentId,
        signal,
      };
      if (toolName === "tasks.start") {
        return target.tasks.start({ ...task, agent: args.agent, label: args.label });
      }
      return target.tasks.assign({
        ...task,
        agent: args.agent,
        to: args.to,
        target: args.target,
      });
    }
    case "tasks.list":
      return target.tasks.list({ signal });
    case "tasks.read":
      return target.tasks.read(args.id, { signal });
    case "tasks.wait":
      return target.tasks.wait(args.id, { waitMs: args.waitMs, signal });
    case "tasks.cancel":
      return target.tasks.cancel(args.id, {
        by: args.by,
        signal,
      });
    case "tasks.artifact":
      return target.tasks.artifact(args.id, args.path, { signal });
    case "tasks.report":
      return target.tasks.report(args.id, {
        by: args.by,
        outcome: args.outcome,
        uploads: args.uploads,
        summary: args.summary,
        artifacts: args.artifacts,
        signal,
      });

    case "sessions.spawn":
      return target.sessions.spawn({
        workspaceId: args.workspaceId,
        agent: args.agent,
        label: args.label,
        prompt: args.prompt,
        signal,
      });
    case "sessions.self":
      return target.sessions.self({
        terminalId: args.terminalId,
        paneId: args.paneId,
        cwd: args.cwd,
        physicalCwd: args.physicalCwd,
        signal,
      });
    case "sessions.list":
      return target.sessions.list({ signal });
    case "sessions.read":
      return target.sessions.get(args.paneId).read({
        prompts: args.prompts,
        before: args.before,
        since: args.since,
        from: args.from,
        signal,
      });
    case "sessions.prompt":
      return target.sessions.get(args.paneId).prompt({ signal });
    case "sessions.answer":
      // Zod's optional output permits explicit undefined while PromptAnswer models absent keys only.
      await target.sessions.get(args.paneId).answer(args.answer as Omit<PromptAnswer, "pane_id">, { signal });
      return { ok: true };
    case "sessions.commands":
      return target.sessions.get(args.paneId).commands({ signal });
    case "sessions.model":
      return target.sessions.get(args.paneId).model({ signal });
    case "sessions.set_model":
      return target.sessions.get(args.paneId).setModel(args.model, { binding: args.binding, signal });
    case "sessions.set_reasoning":
      return target.sessions.get(args.paneId).setReasoning(args.effort, { binding: args.binding, signal });
    case "sessions.send":
      return target.sessions.get(args.paneId).send(args.message, {
        signal,
        target: args.target,
      });
    case "sessions.delegate":
      return target.sessions.delegate({
        from: args.from,
        to: args.to,
        message: args.message,
        key: args.key,
        target: args.target,
        signal,
      });
    case "sessions.delegations":
      return target.sessions.delegations({
        paneId: args.paneId,
        id: args.id,
        since: args.since,
        waitMs: args.waitMs,
        signal,
      });
    case "sessions.cancel_delegation":
      return target.sessions.cancelDelegation(args.id, {
        by: args.by,
        takeBack: args.takeBack,
        signal,
      });
    case "sessions.history":
    case "sessions.resume": {
      const source = {
        workspaceId: args.workspaceId,
        agent: args.agent,
        paneId: args.paneId,
        signal,
      };
      if (toolName === "sessions.history") return target.sessions.history(source);
      return target.sessions.resume({
        ...source,
        sessionId: args.sessionId,
        storeKey: args.storeKey,
      });
    }

    // terminals.*
    case "terminals.list":
      return target.terminals.list({ passive: true, signal });
    case "terminals.read":
      return target.terminals.get(args.paneId).read({
        source: args.source,
        format: args.format,
        lines: args.lines,
        signal,
      });
    case "terminals.send":
      return target.terminals.get(args.paneId).send(args.text, {
        expect: args.expect,
        key: args.key,
        delivery: args.delivery,
        force: args.force,
        signal,
      });
    case "terminals.keys":
      return target.terminals.get(args.paneId).keys(args.keys, { signal });
    case "terminals.interrupt":
      return target.terminals.get(args.paneId).interrupt({ signal });
    case "terminals.resize":
      return target.terminals.get(args.paneId).resize(args.direction, {
        amount: args.amount,
        signal,
      });
    case "terminals.rename":
      return target.terminals.get(args.paneId).rename(args.label, { signal });
    case "terminals.close":
      return target.terminals.get(args.paneId).close({ signal });

    // workspaces.*
    case "workspaces.list":
      return target.workspaces.list({ passive: true, signal });
    case "workspaces.create":
      return target.workspaces.create({
        cwd: args.cwd,
        label: args.label,
        agent: args.agent,
        first_message: args.first_message,
        first_message_connection: args.first_message_connection,
        env: args.env,
        signal,
      });
    case "workspaces.rename":
      return target.workspaces.rename(args.workspaceId, args.label, { signal });
    case "workspaces.close":
      return target.workspaces.close(args.workspaceId, {
        closeGroup: args.closeGroup,
        signal,
      });
    case "workspaces.create_tab":
      return target.workspaces.createTab(args.workspaceId, {
        cwd: args.cwd,
        label: args.label,
        agent: args.agent,
        first_message: args.first_message,
        first_message_connection: args.first_message_connection,
        env: args.env,
        signal,
      });
    case "workspaces.split":
      return target.workspaces.split(args.paneId, args.direction, {
        focus: args.focus,
        signal,
      });
    case "workspaces.worktrees_list":
      return target.workspaces.worktrees.list(args.workspaceId, { signal });
    case "workspaces.worktrees_create":
      return target.workspaces.worktrees.create({
        workspaceId: args.workspaceId,
        branch: args.branch,
        base: args.base,
        label: args.label,
        path: args.path,
        agent: args.agent,
        signal,
      });
    case "workspaces.worktrees_remove":
      return target.workspaces.worktrees.remove(args.workspaceId, {
        force: args.force,
        expectedCheckout: args.expectedCheckout,
        expectedGitId: args.expectedGitId,
        signal,
      });

    // web_ai.*
    case "web_ai.list":
      return target.webAi.list({ signal });
    case "web_ai.open":
    case "web_ai.select": {
      const { panelId, controlKey } = toolName === "web_ai.open"
        ? await target.webAi.open(args.paneId, { provider: args.provider, signal })
        : await target.webAi.select(args.panelId, args.paneId, { signal });
      return { panelId, controlKey };
    }
    case "web_ai.send":
    case "web_ai.wait":
    case "web_ai.state":
    case "web_ai.read":
    case "web_ai.interrupt":
    case "web_ai.take_over":
    case "web_ai.reload": {
      const driver = target.webAi.driver(args.panelId, args.controlKey);
      switch (toolName) {
        case "web_ai.send": return driver.send(args.text, { signal, conversationId: args.conversationId });
        case "web_ai.wait": return driver.wait(args.taskId, { signal, timeoutMs: args.timeoutMs });
        case "web_ai.state": return driver.state({ signal });
        case "web_ai.read": return driver.read({ signal });
        case "web_ai.interrupt": return driver.interrupt({ signal, conversationId: args.conversationId });
        case "web_ai.take_over": return driver.takeOver({ signal });
        case "web_ai.reload": return driver.reload({ signal, conversationId: args.conversationId });
      }
    }
    // browser.*
    case "browser.list":
      return target.browser.list({ signal });
    case "browser.open":
      return target.browser.open(args.paneId, args.url, {
        place: args.place,
        signal,
      });
    case "browser.close":
      return { panel: await target.browser.close(args.panelId, { tabId: args.tabId, signal }) };
    case "browser.control": {
      const { control, driver } = await target.browser.control(args.panelId, args.paneId, {
        fresh: args.fresh,
        signal,
      });
      // the key once, as controlKey: the DevTools Protocol's address names the header it goes in
      return {
        control,
        controlKey: driver.key,
        ...(driver.cdp === null ? {} : { cdp: { url: driver.cdp.url, header: KEY_HEADER } }),
      };
    }
    case "browser.state":
      return target.browser.controlState(args.panelId, { signal });
    case "browser.navigate":
    case "browser.read":
    case "browser.click":
    case "browser.type":
    case "browser.press":
    case "browser.scroll":
    case "browser.screenshot":
    case "browser.end": {
      const driver = target.browser.driver(args.panelId, args.controlKey);
      switch (toolName) {
        case "browser.navigate": return driver.navigate(args.url, { signal });
        case "browser.read": return driver.read({ selector: args.selector, signal });
        case "browser.click": {
          const selector = args.selector;
          const x = args.x;
          const y = args.y;
          if (selector !== undefined) {
            if (x !== undefined && y !== undefined) {
              throw new OvisError({ kind: "usage", code: "invalid_arguments", message: `${toolName} takes either selector or both x and y.` });
            }
            return driver.click(selector, { signal });
          }
          if (x === undefined || y === undefined) {
            throw new OvisError({ kind: "usage", code: "invalid_arguments", message: `${toolName} takes either selector or both x and y.` });
          }
          return driver.click({ x, y }, { signal });
        }
        case "browser.type": return driver.type(args.text, { selector: args.selector, submit: args.submit, signal });
        case "browser.press": return driver.press(args.key, { signal });
        case "browser.scroll": return driver.scroll(args.dy, { dx: args.dx, signal });
        case "browser.screenshot": return driver.screenshot({ signal });
        case "browser.end":
          await driver.end({ signal });
          return { ended: true };
      }
    }

    // files.*
    case "files.stat":
      return target.files.stat({
        path: args.path,
        paneId: args.paneId,
        signal,
      });
    case "files.read": {
      const result = await target.files.read({
        path: args.path,
        paneId: args.paneId,
        maxBytes: args.maxBytes,
        signal,
      });
      const decoded = decodeSurfaceFileRead(result.bytes);
      return {
        path: result.path,
        contentType: result.contentType,
        size: result.size,
        encoding: decoded.encoding,
        content: decoded.content,
      };
    }
    case "files.text":
      return target.files.text({
        paneId: args.paneId,
        path: args.path,
        signal,
      });
    case "files.search_conversation":
      return target.files.searchConversation({
        paneId: args.paneId,
        query: args.query,
        before: args.before,
        historyId: args.historyId,
        signal,
      });
    case "files.upload_image":
      return target.files.uploadImage({
        paneId: args.paneId,
        contentType: args.contentType,
        dataBase64: args.dataBase64,
        name: args.name,
        signal,
      });

    // usage.*
    // The surface keeps an open string[] schema while UsageApi's TS type lists known provider ids.
    case "usage.quotas":
      return target.usage.quotas({
        refresh: args.refresh,
        providers: args.providers as UsageProviderId[] | undefined,
        signal,
      });
    case "usage.accounts":
      return target.usage.accounts({
        refresh: args.refresh,
        providers: args.providers as UsageProviderId[] | undefined,
        signal,
      });

    // inbox.* / team.* (issue #2): thin HTTP over the host routes; auth is the
    // existing host token/owner socket (see docs/sdk-inbox-team.md).
    case "inbox.summary":
    case "inbox.list":
    case "inbox.read":
    case "inbox.mark":
    case "inbox.mark_all_read":
    case "inbox.delete":
    case "inbox.archive":
    case "inbox.notifications":
    case "inbox.preferences_get":
    case "inbox.preferences_set":
    case "team.teams_list":
    case "team.tasks_list":
    case "team.task_read":
    case "team.task_create":
    case "team.plan_submit":
    case "team.task_report": {
      const transport = client.transport;
      if (!transport) throw new OvisError({ kind: "unsupported", code: "transport_required", message: `${toolName} needs an HTTP transport client.` });
      const pathOf = (path: string) => machinePath(machineId ?? "local", path);
      const get = (path: string) => requestJson(transport, path, { method: "GET", ...(signal && { signal }) });
      const post = (path: string, body: unknown) => sendJson(transport, "POST", path, body, signal);
      if (toolName === "inbox.summary") return get(pathOf("inbox/summary"));
      if (toolName === "inbox.list") {
        const q = new URLSearchParams();
        for (const key of ["view", "type", "machine", "workspace", "ai", "requirement_id", "q", "order"] as const) { const v = args[key]; if (v) q.set(key, v); }
        if (args.archived) q.set("archived", "1");
        if (args.limit !== undefined) q.set("limit", String(args.limit));
        if (args.offset !== undefined) q.set("offset", String(args.offset));
        return get(`${pathOf("inbox/reports")}${q.size ? `?${q}` : ""}`);
      }
      if (toolName === "inbox.read") {
        const data = await get(`${pathOf("inbox/reports")}?archived=1&id=${encodeURIComponent(args.id)}&include_detail=1`) as { reports: { id: string }[] };
        const found = data.reports.find((r) => r.id === args.id);
        if (!found) throw new OvisError({ kind: "not_found", code: "report_not_found", message: "No such inbox report." });
        return found;
      }
      if (toolName === "inbox.mark") return post(pathOf("inbox/mark"), { id: args.id, read: args.read, handled: args.handled, archived: args.archived });
      if (toolName === "inbox.mark_all_read") return post(pathOf("inbox/mark-all-read"), {});
      if (toolName === "inbox.delete") return post(pathOf("inbox/delete"), { id: args.id });
      if (toolName === "inbox.archive") return post(pathOf("inbox/mark"), { id: args.id, archived: args.archived ?? true });
      if (toolName === "inbox.notifications") return get(`${pathOf("inbox/notifications")}${args.after !== undefined ? `?after=${args.after}` : ""}`);
      if (toolName === "inbox.preferences_get") return get(pathOf("inbox/preferences"));
      if (toolName === "inbox.preferences_set") {
        return post(pathOf("inbox/preferences"), {
          ...(args.enabled === undefined ? {} : { enabled: args.enabled }),
          ...(args.types === undefined ? {} : { types: args.types }),
          ...(args.machines === undefined ? {} : { machines: args.machines }),
          ...(args.workspaces === undefined ? {} : { workspaces: args.workspaces }),
          ...(args.ais === undefined ? {} : { ais: args.ais }),
        });
      }
      if (toolName === "team.teams_list") { const d = await get(pathOf("team/state")) as { teams: unknown }; return { teams: d.teams }; }
      if (toolName === "team.tasks_list") {
        const q = new URLSearchParams();
        for (const key of ["team_id", "state", "executor_id", "machine", "workspace", "q"] as const) { const v = args[key]; if (v) q.set(key, v); }
        if (args.archived) q.set("archived", "1");
        if (args.limit !== undefined) q.set("limit", String(args.limit));
        if (args.offset !== undefined) q.set("offset", String(args.offset));
        const d = await get(`${pathOf("team/state")}${q.size ? `?${q}` : ""}`) as { tasks: unknown[]; queue?: unknown; total?: number };
        return { tasks: d.tasks, queue: d.queue ?? [], total: d.total ?? d.tasks.length };
      }
      if (toolName === "team.task_read") {
        const task = await get(pathOf(`team/tasks/${encodeURIComponent(args.id)}`));
        const linked = await get(`${pathOf("inbox/reports")}?archived=1&requirement_id=${encodeURIComponent(args.id)}&include_detail=1`).catch(() => ({ reports: [] }));
        return { task, linked_reports: (linked as { reports: unknown }).reports };
      }
      if (toolName === "team.task_create") return post(pathOf("team/tasks"), { team_id: args.team_id, requirement: args.requirement, references: args.references ?? [] });
      if (toolName === "team.plan_submit") return post(pathOf(`team/tasks/${encodeURIComponent(args.id)}/plan`), args.plan);
      const type = args.type ?? "progress";
      return post(pathOf("inbox/reports"), { machine: args.machine ?? "local", workspace: args.workspace ?? "team", ai: args.ai ?? "pi", type, body: args.body, ...(args.detail === undefined ? {} : { detail: args.detail }), action: args.action === true || REPORT_NEEDS_ACTION_TYPES.has(type), requirement_id: args.id, ...(args.next_step === undefined ? {} : { next_step: args.next_step }), ...(args.links === undefined ? {} : { links: args.links }) });
    }

    default: {
      const unhandled: never = toolName;
      throw new OvisError({
        kind: "internal",
        code: "unhandled_tool",
        message: `Tool "${String(unhandled)}" is registered in OVIS_SDK_SURFACE but has no dispatcher handler.`,
      });
    }
  }
}
