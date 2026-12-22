import { describe, expect, test } from "bun:test";
import { parsePiGuardrails } from "./pi.ts";

const screen = [
  "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
  "Dangerous Command Detected",
  "This command contains a recursive delete:",
  "┌──────────────────────────────────────────┐",
  "│ 1  rm -rf /tmp/example                   │",
  "└──────────────────────────────────────────┘",
  "Allow execution?",
  "↑/↓ or j/k: scroll • y/enter: allow • a: session • n/esc: deny • s: decline & stop",
  "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
].join("\n");

describe("pi guardrails ctx.ui.custom approval (issue #3)", () => {
  test("produces an answerable card with the four key options", () => {
    const card = parsePiGuardrails(screen);
    expect(card?.responder).toBe("pi-guardrails");
    expect(card?.kind).toBe("approval");
    expect(card?.options.map((o) => o.label)).toEqual(["Allow once", "Allow for session", "Deny", "Decline and stop"]);
    expect(card?.optionSteps).toEqual([[{ text: "y" }], [{ text: "a" }], [{ text: "n" }], [{ text: "s" }]]);
    expect(card?.body).toContain("rm -rf /tmp/example");
  });
  test("does not claim ordinary pi menus or plain text", () => {
    expect(parsePiGuardrails("hello\n↑↓ navigate  enter select  escape/ctrl+c cancel")).toBeNull();
    expect(parsePiGuardrails("y/enter: allow a: session n/esc: deny s: decline")).toBeNull();
  });
});
