import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ExternalLink, Pin, RefreshCw, X } from "lucide-react";
import { pcServerId, type Machine } from "../../../../packages/protocol/machines.ts";
import {
  REPORT_NEEDS_ACTION_TYPES,
  REPORT_TYPES,
  type InboxNotifyPrefs,
  type InboxReport,
  type InboxReportState,
  type ReportType,
} from "../../../../packages/protocol/inbox.ts";
import { linkSearch, slugOf } from "../lib/deepLink.ts";
import { getJson, postJson } from "../lib/api.ts";
import { useT } from "../lib/i18n.ts";
import { usePhoneSheetBack } from "../lib/sheetHistory.ts";
import { cn } from "./ui/cn.ts";
import { AgentMark } from "./AgentMark.tsx";

export interface InboxReportView extends InboxReport {
  readonly state: InboxReportState;
}

export interface InboxSummary {
  readonly unread: number;
  readonly pending: number;
  readonly needs_action: number;
  readonly last_seq: number;
}

export interface OvisInboxBridge {
  readonly inboxWindow?: boolean;
  openInbox?: () => void;
  openMain?: (search: string) => void;
  notify?: (title: string, body: string, search?: string) => void;
  setUnread?: (count: number) => void;
  setPinned?: (pinned: boolean) => void;
  pinned?: () => boolean | Promise<boolean>;
  closeWindow?: () => void;
}

export function inboxBridge(): OvisInboxBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { ovisInbox?: OvisInboxBridge }).ovisInbox;
  return bridge !== undefined && bridge !== null && typeof bridge === "object" ? bridge : null;
}

const POLL_MS = 6_000;
const NOTIFY_CURSOR_KEY = "ovis:inbox:notify-after";

const TYPE_STYLE: Readonly<Record<ReportType, string>> = {
  delivery: "border-border text-text-dim",
  progress: "border-border text-text-dim",
  finding: "border-border text-text-dim",
  decision: "border-status-blocked text-status-blocked bg-danger-tint",
  blocked: "border-status-blocked text-status-blocked bg-danger-tint",
  error: "border-status-blocked text-status-blocked bg-danger-tint",
};

const BTN_CLS =
  "inline-flex items-center justify-center gap-[var(--space-1)] h-[var(--chip-h)] px-[var(--space-2)] rounded-pill border [border-width:var(--hairline)] border-border bg-transparent text-xs text-text-dim hover-fine:hover:bg-hover hover-fine:hover:text-text cursor-pointer [&_svg]:w-[var(--icon-size-sm)] [&_svg]:h-[var(--icon-size-sm)] disabled:opacity-50";

const SELECT_CLS =
  "w-full h-[var(--control-h)] rounded-sm border [border-width:var(--hairline)] border-border bg-panel px-[var(--space-2)] text-xs text-text";

interface InboxKnown {
  readonly machines: readonly string[];
  readonly workspaces: readonly string[];
  readonly ais: readonly string[];
}

function mergeKnown(prev: InboxKnown, reports: readonly InboxReportView[]): InboxKnown {
  const add = (base: readonly string[], values: readonly (string | undefined)[]): string[] => {
    const merged = new Set(base);
    for (const value of values) if (value !== undefined && value.length > 0) merged.add(value);
    return [...merged].sort((a, b) => a.localeCompare(b));
  };
  return {
    machines: add(prev.machines, reports.map((report) => report.machine)),
    workspaces: add(prev.workspaces, reports.map((report) => report.workspace)),
    ais: add(prev.ais, reports.map((report) => report.ai)),
  };
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = new Date().toDateString() === date.toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** The deep link search for a report, resolved against this PC's roster: machine id, workspace id + slug, pane id. */
export function inboxJumpSearch(
  machines: readonly Machine[],
  report: Pick<InboxReport, "machine" | "machine_id" | "workspace" | "workspace_id" | "pane_id">,
): string | null {
  const target = machines.find((machine) =>
    (report.machine_id !== undefined && (machine.id === report.machine_id || pcServerId(machine) === report.machine_id))
    || machine.name === report.machine);
  if (target === undefined) return null;
  const snapshot = target.snapshot;
  let workspaceId = report.workspace_id ?? null;
  if (workspaceId === null && snapshot !== null) {
    const byLabel = snapshot.workspaces.find((workspace) => workspace.label.trim() === report.workspace);
    if (byLabel !== undefined) workspaceId = byLabel.workspace_id;
  }
  const workspaceLabel = workspaceId === null || snapshot === null
    ? undefined
    : snapshot.workspaces.find((workspace) => workspace.workspace_id === workspaceId)?.label;
  const slug = workspaceLabel === undefined ? "" : slugOf(workspaceLabel);
  if (workspaceId === null && (report.pane_id === undefined || report.pane_id === null)) return null;
  return linkSearch({
    machine: target.id,
    workspace: workspaceId,
    workspaceSlug: slug.length > 0 ? slug : null,
    pane: report.pane_id ?? null,
    view: null,
    settings: null,
  });
}

export type InboxJumpResult = "opened" | "workspace" | "missing" | "failed";

export interface InboxJumpTarget {
  readonly kind: "pane" | "workspace" | "missing";
  readonly machineId: string | null;
  readonly paneId: string | null;
  readonly workspaceId: string | null;
}

/**
 * Three-tier jump resolution against the live roster: the exact pane when its session
 * still exists; its workspace when the AI session has closed; missing when the
 * workspace is gone too (the panel then stays put and says so — never a wrong session).
 */
export function resolveInboxJumpTarget(
  machines: readonly Machine[],
  report: Pick<InboxReport, "machine" | "machine_id" | "workspace" | "workspace_id" | "pane_id">,
): InboxJumpTarget {
  const target = machines.find((machine) =>
    (report.machine_id !== undefined && (machine.id === report.machine_id || pcServerId(machine) === report.machine_id))
    || machine.name === report.machine);
  if (target === undefined) return { kind: "missing", machineId: null, paneId: null, workspaceId: null };
  const snapshot = target.snapshot;
  if (snapshot === null || snapshot === undefined) {
    return { kind: "workspace", machineId: target.id, paneId: null, workspaceId: report.workspace_id ?? null };
  }
  const workspace = snapshot.workspaces.find((item) =>
    (report.workspace_id !== undefined && item.workspace_id === report.workspace_id)
    || item.label.trim() === report.workspace);
  const pane = report.pane_id === undefined ? undefined
    : snapshot.panes.find((item) => item.pane_id === report.pane_id);
  if (pane !== undefined && (workspace === undefined || pane.workspace_id === workspace.workspace_id)) {
    return { kind: "pane", machineId: target.id, paneId: pane.pane_id, workspaceId: pane.workspace_id };
  }
  if (workspace !== undefined) {
    return { kind: "workspace", machineId: target.id, paneId: null, workspaceId: workspace.workspace_id };
  }
  return { kind: "missing", machineId: target.id, paneId: null, workspaceId: null };
}

/**
 * Marks the report read, then switches inside the SPA (machine/workspace/pane state) —
 * never a page reload. From the standalone ?inbox=1 page the main app is swapped in
 * without reloading (main.tsx listens for ovis:open-main); the desktop inbox window
 * asks its bridge to focus the main window at the deep link.
 */
export async function navigateToInboxReport(
  machines: readonly Machine[] | undefined,
  report: InboxReportView,
  hooks: {
    readonly onBeforeNavigate?: () => void;
    readonly onJump?: (target: InboxJumpTarget) => void;
  } = {},
): Promise<InboxJumpResult> {
  let roster = machines;
  if (roster === undefined) {
    try {
      roster = (await getJson<{ machines: Machine[] }>("/api/machines")).machines;
    } catch {
      return "failed";
    }
  }
  const target = resolveInboxJumpTarget(roster, report);
  if (target.kind === "missing") return "missing";
  try {
    await postJson("/api/inbox/mark", { id: report.id, read: true });
  } catch { /* the jump still goes ahead: the report stays unread */ }
  hooks.onBeforeNavigate?.();
  if (hooks.onJump !== undefined) {
    hooks.onJump(target);
    return target.kind === "workspace" ? "workspace" : "opened";
  }
  const bridge = inboxBridge();
  const search = inboxJumpSearch(roster, report);
  if (bridge !== null && bridge.inboxWindow === true && typeof bridge.openMain === "function" && search !== null) {
    bridge.openMain(search);
    return target.kind === "workspace" ? "workspace" : "opened";
  }
  if (search !== null && typeof window !== "undefined") {
    window.history.pushState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    window.dispatchEvent(new CustomEvent("ovis:open-main", { detail: { search } }));
    return target.kind === "workspace" ? "workspace" : "opened";
  }
  return "missing";
}

export function useInbox(options: {
  readonly enabled: boolean;
  readonly machines?: readonly Machine[];
  readonly onAlert?: (report: InboxReportView) => void;
}): { readonly summary: InboxSummary | null; readonly refresh: () => void } {
  const { enabled, machines, onAlert } = options;
  const [summary, setSummary] = useState<InboxSummary | null>(null);
  const machinesRef = useRef(machines);
  machinesRef.current = machines;
  const onAlertRef = useRef(onAlert);
  onAlertRef.current = onAlert;

  const readSummary = useCallback(async (): Promise<void> => {
    try {
      const next = await getJson<InboxSummary>("/api/inbox/summary");
      setSummary(next);
    } catch { /* host asleep or signed out: keep the last count */ }
  }, []);

  const refresh = useCallback((): void => {
    if (enabled) void readSummary();
  }, [enabled, readSummary]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const read = (): void => {
      void getJson<InboxSummary>("/api/inbox/summary").then((next) => { if (!cancelled) setSummary(next); }).catch(() => undefined);
    };
    read();
    const timer = setInterval(read, POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const bridge = inboxBridge();
    // The inbox window never raises its own alerts; the main window (or the browser page) does.
    if (bridge !== null && bridge.inboxWindow === true) return;
    const browser = bridge === null && typeof Notification !== "undefined";
    if (bridge === null && !browser) return;
    let cancelled = false;
    let cursor: number | null = null;

    const storedCursor = (): number | null => {
      if (cursor !== null) return cursor;
      try {
        const raw = window.localStorage.getItem(NOTIFY_CURSOR_KEY);
        const value = raw === null ? Number.NaN : Number(raw);
        if (Number.isSafeInteger(value) && value >= 0) { cursor = value; return value; }
      } catch { /* private mode */ }
      return null;
    };
    const writeCursor = (value: number): void => {
      cursor = value;
      try { window.localStorage.setItem(NOTIFY_CURSOR_KEY, String(value)); } catch { /* private mode */ }
    };

    const poll = async (): Promise<void> => {
      try {
        const after = storedCursor();
        if (after === null) {
          const first = await getJson<InboxSummary>("/api/inbox/summary");
          writeCursor(first.last_seq);
          return;
        }
        const answer = await getJson<{ reports: InboxReportView[]; cursor: number }>(`/api/inbox/notifications?after=${after}`);
        if (cancelled) return;
        const fresh = answer.reports.filter((report) => report.seq > after);
        if (answer.cursor > after) writeCursor(answer.cursor);
        for (const report of fresh) {
          if (cancelled) return;
          if (bridge !== null) {
            const search = machinesRef.current === undefined ? null : inboxJumpSearch(machinesRef.current, report);
            bridge.notify?.(`${report.machine} · ${report.workspace}`, `${report.ai} · ${report.body}`, search ?? undefined);
          } else if (Notification.permission === "granted") {
            try {
              const note = new Notification(`${report.machine} · ${report.workspace}`, { body: `${report.ai} · ${report.body}`, tag: report.id });
              note.onclick = () => { window.focus(); onAlertRef.current?.(report); };
            } catch { /* notifications unavailable */ }
          }
        }
      } catch { /* host asleep or signed out: try again on the next poll */ }
    };

    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [enabled]);

  return { summary, refresh };
}

function InboxBoard({ standalone, machines, summary, onChanged, onClose, onJump }: {
  readonly standalone: boolean;
  readonly machines?: readonly Machine[] | undefined;
  readonly summary: InboxSummary | null | undefined;
  readonly onChanged?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onJump?: ((target: InboxJumpTarget) => void) | undefined;
}) {
  const t = useT();
  const [view, setView] = useState<"all" | "unread" | "pending">("all");
  const [filterMachine, setFilterMachine] = useState("");
  const [filterWorkspace, setFilterWorkspace] = useState("");
  const [filterAi, setFilterAi] = useState("");
  const [filterType, setFilterType] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [reports, setReports] = useState<readonly InboxReportView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [known, setKnown] = useState<InboxKnown>({ machines: [], workspaces: [], ais: [] });
  const [prefs, setPrefs] = useState<InboxNotifyPrefs | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(
    () => typeof Notification === "undefined" ? "unsupported" : Notification.permission,
  );
  const [pinned, setPinned] = useState(false);
  const bridge = inboxBridge();

  const queryString = useMemo(() => {
    const query = new URLSearchParams();
    if (view !== "all") query.set("view", view);
    if (filterMachine.length > 0) query.set("machine", filterMachine);
    if (filterWorkspace.length > 0) query.set("workspace", filterWorkspace);
    if (filterAi.length > 0) query.set("ai", filterAi);
    if (filterType.length > 0) query.set("type", filterType);
    if (showArchived) query.set("archived", "1");
    return query.toString();
  }, [view, filterMachine, filterWorkspace, filterAi, filterType, showArchived]);

  const load = useCallback(async (): Promise<void> => {
    try {
      const answer = await getJson<{ reports: InboxReportView[] }>(`/api/inbox/reports${queryString.length > 0 ? `?${queryString}` : ""}`);
      setReports(answer.reports);
      setKnown((prev) => mergeKnown(prev, answer.reports));
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoaded(true);
    }
  }, [queryString]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    void getJson<InboxNotifyPrefs>("/api/inbox/preferences").then(setPrefs).catch(() => undefined);
    const current = inboxBridge();
    if (current?.pinned !== undefined) {
      void Promise.resolve(current.pinned()).then(setPinned).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    if (standalone) return;
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [standalone, onClose]);

  const mutate = async (work: () => Promise<unknown>): Promise<void> => {
    setNotice(null);
    try {
      await work();
      await load();
      onChanged?.();
    } catch {
      setNotice(t("Could not update the report."));
    }
  };

  const mark = (report: InboxReportView, change: { read?: boolean; handled?: boolean; archived?: boolean }): Promise<void> =>
    mutate(() => postJson("/api/inbox/mark", { id: report.id, ...change }));

  const markAllRead = (): Promise<void> => mutate(() => postJson("/api/inbox/mark-all-read", {}));

  const remove = (report: InboxReportView): Promise<void> => {
    if (typeof window.confirm === "function" && !window.confirm(t("Delete"))) return Promise.resolve();
    return mutate(() => postJson("/api/inbox/delete", { id: report.id }));
  };

  const savePrefs = async (next: InboxNotifyPrefs): Promise<void> => {
    setPrefs(next);
    setNotice(null);
    try {
      const saved = await postJson<InboxNotifyPrefs>("/api/inbox/preferences", next);
      setPrefs(saved);
    } catch {
      setNotice(t("Could not update the report."));
    }
  };

  const toggleName = (map: Record<string, boolean>, key: string, on: boolean): Record<string, boolean> => {
    const next = { ...map };
    if (on) delete next[key];
    else next[key] = false;
    return next;
  };

  const jump = async (report: InboxReportView): Promise<void> => {
    setNotice(null);
    const result = await navigateToInboxReport(machines, report, {
      onBeforeNavigate: () => { onChanged?.(); },
      ...(onJump === undefined ? {} : { onJump }),
    });
    if (result === "workspace") { setNotice(t("The original AI session has ended; opened its workspace instead.")); if (machines !== undefined) onClose?.(); }
    else if (result === "opened" && machines !== undefined) onClose?.();
    else if (result === "missing") setNotice(t("Cannot locate the target machine or workspace on this PC."));
    else if (result === "failed") setNotice(t("Could not update the report."));
    else if (standalone || machines === undefined) await load();
  };

  const typeLabel = (type: ReportType): string => {
    switch (type) {
      case "delivery": return t("Delivery");
      case "progress": return t("Progress");
      case "finding": return t("Finding");
      case "decision": return t("Decision");
      case "blocked": return t("Blocked");
      case "error": return t("Error");
    }
  };

  const askPermission = (): void => {
    if (typeof Notification === "undefined") return;
    void Notification.requestPermission().then(setPermission).catch(() => undefined);
  };

  const openSeparate = (): void => {
    const current = inboxBridge();
    if (current?.openInbox !== undefined) current.openInbox();
  };

  const togglePinned = (): void => {
    const next = !pinned;
    setPinned(next);
    inboxBridge()?.setPinned?.(next);
  };

  const prefsList = (label: string, map: Record<string, boolean>, values: readonly string[], onToggle: (key: string, on: boolean) => void): ReactNode => {
    const keys = [...new Set([...values, ...Object.keys(map).filter((key) => map[key] === false)])].sort((a, b) => a.localeCompare(b));
    if (keys.length === 0) return null;
    return (
      <div className="flex flex-col gap-[var(--space-1)]">
        <div className="text-meta font-semibold text-text-dim">{label}</div>
        <div className="flex flex-wrap gap-x-[var(--space-3)] gap-y-[var(--space-1)]">
          {keys.map((key) => (
            <label key={key} className="inline-flex items-center gap-[var(--space-1)] text-xs text-text cursor-pointer min-w-0">
              <input type="checkbox" checked={map[key] !== false} onChange={(event) => onToggle(key, event.target.checked)} />
              <span className="truncate max-w-[16em]">{key}</span>
            </label>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex items-center gap-[var(--space-2)] px-[var(--space-3)] py-[var(--space-2)] border-b [border-bottom-width:var(--hairline)] border-border">
        <span className="text-sm font-semibold text-text-strong truncate">{t("AI reports")}</span>
        <span className="text-meta text-text-dim whitespace-nowrap">{t("Unread")} {summary?.unread ?? 0} · {t("Pending")} {summary?.pending ?? 0}</span>
        <span className="ml-auto inline-flex items-center gap-[var(--space-1)]">
          <button type="button" className={BTN_CLS} title={t("Refresh")} aria-label={t("Refresh")} onClick={() => { void load(); onChanged?.(); }}>
            <RefreshCw aria-hidden="true" />
          </button>
          {!standalone && bridge?.openInbox !== undefined && (
            <button type="button" className={BTN_CLS} title={t("Open in separate window")} aria-label={t("Open in separate window")} onClick={openSeparate}>
              <ExternalLink aria-hidden="true" />
            </button>
          )}
          {!standalone && bridge?.setPinned !== undefined && (
            <button type="button" className={cn(BTN_CLS, pinned && "bg-hover text-text-strong")} aria-pressed={pinned} title={t("Pin on top")} aria-label={t("Pin on top")} onClick={togglePinned}>
              <Pin aria-hidden="true" />
            </button>
          )}
          {!standalone && onClose !== undefined && (
            <button type="button" className={BTN_CLS} title={t("Close")} aria-label={t("Close")} onClick={onClose}>
              <X aria-hidden="true" />
            </button>
          )}
        </span>
      </div>

      <div className="flex items-center gap-[var(--space-1)] px-[var(--space-3)] py-[var(--space-2)] flex-wrap">
        <div className="inline-flex rounded-pill border [border-width:var(--hairline)] border-border p-[var(--space-px-3)]">
          {(["all", "unread", "pending"] as const).map((option) => (
            <button
              key={option}
              type="button"
              className={cn(
                "inline-flex items-center h-[var(--chip-h)] px-[var(--space-2)] rounded-pill border-0 bg-transparent text-xs cursor-pointer",
                view === option ? "bg-hover text-text-strong font-semibold" : "text-text-dim hover-fine:hover:text-text",
              )}
              aria-pressed={view === option}
              onClick={() => setView(option)}
            >
              {option === "all" ? t("All") : option === "unread" ? t("Unread") : t("Pending")}
            </button>
          ))}
        </div>
        <button type="button" className={BTN_CLS} onClick={() => void markAllRead()}>{t("Mark all read")}</button>
      </div>

      <details className="px-[var(--space-3)] pb-[var(--space-2)]">
        <summary className="text-xs text-text-dim cursor-pointer select-none">{t("Filters")}</summary>
        <div className="grid grid-cols-2 gap-[var(--space-2)] pt-[var(--space-2)]">
          <label className="flex flex-col gap-[var(--space-1)] text-meta text-text-dim">
            <span>{t("Machine")}</span>
            <select className={SELECT_CLS} value={filterMachine} onChange={(event) => setFilterMachine(event.target.value)}>
              <option value="">{t("All machines")}</option>
              {known.machines.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-[var(--space-1)] text-meta text-text-dim">
            <span>{t("Workspace")}</span>
            <select className={SELECT_CLS} value={filterWorkspace} onChange={(event) => setFilterWorkspace(event.target.value)}>
              <option value="">{t("All workspaces")}</option>
              {known.workspaces.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-[var(--space-1)] text-meta text-text-dim">
            <span>{t("AI")}</span>
            <select className={SELECT_CLS} value={filterAi} onChange={(event) => setFilterAi(event.target.value)}>
              <option value="">{t("All AIs")}</option>
              {known.ais.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-[var(--space-1)] text-meta text-text-dim">
            <span>{t("Type")}</span>
            <select className={SELECT_CLS} value={filterType} onChange={(event) => setFilterType(event.target.value)}>
              <option value="">{t("All types")}</option>
              {REPORT_TYPES.map((type) => <option key={type} value={type}>{typeLabel(type)}</option>)}
            </select>
          </label>
          <label className="col-span-2 inline-flex items-center gap-[var(--space-1)] text-xs text-text cursor-pointer">
            <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
            <span>{t("Show archived")}</span>
          </label>
        </div>
      </details>

      <details className="px-[var(--space-3)] pb-[var(--space-2)] border-t [border-top-width:var(--hairline)] border-border pt-[var(--space-2)]">
        <summary className="text-xs text-text-dim cursor-pointer select-none">{t("Notifications")}</summary>
        {prefs !== null && (
          <div className="flex flex-col gap-[var(--space-2)] pt-[var(--space-2)]">
            <label className="inline-flex items-center gap-[var(--space-1)] text-xs text-text cursor-pointer">
              <input type="checkbox" checked={prefs.enabled} onChange={(event) => void savePrefs({ ...prefs, enabled: event.target.checked })} />
              <span>{t("Desktop notifications")}</span>
            </label>
            <p className="m-0 text-meta text-text-dim">{t("Turning notifications off still keeps reports in this list.")}</p>
            <div className="flex flex-col gap-[var(--space-1)]">
              <div className="text-meta font-semibold text-text-dim">{t("Type")}</div>
              <div className="flex flex-wrap gap-x-[var(--space-3)] gap-y-[var(--space-1)]">
                {REPORT_TYPES.map((type) => {
                  const on = prefs.types[type] ?? REPORT_NEEDS_ACTION_TYPES.has(type);
                  return (
                    <label key={type} className="inline-flex items-center gap-[var(--space-1)] text-xs text-text cursor-pointer">
                      <input type="checkbox" checked={on} onChange={(event) => void savePrefs({ ...prefs, types: { ...prefs.types, [type]: event.target.checked } })} />
                      <span>{typeLabel(type)}</span>
                    </label>
                  );
                })}
              </div>
            </div>
            {prefsList(t("Machine"), prefs.machines, known.machines, (key, on) => void savePrefs({ ...prefs, machines: toggleName(prefs.machines, key, on) }))}
            {prefsList(t("Workspace"), prefs.workspaces, known.workspaces, (key, on) => void savePrefs({ ...prefs, workspaces: toggleName(prefs.workspaces, key, on) }))}
            {prefsList(t("AI"), prefs.ais, known.ais, (key, on) => void savePrefs({ ...prefs, ais: toggleName(prefs.ais, key, on) }))}
            {bridge === null && permission !== "unsupported" && permission !== "granted" && (
              <button type="button" className={`${BTN_CLS} self-start`} onClick={askPermission}>{t("Enable notifications")}</button>
            )}
          </div>
        )}
      </details>

      {notice !== null && <p className="m-0 px-[var(--space-3)] pb-[var(--space-2)] text-xs text-status-blocked">{notice}</p>}
      {loadError && <div className="mx-[var(--space-3)] mb-[var(--space-2)] rounded-md border [border-width:var(--hairline)] border-status-blocked px-[var(--space-3)] py-[var(--space-2)] flex items-center gap-[var(--space-2)]"><span className="text-xs text-status-blocked">{t("Could not load reports.")} {t("Check you are signed in, then retry.")}</span><button type="button" className={BTN_CLS + " ml-auto"} onClick={() => void load()}>{t("Retry")}</button></div>}

      <div className="flex-1 min-h-0 overflow-y-auto px-[var(--space-3)] pb-[var(--space-3)] flex flex-col gap-[var(--space-2)]">
        {!loaded && <p className="m-0 text-xs text-text-dim">{t("Loading reports…")}</p>}
        {loaded && reports.length === 0 && (
          <div className="flex flex-col items-center gap-[var(--space-2)] py-12 text-center"><span className="text-2xl" aria-hidden="true">\U0001f4e5</span><p className="m-0 text-sm text-text-dim">{view === "all" && filterMachine === "" && filterWorkspace === "" && filterAi === "" && filterType === "" && !showArchived ? t("No reports yet.") : t("No reports match these filters.")}</p><p className="m-0 text-xs text-text-dim">{t("AI reports sent with ovis report will appear here.")}</p></div>
        )}
        {reports.map((report) => (
          <article
            key={report.id}
            className={cn(
              "rounded-md border [border-width:var(--hairline)] px-[var(--space-3)] py-[var(--space-2)] flex flex-col gap-[var(--space-1)] bg-panel hover-fine:hover:border-accent transition-colors",
              report.state.needs_action ? "border-status-blocked" : "border-border",
              !report.state.read && "border-accent",
            )}
          >
            <div className="flex items-center gap-[var(--space-1)] min-w-0">
              <span className="truncate text-sm font-semibold text-text-strong">{report.workspace}</span>
              <span className={cn("inline-flex items-center h-[var(--chip-h)] px-[var(--space-1)] rounded-pill border [border-width:var(--hairline)] text-meta whitespace-nowrap", TYPE_STYLE[report.type])}>
                {typeLabel(report.type)}
              </span>
              <span className="ml-auto text-meta text-text-dim whitespace-nowrap">{formatTime(report.created_at)}</span>
            </div>
            <div className="flex items-center gap-[var(--space-1)] text-xs text-text-dim truncate"><AgentMark agent={report.ai_id ?? report.ai} size={14} /><span className="truncate">{report.machine} · {report.ai}</span></div>
            <div className="text-sm leading-relaxed text-text break-words whitespace-pre-wrap">{report.body.replace(/^[\"\u201c](.*)[\"\u201d]$/s, "$1")}</div>
            <div className="flex flex-wrap items-center gap-[var(--space-1)] text-meta text-text-dim">
              {!report.state.read && <span className="text-accent">● {t("Unread")}</span>}
              {report.state.needs_action && <span className="text-status-blocked">{t("Needs action")}</span>}
              {report.state.handled && <span>{t("Handled")}</span>}
              {report.state.archived && <span>{t("Archived")}</span>}
            </div>
            <div className="flex flex-wrap gap-[var(--space-1)] pt-[var(--space-1)]">
              <button type="button" className={BTN_CLS + " bg-accent text-on-accent border-transparent font-semibold"} onClick={() => void jump(report)}>\u2197 {report.jump_label}</button>
              <button type="button" className={BTN_CLS} onClick={() => void mark(report, { read: !report.state.read })}>
                {report.state.read ? t("Mark unread") : t("Mark read")}
              </button>
              <button type="button" className={BTN_CLS} onClick={() => void mark(report, { handled: !report.state.handled })}>
                {report.state.handled ? t("Mark not handled") : t("Mark handled")}
              </button>
              <button type="button" className={BTN_CLS} onClick={() => void mark(report, { archived: !report.state.archived })}>
                {report.state.archived ? t("Unarchive") : t("Archive")}
              </button>
              <button type="button" className={BTN_CLS} onClick={() => void remove(report)}>{t("Delete")}</button>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}

export function InboxPanel({ open, onClose, machines, summary, onChanged, onJump }: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly machines?: readonly Machine[] | undefined;
  readonly summary?: InboxSummary | null | undefined;
  readonly onChanged?: (() => void) | undefined;
  readonly onJump?: ((target: InboxJumpTarget) => void) | undefined;
}) {
  const t = useT();
  usePhoneSheetBack(onClose, open);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[80] flex justify-end" data-testid="inbox-panel">
      <div
        className="absolute inset-0 bg-[color-mix(in_srgb,var(--text)_22%,transparent)]"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("AI reports")}
        className="relative flex flex-col w-[min(100vw,420px)] h-full bg-panel border-l [border-left-width:var(--hairline)] border-border shadow-drawer text-text"
      >
        <InboxBoard standalone={false} machines={machines} summary={summary} onChanged={onChanged} onClose={onClose} onJump={onJump} />
      </div>
    </div>
  );
}

/** `?inbox=1`: a standalone page (the desktop inbox window and the browser's own window). */
export function InboxPage() {
  const t = useT();
  const inbox = useInbox({ enabled: true });
  useEffect(() => { document.title = `${t("AI reports")} · Ovis`; }, [t]);
  return (
    <div className="flex justify-center h-[var(--app-height,100dvh)] w-full bg-[var(--bg)] text-text" data-testid="inbox-page">
      <div className="flex flex-col w-full max-w-[560px] h-full bg-panel border-x [border-width:var(--hairline)] border-border shadow-drawer">
        <InboxBoard standalone summary={inbox.summary} onChanged={inbox.refresh} />
      </div>
    </div>
  );
}
