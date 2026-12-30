import { describe, expect, it } from "bun:test";
import { inboxSourceIdentity } from "./InboxPanel.tsx";

describe("inbox source identity (#123)", () => {
  it("labels project, folder, workspace, host and agent from the report", () => {
    expect(inboxSourceIdentity({
      project: "ovis", folder: "ovis", workspace: "ovis-main", machine: "pc-a", ai: "Codex",
    })).toEqual({ project: "ovis", folder: "ovis", workspace: "ovis-main", host: "pc-a", agent: "Codex" });
  });

  it("renders missing or blank fields as explicit unknown, never blank", () => {
    expect(inboxSourceIdentity({ workspace: "  ", machine: "", ai: " pi " }))
      .toEqual({ project: "unknown", folder: "unknown", workspace: "unknown", host: "unknown", agent: "pi" });
  });
});
