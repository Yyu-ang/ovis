import type { ConversationTurn } from "./conversation.ts";
import type { InteractivePrompt, PromptAnswer } from "./pane-prompt.ts";
import type { SessionTarget } from "./live-session.ts";

/** The loopback adapter's contract, not a second agent-state detector. */
export const DESKTOP_ISLAND_VERSION = 1 as const;
export type IslandAttention = "idle" | "working" | "blocked" | "done" | "waiting" | "failed" | "unknown";
export type IslandPromptState = "pending" | "submitted" | "accepted" | "rejected" | "expired" | "unknown";
export type IslandScope = "read" | "operate";

export interface IslandHost {
  id: string;
  label: string;
  target_id: string;
  state: "connecting" | "ready" | "offline";
  /** Safe Ovis error code, never a prompt or an access token. */
  error_code: string | null;
}

/** Evidence has a distinct meaning from time computed or stored by a viewer. */
export interface IslandTiming {
  observed_at_ms: number;
  state_changed_at_ms: number | null;
  /** Only a true daemon-reported task transition, never session creation or a watchdog tick. */
  started_at_ms: number | null;
  completed_at_ms: number | null;
  /** Effective agent/terminal activity; absent means "do not infer a stall". */
  effective_activity_at_ms: number | null;
  progress_basis: "state_transition" | "unavailable";
}

export interface IslandSession {
  id: string;
  host_id: string;
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  terminal_id: string;
  label: string;
  project: string;
  repository_root: string | null;
  agent: string | null;
  agent_label: string;
  role: { kind: "parent" | "child" | "unknown"; provenance: "pane_hierarchy" | "unknown" };
  raw_state: string;
  attention: IslandAttention;
  active_prompt_id: string | null;
  target: SessionTarget | null;
  timing: IslandTiming;
}

export interface IslandRequest {
  key: string;
  host_id: string;
  session_id: string;
  prompt: InteractivePrompt;
  state: IslandPromptState;
  observed_at_ms: number;
}

export interface IslandSnapshot {
  protocol: "desktop_island";
  version: typeof DESKTOP_ISLAND_VERSION;
  epoch: string;
  cursor: string;
  hosts: IslandHost[];
  sessions: IslandSession[];
  requests: IslandRequest[];
}

export interface IslandSessionUpdate {
  host_id: string;
  state: IslandHost["state"];
  error_code: string | null;
  sessions: IslandSession[];
  requests: IslandRequest[];
}

export interface IslandDelta {
  cursor: string;
  epoch: string;
  dropped?: true;
  /** Last state for every host changed in this batch. */
  hosts?: IslandHost[];
  /** Kept for a reader of the first draft; a new client reads hosts. */
  host?: IslandHost;
  upserts: IslandSession[];
  removed: string[];
  request_upserts: IslandRequest[];
  request_expired: string[];
}

export interface IslandCapabilities {
  snapshot: true;
  events: true;
  conversation: true;
  answer: boolean;
  open: boolean;
  writable: boolean;
}

export interface IslandInitialize {
  protocol: "desktop_island";
  version: typeof DESKTOP_ISLAND_VERSION;
  epoch: string;
  cursor: string;
  capabilities: IslandCapabilities;
  limits: {
    hosts: number;
    sessions: number;
    event_replay: number;
    long_poll_ms: number;
    context_turns: number;
    context_bytes: number;
  };
}

export interface IslandContext {
  session_id: string;
  target: SessionTarget | null;
  turns: ConversationTurn[];
  truncated: boolean;
}

export interface IslandAnswer {
  host_id: string;
  pane_id: string;
  prompt_id: string;
  request_token: string;
  answer: Omit<PromptAnswer, "pane_id" | "prompt_id">;
}

export interface IslandReceipt {
  operation_id: string;
  state: "accepted" | "rejected" | "operation_unknown";
  code?: string;
  retryable: boolean;
}

export interface IslandOpen {
  host_id: string;
  pane_id: string;
  target: SessionTarget | null;
}

export interface IslandOpenResult {
  opened: boolean;
  code?: "unsupported" | "navigation_unconfirmed" | "stale_target";
}

export interface IslandAdapter {
  hosts(): IslandHost[];
  snapshot(): IslandSnapshot;
  refresh(hostId: string, signal?: AbortSignal): Promise<IslandSessionUpdate>;
  initialize(): IslandInitialize;
  events(after: string | undefined, options: { wait_ms?: number; signal?: AbortSignal; epoch?: string }): Promise<IslandDelta | { resync_required: true }>;
  context(sessionId: string, options?: { prompts?: number; signal?: AbortSignal }): Promise<IslandContext>;
  answer(request: IslandAnswer, signal?: AbortSignal): Promise<IslandReceipt>;
  open(request: IslandOpen, signal?: AbortSignal): Promise<IslandOpenResult>;
  close(): Promise<void>;
}

export type IslandErrorCode =
  | "invalid_request" | "invalid_json" | "method_not_allowed" | "unauthorized" | "forbidden"
  | "not_found" | "stale_cursor" | "prompt_changed" | "stale_target" | "unsupported"
  | "bridge_unavailable" | "operation_unknown" | "unavailable" | "invalid_url";

export interface IslandError {
  error: { code: IslandErrorCode | (string & {}); message: string };
}
