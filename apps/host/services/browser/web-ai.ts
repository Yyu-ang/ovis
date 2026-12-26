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

interface Snapshot {
  url: string;
  messages: WebAiState["messages"];
  userId: string;
  busy: boolean;
  ready: boolean;
  blocked: boolean;
  failed: boolean;
}

// Site differences stay in the DOM adapter. The task lifecycle and control holder are shared.
function pageScripts(provider: WebAiProvider) {
  const muse = provider === "muse";
  const site = `
    if (location.origin !== ${JSON.stringify(new URL(WEB_AI_URLS[provider]).origin)}) return null;
    const visible = e => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
    const find = selector => [...document.querySelectorAll(selector)].find(visible);
    const editor = find('${muse ? 'textarea[aria-label="消息"],textarea[aria-label="Message"],textarea[aria-label="Message Muse"]' : 'form .ProseMirror[role="textbox"][contenteditable="true"],#prompt-textarea[contenteditable="true"],textarea#prompt-textarea'}');
    const box = editor?.closest('${muse ? '[role="button"]' : "form"}');
    const button = (test, label) => [...box?.querySelectorAll("button") ?? []].find(b =>
      visible(b) && (b.dataset.testid === test || label.test(b.getAttribute("aria-label") || "")));
    const stopLabel = /^(停止|停止生成|停止回复|停止流式传输|停止回答|Stop|Stop generating|Stop streaming|Stop response)$/i;
    const stop = button("stop-button", stopLabel) ?? find('button[data-testid="stop-button"]') ??
      [...document.querySelectorAll("button[aria-label]")].find(b => visible(b) && stopLabel.test(b.ariaLabel) && !/^(Stop|停止)$/i.test(b.ariaLabel));
    const busy = !!(stop || find('${muse ? '[data-hatch-markdown-streaming="true"]' : '[data-is-streaming="true"],.result-streaming'}'));
    const draft = () => (editor?.value ?? editor?.innerText ?? "").trim();
  `;
  const messages = muse ? `
    const nodes = [...document.querySelectorAll('[data-message-item][data-message-role]')].filter(visible);
    const messages = nodes.filter(n => ["user", "assistant"].includes(n.dataset.messageRole)).map(n => {
      const role = n.dataset.messageRole;
      const bubbles = [...n.querySelectorAll(".hatch-chat-groupable-bubble")].filter(visible);
      const content = bubbles.flatMap(b => {
        const body = [...b.querySelectorAll(role === "user" ? "p.whitespace-pre-wrap" : "[data-hatch-markdown-streaming]")].filter(visible);
        return body.length ? body : [b];
      });
      return { role, text: content.map(el => el.innerText.trim()).join("\\n") };
    });
    const user = nodes.findLast(n => n.dataset.messageRole === "user");
  ` : `
    const nodes = [...document.querySelectorAll('[data-message-author-role="user"],[data-message-author-role="assistant"]')].filter(visible);
    // Some versions of the web client only mark the turn container and its visible message body.
    const rows = nodes.length ? nodes.map(node => ({node, role: node.dataset.messageAuthorRole, body: node})) :
      [...document.querySelectorAll('main article, main section[data-turn], main [data-turn-id]')]
        .filter(visible).flatMap(node => {
          const question = node.querySelector(".user-message-bubble-color");
          const answer = node.querySelector(".markdown");
          const role = node.dataset.turn || (question ? "user" : answer ? "assistant" : "");
          const body = role === "user" ? question ?? node.querySelector(".whitespace-pre-wrap") : answer;
          if (!visible(body) || !["user", "assistant"].includes(role)) return [];
          return [{ node, role, body }];
        }).filter((row, index, list) => list.findIndex(item => item.body === row.body) === index);
    // The compact ChatGPT transcript groups both speakers under one turn. Its accessible
    // speaker headings precede the message bodies, with copy and rating controls outside.
    if (!nodes.length) {
      const compact = [];
      for (const heading of document.querySelectorAll(".thread-scroll-container .sr-only")) {
        const label = heading.textContent.trim().replace(/[：:]$/, "").trim();
        const role = /^(?:你说|您说|You said)$/i.test(label) ? "user" :
          /^(?:ChatGPT *说|ChatGPT said)$/i.test(label) ? "assistant" : null;
        if (!role || heading.closest("button,pre,code,.bg-user-message")) continue;
        // A zero-height anchor can separate the heading from the body. Stay inside
        // this speaker's range, stopping before the next heading or action toolbar.
        const thread = heading.closest(".thread-scroll-container");
        let cursor = heading;
        let body;
        while (cursor && cursor !== thread) {
          if (!cursor.nextElementSibling) { cursor = cursor.parentElement; continue; }
          cursor = cursor.nextElementSibling;
          if (cursor.matches("button,[role=button],[role=toolbar],.sr-only") || cursor.querySelector("h4.sr-only,h5.sr-only,h6.sr-only")) break;
          const candidate = cursor.querySelector(role === "user" ? ".whitespace-pre-wrap" : ".markdown") ?? cursor;
          if (!candidate.innerText?.trim() || !visible(candidate) && getComputedStyle(candidate).display !== "contents") continue;
          if (candidate.querySelector("button") && !candidate.querySelector("pre,code,p")) break;
          body = candidate;
          break;
        }
        if (!body) continue;
        compact.push({ node: heading, role, body });
      }
      if (compact.some(row => row.role === "user")) rows.splice(0, rows.length, ...compact);
    }
    const messages = rows.map(({role, body}) => ({role, text: body.innerText.trim()}));
    const user = rows.findLast(row => row.role === "user")?.node;
  `;
  const capture = `
    ${site}
    ${messages}
    const current = {
      url: location.href, messages, userId: user?.dataset.messageId ?? user?.dataset.turnId ?? "",
      ready: !!editor && !editor.disabled, busy,
      blocked: location.search.includes('__cf_chl_') || !!find('#challenge-running, #challenge-stage, [role="dialog"]') ||
        (!editor && (!!document.querySelector('iframe[src*="challenges.cloudflare.com"],#challenge-form,#cf-wrapper') || !!find('input[autocomplete="username"]') ||
          /just a moment|checking your browser|verify you are human|请稍候/i.test(document.title) ||
          [...document.querySelectorAll('button,a')].some(e=>visible(e)&&/^(登录|Log in|Sign in)$/i.test(e.innerText)))),
      failed: !!find('[data-testid="conversation-turn-error"],[data-testid="error-message"],#main-frame-error')
    };
  `;
  return { site, capture, snapshot: `(() => { ${capture} return current; })()` };
}

interface WebTask {
  id: string;
  previousUser: string;
  submittedUser?: string;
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
  private readonly provider: WebAiProvider;
  private readonly scripts: ReturnType<typeof pageScripts>;

  constructor(url: string) {
    const provider = webAiProvider(url);
    if (!provider) throw new WebAiFailure("Unsupported Web AI site.");
    this.provider = provider;
    this.scripts = pageScripts(provider);
  }

  private task: WebTask | null = null;

  private async read(page: ControlledPage, inspected?: Snapshot): Promise<Result> {
    const data = inspected ?? await page.evaluate(this.scripts.snapshot) as Snapshot | null;
    const task = this.task;
    const result = (status: Result["status"], detail = ""): Result =>
      ({ status, detail, url: data?.url ?? page.url(), messages: data?.messages ?? [], task_id: task?.id ?? null });
    if (!data || webAiProvider(data.url) !== this.provider) {
      return page.url().startsWith("chrome-error:") || page.url().startsWith("edge-error:")
        ? result("error", "Cannot connect to the site. Check the browser proxy and reload.")
        : result("blocked", "Complete sign-in or check the connection in Web view.");
    }
    if (data.blocked) return result("blocked", "Keep this tab open. Complete verification or dismiss the dialog in Web view.");
    if (data.failed) return result("error", "The site reported an error. Check Web view before retrying.");
    const last = data.messages.at(-1);
    if (task) {
      const current = conversation(data.url);
      if (task.conversation && current !== task.conversation) {
        this.task = null;
        return { ...result("error", "The conversation changed."), task_id: null };
      }
      task.conversation ??= current;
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
    const { site } = this.scripts;
    if (command.op === "send") {
      const state = await this.read(page);
      if (state.status !== "ready" && state.status !== "complete" && state.status !== "interrupted") {
        throw new WebAiFailure(state.detail || "The previous turn is still running.");
      }
      const before = await page.evaluate(this.scripts.snapshot) as Snapshot | null;
      if (!before?.ready || before.busy || before.blocked || before.failed || before.url !== state.url) throw new WebAiFailure("The site is not ready.");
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
          const submit = button("send-button", /^(发送|发送消息|发送提示|Send|Send message|Send prompt)$/i);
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
      const before = await page.evaluate(this.scripts.snapshot) as Snapshot | null;
      if (!before || before.blocked || before.failed || !before.busy || webAiProvider(before.url) !== this.provider) {
        throw new WebAiFailure("No active generation. Check Web view.");
      }
      const state = await this.read(page, before);
      const users = before.messages.filter(message => message.role === "user");
      // "generating" also covers a submission not yet confirmed and history loading above it.
      const task = this.task;
      const bound = task && state.status === "generating" && (before.userId
        ? task.submittedUser === before.userId
        : users.length === task.users + 1 && users.at(-1)?.text.trim().replace(/\s+/g, " ") === task.text);
      if (!person && !bound) throw new WebAiFailure("No matching Web AI task. Check Web view.");
      // The tab can change between two CDP calls. Compare the turn and click in one evaluation.
      guard();
      if (!await page.evaluate(`(() => {
        ${this.scripts.capture}
        if (!stop || stop.disabled || stop.getAttribute("aria-disabled") === "true" || current.blocked || current.failed ||
            current.url !== ${JSON.stringify(before.url)} || current.userId !== ${JSON.stringify(before.userId)}) return false;
        if (!current.userId) {
          const users = messages.filter(message => message.role === "user");
          if (users.length !== ${users.length} || users.at(-1)?.text !== ${JSON.stringify(users.at(-1)?.text)}) return false;
        }
        stop.click();
        return true;
      })()`)) {
        throw new WebAiFailure("The turn changed or the stop button is unavailable. Check Web view.");
      }
      if (bound) task.interrupted = true;
      else this.task = null;
    }
    if (command.op === "reload") {
      const state = await this.read(page);
      if (state.status === "blocked") throw new WebAiFailure(state.detail);
      if (state.status === "generating") throw new WebAiFailure("Interrupt the turn before reloading.");
      guard();
      await page.navigate(webAiProvider(state.url) === this.provider ? webAiAddress(state.url) : WEB_AI_URLS[this.provider]);
      this.task = null;
    }
    return this.read(page);
  }
}
