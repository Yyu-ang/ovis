import { describe, expect, it } from "bun:test";
import { WEB_AI_URL, WEB_AI_VIEWS, isWebAiUrl, isWebAiView, parseWebAiSession, sameWebAiSession, webAiSessionOfPanel, webAiSessionViews, webAiSessions, type WebAiSession } from "./web-ai.ts";
import type { BrowserPanel } from "./browser-panel.ts";

const panel = (url: string, id = "bp_1"): BrowserPanel => ({
  id, machine_id: "local", url, runs_in: url.startsWith("http://localhost") ? "viewer" : "pc", profile: url.startsWith("http://localhost") ? "viewer" : "agent",
  owners: [{ tab_id: "t1", pane_id: "p1" }], opened_at: 1,
});

describe("isWebAiUrl", () => {
  it("accepts the Web AI address and nothing else", () => {
    expect(isWebAiUrl(WEB_AI_URL)).toBe(true);
    expect(isWebAiUrl("https://chatgpt.com")).toBe(false);
    expect(isWebAiUrl("https://chatgpt.com/?")).toBe(false);
    expect(isWebAiUrl("https://example.com/")).toBe(false);
    expect(isWebAiUrl(null)).toBe(false);
    expect(isWebAiUrl(123)).toBe(false);
  });
});

describe("isWebAiView", () => {
  it("accepts the views and nothing else", () => {
    for (const view of WEB_AI_VIEWS) expect(isWebAiView(view)).toBe(true);
    expect(isWebAiView("other")).toBe(false);
    expect(isWebAiView(1)).toBe(false);
    expect(isWebAiView(null)).toBe(false);
  });
});

describe("webAiSessionOfPanel", () => {
  it("gives the session of a panel whose url is the Web AI address", () => {
    const session = webAiSessionOfPanel(panel(WEB_AI_URL));
    expect(session).toEqual({ id: "bp_1", url: WEB_AI_URL, views: [...WEB_AI_VIEWS] });
  });

  it("gives null for any other panel", () => {
    expect(webAiSessionOfPanel(panel("https://example.com/"))).toBeNull();
    expect(webAiSessionOfPanel(panel("http://localhost:5173/"))).toBeNull();
  });
});

describe("parseWebAiSession", () => {
  const session = { id: "bp_1", url: WEB_AI_URL, views: ["web", "chat"] };
  it("parses a session", () => {
    expect(parseWebAiSession(session)).toEqual(session);
  });

  it("takes the default views when there are none", () => {
    expect(parseWebAiSession({ id: "bp_1", url: WEB_AI_URL })).toEqual({ id: "bp_1", url: WEB_AI_URL, views: [...WEB_AI_VIEWS] });
  });

  it("keeps the given views, without duplicates", () => {
    expect(parseWebAiSession({ id: "bp_1", url: WEB_AI_URL, views: ["chat", "web", "web"] })).toEqual({ id: "bp_1", url: WEB_AI_URL, views: ["chat", "web"] });
  });

  it("refuses anything else", () => {
    for (const bad of [
      null, undefined, 1, "x", [], [1], { id: "", url: WEB_AI_URL }, { id: "a" }, { id: "a", url: "https://example.com/" },
      { id: "a", url: WEB_AI_URL, views: [] }, { id: "a", url: WEB_AI_URL, views: "web" },
      { id: "a", url: WEB_AI_URL, views: ["other"] }, { id: "a", url: WEB_AI_URL, views: [1] },
    ]) expect(parseWebAiSession(bad)).toBeNull();
  });
});

describe("sameWebAiSession", () => {
  it("names one session by its id", () => {
    const a = { id: "bp_1", url: WEB_AI_URL, views: ["web", "chat"] } as WebAiSession;
    const b = { id: "bp_1", url: WEB_AI_URL, views: ["web"] } as WebAiSession;
    expect(sameWebAiSession(a, b)).toBe(true);
    expect(sameWebAiSession(a, { ...a, id: "bp_2" })).toBe(false);
  });
});

describe("webAiSessions", () => {
  it("lists the sessions of the panels whose url is the Web AI address", () => {
    const panels = [panel(WEB_AI_URL, "bp_1"), panel("https://example.com/", "bp_2"), panel(WEB_AI_URL, "bp_3")];
    expect(webAiSessions(panels)).toEqual([
      { id: "bp_1", url: WEB_AI_URL, views: ["web", "chat"] },
      { id: "bp_3", url: WEB_AI_URL, views: ["web", "chat"] },
    ]);
  });

  it("lists none when there is no Web AI panel", () => {
    expect(webAiSessions([panel("https://example.com/", "bp_1")])).toEqual([]);
  });
});

describe("webAiSessionViews", () => {
  it("returns the session's views, or both when it has none", () => {
    expect(webAiSessionViews({ id: "a", url: WEB_AI_URL, views: ["web"] })).toEqual(["web"]);
    expect(webAiSessionViews({ id: "a", url: WEB_AI_URL, views: [] })).toEqual([...WEB_AI_VIEWS]);
  });
});
