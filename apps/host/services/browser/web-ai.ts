import { evaluateOperation, type Snapshot, type WebAiTarget } from "./extension-scripts.ts";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { WEB_AI_URLS, isWebAiUrl, webAiProvider, type WebAiProvider, type WebAiCommand, type WebAiState } from "../../../../packages/protocol/web-ai.ts";
import { browserProxy, findChrome, type ControlledPage } from "./headless-page.ts";

export function webAiDiagnostics(): WebAiState["diagnostics"] {
  let proxy: string;
  try { proxy = browserProxy() ?? "System browser settings (no Ovis override)"; }
  catch { proxy = "Invalid OVIS_BROWSER_PROXY"; }
  return { host: hostname(), browser: findChrome(), proxy };
}

/** Authentication callbacks and verification pages can put temporary secrets in the URL. */
export function webAiAddress(value: string): string {
  const url = URL.parse(value);
  if (!url || !["https:", "http:"].includes(url.protocol)) return "";
  return url.origin + (isWebAiUrl(value) ? url.pathname : "/");
}

interface WebTask {
  id: string;
  previousUser: string;
  submittedUser?: string;
  users: number;
  text: string;
  started: number;
  interrupted: boolean;
  reply?: string;
  changed?: number;
}

const conversation = (url: string): string | null => new URL(url).pathname.match(/^\/c\/([a-zA-Z0-9_-]+)$/)?.[1] ?? null;

function target(data: Snapshot): WebAiTarget {
  const users = data.messages.filter(m => m.role === "user");
  return { key: data.key ?? "", url: data.url, userId: data.userId, users: users.length,
    lastUser: data.userId ? "" : users.at(-1)?.text ?? "" };
}

function sameTurn(a: WebAiTarget, b: WebAiTarget): boolean {
  return a.url === b.url && a.key === b.key && a.userId === b.userId &&
    (!!a.userId || (a.users === b.users && a.lastUser === b.lastUser));
}

type Result = Pick<WebAiState, "conversation" | "conversations" | "partial" | "url" | "messages" | "status" | "detail" | "task_id">;
export class WebAiFailure extends Error {}

/** One in-flight turn per real page. A previous answer must never satisfy a new wait. */
export class WebAiPage {
  private readonly provider: WebAiProvider;
  private visit: string = randomUUID();
  private retiring = false;
  private seen: (WebAiTarget & { documentId: string; prompt: string; title: string }) | null = null;
  /** Last conversation list the page showed. The site collapses or unmounts its sidebar when
   * the viewport narrows (move/resize, split pane) or a switch remounts the page, so a snapshot
   * with no links means "not listed right now", never "no conversations" (issue #137). */
  private listed: { site_id: string; title: string }[] = [];
  private retiringSince: number | null = null;

  constructor(url: string) {
    const provider = webAiProvider(url);
    if (!provider) throw new WebAiFailure("Unsupported Web AI site.");
    this.provider = provider;
  }

  private task: WebTask | null = null;

  private async snapshot(page: ControlledPage): Promise<Snapshot | null> {
    return await evaluateOperation(page, this.provider, { op: "snapshot" }) as Snapshot | null;
  }

  private checkVisit(command: { conversation_id?: string }): void {
    if (command.conversation_id !== undefined && command.conversation_id !== this.visit) {
      throw new WebAiFailure("The conversation changed. Review the current chat before continuing.");
    }
  }

  private async read(page: ControlledPage, inspected?: Snapshot): Promise<Result> {
    const data = inspected ?? await this.snapshot(page);
    if (!data || webAiProvider(data.url) !== this.provider) {
      this.task = null;
      this.seen = null;
      this.retiring = false;
      this.retiringSince = null;
      this.visit = randomUUID();
      const failed = page.url().startsWith("chrome-error:") || page.url().startsWith("edge-error:");
      return { url: webAiAddress(page.url()), messages: [], task_id: null,
        ...(this.listed.length && { conversations: this.listed.map(entry => ({ ...entry })) }),
        status: failed ? "error" : "blocked",
        detail: failed ? "Cannot connect to the site. Check the browser proxy and reload." : "Complete sign-in or check the connection in Web view." };
    }

    const current = target(data);
    const prompt = data.messages.filter(m => m.role === "user").at(-1)?.text ?? "";
    const previous = this.seen;
    const siteId = conversation(data.url);
    const priorTask = this.task;
    // A visible user ID survives history hydration. A disjoint transcript at the same SPA URL or an
    // emptied thread means another destination. Never use title or assistant text as an identity.
    const differentDocument = !!previous?.documentId && previous.documentId !== data.documentId;
    const moved = previous && (previous.url !== current.url || (!!previous.key && previous.key !== current.key));
    const disjoint = previous && previous.users > 0 && (current.users === 0 ||
      (previous.userId && data.userIds?.length && !data.userIds.includes(previous.userId) && previous.userId !== current.userId) ||
      (!previous.userId && !current.userId && previous.users >= current.users && previous.lastUser !== current.lastUser));
    // ChatGPT assigns /c/:id on the initial send. Bind only when this same document echoes
    // the just-submitted user turn, never just because a different conversation appeared.
    const assigned = previous && this.provider === "chatgpt" && new URL(previous.url).pathname === "/" && siteId && priorTask &&
      (!priorTask.submittedUser || priorTask.submittedUser === data.userId) &&
      data.messages.filter(m => m.role === "user").at(-1)?.text.trim().replace(/\s+/g, " ") === priorTask.text &&
      (data.userId ? data.userId !== priorTask.previousUser : current.users === priorTask.users + 1);
    const hydrated = !priorTask && previous?.users === 0 && current.users > 0;
    const changed = differentDocument || hydrated || ((moved || disjoint) && !assigned);
    // SPA routes and same-path history entries may advance before their virtual list.
    // Wait for new rows even under a verification overlay, or when the site omits IDs.
    // The wait must still end (issue #137): the same /c/<id> address is the same conversation
    // however the navigation entry changed, a document title matching the listed current entry
    // proves the destination loaded, and a bounded wait covers a destination whose last prompt
    // is the same text as the departing one.
    const sameSite = !this.retiring && !!siteId && !!previous && conversation(previous.url) === siteId;
    const listedCurrent = siteId ? data.conversations?.find(entry => entry.site_id === siteId) : undefined;
    const titleEvidence = !!listedCurrent?.title && listedCurrent.title === data.title && previous?.title !== data.title;
    let retiring = !!previous && !differentDocument && !sameSite && !titleEvidence &&
      (this.retiring || (!!moved && !assigned)) && previous.users > 0 && current.users > 0 &&
      (previous.userId && current.userId ? previous.userId === current.userId : previous.prompt === prompt);
    if (retiring) {
      this.retiringSince ??= Date.now();
      if (Date.now() - this.retiringSince >= 10_000) retiring = false;
    }
    if (!retiring) this.retiringSince = null;
    this.retiring = retiring;
    if (changed) {
      this.visit = randomUUID();
      this.task = null;
    }
    this.seen = { ...current, documentId: data.documentId, prompt, title: data.title ?? "" };
    // Keep the list stable across move/resize/switch (issue #137): merge each listing into the
    // known one instead of replacing it, so a collapsed, virtualized or remounting sidebar
    // never empties the rail, and always list the conversation the page is showing.
    if (data.conversations?.length) {
      const fresh = data.conversations.map(entry => ({ site_id: entry.site_id,
        title: entry.title || this.listed.find(known => known.site_id === entry.site_id)?.title || "" }));
      this.listed = [...fresh, ...this.listed.filter(known => !fresh.some(entry => entry.site_id === known.site_id))].slice(0, 60);
    }
    if (siteId && !this.listed.some(entry => entry.site_id === siteId)) {
      this.listed = [{ site_id: siteId, title: data.title ?? "" }, ...this.listed].slice(0, 60);
    }
    const conversations = this.listed.map(entry => ({ site_id: entry.site_id,
      title: entry.title || (entry.site_id === siteId ? data.title ?? "" : ""),
      ...(entry.site_id === siteId && { current: true }) }));
    const task = this.task;
    const url = webAiAddress(data.url);
    const result = (status: Result["status"], detail = ""): Result => ({
      status, detail, url, messages: this.retiring ? [] : data.messages, task_id: this.task?.id ?? null,
      ...(data.partial && { partial: true }),
      ...(conversations.length && { conversations }),
      conversation: { id: this.visit, title: this.retiring ? "" : data.title ?? "", url, ...(siteId && { site_id: siteId }) },
    });
    if (changed && priorTask) return result("error", "The conversation changed.");
    if (data.blocked) return result("blocked", "Keep this tab open. Complete verification or dismiss the dialog in Web view.");
    if (data.failed) return result("error", "The site reported an error. Check Web view before retrying.");
    if (this.retiring) return result("loading", "Waiting for the conversation to load.");
    const last = data.messages.at(-1);
    if (task) {
      const users = data.messages.filter(message => message.role === "user");
      // Muse hydrates older messages after the composer and virtualizes rows. Count alone cannot identify the turn.
      const advanced = data.userId ? data.userId !== task.previousUser : users.length > task.users;
      const matches = users.at(-1)?.text.trim().replace(/\s+/g, " ") === task.text;
      if (task.interrupted && !data.busy && !advanced && !task.submittedUser) return result("interrupted");
      if (!advanced || (!matches && !task.submittedUser && this.provider === "muse")) {
        if (Date.now() - task.started > 30_000 && !data.busy) return result("error", "Submission unconfirmed. Check Web view before retrying.");
        return result("generating");
      }
      if (!matches || (!data.userId && users.length > task.users + 1) || (task.submittedUser && task.submittedUser !== data.userId)) {
        this.task = null;
        return { ...result("error", "The conversation changed."), task_id: null };
      }
      // A person can switch to another turn with the same prompt while the answer streams.
      if (data.userId) task.submittedUser = data.userId;
      if (task.interrupted && !data.busy) return result("interrupted");
      if (!data.busy && (last?.role !== "assistant" || !last.text) && Date.now() - (task.changed ?? task.started) > 30_000) {
        return result("error", "No reply appeared. Check the last turn in Web view.");
      }
      if (data.busy || last?.role !== "assistant" || !last.text) {
        if (data.busy) task.changed = Date.now();
        return result("generating");
      }
      if (task.reply !== last.text) {
        task.reply = last.text;
        task.changed = Date.now();
      }
      if (Date.now() - (task.changed ?? 0) < 1_000) return result("generating");
      return result("complete");
    }
    if (data.busy) return result("generating");
    if (!data.ready) return result("loading", "Waiting for the message composer. Check sign-in in Web view.");
    return result(last?.role === "assistant" && last.text ? "complete" : "ready");
  }

  async run(page: ControlledPage, command: WebAiCommand, guard: () => void, person = false): Promise<Result> {
    if (command.op === "send") {
      const inspected = await this.snapshot(page);
      if (!inspected) throw new WebAiFailure("The site is not ready.");
      const state = await this.read(page, inspected);
      this.checkVisit(command);
      if (state.status !== "ready" && state.status !== "complete" && state.status !== "interrupted") {
        throw new WebAiFailure(state.detail || "The previous turn is still running.");
      }
      const before = await this.snapshot(page);
      if (!before?.ready || before.busy || before.blocked || before.failed || !sameTurn(target(inspected), target(before))) {
        throw new WebAiFailure("The site or conversation changed.");
      }
      const input = { text: command.text.replace(/\r\n?/g, "\n"), target: target(before) };
      guard();
      const typed = await evaluateOperation(page, this.provider, { op: "type", ...input });
      if (typed !== true) throw new WebAiFailure("Check the composer in Web view. Existing drafts are never replaced.");
      for (let i = 0; i < 20; i++) {
        guard();
        const sent = await evaluateOperation(page, this.provider, { op: "submit", ...input });
        if (sent === true) {
          this.task = {
            id: randomUUID(), previousUser: before.userId, users: before.messages.filter(message => message.role === "user").length,
            text: command.text.trim().replace(/\s+/g, " "), started: Date.now(), interrupted: false,
          };
          return { ...state, status: "generating", task_id: this.task.id };
        }
        if (sent !== false) break;
        await Bun.sleep(100);
      }
      throw new WebAiFailure("Submit unavailable. Review the draft in Web view.");
    }
    if (command.op === "interrupt") {
      const before = await this.snapshot(page);
      if (!before || before.blocked || before.failed || !before.busy || webAiProvider(before.url) !== this.provider) {
        throw new WebAiFailure("No active generation. Check Web view.");
      }
      const state = await this.read(page, before);
      this.checkVisit(command);
      if (this.retiring) throw new WebAiFailure("The conversation changed.");
      const users = before.messages.filter(message => message.role === "user");
      // "generating" also covers a submission not yet confirmed and history loading above it.
      const task = this.task;
      const bound = task && state.status === "generating" && (before.userId
        ? task.submittedUser === before.userId
        : users.length === task.users + 1 && users.at(-1)?.text.trim().replace(/\s+/g, " ") === task.text);
      if (!person && !bound) throw new WebAiFailure("No matching Web AI task. Check Web view.");
      // The tab can change between two CDP calls. Compare the turn and click in one evaluation.
      guard();
      if (await evaluateOperation(page, this.provider, { op: "stop", target: target(before) }) !== true) {
        throw new WebAiFailure("The turn changed or the stop button is unavailable. Check Web view.");
      }
      if (bound) task.interrupted = true;
      else this.task = null;
    }
    if (command.op === "open") {
      const state = await this.read(page);
      if (state.status === "blocked") throw new WebAiFailure(state.detail);
      if (state.status === "generating") throw new WebAiFailure("Interrupt the turn before switching conversations.");
      guard();
      if (await evaluateOperation(page, this.provider, { op: "open", site_id: command.site_id }) !== true) {
        throw new WebAiFailure("That conversation could not be opened. Check Web view.");
      }
      this.task = null;
      this.seen = null;
      this.retiring = false;
      this.retiringSince = null;
      this.visit = randomUUID();
    }
    if (command.op === "reload") {
      const state = await this.read(page);
      this.checkVisit(command);
      if (state.status === "blocked") throw new WebAiFailure(state.detail);
      if (state.status === "generating") throw new WebAiFailure("Interrupt the turn before reloading.");
      guard();
      await page.navigate(webAiProvider(state.url) === this.provider ? webAiAddress(state.url) : WEB_AI_URLS[this.provider]);
      this.task = null;
      this.seen = null;
      this.retiring = false;
      this.retiringSince = null;
      this.visit = randomUUID();
    }
    return this.read(page);
  }
}
