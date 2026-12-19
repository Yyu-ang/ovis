import { describe, expect, it } from "bun:test";
import { solePaneOf, tabTakingPaneName } from "./tab-follows-pane.ts";

const panes = [
  { pane_id: "w1J:p18", tab_id: "w1J:t18" },
  { pane_id: "w1J:p1B", tab_id: "w1J:t1B" },
  { pane_id: "w1J:pC", tab_id: "w1J:t18" },
  { pane_id: "w1J:p1E", tab_id: "w1J:t1E" },
];
const tabs = [
  { tab_id: "w1J:t18", label: "日常1", workspace_id: "w1J" },
  { tab_id: "w1J:t1B", label: "日常2", workspace_id: "w1J" },
  // herdr's own name for a tab: its place in the row
  { tab_id: "w1J:t1E", label: "3", workspace_id: "w1J" },
];

describe("the pane a tab speaks for", () => {
  it("is the only pane it holds, and none while it holds several", () => {
    expect(solePaneOf(panes, "w1J:t1B")).toBe("w1J:p1B");
    expect(solePaneOf(panes, "w1J:t18")).toBeNull();
    expect(solePaneOf(panes, "w1J:tZZ")).toBeNull();
  });
});

describe("a renamed pane's tab", () => {
  it("takes the pane's name when it holds that pane alone, over a name it was given", () => {
    expect(tabTakingPaneName(panes, tabs, "w1J:p1B", "ovis 修复")).toEqual({ tabId: "w1J:t1B", label: "ovis 修复" });
  });

  it("keeps its own name while the pane shares it with another", () => {
    expect(tabTakingPaneName(panes, tabs, "w1J:p18", "ovis 修复")).toBeNull();
    expect(tabTakingPaneName(panes, tabs, "w1J:pC", "ovis 修复")).toBeNull();
  });

  it("is left alone while herdr still names it by its place, the strip reading its pane already", () => {
    expect(tabTakingPaneName(panes, tabs, "w1J:p1E", "ovis 修复")).toBeNull();
  });

  it("takes the name when a number is no longer where that tab stands", () => {
    const stale = tabs.map((tab) => tab.tab_id === "w1J:t1B" ? { ...tab, label: "5" } : tab);
    expect(tabTakingPaneName(panes, stale, "w1J:p1B", "ovis 修复")).toEqual({ tabId: "w1J:t1B", label: "ovis 修复" });
  });

  it("is left alone when it already says the name, when the pane's name is cleared, or when it is gone", () => {
    expect(tabTakingPaneName(panes, tabs, "w1J:p1B", "日常2")).toBeNull();
    expect(tabTakingPaneName(panes, tabs, "w1J:p1B", "   ")).toBeNull();
    expect(tabTakingPaneName(panes, tabs, "w1J:pZZ", "ovis 修复")).toBeNull();
    expect(tabTakingPaneName(panes, [], "w1J:p1B", "ovis 修复")).toBeNull();
  });
});
