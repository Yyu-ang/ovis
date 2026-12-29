/**
 * The cluster overview page (#64) on the fixture: the board it draws, picking out a selection for the
 * summary panel, a new cluster, a move, and the two context-menu actions (jump and instruction).
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { clusterOverviewFixture, type ClusterCommandApi, type ClusterWriteApi } from "../lib/clusterOverview.ts";
import { ClusterOverviewPage } from "./ClusterOverviewPage.tsx";

let page: Page;
const savedAssignments: { sessionId: string; clusterId: string | null }[] = [];
const savedClusters: { id: string; name: string }[] = [];
const sent: { sessionId: string; text: string }[] = [];
const writeApi: ClusterWriteApi = {
  saveAssignment: async (assignment) => { savedAssignments.push({ sessionId: assignment.sessionId, clusterId: assignment.clusterId }); return assignment; },
  saveCluster: async (cluster) => { savedClusters.push({ id: cluster.id, name: cluster.name }); return cluster; },
};
const commandApi: ClusterCommandApi = { sendInstruction: async (sessionId, text) => { sent.push({ sessionId, text }); } };

const fire = (element: Element, event: Event) => act(async () => { element.dispatchEvent(event); });
const click = (element: Element) => fire(element, new page.window.MouseEvent("click", { bubbles: true }) as unknown as Event);
const contextMenu = (element: Element) => fire(element, new page.window.MouseEvent("contextmenu", { bubbles: true, clientX: 30, clientY: 40 }) as unknown as Event);
const submit = (form: Element) => fire(form, new page.window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);

beforeEach(async () => {
  savedAssignments.length = 0;
  savedClusters.length = 0;
  sent.length = 0;
  page = openPage();
  page.setGlobals({ CustomEvent: page.window.CustomEvent });
  await page.render(
    <ClusterOverviewPage overview={clusterOverviewFixture()} writeApi={writeApi} commandApi={commandApi} now={() => "2026-12-26T09:00:00Z"} />,
  );
});

afterEach(async () => { await page.close(); });

it("draws a box per cluster with its name, session count and per-status counts", () => {
  const clusters = page.container.querySelectorAll('[data-testid="ov-cluster"]');
  expect(clusters.length).toBe(3);
  const release = page.one('[data-testid="ov-cluster"][data-cluster-id="c-ovis"]');
  expect(release.querySelector(".ov-cluster-name")?.textContent).toBe("ovis release");
  expect(release.querySelector('[data-testid="cluster-total"]')?.textContent).toBe("4 sessions");
  const counts = release.querySelector('[data-testid="cluster-counts"]')!;
  expect(counts.querySelector('[data-status="blue"]')?.textContent?.trim()).toBe("2");
  expect(counts.querySelector('[data-status="red"]')?.textContent?.trim()).toBe("1");
  expect(page.one('[data-testid="ov-unassigned"]').querySelector('[data-testid="cluster-total"]')?.textContent).toBe("2 sessions");
});

it("shows a workspace box under every cluster that holds one of its sessions", () => {
  const boxes = page.container.querySelectorAll('[data-workspace-id="w-ovis"]');
  expect([...boxes].map((box) => box.getAttribute("data-cluster-id")).sort((a,b) => (a ?? "").localeCompare(b ?? ""))).toEqual(["c-ovis", "c-tools", "unassigned"]);
  const inTools = page.one('[data-testid="ov-workspace"][data-workspace-id="w-ovis"][data-cluster-id="c-tools"]');
  expect(inTools.querySelectorAll('[data-testid="ov-session"]').length).toBe(1);
  const inRelease = page.one('[data-testid="ov-workspace"][data-workspace-id="w-ovis"][data-cluster-id="c-ovis"]');
  expect(inRelease.querySelectorAll('[data-testid="ov-session"]').length).toBe(2);
});

it("fills the summary panel from the selected session, workspace and cluster", async () => {
  await click(page.one('[data-session-id="s-edge"]'));
  expect(page.one('[data-testid="ov-detail-title"]').textContent).toBe("edge pairing test");
  expect(page.one('[data-testid="ov-detail-machine"]').textContent).toBe("Office-PC");
  expect(page.one('[data-testid="ov-detail-status"]').textContent).toContain("Blocked");
  expect(page.one('[data-testid="ov-detail-blocked"]').textContent).toContain("waiting for the user to confirm");
  expect(page.one('[data-testid="ov-detail-report"]').textContent).toContain("needs a human confirmation");

  await click(page.one('[data-testid="ov-workspace"][data-workspace-id="w-ovis"][data-cluster-id="c-ovis"] .ov-workspace-head'));
  expect(page.one('[data-testid="ov-detail-title"]').textContent).toBe("ovis");
  expect(page.one('[data-testid="ov-detail-cluster"]').textContent).toContain("ovis release");
  expect(page.one('[data-testid="ov-detail-cluster"]').textContent).toContain("word toolchain");

  await click(page.one('[data-testid="ov-cluster"][data-cluster-id="c-ovis"] .ov-cluster-head'));
  expect(page.one('[data-testid="ov-detail-title"]').textContent).toBe("ovis release");
  expect(page.one('[data-testid="ov-detail-machine"]').textContent).toContain("Build-PC");
  expect(page.one('[data-testid="ov-detail-machine"]').textContent).toContain("Office-PC");
});

it("creates a new cluster from the top bar and saves it through the write API", async () => {
  await click(page.one('[data-testid="ov-new-cluster"]'));
  await page.type(page.one('[data-testid="ov-new-cluster-input"]'), "release train");
  await submit(page.one('[data-testid="ov-new-cluster-input"]').closest("form")!);
  const created = page.one('[data-testid="ov-cluster"][data-cluster-id="cluster-4"]');
  expect(created.querySelector(".ov-cluster-name")?.textContent).toBe("release train");
  expect(savedClusters).toEqual([{ id: "cluster-4", name: "release train" }]);
  expect(page.one('[data-testid="ov-detail-title"]').textContent).toBe("release train");
});

it("moves a session to another cluster from the summary panel and saves the assignment at once", async () => {
  await click(page.one('[data-session-id="s-64-data"]'));
  const select = page.one<HTMLSelectElement>('[data-testid="ov-move-select"]');
  await act(async () => {
    select.value = "c-ovis";
    select.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event);
  });
  expect(savedAssignments).toEqual([{ sessionId: "s-64-data", clusterId: "c-ovis" }]);
  expect(page.one('[data-testid="ov-cluster"][data-cluster-id="c-ovis"] [data-testid="cluster-total"]').textContent).toBe("5 sessions");
  expect(page.one('[data-cluster-id="c-ovis"] [data-session-id="s-64-data"]')).toBeTruthy();
});

it("opens the two context-menu actions; send instruction calls the command API and shows a notice", async () => {
  await contextMenu(page.one('[data-session-id="s-tray"]'));
  const menu = page.one('[data-testid="ov-context-menu"]');
  expect(menu.textContent).toContain("Jump to session");
  expect(menu.textContent).toContain("Send instruction");
  await click(page.one('[data-testid="ov-menu-send"]'));
  expect(page.container.querySelector('[data-testid="ov-context-menu"]')).toBeNull();
  await page.type(page.one('[data-testid="ov-instruction-text"]'), "re-run the tray test");
  await submit(page.one('[data-testid="ov-instruction-form"]'));
  await act(async () => { await Promise.resolve(); });
  expect(sent).toEqual([{ sessionId: "s-tray", text: "re-run the tray test" }]);
  expect(page.one('[data-testid="ov-notice"]').textContent).toContain("Instruction sent");
});

it("jumps to a session from the context menu by pushing the main app's address", async () => {
  await contextMenu(page.one('[data-session-id="s-tray"]'));
  await click(page.one('[data-testid="ov-menu-jump"]'));
  expect(page.window.location.search).toBe("?machine=pc-office&ws=w-word-word-mcp-rust&pane=s-tray&view=chat");
});

async function sendInstructionWith(nextCommandApi?: ClusterCommandApi): Promise<string> {
  await page.close();
  page = openPage();
  page.setGlobals({ CustomEvent: page.window.CustomEvent });
  await page.render(
    <ClusterOverviewPage overview={clusterOverviewFixture()} writeApi={writeApi} {...(nextCommandApi === undefined ? {} : { commandApi: nextCommandApi })} now={() => "2026-12-26T09:00:00Z"} />,
  );
  await contextMenu(page.one('[data-session-id="s-tray"]'));
  await click(page.one('[data-testid="ov-menu-send"]'));
  await page.type(page.one('[data-testid="ov-instruction-text"]'), "re-run the tray test");
  await submit(page.one('[data-testid="ov-instruction-form"]'));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return page.one('[data-testid="ov-notice"]').textContent ?? "";
}

it("shows the host's reason when the instruction fails and never claims success", async () => {
  const refusing: ClusterCommandApi = {
    sendInstruction: async () => {
      throw Object.assign(new Error("refused"), { code: "session_not_found", detail: "The session is closed or no longer open." });
    },
  };
  const notice = await sendInstructionWith(refusing);
  expect(notice).toContain("Could not send the instruction");
  expect(notice).toContain("The session is closed or no longer open.");
  expect(notice).not.toContain("Instruction sent");
});

it("marks a fixture instruction as not delivered when no host is connected", async () => {
  const notice = await sendInstructionWith();
  expect(notice).toContain("Fixture mode");
  expect(notice).toContain("not sent");
  expect(notice).not.toContain("Instruction sent");
});

async function livePage(fetchOverview: NonNullable<ClusterWriteApi["fetchOverview"]>) {
  await page.close();
  page = openPage();
  await page.render(<ClusterOverviewPage storage={null} writeApi={{ ...writeApi, fetchOverview }} commandApi={commandApi} />);
}

const focusPage = () => act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); });

it("never enables fixture actions during the live load and retries a failed host", async () => {
  const first = Promise.withResolvers<ReturnType<typeof clusterOverviewFixture>>();
  let attempts = 0;
  await livePage(() => ++attempts === 1 ? first.promise : Promise.resolve(clusterOverviewFixture()));
  expect(page.one('[data-testid="ov-source"]').getAttribute("data-source")).toBe("loading");
  expect(page.container.querySelector("[data-session-id]")).toBeNull();
  await act(async () => { first.reject(new Error("offline")); });
  expect(page.one('[data-testid="ov-source"]').getAttribute("data-source")).toBe("failed");
  expect(page.container.querySelector('[data-testid="ov-new-cluster"]')).toBeNull();
  await click(page.one('[data-testid="ov-retry"]'));
  expect(page.one('[data-testid="ov-source"]').getAttribute("data-source")).toBe("live");
  expect(page.one('[data-session-id="s-edge"]')).toBeTruthy();
  expect(savedAssignments).toEqual([]);
});

it("drops a closed session and its open instruction without sending when the window refreshes", async () => {
  let remote = clusterOverviewFixture();
  await livePage(async () => remote);
  await contextMenu(page.one('[data-session-id="s-tray"]'));
  await click(page.one('[data-testid="ov-menu-send"]'));
  expect(page.one('[data-testid="ov-instruction-form"]')).toBeTruthy();
  remote = { ...remote, machines: [] };
  await focusPage();
  expect(page.container.querySelector("[data-session-id]")).toBeNull();
  expect(page.container.querySelector('[data-testid="ov-instruction-form"]')).toBeNull();
  expect(sent).toEqual([]);
});

it("ignores a delayed roster response when a manual move was already saved", async () => {
  const before = clusterOverviewFixture();
  const next = Promise.withResolvers<typeof before>();
  let reads = 0;
  await livePage(() => ++reads === 1 ? Promise.resolve(before) : next.promise);
  await focusPage();
  await focusPage();
  expect(reads).toBe(2);
  await click(page.one('[data-session-id="s-64-data"]'));
  const select = page.one<HTMLSelectElement>('[data-testid="ov-move-select"]');
  select.value = "c-ovis";
  await fire(select, new page.window.Event("change", { bubbles: true }) as unknown as Event);
  await act(async () => { next.resolve(before); });
  expect(page.one('[data-cluster-id="c-ovis"] [data-session-id="s-64-data"]')).toBeTruthy();
  expect(savedAssignments).toEqual([{ sessionId: "s-64-data", clusterId: "c-ovis" }]);
});

for (const destination of ["c-tools", "unassigned"]) {
  it(`shows a suggestion for ${destination} without moving a locked session until confirmed`, async () => {
    const initial = clusterOverviewFixture();
    const locked = {
      ...initial, assignments: initial.assignments.map(item => item.sessionId === "s-63"
        ? { ...item, suggestion: { clusterId: destination, reason: "review this" } } : item),
    };
    await livePage(async () => locked);
    await click(page.one('[data-session-id="s-63"]'));
    expect(savedAssignments).toEqual([]);
    const accept = page.one('[data-testid="ov-accept-suggestion"]');
    const target = initial.clusters.find(cluster => cluster.id === destination)?.name ?? "Unassigned";
    expect(accept.textContent).toContain(target);
    await click(accept);
    expect(savedAssignments).toEqual([{ sessionId: "s-63", clusterId: destination === "unassigned" ? null : destination }]);
    expect(page.container.querySelector('[data-testid="ov-accept-suggestion"]')).toBeNull();
    expect(page.one('[data-testid="ov-detail-assignment"]').textContent).toContain("Locked by hand");
  });
}

it("limits a workspace menu to its visible sessions and requires an explicit choice", async () => {
  await contextMenu(page.one('[data-workspace-id="w-ovis"][data-cluster-id="c-ovis"] .ov-workspace-head'));
  const choices = page.container.querySelectorAll('[data-testid="ov-menu-session"]');
  expect(choices).toHaveLength(2);
  expect(page.container.querySelector('[data-testid="ov-menu-send"]')).toBeNull();
  expect(page.one('[data-testid="ov-context-menu"]').textContent).not.toContain("64-cluster-data");
  await click(choices[0]!);
  expect(page.one('[data-testid="ov-menu-jump"]')).toBeTruthy();
  await click(page.one('[data-testid="ov-menu-send"]'));
  expect(page.one('[data-testid="ov-instruction-form"]').textContent).toContain(choices[0]!.textContent!);
  expect(sent).toEqual([]);
});

it("cancels cluster deletion or confirms it once and reloads the host roster", async () => {
  await page.close();
  page = openPage();
  let remote = clusterOverviewFixture();
  const removed: string[] = [];
  const api: ClusterWriteApi = {
    ...writeApi,
    fetchOverview: async () => remote,
    deleteCluster: async id => {
      removed.push(id);
      remote = { ...remote, clusters: remote.clusters.filter(cluster => cluster.id !== id),
        assignments: remote.assignments.map(a => a.clusterId === id ? { ...a, clusterId: null } : a) };
    },
  };
  let consent = false;
  const prompts: string[] = [];
  Object.defineProperty(page.window, "confirm", { configurable: true, value: (text: string) => { prompts.push(text); return consent; } });
  await page.render(<ClusterOverviewPage storage={null} writeApi={api} />);
  await click(page.one('[data-cluster-id="c-ovis"] .ov-cluster-head'));
  await click(page.one('[data-testid="ov-delete-cluster"]'));
  expect(removed).toEqual([]);
  expect(prompts[0]).toContain("ovis release");
  consent = true;
  await click(page.one('[data-testid="ov-delete-cluster"]'));
  expect(removed).toEqual(["c-ovis"]);
  expect(page.container.querySelector('[data-testid="ov-cluster"][data-cluster-id="c-ovis"]')).toBeNull();
  expect(page.one('[data-testid="ov-unassigned"] [data-session-id="s-63"]')).toBeTruthy();
  expect(sent).toEqual([]);
});

it("holds later moves until the host confirms the first one and keeps a newer selection", async () => {
  await page.close();
  page = openPage();
  const release = Promise.withResolvers<void>();
  const moves: (string | null)[] = [];
  const api: ClusterWriteApi = {
    ...writeApi,
    saveAssignment: async assignment => {
      moves.push(assignment.clusterId);
      await release.promise;
      return assignment;
    },
  };
  await page.render(<ClusterOverviewPage overview={clusterOverviewFixture()} writeApi={api} />);
  await click(page.one('[data-session-id="s-64-data"]'));
  const select = page.one<HTMLSelectElement>('[data-testid="ov-move-select"]');
  const move = (id: string) => {
    select.value = id;
    return fire(select, new page.window.Event("change", { bubbles: true }) as unknown as Event);
  };
  await move("c-ovis");
  expect(select.disabled).toBe(true);
  expect(page.one<HTMLButtonElement>('[data-testid="ov-new-cluster"]').disabled).toBe(true);
  await move("c-notes");
  expect(moves).toEqual(["c-ovis"]);
  await click(page.one('[data-session-id="s-edge"]'));
  await act(async () => { release.resolve(); });
  expect(page.one('[data-testid="ov-detail-title"]').textContent).toBe("edge pairing test");
  await click(page.one('[data-session-id="s-64-data"]'));
  expect(select.disabled).toBe(false);
  await move("c-notes");
  expect(moves).toEqual(["c-ovis", "c-notes"]);
  expect(page.one('[data-cluster-id="c-notes"] [data-session-id="s-64-data"]')).toBeTruthy();
});

it("never writes a temporary cluster id or steals focus on server rename", async () => {
  await page.close();
  page = openPage();
  const release = Promise.withResolvers<void>();
  const api: ClusterWriteApi = {
    ...writeApi,
    saveCluster: async cluster => {
      await release.promise;
      return { ...cluster, id: "persisted" };
    },
  };
  await page.render(<ClusterOverviewPage overview={clusterOverviewFixture()} writeApi={api} />);
  await click(page.one('[data-testid="ov-new-cluster"]'));
  await page.type(page.one('[data-testid="ov-new-cluster-input"]'), "waiting");
  await submit(page.one('[data-testid="ov-new-cluster-input"]').closest("form")!);
  await click(page.one('[data-session-id="s-edge"]'));
  expect(page.one<HTMLSelectElement>('[data-testid="ov-move-select"]').disabled).toBe(true);
  await act(async () => { release.resolve(); });
  expect(page.one('[data-testid="ov-detail-title"]').textContent).toBe("edge pairing test");
  expect(page.one('[data-testid="ov-cluster"][data-cluster-id="persisted"]')).toBeTruthy();
  expect(savedAssignments).toEqual([]);
});
