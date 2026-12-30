import { describe, expect, it } from "bun:test";
import { personInput } from "./browser-control.ts";

describe("personInput", () => {
  it("keeps coordinate input as it was, for the agent browser's page", () => {
    expect(personInput({ kind: "click", x: 10, y: 20 })).toEqual({ kind: "click", x: 10, y: 20 });
    expect(personInput({ kind: "scroll", dx: 0, dy: 300 })).toEqual({ kind: "scroll", dx: 0, dy: 300 });
    expect(personInput({ kind: "text", text: "hi" })).toEqual({ kind: "text", text: "hi" });
    expect(personInput({ kind: "press", key: "Enter" })).toEqual({ kind: "press", key: "Enter" });
  });

  it("carries the rrweb node a co-browsed click, scroll, text and key name", () => {
    expect(personInput({ kind: "click", x: 0, y: 0, nodeId: 42, nodeTag: "BUTTON", fx: 0.5, fy: 0.25 }))
      .toEqual({ kind: "click", x: 0, y: 0, nodeId: 42, nodeTag: "BUTTON", fx: 0.5, fy: 0.25 });
    expect(personInput({ kind: "scroll", dx: 0, dy: 300, nodeId: 7, nodeTag: "DIV" }))
      .toEqual({ kind: "scroll", dx: 0, dy: 300, nodeId: 7, nodeTag: "DIV" });
    expect(personInput({ kind: "text", text: "hi", nodeId: 9, nodeTag: "TEXTAREA" }))
      .toEqual({ kind: "text", text: "hi", nodeId: 9, nodeTag: "TEXTAREA" });
    expect(personInput({ kind: "press", key: "Enter", nodeId: 9, nodeTag: "TEXTAREA" }))
      .toEqual({ kind: "press", key: "Enter", nodeId: 9, nodeTag: "TEXTAREA" });
  });

  it("refuses a malformed node instead of dropping it and acting by coordinates", () => {
    for (const bad of [
      { kind: "click", x: 0, y: 0, nodeId: 0, nodeTag: "BUTTON" },
      { kind: "click", x: 0, y: 0, nodeId: -3, nodeTag: "BUTTON" },
      { kind: "click", x: 0, y: 0, nodeId: 1.5, nodeTag: "BUTTON" },
      { kind: "click", x: 0, y: 0, nodeId: 42 },
      { kind: "click", x: 0, y: 0, nodeTag: "BUTTON" },
      { kind: "click", x: 0, y: 0, nodeId: 42, nodeTag: "button" },
      { kind: "click", x: 0, y: 0, nodeId: 42, nodeTag: "BUTTON", fx: 0.5 },
      { kind: "click", x: 0, y: 0, nodeId: 42, nodeTag: "BUTTON", fx: 2, fy: 0.5 },
      { kind: "text", text: "hi", nodeId: 42, nodeTag: "TEXTAREA", extra: true },
    ]) expect(personInput(bad)).toBeNull();
  });
});
