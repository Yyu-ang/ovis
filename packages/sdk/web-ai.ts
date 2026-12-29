import { BROWSER_REFUSALS } from "../protocol/browser-panel.ts";
import { MAX_TYPED_TEXT } from "../protocol/browser-control.ts";
import { WEB_AI_URLS, WEB_AI_VIEWS, webAiProvider, type WebAiProvider, type WebAiState } from "../protocol/web-ai.ts";
import { browserRequests } from "./browser-requests.ts";
import type { BrowserApi, BrowserPanelOptions } from "./browser.ts";
import { OvisError } from "./errors.ts";
import { requestJson, type OvisTransport } from "./transport.ts";

export type WebAiApi = ReturnType<typeof createWebAiApi>;
export type WebAiDriver = ReturnType<WebAiApi["driver"]>;

function requireValue(value: string, field: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new OvisError({ kind: "usage", code: "invalid_arguments", message: `webAi requires a non-empty ${field}.` });
  }
}

/** One driver addresses one real panel. Keep its controlKey in memory only. */
export function createWebAiApi(transport: OvisTransport, browser: BrowserApi, machineId: string) {
  const requests = browserRequests((url, init) => requestJson(transport, url, init));
  function localOnly(): void {
    if (machineId !== "local") {
      throw new OvisError({ kind: "usage", code: "browser_wrong_pc", message: "Web AI runs on the local host." });
    }
  }
  type TargetOptions = BrowserPanelOptions & { conversationId?: string | undefined };
  function driver(panelId: string, controlKey: string) {
    localOnly();
    requireValue(panelId, "panelId");
    requireValue(controlKey, "controlKey");
    let visit: string | undefined;
    let latest = 0;
    function target(options?: TargetOptions) {
      const expected = options?.conversationId ?? visit;
      if (expected === undefined) return {};
      requireValue(expected, "conversationId");
      return { conversation_id: expected };
    }
    async function observe(request: Promise<WebAiState>) {
      const seq = ++latest;
      const state = await request;
      if (seq === latest && state.conversation) visit = state.conversation.id;
      return state;
    }
    return {
      panelId, controlKey,
      async send(text: string, options?: TargetOptions) {
        requireValue(text, "text");
        if (text.length > MAX_TYPED_TEXT) {
          throw new OvisError({ kind: "usage", code: "invalid_arguments", message: `Web AI accepts up to ${MAX_TYPED_TEXT} characters.` });
        }
        return observe(requests.webAi(panelId, { op: "send", text, ...target(options) }, controlKey, options?.signal));
      },
      state: (options?: BrowserPanelOptions) => observe(requests.webAi(panelId, { op: "state" }, controlKey, options?.signal)),
      read: (options?: BrowserPanelOptions) => observe(requests.webAi(panelId, { op: "read" }, controlKey, options?.signal)),
      interrupt: (options?: TargetOptions) => observe(requests.webAi(panelId, { op: "interrupt", ...target(options) }, controlKey, options?.signal)),
      takeOver: (options?: BrowserPanelOptions) => observe(requests.webAi(panelId, { op: "takeOver" }, controlKey, options?.signal)),
      reload: (options?: TargetOptions) => observe(requests.webAi(panelId, { op: "reload", ...target(options) }, controlKey, options?.signal)),
      async wait(taskId: string, options?: BrowserPanelOptions & { timeoutMs?: number | undefined }): Promise<WebAiState> {
        requireValue(taskId, "taskId");
        const timeout = options?.timeoutMs ?? 120_000;
        if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 3_600_000) {
          throw new OvisError({ kind: "usage", code: "invalid_arguments", message: "timeoutMs must be 1 to 3600000." });
        }
        // The host bounds one wait at 30 seconds. Only renew a timed-out wait, never repeat a send.
        // Bound transport time too: a stalled connection may never return the host's timeout.
        const deadline = Date.now() + timeout;
        const timer = AbortSignal.timeout(timeout);
        const signal = options?.signal ? AbortSignal.any([options.signal, timer]) : timer;
        const check = (): void => {
          if (options?.signal?.aborted) throw new OvisError({ kind: "timeout", code: "aborted", message: "The request was aborted." });
          if (timer.aborted || Date.now() >= deadline) {
            throw new OvisError({ kind: "timeout", code: "web_ai_timeout", message: BROWSER_REFUSALS.web_ai_timeout.message });
          }
        };
        for (;;) {
          check();
          const remaining = Math.max(1, deadline - Date.now());
          try {
            const result = await requests.webAi(panelId, { op: "wait", task_id: taskId, timeout_ms: Math.min(30_000, remaining) }, controlKey, signal);
            check();
            if (result.task_id !== taskId) {
              throw new OvisError({ kind: "conflict", code: "web_ai_task_changed", message: "This is a different Web AI task." });
            }
            return result;
          } catch (error) {
            check();
            if (!(error instanceof OvisError) || error.code !== "web_ai_timeout" || remaining <= 30_000) throw error;
          }
        }
      },
    };
  }
  async function select(panelId: string, paneId: string, options?: BrowserPanelOptions) {
    localOnly();
    requireValue(panelId, "panelId");
    requireValue(paneId, "paneId");
    const { key } = await requests.webAiSelect(panelId, paneId, options?.signal);
    if (!key) throw new OvisError({ kind: "forbidden", code: "browser_control_person_only", message: "No agent key was issued." });
    return driver(panelId, key);
  }
  return {
    async list(options?: BrowserPanelOptions) {
      localOnly();
      // Discovery conveys no grant, tab handle, transcript or dynamic (possibly private) address.
      return (await browser.list(options)).flatMap(panel => {
        const provider = webAiProvider(panel.url);
        return provider ? [{
          id: panel.id, provider, url: WEB_AI_URLS[provider], views: WEB_AI_VIEWS,
          label: panel.label || (provider === "muse" ? "Muse" : "ChatGPT"),
          source: panel.connection ? "attached" as const : "managed" as const,
          ...(panel.connection && { connection: panel.connection.state }),
        }] : [];
      });
    },
    async open(paneId: string, options?: BrowserPanelOptions & { provider?: WebAiProvider | undefined }) {
      localOnly();
      const provider = options?.provider === undefined ? "muse" : options.provider;
      if (typeof provider !== "string" || !Object.hasOwn(WEB_AI_URLS, provider)) {
        throw new OvisError({ kind: "usage", code: "invalid_arguments", message: "Web AI provider must be chatgpt or muse." });
      }
      const { panel } = await browser.open(paneId, WEB_AI_URLS[provider], { profile: "agent", signal: options?.signal });
      return select(panel.id, paneId, options);
    },
    select,
    driver,
  };
}
