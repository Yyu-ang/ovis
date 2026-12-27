import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { act } from "react";
import type { Page } from "../lib/page.fixture.ts";
import { openComposerPage } from "./Composer.fixture.ts";
import { Composer } from "./Composer.tsx";
import { MachineContext } from "../lib/machineContext.tsx";
import { resetOvisSkillLibrary } from "../lib/ovisSkills.ts";
import * as api from "../lib/api.ts";

const skill = { id: "review", name: "review", description: "", body: "Inspect the tests.", created_at: "", updated_at: "" };
let page: Page;
beforeEach(() => {
  page = openComposerPage({ globals: ["Event", "CustomEvent"] });
  resetOvisSkillLibrary();
});
afterEach(async () => {
  await page.close();
  resetOvisSkillLibrary();
  mock.restore();
});

async function enter(field: HTMLTextAreaElement) {
  await act(async () => {
    const event = new page.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, keyCode: 13 });
    field.dispatchEvent(event as unknown as KeyboardEvent);
  });
}

it("selecting a global skill only previews it and sending reaches only the selected machine's agent", async () => {
  const list = spyOn(api, "fetchOvisSkills").mockResolvedValue({ skills: [skill], revision: 1 });
  const calls: unknown[][] = [];
  await page.render(<>{["local", "other"].map((machine) =>
    <MachineContext.Provider key={machine} value={machine}>
      <Composer paneId="same-pane" agent="codex" agentStatus="idle" connected autoFocus={false}
        onSend={(...args) => { calls.push([machine, ...args]); return true; }} onAbort={() => {}} onUploadImage={async () => ""} />
    </MachineContext.Provider>)}</>);
  const [local, other] = page.container.querySelectorAll<HTMLTextAreaElement>("textarea.composer-text");
  await page.type(other!, "@rev");
  await enter(other!);
  expect(calls).toEqual([]);
  expect(other!.value).toBe("@review ");
  expect(page.container.querySelector("[data-skill-ref-body]")?.textContent).toBe(skill.body);
  await page.type(other!, "@review now");
  await enter(other!);
  expect(calls).toEqual([["other", "Inspect the tests.\n\nnow", undefined, false, true]]);
  expect(other!.value).toBe("");
  await page.type(local!, "@review local");
  list.mockResolvedValue({ skills: [], revision: 2 });
  await enter(local!);
  expect(calls).toHaveLength(1);
  expect(local!.value).toBe("@review local");
  await page.type(local!, "plain message");
  await enter(local!);
  expect(calls[1]).toEqual(["local", "plain message", undefined, false]);
});

it.each(["replace", "edit", "offline", "switch", "reset"] as const)("keeps a previewed draft when verification cannot confirm its original target and content (%s)", async (reason) => {
  const list = spyOn(api, "fetchOvisSkills").mockResolvedValue({ skills: [skill], revision: 1 });
  const sent: string[] = [];
  const render = (active: boolean) => page.render(<Composer paneId={`workspace-1:${reason}`} agent="codex" active={active}
    agentStatus="idle" connected autoFocus={false} onSend={(text) => { sent.push(text); return true; }}
    onAbort={() => {}} onUploadImage={async () => ""} />);
  await render(true);
  const field = page.one<HTMLTextAreaElement>("textarea.composer-text");
  await page.type(field, "@review now");
  expect(page.container.querySelector("[data-skill-ref-body]")?.textContent).toBe(skill.body);
  const check = Promise.withResolvers<{ skills: typeof skill[]; revision: number }>();
  list.mockReturnValueOnce(check.promise);
  await enter(field);
  expect(sent).toEqual([]);
  if (reason === "switch") await render(false);
  if (reason === "reset") await act(async () => { resetOvisSkillLibrary(); });
  await act(async () => {
    if (reason === "offline") check.reject(new Error("offline"));
    else check.resolve({ skills: [reason === "replace" ? { ...skill, id: "replacement" }
      : reason === "edit" ? { ...skill, body: "New text." } : skill], revision: 2 });
  });
  expect(sent).toEqual([]);
  expect(field.value).toBe("@review now");
});
