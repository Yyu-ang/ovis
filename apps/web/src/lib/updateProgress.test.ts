import { describe, expect, it } from "bun:test";
import { describeUpdate } from "./updateProgress.ts";

const MB = 1024 * 1024;

describe("update progress with prebuilt package downloads", () => {
  it("uses downloaded bytes for the percentage and detail", () => {
    expect(describeUpdate({ phase: "building", step: "download", download_progress: { downloaded: 45 * MB, size: 130 * MB } })).toEqual({
      step: "Step 1 of 5", label: "Downloading the update", percent: 34, detail: "45 MB of 130 MB · 34%",
    });
  });

  it("shows the package size before byte progress arrives", () => {
    expect(describeUpdate({ phase: "building", step: "download", download_size: 130 * MB })).toEqual({
      step: "Step 1 of 5", label: "Downloading the update", percent: 0, detail: "130 MB",
    });
  });

  it("keeps the stage approximation for source updates without a package size", () => {
    expect(describeUpdate({ phase: "building", step: "download" })).toEqual({
      step: "Step 1 of 5", label: "Downloading the update", percent: 10,
    });
    expect(describeUpdate({ phase: "building", step: "restart" })?.percent).toBe(90);
    expect(describeUpdate(null)).toBeNull();
  });
});