import type { WebAiProvider, WebAiState } from "../../../../packages/protocol/web-ai.ts";
import type { ControlledPage } from "./headless-page.ts";

export interface WebAiTarget {
  url: string;
  key: string;
  userId: string;
  users: number;
  lastUser: string;
}

export type WebAiOperation =
  | { op: "snapshot" }
  | { op: "type" | "submit"; text: string; target: WebAiTarget }
  | { op: "open"; site_id: string | null }
  | { op: "stop"; target: WebAiTarget };

export interface Snapshot {
  key: string;
  title: string;
  partial?: boolean;
  documentId: string;
  userIds: string[];
  url: string;
  messages: WebAiState["messages"];
  userId: string;
  busy: boolean;
  ready: boolean;
  blocked: boolean;
  failed: boolean;
  conversations?: { site_id: string; title: string; current?: boolean }[];
}

// Site differences stay in the DOM adapter. The task lifecycle and control holder are shared.
//
// One self-contained function, no references outside its arguments and page globals: the Ovis-owned
// browser runs it by source (`operationScript`), the extension's content script imports and calls
// it directly, because extension CSP forbids evaluating a string. Never interpolate a selector or
// expression supplied by the caller; both transports execute only these fixed operations.
/* eslint-disable @typescript-eslint/no-explicit-any */
// Page globals, declared for the host project (which has no DOM lib); erased at runtime.
declare const document: any;
declare const location: any;
declare const getComputedStyle: any;
export function runWebAiOperation(provider: WebAiProvider, op: WebAiOperation): unknown {
  const muse = provider === "muse";
  if (location.origin !== (muse ? "https://muse.ai" : "https://chatgpt.com")) return null;
  const visible = (e: any): boolean => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
  const find = (selector: string): any => [...document.querySelectorAll(selector)].find(visible);
  const editor: any = find(muse
    ? 'textarea[aria-label="消息"],textarea[aria-label="Message"],textarea[aria-label="Message Muse"]'
    : 'form .ProseMirror[role="textbox"][contenteditable="true"],#prompt-textarea[contenteditable="true"],textarea#prompt-textarea');
  const box = editor?.closest(muse ? '[role="button"]' : "form");
  const button = (test: string, label: RegExp): any => [...box?.querySelectorAll("button") ?? []].find((b: any) =>
    visible(b) && (b.dataset.testid === test || label.test(b.getAttribute("aria-label") || "")));
  const stopLabel = /^(停止|停止生成|停止回复|停止流式传输|停止回答|Stop|Stop generating|Stop streaming|Stop response)$/i;
  const stop: any = button("stop-button", stopLabel) ?? find('button[data-testid="stop-button"]') ??
    [...document.querySelectorAll("button[aria-label]")].find((b: any) => visible(b) && stopLabel.test(b.ariaLabel) && !/^(Stop|停止)$/i.test(b.ariaLabel));
  const busy = !!(stop || find(muse ? '[data-hatch-markdown-streaming="true"]' : '[data-is-streaming="true"],.result-streaming'));
  const draft = (): string => (editor?.value ?? editor?.innerText ?? "").trim();

  let nodes: any[] = [];
  let rows: any[] = [];
  let messages: { role: string; text: string }[] = [];
  let user: any;
  if (muse) {
    nodes = [...document.querySelectorAll("[data-message-item][data-message-role]")].filter(visible);
    messages = nodes.filter((n: any) => ["user", "assistant"].includes(n.dataset.messageRole)).map((n: any) => {
      const role = n.dataset.messageRole;
      const bubbles = [...n.querySelectorAll(".hatch-chat-groupable-bubble")].filter(visible);
      const content = (bubbles.length ? bubbles : [n]).flatMap((b: any) => {
        const body = [...b.querySelectorAll(role === "user" ? "p.whitespace-pre-wrap" : "[data-hatch-markdown-streaming]")].filter(visible);
        if (body.length) return body;
        if (b === n) return [...b.querySelectorAll("[data-hatch-assistant-message-body]")].filter(visible);
        return [b];
      });
      return { role, text: content.map((el: any) => el.innerText.trim()).join("\n") };
    });
    user = (nodes as any).findLast((n: any) => n.dataset.messageRole === "user");
  } else {
    nodes = [...document.querySelectorAll('[data-message-author-role="user"],[data-message-author-role="assistant"]')].filter(visible);
    // Some versions of the web client only mark the turn container and its visible message body.
    rows = nodes.length ? nodes.map((node: any) => ({ node, role: node.dataset.messageAuthorRole, body: node })) :
      [...document.querySelectorAll("main article, main section[data-turn], main [data-turn-id]")]
        .filter(visible).flatMap((node: any) => {
          const question = node.querySelector(".user-message-bubble-color");
          const answer = node.querySelector(".markdown");
          const role = node.dataset.turn || (question ? "user" : answer ? "assistant" : "");
          const body = role === "user" ? question ?? node.querySelector(".whitespace-pre-wrap") : answer;
          if (!visible(body) || !["user", "assistant"].includes(role)) return [];
          return [{ node, role, body }];
        }).filter((row: any, index: number, list: any[]) => list.findIndex((item: any) => item.body === row.body) === index);
    // The compact ChatGPT transcript groups both speakers under one turn. Its accessible
    // speaker headings precede the message bodies, with copy and rating controls outside.
    if (!nodes.length) {
      const compact: any[] = [];
      for (const heading of document.querySelectorAll(".thread-scroll-container .sr-only")) {
        const label = (heading as any).textContent.trim().replace(/[：:]$/, "").trim();
        const role = /^(?:你说|您说|You said)$/i.test(label) ? "user" :
          /^(?:ChatGPT *说|ChatGPT said)$/i.test(label) ? "assistant" : null;
        if (!role || (heading as any).closest("button,pre,code,.bg-user-message")) continue;
        // A zero-height anchor can separate the heading from the body. Stay inside
        // this speaker's range, stopping before the next heading or action toolbar.
        const thread = (heading as any).closest(".thread-scroll-container");
        let cursor: any = heading;
        let body: any;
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
      if (compact.some((row: any) => row.role === "user")) rows.splice(0, rows.length, ...compact);
    }
    messages = rows.map(({ role, body }: any) => ({ role, text: body.innerText.trim() }));
    user = (rows as any).findLast((row: any) => row.role === "user")?.node;
  }

  // The site's own conversation list, from its sidebar links: both sites address a
  // conversation as /c/<id>. Titles are the link's visible words; nothing else is read.
  const conversations: { site_id: string; title: string; current?: boolean }[] = [];
  for (const link of document.querySelectorAll('a[href]')) {
    if (conversations.length >= 60) break;
    let path = "";
    try { const url = new URL(link.href); if (url.origin !== location.origin) continue; path = url.pathname; } catch { continue; }
    const siteId = path.match(/^\/c\/([a-zA-Z0-9_-]+)$/)?.[1];
    if (!siteId) continue;
    // A collapsed sidebar hides its links: innerText is empty there, so fall back to the
    // link's text, and let a later visible duplicate fill in a title the first one lacked.
    const title = (link.innerText || link.textContent || link.getAttribute("aria-label") || "").trim().split("\n")[0]?.trim().slice(0, 160) ?? "";
    const existing = conversations.find(entry => entry.site_id === siteId);
    if (existing) { if (!existing.title && title) existing.title = title; continue; }
    conversations.push({ site_id: siteId, title, ...(path === location.pathname && { current: true }) });
  }
  const nav = (globalThis as any).navigation;
  const current = {
    // Never transport query strings, fragments, browser storage or credentials. The Navigation
    // API distinguishes entries even when a SPA keeps its address; a refresh replaces timeOrigin.
    url: location.origin + location.pathname, title: document.title.trim().slice(0, 240),
    key: JSON.stringify([location.pathname, nav?.currentEntry?.key ?? "", (globalThis as any).performance?.timeOrigin ?? 0]),
    documentId: String((globalThis as any).performance?.timeOrigin ?? 0),
    partial: messages.some(m => !m.text && !busy) ||
      nodes.some((n: any) => n.querySelector("video,audio,canvas,img:not([aria-hidden=true])")) ||
      (muse && nodes.some((n: any) => !["user", "assistant"].includes(n.dataset.messageRole))),
    messages, userId: user?.dataset.messageId ?? user?.dataset.turnId ?? "",
    userIds: (muse ? nodes.filter((n: any) => n.dataset.messageRole === "user")
      : rows.filter((row: any) => row.role === "user").map((row: any) => row.node))
      .map((n: any) => n.dataset.messageId ?? n.dataset.turnId ?? ""),
    ready: !!editor && !editor.disabled, busy,
    blocked: location.search.includes("__cf_chl_") || !!find('#challenge-running, #challenge-stage, [role="dialog"]') ||
      (!editor && (!!document.querySelector('iframe[src*="challenges.cloudflare.com"],#challenge-form,#cf-wrapper') || !!find('input[autocomplete="username"]') ||
        /just a moment|checking your browser|verify you are human|请稍候/i.test(document.title) ||
        [...document.querySelectorAll("button,a")].some((e: any) => visible(e) && /^(登录|Log in|Sign in)$/i.test(e.innerText)))),
    failed: !!find('[data-testid="conversation-turn-error"],[data-testid="error-message"],#main-frame-error'),
    conversations,
  };
  if (op.op === "snapshot") return current;
  if (op.op === "open") {
    if (current.blocked) return false;
    if (op.site_id === null) {
      if (location.pathname === "/") return true;
      location.assign(location.origin + "/");
      return true;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(op.site_id)) return false;
    if (location.pathname === "/c/" + op.site_id) return true;
    const link = [...document.querySelectorAll('a[href]')].find((a: any) => {
      try { const url = new URL(a.href); return url.origin === location.origin && url.pathname === "/c/" + op.site_id; }
      catch { return false; }
    });
    if (link) link.click(); else location.assign(location.origin + "/c/" + op.site_id);
    return true;
  }
  const expected = op.target;
  const users = messages.filter(m => m.role === "user");
  if (current.blocked || current.failed || current.url !== expected.url || current.key !== expected.key ||
      current.userId !== expected.userId || (!current.userId && (users.length !== expected.users ||
      (users.at(-1)?.text ?? "") !== expected.lastUser))) return null;
  if (op.op === "stop") {
    if (!stop || stop.disabled || stop.getAttribute("aria-disabled") === "true") return false;
    stop.click();
    return true;
  }
  if (op.op === "type") {
    if (!editor || !current.ready || busy || draft()) return false;
    editor.focus();
    return document.activeElement === editor && document.execCommand("insertText", false, op.text);
  }
  if (op.op !== "submit") throw new Error("Unsupported Web AI operation");
  if (!editor || !current.ready || busy || draft() !== op.text.trim()) return null;
  const submit = button("send-button", /^(发送|发送消息|发送提示|Send|Send message|Send prompt)$/i);
  if (!submit || submit.disabled || submit.getAttribute("aria-disabled") === "true") return false;
  submit.click();
  return true;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** The operation as a script for the Ovis-owned browser, which evaluates it in the page. */
export function operationScript(provider: WebAiProvider, op: WebAiOperation): string {
  return `(${runWebAiOperation.toString()})(${JSON.stringify(provider)}, ${JSON.stringify(op)})`;
}

export function evaluateOperation(page: ControlledPage, provider: WebAiProvider, op: WebAiOperation): Promise<unknown> {
  const attached = page as ControlledPage & { webAiOperation?: (provider: WebAiProvider, operation: WebAiOperation) => Promise<unknown> };
  return attached.webAiOperation ? attached.webAiOperation(provider, op) : page.evaluate(operationScript(provider, op));
}
