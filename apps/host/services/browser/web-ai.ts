import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { WEB_AI_ORIGIN, WEB_AI_URL, isWebAiUrl, type WebAiCommand, type WebAiState } from "../../../../packages/protocol/web-ai.ts";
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

interface Snapshot {
  url: string;
  messages: WebAiState["messages"];
  userId: string;
  busy: boolean;
  ready: boolean;
  blocked: boolean;
  failed: boolean;
}

// Only the official top-level document may expose messages or receive text. Recheck at each action,
// including submit after the editor processes its input. A login or challenge stays in the Web view.
const site = `
  if (location.origin !== ${JSON.stringify(WEB_AI_ORIGIN)}) return null;
  const visible = e => e && e.getClientRects().length && getComputedStyle(e).visibility !== "hidden";
  const find = selector => [...document.querySelectorAll(selector)].find(visible);
  const editor = find('#prompt-textarea[contenteditable="true"], textarea#prompt-textarea');
  const stop = find('button[data-testid="stop-button"],button[aria-label="Stop generating"],button[aria-label="Stop streaming"]');
  const busy = !!(stop || find('[data-is-streaming="true"],.result-streaming'));
  const draft = () => (editor?.value ?? editor?.innerText ?? "").trim();
`;

const snapshot = `(() => {
  ${site}
  const nodes = [...document.querySelectorAll('[data-message-author-role="user"],[data-message-author-role="assistant"]')].filter(visible);
  const messages = nodes.map(node => ({role: node.dataset.messageAuthorRole, text: node.innerText.trim()}));
  const user = nodes.findLast(node => node.dataset.messageAuthorRole === 'user');
  return {
    url: location.href, messages, userId: user?.dataset.messageId ?? "",
    ready: !!editor && !editor.disabled, busy,
    blocked: location.search.includes('__cf_chl_') || !!find('iframe[src*="challenges.cloudflare.com"], #challenge-running, #challenge-stage, [role="dialog"]') ||
      /just a moment|checking your browser|verify you are human|请稍候/i.test(document.title),
    failed: !!find('[data-testid="conversation-turn-error"],[data-testid="error-message"],#main-frame-error')
  };
})()`;

interface WebTask {
  id: string;
  previousUser: string;
  conversation: string | null;
  users: number;
  text: string;
  started: number;
  interrupted: boolean;
  reply?: string;
  changed?: number;
}

const conversation = (url: string): string | null => new URL(url).pathname.match(/^\/c\/([a-zA-Z0-9_-]+)$/)?.[1] ?? null;

type Result = Pick<WebAiState, "url" | "messages" | "status" | "detail" | "task_id">;
export class WebAiFailure extends Error {}

/** One in-flight turn per real page. A previous answer must never satisfy a new wait. */
export class WebAiPage {
  private task: WebTask | null = null;

  private async read(page: ControlledPage): Promise<Result> {
    const data = await page.evaluate(snapshot) as Snapshot | null;
    const task = this.task;
    const result = (status: Result["status"], detail = ""): Result =>
      ({ status, detail, url: data?.url ?? page.url(), messages: data?.messages ?? [], task_id: task?.id ?? null });
    if (!data || !isWebAiUrl(data.url)) {
      return page.url().startsWith("chrome-error:") || page.url().startsWith("edge-error:")
        ? result("error", "Cannot connect to ChatGPT. Check the browser proxy and reload.")
        : result("blocked", "Complete sign-in or check the connection in Web view.");
    }
    if (data.blocked) return result("blocked", "Complete verification or dismiss the dialog in Web view.");
    if (data.failed) return result("error", "ChatGPT reported an error. Check Web view before retrying.");
    const last = data.messages.at(-1);
    if (task) {
      const current = conversation(data.url);
      if (task.conversation && current !== task.conversation) {
        this.task = null;
        return { ...result("error", "The conversation changed."), task_id: null };
      }
      task.conversation ??= current;
      const users = data.messages.filter(message => message.role === "user");
      const advanced = users.length > task.users || (data.userId !== "" && data.userId !== task.previousUser);
      if (task.interrupted && !data.busy && users.length <= task.users + 1) return result("interrupted");
      if (!advanced) {
        if (Date.now() - task.started > 30_000 && !data.busy) return result("error", "Submission unconfirmed. Check Web view before retrying.");
        return result("generating");
      }
      if (users.length > task.users + 1 || users.at(-1)?.text.trim().replace(/\s+/g, " ") !== task.text) {
        this.task = null;
        return { ...result("error", "The conversation changed."), task_id: null };
      }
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
    if (!data.ready) return result("loading", "Waiting for the ChatGPT composer. Check sign-in in Web view.");
    return result(last?.role === "assistant" && last.text ? "complete" : "ready");
  }

  async run(page: ControlledPage, command: WebAiCommand, guard: () => void): Promise<Result> {
    if (command.op === "send") {
      const state = await this.read(page);
      if (state.status !== "ready" && state.status !== "complete" && state.status !== "interrupted") {
        throw new WebAiFailure(state.detail || "The previous turn is still running.");
      }
      const before = await page.evaluate(snapshot) as Snapshot | null;
      if (!before?.ready || before.busy || before.blocked || before.url !== state.url) throw new WebAiFailure("ChatGPT is not ready.");
      const text = JSON.stringify(command.text.replace(/\r\n?/g, "\n"));
      guard();
      const typed = await page.evaluate(`(() => {
        ${site}
        if (!editor || busy || find('[role="dialog"]') || draft() || location.href !== ${JSON.stringify(before.url)}) return false;
        editor.focus();
        return document.activeElement === editor && document.execCommand("insertText", false, ${text});
      })()`);
      if (!typed) throw new WebAiFailure("Check the composer in Web view. Existing drafts are never replaced.");
      for (let i = 0; i < 20; i++) {
        guard();
        const sent = await page.evaluate(`(() => {
          ${site}
          if (!editor || busy || find('[role="dialog"]') || draft() !== ${text}.trim() || location.href !== ${JSON.stringify(before.url)}) return null;
          const submit = find('button[data-testid="send-button"],button[aria-label="Send prompt"]');
          if (!submit || submit.disabled || submit.getAttribute("aria-disabled") === "true") return false;
          submit.click();
          return true;
        })()`);
        if (sent === true) {
          this.task = {
            id: randomUUID(), conversation: conversation(before.url), previousUser: before.userId, users: before.messages.filter(message => message.role === "user").length,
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
      guard();
      if (!await page.evaluate(`(() => { ${site} if (!stop || stop.disabled) return false; stop.click(); return true; })()`)) {
        throw new WebAiFailure("No visible stop button. Check Web view.");
      }
      if (this.task) this.task.interrupted = true;
    }
    if (command.op === "reload") {
      const state = await this.read(page).catch(() => null);
      if (state?.status === "generating") throw new WebAiFailure("Interrupt the turn before reloading.");
      guard();
      await page.navigate(state && isWebAiUrl(state.url) ? webAiAddress(state.url) : WEB_AI_URL);
      this.task = null;
    }
    return this.read(page);
  }
}
