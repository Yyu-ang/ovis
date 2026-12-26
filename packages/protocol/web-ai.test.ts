import { describe, expect, it } from "bun:test";
import { WEB_AI_URL, WEB_AI_URLS, WEB_AI_VIEWS, webAiProvider, isWebAiUrl, isWebAiView, parseWebAiSession, sameWebAiSession, webAiSessionOfPanel, webAiSessionViews, webAiSessions, type WebAiSession } from "./web-ai.ts";
import type { BrowserPanel } from "./browser-panel.ts";

const panel = (url: string, id = "bp_1"): BrowserPanel => ({
  id, machine_id: "local", url, runs_in: url.startsWith("http://localhost") ? "viewer" : "pc", profile: url.startsWith("http://localhost") ? "viewer" : "agent",
  owners: [{ tab_id: "t1", pane_id: "p1" }], opened_at: 1,
});

describe("isWebAiUrl", () => {
  it("accepts the Web AI site (the homepage and any path) and nothing else", () => {
    expect(isWebAiUrl(WEB_AI_URL)).toBe(true);
    expect(isWebAiUrl("https://chatgpt.com")).toBe(true);
    expect(isWebAiUrl("https://chatgpt.com/c/abc")).toBe(true);
    expect(isWebAiUrl("https://chatgpt.com.evil.com/")).toBe(false);
    expect(isWebAiUrl("https://example.com/")).toBe(false);
    expect(isWebAiUrl(null)).toBe(false);
    expect(isWebAiUrl(123)).toBe(false);
  });
});

describe("webAiProvider", () => {
  it("selects an exact origin and keeps the original ChatGPT default", () => {
    expect(WEB_AI_URL).toBe(WEB_AI_URLS.chatgpt);
    expect(webAiProvider("https://chatgpt.com/c/abc")).toBe("chatgpt");
    expect(webAiProvider(WEB_AI_URLS.muse)).toBe("muse");
    expect(webAiProvider("https://MUSE.AI:443/?view=active")).toBe("muse");
    for (const bad of ["https://muse.ai.example/", "https://www.muse.ai/", "http://muse.ai/", "https://muse.ai:444/",
      "https://muse.ai@chatgpt.com/", "blob:https://muse.ai/abc", "blob:https://chatgpt.com/abc", "invalid", null]) {
      expect(webAiProvider(bad)).toBeNull();
    }
  });

  it("preserves both providers in session lists and wire records", () => {
    const sessions = webAiSessions([panel(WEB_AI_URL, "a"), panel(WEB_AI_URLS.muse, "b")]);
    expect(sessions.map(session => webAiProvider(session.url))).toEqual(["chatgpt", "muse"]);
    expect(parseWebAiSession(sessions[1])).toEqual(sessions[1]!);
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
  it("gives the session of a panel on the Web AI site, keeping the page address", () => {
    const session = webAiSessionOfPanel(panel(WEB_AI_URL));
    expect(session).toEqual({ id: "bp_1", url: WEB_AI_URL, views: [...WEB_AI_VIEWS] });
    expect(webAiSessionOfPanel(panel("https://chatgpt.com/c/abc", "bp_2"))).toEqual({ id: "bp_2", url: "https://chatgpt.com/c/abc", views: [...WEB_AI_VIEWS] });
  });

  it("gives null for any other panel", () => {
    expect(webAiSessionOfPanel(panel("https://example.com/"))).toBeNull();
    expect(webAiSessionOfPanel(panel("http://localhost:5173/"))).toBeNull();
  });
});

describe("parseWebAiSession", () => {
  const session: WebAiSession = { id: "bp_1", url: WEB_AI_URL, views: ["web", "chat"] };
  it("parses a session", () => {
    expect(parseWebAiSession(session)).toEqual(session);
    expect(parseWebAiSession({ id: "bp_1", url: "https://chatgpt.com/c/abc", views: ["web", "chat"] })).toEqual({ id: "bp_1", url: "https://chatgpt.com/c/abc", views: ["web", "chat"] });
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
  it("lists the sessions of the panels on the Web AI site", () => {
    const panels = [panel(WEB_AI_URL, "bp_1"), panel("https://example.com/", "bp_2"), panel("https://chatgpt.com/c/abc", "bp_3")];
    expect(webAiSessions(panels)).toEqual([
      { id: "bp_1", url: WEB_AI_URL, views: ["web", "chat"] },
      { id: "bp_3", url: "https://chatgpt.com/c/abc", views: ["web", "chat"] },
    ]);
  });

  it("keeps two panels on the Web AI site apart as two sessions", () => {
    const panels = [panel(WEB_AI_URL, "bp_1"), panel("https://chatgpt.com/c/abc", "bp_2")];
    const sessions = webAiSessions(panels);
    expect(sessions).toHaveLength(2);
    expect(sameWebAiSession(sessions[0]!, sessions[1]!)).toBe(false);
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
