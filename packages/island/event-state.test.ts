import { test, expect } from "bun:test";
import { coalesceEvents } from "./event-state.ts";
import type { IslandDelta, IslandHost, IslandRequest, IslandSession } from "../protocol/desktop-island.ts";
import type { InteractivePrompt } from "../protocol/pane-prompt.ts";

const host: IslandHost = { id: "a", label: "A", target_id: "local", state: "ready", error_code: null };
const session: IslandSession = {
  id: "a:p1", host_id: "a", pane_id: "p1", workspace_id: "w", tab_id: "t", terminal_id: "t1",
  label: "Router", project: "P", repository_root: null, agent: "codex", agent_label: "Codex",
  role: { kind: "unknown", provenance: "unknown" }, raw_state: "working", attention: "working", active_prompt_id: null, target: null,
  timing: { observed_at_ms: 0, state_changed_at_ms: null, started_at_ms: null, completed_at_ms: null, effective_activity_at_ms: null, progress_basis: "unavailable" },
};
const prompt: InteractivePrompt = { id: "card", agent: "codex", kind: "question", title: "Q", question: "Q", body: null, options: [], multi_select: false, custom_option_index: null };
const request: IslandRequest = { key: "a:p1:card", host_id: "a", session_id: "a:p1", prompt, state: "pending", observed_at_ms: 0 };
const event = (cursor: number, updates: Partial<IslandDelta> = {}): IslandDelta => ({
  cursor: String(cursor), epoch: "epoch", hosts: [], upserts: [], removed: [], request_upserts: [], request_expired: [], ...updates,
});

test("coalesces each host, session and request to its final net state", () => {
  const result = coalesceEvents([
    event(1, { upserts: [session], request_upserts: [request], host }),
    event(2, { removed: [session.id], request_expired: [request.key], host: { ...host, state: "offline", error_code: "offline" } }),
    event(3, { upserts: [{ ...session, raw_state: "idle" }], host }),
    event(4, { request_upserts: [{ ...request, state: "expired" }] }),
  ], "4", "epoch");
  expect(result.hosts).toEqual([host]);
  expect(result.upserts.map(item => item.raw_state)).toEqual(["idle"]);
  expect(result.removed).toEqual([]);
  expect(result.request_upserts.map(item => item.key)).toEqual([request.key]);
  expect(result.request_expired).toEqual([]);
});

test("does not report the same add/remove as contradictory changes", () => {
  const result = coalesceEvents([
    event(1, { upserts: [session], request_upserts: [request] }),
    event(2, { removed: [session.id], request_expired: [request.key] }),
  ], "2", "epoch");
  expect(result.upserts).toEqual([]);
  expect(result.removed).toEqual([session.id]);
  expect(result.request_upserts).toEqual([]);
  expect(result.request_expired).toEqual([request.key]);
});
