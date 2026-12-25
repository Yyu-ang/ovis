/**
 * Delivery of one overview instruction (#64) into a session pane on this PC: the host's own
 * connection through the same socket handlers a page uses, and the same immediate Chat submit
 * (pending-frames.ts) as the main app's composer: attach, wait for input-ready, submit, and
 * follow a queued row to its end. Nothing here writes to a pane directly. The answer tells
 * whether typing started (`ok`), nothing was or will be typed (`ok: false`), or the PC cannot
 * tell (`unknown: true`, which callers must not report as success).
 */
import { withoutTrailingBreaks } from "../../../../packages/protocol/launch-rules.ts";
import type { ServerMessage } from "../../../../packages/protocol/protocol.ts";
import { inputReady, submitFrame, submitReceipts } from "../../../../packages/protocol/submit.ts";
import { submitNotTyped } from "../../../../packages/protocol/submit-outcome.ts";
import { markHostConnection } from "../core/connection-kinds.ts";
import { connectionData, type Client } from "../core/connections.ts";
import type { SocketGrant } from "../services/access/permission-manager.ts";

/** The result of delivering one instruction: never a guessed success. */
export type ClusterSendOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly unknown?: true };

export interface ClusterSubmitHooks {
  open(client: Client): unknown;
  message(client: Client, raw: string): unknown;
  close(client: Client, code: number, reason: string): unknown;
}

export interface ClusterInstructionOrder {
  readonly paneId: string;
  readonly text: string;
  /** the caller's grant as its route read it: a device revoked meanwhile types nothing */
  readonly grant: unknown;
}

/** How long one instruction may take from its connection to its end, a queued row's wait included. */
export const CLUSTER_SEND_MS = 50_000;
const SUBMIT_ID = 1;

function grantOf(grant: unknown): SocketGrant {
  const given = grant as Partial<SocketGrant> | undefined;
  return {
    deviceId: typeof given?.deviceId === "string" ? given.deviceId : undefined,
    readOnly: given?.readOnly === true,
    ...(given?.open === true ? { open: true } : {}),
    ...(typeof given?.recheckMs === "number" ? { recheckMs: given.recheckMs } : {}),
    ...(given?.untilLock ? { untilLock: given.untilLock } : {}),
  };
}

/** The text as Chat sends it: trailing breaks dropped, line endings normalized to `\n`. */
export const instructionText = (text: string): string => withoutTrailingBreaks(text).replace(/\r\n?/g, "\n");

export function sendClusterInstruction(
  hooks: ClusterSubmitHooks,
  order: ClusterInstructionOrder,
  deadlineMs = CLUSTER_SEND_MS,
): Promise<ClusterSendOutcome> {
  const ended = Promise.withResolvers<ClusterSendOutcome>();
  let phase: "opening" | "attached" | "submitted" | "queued" | "done" = "opening";
  let queuedRow: string | undefined;
  let open = true;
  const text = instructionText(order.text);
  const refused = (code: string, message: string): ClusterSendOutcome => ({ ok: false, code, message });
  const unknown = (message: string): ClusterSendOutcome => ({ ok: false, code: "delivery_unknown", message, unknown: true });

  const client: Client = {
    data: markHostConnection(connectionData({ ...grantOf(order.grant), managedReceipts: true, commandBrowser: crypto.randomUUID() })),
    get readyState() { return open ? 1 : 3; },
    send(raw) {
      // the attached terminal's output, which this connection never reads
      if (raw.startsWith('{"type":"pty-data"')) return raw.length;
      queueMicrotask(() => { try { frame(JSON.parse(raw) as ServerMessage); } catch { finish(unknown("The host could not read its own send answer.")); } });
      return raw.length;
    },
    getBufferedAmount: () => 0,
    close: () => finish(unknown("The connection closed before the session confirmed the instruction.")),
  };

  const timer = setTimeout(() => {
    if (phase === "opening" || phase === "attached") {
      finish(refused("submit_timeout", "The session did not take input in time; nothing was sent."));
    } else {
      finish(unknown("The session did not confirm the instruction; check the terminal before sending again."));
    }
  }, deadlineMs);
  (timer as { unref?: () => void }).unref?.();

  function finish(outcome: ClusterSendOutcome): void {
    if (phase === "done") return;
    phase = "done";
    clearTimeout(timer);
    ended.resolve(outcome);
    if (!open) return;
    open = false;
    void Promise.resolve(hooks.close(client, 1000, "Done")).catch(() => undefined);
  }

  const deliver = (raw: unknown): void => {
    void Promise.resolve(hooks.message(client, JSON.stringify(raw))).catch(() => finish(unknown("The host could not pass the instruction to the session.")));
  };

  function frame(message: ServerMessage): void {
    if (phase === "done") return;
    if (phase === "opening" && (message.type === "features" || message.type === "snapshot")) {
      phase = "attached";
      deliver({ type: "attach", pane_id: order.paneId, cols: 80, rows: 24, keep_size: true });
    } else if (phase === "attached" && message.type === "input-ready" && message.pane_id === order.paneId && inputReady(message)) {
      phase = "submitted";
      deliver(submitFrame(SUBMIT_ID, order.paneId, text, { delivery: "immediate" }));
    } else if (phase === "submitted" && message.type === "submit-result") {
      const [receipt] = submitReceipts(message, (id) => id === SUBMIT_ID ? { type: "submit", paneId: order.paneId } : undefined);
      if (!receipt) return;
      if (!receipt.ok) {
        const code = receipt.code ?? "submit_refused";
        const message = receipt.message ?? "The session refused the instruction.";
        return finish(submitNotTyped(code) || code === "read_only" ? refused(code, message) : unknown(message));
      }
      const row = receipt.pending;
      if (!row) return finish({ ok: true });
      if (!row.id || row.state === "held" || row.state === "uncertain") {
        return finish(unknown("The session held the instruction; check the terminal before sending again."));
      }
      // queued behind the agent's turn: follow its row to the end
      phase = "queued";
      queuedRow = row.id;
    } else if (phase === "queued" && message.type === "pending-messages" && message.pane_id === order.paneId) {
      const removed = message.removed?.find((entry) => entry.id === queuedRow);
      const state = message.messages.find((entry) => entry.id === queuedRow)?.state;
      if (removed?.outcome === "sent" || removed?.outcome === "consumed") finish({ ok: true });
      else if (removed?.outcome === "discarded") finish(refused("discarded", "The queued instruction was discarded; nothing was typed."));
      else if (removed) finish(unknown("The queued instruction ended without a clear outcome; check the terminal."));
      else if (state === "held") finish(refused("held", "The instruction was held; check the terminal."));
      else if (state === "uncertain") finish(unknown("The instruction may have been typed; check the terminal before sending again."));
    } else if (message.type === "error" && (message.pane_id === undefined || message.pane_id === order.paneId) && message.operation !== "session.snapshot") {
      finish(phase === "submitted" || phase === "queued" ? unknown(message.message) : refused(message.code, message.message));
    }
  }

  void Promise.resolve(hooks.open(client)).catch(() => finish(refused("socket_open_failed", "The host could not open its own connection.")));
  return ended.promise;
}
