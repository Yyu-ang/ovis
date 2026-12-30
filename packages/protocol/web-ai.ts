/**
 * A Web AI session: an official ChatGPT or Muse page opened as a browser panel
 * (packages/protocol/browser-panel.ts), so the original page, its own sign-in and its own UI are kept
 * intact instead of being re-implemented through a model API.
 *
 * What a Web AI session is, stated on every record:
 * - `id`: the panel id that holds the page (packages/protocol/browser-panel.ts `BrowserPanel.id`). The session and
 *   the panel are one thing, so the session's lifetime, its owners and its agent control are the panel's.
 * - `url`: the page address the panel holds; it belongs to one of the supported sites.
 * - `views`: the views the session can be shown in. `web` is the original page the panel frames; `chat` is an
 *   Ovis-native concise rendering of the same real session (same panel, same cookies, same generation). Switching
 *   between them changes only which view is drawn; it never opens, sends or closes anything, so a task sent in one
 *   view is not sent again in the other and a generation in progress is not interrupted.
 *
 * Terminal agents reach the session through the browser control already defined for a panel
 * (packages/protocol/browser-control.ts): start a control on the panel, then navigate, type, press, read and click
 * (`AgentAction`) to send a task, query its status, read its result and interrupt its generation (click the page's
 * own stop control). The programmatic interface is therefore the panel's, keyed by `id` here.
 *
 * See issue #38 for the full requirement and the P0 acceptance criteria.
 */

import type { BrowserControl } from "./browser-control.ts";
import type { BrowserPanel } from "./browser-panel.ts";

export const WEB_AI_URLS = { chatgpt: "https://chatgpt.com/", muse: "https://muse.ai/" } as const;
export type WebAiProvider = keyof typeof WEB_AI_URLS;
export const WEB_AI_URL = WEB_AI_URLS.chatgpt;
export const WEB_AI_ORIGIN = "https://chatgpt.com";
export const WEB_AI_VIEWS = ["web", "chat"] as const;
export type WebAiView = (typeof WEB_AI_VIEWS)[number];

export interface WebAiSession {
  /** the panel id that holds the page; the session's identity */
  readonly id: string;
  /** the page address the panel holds; on the Web AI site */
  readonly url: string;
  /** both views are always available: the original page and the concise chat */
  readonly views: readonly WebAiView[];
}

/** Whether `value` is a Web AI view. */
export const isWebAiView = (value: unknown): value is WebAiView => typeof value === "string" && (WEB_AI_VIEWS as readonly string[]).includes(value);

/** An exact HTTPS origin, excluding credentials and schemes such as blob: that inherit an origin. */
export function webAiProvider(value: unknown): WebAiProvider | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (url.origin === WEB_AI_ORIGIN) return "chatgpt";
    if (url.origin + "/" === WEB_AI_URLS.muse) return "muse";
  } catch { return null; }
  return null;
}

export const isWebAiUrl = (value: unknown): value is string => webAiProvider(value) !== null;

/** The Web AI session held by `panel`, or null when the panel is not one. */
export function webAiSessionOfPanel(panel: BrowserPanel): WebAiSession | null {
  if (!isWebAiUrl(panel.url)) return null;
  return { id: panel.id, url: panel.url, views: WEB_AI_VIEWS };
}

/** Whether two values name one real Web AI session: the same panel. */
export function sameWebAiSession(a: WebAiSession, b: WebAiSession): boolean {
  return a.id === b.id;
}

/** The views `session` can be shown in. */
export function webAiSessionViews(session: WebAiSession): readonly WebAiView[] {
  return session.views.length > 0 ? session.views : WEB_AI_VIEWS;
}

/**
 * The Web AI sessions of `panels`: each panel whose url is the Web AI address, in the order given.
 * A session is its panel and nothing else, so the same session is one across the views.
 */
export function webAiSessions(panels: readonly BrowserPanel[]): WebAiSession[] {
  const sessions: WebAiSession[] = [];
  for (const panel of panels) {
    const session = webAiSessionOfPanel(panel);
    if (session !== null) sessions.push(session);
  }
  return sessions;
}

/** The wire form of a Web AI session, or null for anything else. */
export function parseWebAiSession(value: unknown): WebAiSession | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = record["id"];
  if (typeof id !== "string" || id === "") return null;
  const url = record["url"];
  if (!isWebAiUrl(url)) return null;
  const viewsRaw = record["views"];
  const views: WebAiView[] = [];
  if (viewsRaw === undefined) {
    views.push(...WEB_AI_VIEWS);
  } else if (Array.isArray(viewsRaw)) {
    for (const entry of viewsRaw) {
      if (!isWebAiView(entry)) return null;
      if (!views.includes(entry)) views.push(entry);
    }
    if (views.length === 0) return null;
  } else {
    return null;
  }
  return { id, url, views };
}

export type WebAiCommand =
  | { op: "select"; pane_id: string }
  | { op: "state" | "read" | "takeOver" | "diagnostics" }
  | { op: "interrupt" | "reload"; conversation_id?: string }
  | { op: "send"; text: string; conversation_id?: string }
  /** Open one of the site's own conversations (its conversation rail), or a new one when `site_id` is null. Person only. */
  | { op: "open"; site_id: string | null }
  | { op: "wait"; task_id: string; timeout_ms?: number };

export interface WebAiSelected {
  control: BrowserControl;
  /** Only a local SDK caller receives a key. A window operates as the person. */
  key?: string;
}

export interface WebAiConversation {
  /** Host-issued guard for this visit. Changes on navigation or reload even if a page address is reused. */
  id: string;
  /** The site's public identifier when the page actually exposes one. */
  site_id?: string;
  title: string;
  url: string;
}

/** One entry of the site's own conversation list, as its sidebar shows it. */
export interface WebAiConversationRef {
  /** The site's public identifier (the `/c/<id>` path segment). */
  site_id: string;
  title: string;
  /** The conversation the page is showing now. */
  current?: boolean;
}

export interface WebAiState {
  /** Per-page metadata, never a workspace label or a substitute for the panel ID. */
  conversation?: WebAiConversation;
  /** The website shows content that is absent from the text transcript. */
  partial?: boolean;
  /** The site's conversation list (its own sidebar), when the page exposes one. */
  conversations?: WebAiConversationRef[];
  messages: { role: "user" | "assistant"; text: string }[];
  status: "loading" | "ready" | "generating" | "complete" | "blocked" | "interrupted" | "error";
  url: string;
  task_id: string | null;
  detail: string;
  diagnostics: { host: string; browser: string | null; proxy: string };
  control: BrowserControl | null;
}
