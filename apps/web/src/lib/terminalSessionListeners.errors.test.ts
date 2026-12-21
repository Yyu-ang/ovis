import { describe, expect, it } from "bun:test";
import { act } from "react";
import type { GhosttyTerminal } from "./ghostty/terminal.ts";
import { FakeSocket, PANE, terminalMountHarness } from "./useTerminalMount.fixture.ts";

/** every row the terminal holds now, read the way the page reads a screen */
function screenText(term: GhosttyTerminal): string {
  const buffer = term.buffer.active;
  const rows: string[] = [];
  for (let y = 0; y < buffer.length; y++) rows.push(buffer.getLine(y)?.translateToString(true) ?? "");
  return rows.join("\n");
}

/** xterm's writes are queued: an empty write's callback runs once everything before it was parsed */
function flushed(term: GhosttyTerminal): Promise<void> {
  return new Promise<void>((resolve) => term.write("", resolve));
}

describe("useTerminalMount error notices", () => {
  const { mountTerminal } = terminalMountHarness();

  it.each([
    ["a transient disconnect cancels session.snapshot", { code: "closed", message: "herdr closed the connection before answering session.snapshot" }],
    ["the chat's interest raced the pane's attach", { code: "not_attached", message: "conversation interest requires an attached pane", pane_id: PANE }],
  ] as const)("writes nothing to the terminal when %s", async (_label, error) => {
    const { ws, term } = await mountTerminal();
    ws.receive({ type: "error", ...error });
    await flushed(term);
    expect(screenText(term)).not.toContain("[Ovis]");
  });

  it("still tells the user a key did not reach the pane", async () => {
    const { ws, term } = await mountTerminal();
    ws.receive({ type: "error", code: "not_attached", message: "This connection has no terminal attached for the pane; nothing was typed" });
    await flushed(term);
    expect(screenText(term)).toContain("[Ovis] not_attached: This connection has no terminal attached for the pane; nothing was typed");
  });

  it("still writes an error code it does not know to the terminal", async () => {
    const { ws, term } = await mountTerminal();
    ws.receive({ type: "error", code: "something_new", message: "a refusal this terminal has never seen" });
    await flushed(term);
    expect(screenText(term)).toContain("[Ovis] something_new: a refusal this terminal has never seen");
  });

  it.each([
    ["attach_failed", "herdr could not be started on the server, so this terminal cannot attach. Put herdr on the server's PATH or set OVIS_HERDR_BIN to its full path."],
    ["output_stalled", "output stalled"],
    ["attach_conflict", "another viewer holds this pane"],
    ["terminal_screen_unavailable", "This terminal could not be drawn. Reload the page to try again."],
  ] as const)("keeps the %s notice of the terminal banner, not of its screen", async (code, message) => {
    const errors: unknown[] = [];
    const ended: unknown[] = [];
    const { ws, term } = await mountTerminal({ deps: {
      setOutputError: (error) => { errors.push(error); },
      setEnded: (value) => { ended.push(value); },
    } });
    ws.receive({ type: "error", code, message, pane_id: PANE });
    await flushed(term);
    expect(errors.at(-1)).toBeString();
    expect(ended.at(-1)).toBe(true);
    expect(term.options.disableStdin).toBe(true);
    expect(screenText(term)).not.toContain("[Ovis]");
  });

  it("keeps the terminal_unsupported notice", async () => {
    const unsupported: unknown[] = [];
    const { ws, term } = await mountTerminal({ deps: { setUnsupported: (value) => { unsupported.push(value); } } });
    ws.receive({ type: "error", code: "terminal_unsupported", message: "this bridge has no terminal", pane_id: PANE });
    await flushed(term);
    expect(unsupported.at(-1)).toBe(true);
    expect(term.options.disableStdin).toBe(true);
    expect(screenText(term)).not.toContain("[Ovis]");
  });

  it("asks for the chat's conversation pushes again after a reconnect, once the attach is proven", async () => {
    const { ws, deps, term } = await mountTerminal();
    await act(async () => {
      ws.receive({ type: "snapshot", snapshot: { workspaces: [], panes: [], agents: [], layouts: [] }, features: ["input-receipt", "conversation-watch"] });
    });
    deps.socketRef.current!.watchConversation(PANE, true);
    expect(ws.sent.filter((frame) => frame.type === "conversation-watch")).toHaveLength(1);

    ws.lose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const next = FakeSocket.all.at(-1)!;
    expect(next).not.toBe(ws);
    act(() => {
      next.open();
      next.receive({ type: "features", features: ["input-receipt", "conversation-watch"] });
      next.receive({ type: "snapshot", snapshot: { workspaces: [], panes: [], agents: [], layouts: [] }, features: ["input-receipt", "conversation-watch"] });
    });
    expect(next.sent.filter((frame) => frame.type === "attach").map((frame) => frame.pane_id)).toEqual([PANE]);
    expect(next.sent.filter((frame) => frame.type === "conversation-watch")).toEqual([]);

    // the bridge answered the attach: the interest goes out now, after it
    act(() => {
      next.receive({ type: "input-ready", pane_id: PANE, ready: true });
    });
    expect(next.sent.filter((frame) => frame.type === "conversation-watch")).toEqual([
      { type: "conversation-watch", pane_id: PANE, enabled: true, visible_cards: true },
    ]);
    const order = next.sent.filter((frame) => frame.type === "attach" || frame.type === "conversation-watch").map((frame) => frame.type);
    expect(order).toEqual(["attach", "conversation-watch"]);
    await flushed(term);
    expect(screenText(term)).not.toContain("[Ovis]");
  });

  it("leaves a reconnect's failed attach without a terminal notice or an early interest", async () => {
    const { ws, deps, term } = await mountTerminal();
    await act(async () => {
      ws.receive({ type: "snapshot", snapshot: { workspaces: [], panes: [], agents: [], layouts: [] }, features: ["input-receipt", "conversation-watch"] });
    });
    deps.socketRef.current!.watchConversation(PANE, true);
    expect(ws.sent.filter((frame) => frame.type === "conversation-watch")).toHaveLength(1);

    ws.lose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const next = FakeSocket.all.at(-1)!;
    act(() => {
      next.open();
      next.receive({ type: "features", features: ["input-receipt", "conversation-watch"] });
      next.receive({ type: "snapshot", snapshot: { workspaces: [], panes: [], agents: [], layouts: [] }, features: ["input-receipt", "conversation-watch"] });
      // herdr hung on the attach's snapshot and the bridge closed the connection under it
      next.receive({ type: "error", code: "closed", message: "herdr closed the connection before answering session.snapshot" });
    });
    expect(next.sent.filter((frame) => frame.type === "conversation-watch")).toEqual([]);
    await flushed(term);
    expect(screenText(term)).not.toContain("[Ovis]");

    // a later attach lands and its answer proves it: the interest is asked then
    act(() => {
      deps.socketRef.current!.attach(PANE, 120, 30, false, false);
    });
    expect(next.sent.filter((frame) => frame.type === "conversation-watch")).toHaveLength(1);
  });
});
