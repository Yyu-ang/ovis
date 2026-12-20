import type { IslandAnswer, IslandOpen } from "../protocol/desktop-island.ts";

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw Object.assign(new Error("Expected a JSON object"), { code: "invalid_request" });
  return value as Record<string, unknown>;
}
function text(value: unknown, limit = 512): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
}
export function islandObject(value: unknown): Record<string, unknown> { return object(value); }

export function islandAnswer(value: unknown): IslandAnswer {
  const input = object(value);
  if (!text(input["host_id"], 128) || !text(input["pane_id"], 128) || !text(input["prompt_id"], 512)
    || !/^[\w:.-]{8,128}$/.test(String(input["request_token"]))) throw Object.assign(new Error("Invalid answer identity"), { code: "invalid_request" });
  const answer = object(input["answer"]);
  if ("option_index" in answer && (!Number.isInteger(answer["option_index"]) || Number(answer["option_index"]) < 0)) throw Object.assign(new Error("Invalid option index"), { code: "invalid_request" });
  if ("option_indices" in answer && (!Array.isArray(answer["option_indices"]) || answer["option_indices"].some(index => !Number.isInteger(index) || Number(index) < 0))) throw Object.assign(new Error("Invalid option indices"), { code: "invalid_request" });
  if ("custom_text" in answer && typeof answer["custom_text"] !== "string") throw Object.assign(new Error("Custom text must be a string"), { code: "invalid_request" });
  return input as unknown as IslandAnswer;
}

export function islandOpen(value: unknown): IslandOpen {
  const input = object(value);
  if (!text(input["host_id"], 128) || !text(input["pane_id"], 128)) throw Object.assign(new Error("Invalid navigation host"), { code: "invalid_request" });
  if (input["target"] !== null) {
    const target = object(input["target"]);
    if (!text(target["machineId"]) || !text(target["paneId"]) || !text(target["binding"])) throw Object.assign(new Error("Invalid native target"), { code: "invalid_request" });
  }
  return input as unknown as IslandOpen;
}
