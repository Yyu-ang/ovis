import { describe, expect, it } from "bun:test";
import { coordinatorProbeFailure } from "./TeamDeskPanel.tsx";

describe("coordinatorProbeFailure", () => {
  it("shows a clear upgrade hint and health revision for an old-build 404", () => {
    const result = coordinatorProbeFailure(
      404,
      "acp",
      { code: "not_found", message: "No team route /api/team/coordinator/test" },
      "fc9b855b67afc043cb84515b8d3c451961219e2b",
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_found");
    expect(result.error).toContain("当前运行的 Ovis 版本不支持协调员检测，请先升级到含该接口的版本");
    expect(result.error).toContain("fc9b855b67afc043cb84515b8d3c451961219e2b");
    expect(result.error).toContain("No team route /api/team/coordinator/test");
  });

  it("surfaces business codes and nested error messages", () => {
    const result = coordinatorProbeFailure(400, "acp", {
      error: { code: "acp_spawn_failed", message: "Executable not found" },
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("acp_spawn_failed");
    expect(result.error).toBe("Executable not found");
  });

  it("keeps generic failures readable without the upgrade hint", () => {
    const result = coordinatorProbeFailure(500, "session", { code: "internal_error", message: "Boom" });
    expect(result.code).toBe("internal_error");
    expect(result.error).toBe("Boom");
    expect(result.error).not.toContain("请先升级");
    const plain = coordinatorProbeFailure(502, "session", null);
    expect(plain.error).toBe("Coordinator probe failed (HTTP 502)");
  });
});
