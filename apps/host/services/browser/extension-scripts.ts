import { WEB_AI_URLS, type WebAiProvider, type WebAiState } from "../../../../packages/protocol/web-ai.ts";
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
      const content = (bubbles.length ? bubbles : [n]).flatMap(b => {
        const body = [...b.querySelectorAll(role === "user" ? "p.whitespace-pre-wrap" : "[data-hatch-markdown-streaming]")].filter(visible);
        if (body.length) return body;
        if (b === n) return [...b.querySelectorAll("[data-hatch-assistant-message-body]")].filter(visible);
        return [b];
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
      // Never transport query strings, fragments, browser storage or credentials. The Navigation
      // API distinguishes entries even when a SPA keeps its address; a refresh replaces timeOrigin.
      url: location.origin + location.pathname, title: document.title.trim().slice(0, 240),
      key: JSON.stringify([location.pathname, globalThis.navigation?.currentEntry?.key ?? "", globalThis.performance?.timeOrigin ?? 0]),
      documentId: String(globalThis.performance?.timeOrigin ?? 0),
      partial: messages.some(m => !m.text && !busy) ||
        nodes.some(n => n.querySelector("video,audio,canvas,img:not([aria-hidden=true])")) ||
        ${muse ? 'nodes.some(n => !["user", "assistant"].includes(n.dataset.messageRole))' : 'false'},
      messages, userId: user?.dataset.messageId ?? user?.dataset.turnId ?? "",
      userIds: ${muse ? 'nodes.filter(n => n.dataset.messageRole === "user")' : 'rows.filter(row => row.role === "user").map(row => row.node)'}.map(n => n.dataset.messageId ?? n.dataset.turnId ?? ""),
      ready: !!editor && !editor.disabled, busy,
      blocked: location.search.includes('__cf_chl_') || !!find('#challenge-running, #challenge-stage, [role="dialog"]') ||
        (!editor && (!!document.querySelector('iframe[src*="challenges.cloudflare.com"],#challenge-form,#cf-wrapper') || !!find('input[autocomplete="username"]') ||
          /just a moment|checking your browser|verify you are human|请稍候/i.test(document.title) ||
          [...document.querySelectorAll('button,a')].some(e=>visible(e)&&/^(登录|Log in|Sign in)$/i.test(e.innerText)))),
      failed: !!find('[data-testid="conversation-turn-error"],[data-testid="error-message"],#main-frame-error')
    };
  `;
  return capture;
}


/** Both transports execute only these operations. Never interpolate a selector or expression supplied by the caller. */
export function operationScript(provider: WebAiProvider, op: WebAiOperation): string {
  const capture = pageScripts(provider);
  if (op.op === "snapshot") return `(() => { ${capture} return current; })()`;
  const target = JSON.stringify(op.target);
  const check = `
    ${capture}
    const expected = ${target};
    const users = messages.filter(m => m.role === "user");
    if (current.blocked || current.failed || current.url !== expected.url || current.key !== expected.key ||
        current.userId !== expected.userId || (!current.userId && (users.length !== expected.users ||
        (users.at(-1)?.text ?? "") !== expected.lastUser))) return null;
  `;
  if (op.op === "stop") return `(() => {
    ${check}
    if (!stop || stop.disabled || stop.getAttribute("aria-disabled") === "true") return false;
    stop.click();
    return true;
  })()`;
  const text = JSON.stringify(op.text);
  if (op.op === "type") return `(() => {
    ${check}
    if (!editor || !current.ready || busy || draft()) return false;
    editor.focus();
    return document.activeElement === editor && document.execCommand("insertText", false, ${text});
  })()`;
  if (op.op !== "submit") throw new Error("Unsupported Web AI operation");
  return `(() => {
    ${check}
    if (!editor || !current.ready || busy || draft() !== ${text}.trim()) return null;
    const submit = button("send-button", /^(发送|发送消息|发送提示|Send|Send message|Send prompt)$/i);
    if (!submit || submit.disabled || submit.getAttribute("aria-disabled") === "true") return false;
    submit.click();
    return true;
  })()`;
}

export function evaluateOperation(page: ControlledPage, provider: WebAiProvider, op: WebAiOperation): Promise<unknown> {
  const attached = page as ControlledPage & { webAiOperation?: (provider: WebAiProvider, operation: WebAiOperation) => Promise<unknown> };
  return attached.webAiOperation ? attached.webAiOperation(provider, op) : page.evaluate(operationScript(provider, op));
}
