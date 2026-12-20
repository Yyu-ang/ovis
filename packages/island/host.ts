import { createNativeClient, type LiveSession } from "../sdk/core.ts";
import { createHttpTransport, readSnapshot } from "../sdk/transport.ts";
import { knownStatus } from "../protocol/attention.ts";
import type { SessionSnapshot } from "../protocol/protocol.ts";
import type { WorkspaceInfo } from "../protocol/runtime-api.ts";
import type { ConversationResponse } from "../protocol/conversation.ts";
import type { PanePromptResponse, PromptAnswer } from "../protocol/pane-prompt.ts";
import type { IslandAnswer, IslandHost, IslandOpen, IslandOpenResult, IslandReceipt, IslandRequest, IslandSession, IslandContext, IslandSessionUpdate } from "../protocol/desktop-island.ts";
import { validatePromptAnswer } from "./prompt-policy.ts";
import { deadline } from "./deadline.ts";
import { mapBounded } from "./parallel.ts";
import { constrainedTurns } from "./context-budget.ts";
import { requestDigest } from "./digest.ts";
import { TaskTiming } from "./task-timing.ts";
import { waitForConsumer } from "./consumer.ts";

export interface IslandNativeHost {
  readonly id: string;
  readonly label: string;
  readonly target_id: string;
  readonly state: IslandHost["state"];
  readonly error_code: string | null;
  list(signal?: AbortSignal): Promise<LiveSession[]>;
  snapshot(signal?: AbortSignal): Promise<SessionSnapshot>;
  prompt(paneId: string, signal?: AbortSignal): Promise<PanePromptResponse>;
  answer(paneId: string, request: Omit<PromptAnswer, "pane_id">, signal?: AbortSignal): Promise<void>;
  read(paneId: string, prompts: number, signal?: AbortSignal): Promise<ConversationResponse>;
}

export type OpenVerifiedSession = (request: IslandOpen, signal?: AbortSignal) => Promise<boolean>;
export const unsupportedOpen: OpenVerifiedSession = async () => false;

function operationState(error: unknown): IslandReceipt["state"] {
  if ((error as { code?: string })?.code === "prompt_changed") return "rejected";
  const typed = error as { kind?: string; code?: string };
  return ["conflict", "unreachable", "timeout"].includes(typed?.kind ?? "")
    || ["outcome_unknown", "submit_changed", "resync_failed", "prompt_watch_ended"].includes(typed?.code ?? "") ? "operation_unknown" : "rejected";
}

export class NativeHostBridge {
  #requests = new Map<string, IslandRequest>();
  #receipts = new Map<string, { digest: string; receipt: IslandReceipt }>();
  #inflight = new Map<string, { digest: string; pending: Promise<IslandReceipt> }>();
  readonly #timings = new TaskTiming();
  #statuses = new Map<string, string>();
  #activity = new Set<string>();
  noteActivity(paneId: string): void { this.#activity.add(`${this.client.id}:${paneId}`); }
  readonly #operationLifetime = new AbortController();
  constructor(readonly client: IslandNativeHost, private readonly navigator: OpenVerifiedSession = unsupportedOpen) {}
  get canOpen(): boolean { return this.navigator !== unsupportedOpen; }

  /** Finishing one slow caller cannot cancel the same host's next consumer's refresh. */
  async snapshot(parent?: AbortSignal): Promise<IslandSessionUpdate> {
    const time = deadline(parent, 30_000);
    try {
      const [live, raw] = await Promise.all([this.client.list(time.signal), this.client.snapshot(time.signal)]);
      if (live.length > 500) throw Object.assign(new Error("Session list exceeds bridge limit"), { code: "bridge_limit" });
      const workspaces = new Map<string, WorkspaceInfo>(raw.workspaces.map(workspace => [workspace.workspace_id, workspace]));
      const rawPanes = new Map(raw.panes.map(pane => [pane.pane_id, pane]));
      const parents = new Set(raw.panes.flatMap(pane => pane.parent_pane_id ? [pane.parent_pane_id] : []));
      const sessions = live.map(session => this.session(session, workspaces.get(session.workspaceId), rawPanes.get(session.paneId), parents));
      await this.applyTimings(sessions, time.signal);
      const reads = await mapBounded(sessions, 8, async session => {
        const read = deadline(time.signal, 4000);
        try {
          const card = (await this.client.prompt(session.pane_id, read.signal)).prompt;
          const request = card === null || card.kind === "menu" ? null : {
            key: `${this.client.id}:${session.pane_id}:${card.id}`,
            host_id: this.client.id,
            session_id: session.id,
            prompt: card,
            state: "pending" as const,
            observed_at_ms: Date.now(),
          };
          return { pane: session.pane_id, request };
        } finally { read.dispose(); }
      });
      const byPrompt = new Map(reads.filter(item => item.request !== null).map(item => [item.pane, item.request!.prompt.id]));
      for (const session of sessions) session.active_prompt_id = byPrompt.get(session.pane_id) ?? null;
      const requests = reads.flatMap(item => item.request ? [item.request] : []);
      this.#requests = new Map(requests.map(request => [request.key, request]));
      return { host_id: this.client.id, state: "ready", error_code: null, sessions, requests };
    } finally { time.dispose(); }
  }

  private async applyTimings(sessions: IslandSession[], signal: AbortSignal): Promise<void> {
    const previous = this.#statuses;
    const changed = sessions.filter(session => {
      const before = previous.get(session.id);
      return session.target?.binding && (this.#activity.has(session.id) || session.raw_state === "working" && before !== "working"
        || session.raw_state === "done" && before !== undefined && before !== "done");
    });
    await mapBounded(changed, 8, async session => {
      const response = await this.client.read(session.pane_id, 3, signal);
      const timing = this.#timings.observe(session.id, session.target, session.raw_state, response.turns);
      session.timing.started_at_ms = timing.started_at_ms;
      session.timing.completed_at_ms = timing.completed_at_ms;
      this.#activity.delete(session.id);
    });
    this.#statuses = new Map(sessions.map(session => [session.id, session.raw_state]));
  }
  private session(session: LiveSession, workspace: WorkspaceInfo | undefined, pane: SessionSnapshot["panes"][number] | undefined, parents: ReadonlySet<string>): IslandSession {
    return {
      id: `${this.client.id}:${session.paneId}`,
      host_id: this.client.id,
      pane_id: session.paneId,
      workspace_id: session.workspaceId,
      tab_id: session.tabId,
      terminal_id: session.terminalId,
      label: session.label ?? session.paneId,
      project: workspace?.worktree?.repo_name ?? workspace?.label ?? session.workspaceId,
      repository_root: workspace?.worktree?.repo_root ?? null,
      agent: session.agent,
      agent_label: session.label ?? session.agent ?? session.paneId,
      role: parents.has(session.paneId)
        ? { kind: "parent", provenance: "pane_hierarchy" }
        : pane?.parent_pane_id !== undefined ? { kind: "child", provenance: "pane_hierarchy" } : { kind: "unknown", provenance: "unknown" },
      raw_state: session.status,
      attention: knownStatus(session.status),
      active_prompt_id: null,
      target: session.target,
      timing: {
        observed_at_ms: Date.now(),
        state_changed_at_ms: pane?.core_status_time?.status_ms ?? pane?.changed_at ?? null,
        started_at_ms: null,
        completed_at_ms: null,
        effective_activity_at_ms: typeof pane?.agent_progress === "number" && Number.isFinite(pane.agent_progress) ? pane.changed_at ?? pane.core_status_time?.status_ms ?? null : null,
        progress_basis: pane?.core_status_time || pane?.changed_at !== undefined ? "state_transition" : "unavailable",
      },
    };
  }

  async context(sessionId: string, prompts = 3, parent?: AbortSignal): Promise<IslandContext> {
    if (!Number.isInteger(prompts) || prompts < 1 || prompts > 10) throw Object.assign(new Error("Invalid context budget"), { code: "invalid_request" });
    const time = deadline(parent, 8_000);
    try {
      if (!sessionId.startsWith(`${this.client.id}:`)) throw Object.assign(new Error("Unknown session"), { code: "stale_target" });
      const paneId = sessionId.slice(this.client.id.length + 1);
      const live = (await this.client.list(time.signal)).find(session => session.paneId === paneId);
      if (!live) throw Object.assign(new Error("Session ended"), { code: "stale_target" });
      const answer = await this.client.read(paneId, prompts, time.signal);
      const clipped = constrainedTurns(answer.turns, prompts);
      return { session_id: sessionId, target: live.target, turns: clipped.turns, truncated: clipped.truncated || answer.recovery === "waiting" };
    } finally { time.dispose(); }
  }

  async closeOperations(): Promise<void> {
    this.#operationLifetime.abort(Object.assign(new Error("Bridge is closing"), { code: "unavailable" }));
    await Promise.allSettled([...this.#inflight.values()].map(entry => entry.pending));
  }

  /** Token ownership is atomic in JS before the first await, including a pending prompt read. */
  async answer(request: IslandAnswer, signal?: AbortSignal): Promise<IslandReceipt> {
    if (signal?.aborted) throw signal.reason;
    if (request.host_id !== this.client.id || !/^[\w:.-]{8,128}$/.test(request.request_token)) throw Object.assign(new Error("Invalid request identity"), { code: "invalid_request" });
    const digest = requestDigest(request);
    const old = this.#receipts.get(request.request_token);
    if (old) {
      if (old.digest !== digest) throw Object.assign(new Error("Request token was reused for another answer"), { code: "invalid_request" });
      return old.receipt;
    }
    const inflight = this.#inflight.get(request.request_token);
    if (inflight) {
      if (inflight.digest !== digest) throw Object.assign(new Error("Request token was reused for another answer"), { code: "invalid_request" });
      return waitForConsumer(inflight.pending, signal);
    }
    const pending = this.performAnswer(request, digest);
    this.#inflight.set(request.request_token, { digest, pending });
    return waitForConsumer(pending.finally(() => { this.#inflight.delete(request.request_token); }), signal);
  }

  private remember(token: string, digest: string, receipt: IslandReceipt): IslandReceipt {
    if (this.#receipts.size >= 256) this.#receipts.delete(this.#receipts.keys().next().value!);
    this.#receipts.set(token, { digest, receipt });
    return receipt;
  }

  private async performAnswer(request: IslandAnswer, digest: string): Promise<IslandReceipt> {
    const time = deadline(this.#operationLifetime.signal, 15_000);
    const key = `${this.client.id}:${request.pane_id}:${request.prompt_id}`;
    try {
      const session = this.#requests.get(key)?.session_id;
      if (!session || session !== `${this.client.id}:${request.pane_id}`) throw Object.assign(new Error("Prompt is not active"), { code: "prompt_changed" });
      const current = (await this.client.prompt(request.pane_id, time.signal)).prompt;
      if (current?.id !== request.prompt_id) throw Object.assign(new Error("Prompt changed"), { code: "prompt_changed" });
      const invalid = validatePromptAnswer(current, request.answer);
      if (invalid) throw Object.assign(new Error(invalid), { code: invalid });
      try {
        await this.client.answer(request.pane_id, { ...request.answer, prompt_id: request.prompt_id }, time.signal);
      } catch (error) {
        const state = operationState(error);
        const failure = error as { code?: string };
        return this.remember(request.request_token, digest, { operation_id: key, state, ...(failure.code ? { code: failure.code } : {}), retryable: false });
      }
      this.#requests.delete(key);
      return this.remember(request.request_token, digest, { operation_id: key, state: "accepted", retryable: false });
    } finally { time.dispose(); }
  }

  async open(request: IslandOpen, signal?: AbortSignal): Promise<IslandOpenResult> {
    const time = deadline(signal, 8_000);
    try {
      if (request.host_id !== this.client.id) return { opened: false, code: "stale_target" };
      const live = (await this.client.list(time.signal)).find(session => session.paneId === request.pane_id);
      const target = request.target;
      if (!live?.target || !target || live.target.paneId !== target.paneId || live.target.machineId !== target.machineId
        || live.target.binding !== target.binding || request.pane_id !== target.paneId || this.client.target_id !== target.machineId) return { opened: false, code: "stale_target" };
      if (this.navigator === unsupportedOpen) return { opened: false, code: "unsupported" };
      const opened = await this.navigator(request, time.signal);
      if (!opened) return { opened: false, code: "navigation_unconfirmed" };
      const current = (await this.client.list(time.signal)).find(session => session.paneId === request.pane_id);
      return current?.target?.binding === target.binding && current.target.paneId === target.paneId && current.target.machineId === target.machineId
        ? { opened: true } : { opened: false, code: "stale_target" };
    } finally { time.dispose(); }
  }
}

export function nativeHostBridge(config: {
  id: string; label: string; target_id: string; url: string; token?: string; deviceToken?: string;
}, open?: OpenVerifiedSession): NativeHostBridge {
  const transport = createHttpTransport({ url: config.url, ...(config.token && { token: config.token }), ...(config.deviceToken && { deviceToken: config.deviceToken }) });
  const context = createNativeClient({ transport }, config.target_id);
  const client: IslandNativeHost = {
    id: config.id, label: config.label, target_id: config.target_id, state: "connecting", error_code: null,
    list: signal => context.sessions.list({ signal }),
    snapshot: signal => readSnapshot(transport, config.target_id, { passive: true, signal }),
    prompt: (paneId, signal) => context.sessions.get(paneId).prompt({ signal }),
    answer: (paneId, request, signal) => context.sessions.get(paneId).answer(request, { signal }),
    read: (paneId, prompts, signal) => context.sessions.get(paneId).read({ prompts, signal }),
  };
  return new NativeHostBridge(client, open);
}
