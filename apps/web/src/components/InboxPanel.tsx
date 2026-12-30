import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Archive, ArchiveRestore, ArrowUpDown, Bell, Check, CheckCheck, ExternalLink, Inbox, Pin, RefreshCw, Search, SlidersHorizontal, Trash2, ArrowUpRight, X } from "lucide-react";
import "./InboxPanel.css";
import { pcServerId, type Machine } from "../../../../packages/protocol/machines.ts";
import {
  REPORT_NEEDS_ACTION_TYPES,
  REPORT_TYPES,
  reportPriority,
  safeReportLinkUrl,
  type InboxNotifyPrefs,
  type InboxReport,
  type InboxReportState,
  type ReportType,
} from "../../../../packages/protocol/inbox.ts";
import { linkSearch, slugOf } from "../lib/deepLink.ts";
import { getJson, postJson } from "../lib/api.ts";
import { openExternal } from "../lib/externalLink.ts";
import { useT } from "../lib/i18n.ts";
import { usePhoneSheetBack } from "../lib/sheetHistory.ts";
import { cn } from "./ui/cn.ts";
import { AgentMark } from "./AgentMark.tsx";

export interface InboxReportView extends InboxReport {
  readonly delete_ref?: string;
  readonly state: InboxReportState;
}

export interface InboxSummary {
  readonly unread: number;
  readonly pending: number;
  readonly needs_action: number;
  readonly last_seq: number;
  /** per-peer cross-PC report sync outcome; a failed peer is named here instead of failing silently */
  readonly sync?: readonly {
    readonly peer_id: string;
    readonly peer_name: string;
    readonly state: "ok" | "failed";
    readonly cursor: number;
    readonly last_attempt_at: string;
    readonly last_success_at?: string;
    readonly error?: string;
  }[];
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

const TYPE_CLASS: Readonly<Record<ReportType, string>> = {
  delivery: "inbox-type-delivery", progress: "inbox-type-progress", finding: "inbox-type-finding",
  decision: "inbox-type-decision", blocked: "inbox-type-blocked", error: "inbox-type-error",
};


const SELECT_CLS = "inbox-select";

export type InboxSort = "priority" | "newest" | "oldest" | "type" | "machine";
const INBOX_SORT_OPTIONS: readonly InboxSort[] = ["priority", "newest", "oldest", "type", "machine"];
/** Default keeps the server pending priority order instead of re-sorting by recency. */
export const INBOX_DEFAULT_SORT: InboxSort = "priority";
const inboxPriority = (report: InboxReportView): number => reportPriority(report);

/** The in-panel confirmation dialog guards every delete: one report, the selected reports, or all read reports. */
export type InboxDeleteConfirm =
  | { readonly kind: "single"; readonly ids: readonly [string]; readonly deleteRef?: string | undefined }
  | { readonly kind: "selected"; readonly ids: readonly string[] }
  | { readonly kind: "read" };

/** Orders the loaded reports by the chosen sort key; priority (the default) mirrors the server pending order. */
export function sortInboxReports(reports: readonly InboxReportView[], sort: InboxSort, typeOf: (type: ReportType) => string): InboxReportView[] {
  const time = (report: InboxReportView): number => { const value = Date.parse(report.updated_at ?? report.created_at); return Number.isNaN(value) ? 0 : value; };
  const newest = (a: InboxReportView, b: InboxReportView): number => time(b) - time(a);
  const copy = [...reports];
  switch (sort) {
    case "oldest": return copy.sort((a, b) => time(a) - time(b));
    case "priority": return copy.sort((a, b) => inboxPriority(b) - inboxPriority(a) || b.seq - a.seq);
    case "type": return copy.sort((a, b) => typeOf(a.type).localeCompare(typeOf(b.type)) || newest(a, b));
    case "machine": return copy.sort((a, b) => a.machine.localeCompare(b.machine) || newest(a, b));
    case "newest": return copy.sort(newest);
    default: return copy.sort((a, b) => inboxPriority(b) - inboxPriority(a) || b.seq - a.seq);
  }
}


/** Labeled source identity for a card; every field is present, missing ones are explicit. */
export interface InboxSourceIdentity {
  readonly project: string;
  readonly folder: string;
  readonly workspace: string;
  readonly host: string;
  readonly agent: string;
}

export function inboxSourceIdentity(
  report: Pick<InboxReport, "project" | "folder" | "workspace" | "machine" | "ai">,
): InboxSourceIdentity {
  const value = (text: string | undefined): string => {
    const trimmed = (text ?? "").trim();
    return trimmed.length > 0 ? trimmed : "unknown";
  };
  return {
    project: value(report.project),
    folder: value(report.folder),
    workspace: value(report.workspace),
    host: value(report.machine),
    agent: value(report.ai),
  };
}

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

const VIEW_KEY = "ovis:inbox-view";
export function inboxView(value: string | null): "all" | "unread" | "pending" {
  return value === "pending" || value === "all" ? value : "unread";
}

export function InboxBoard({ standalone, machines, summary, onChanged, onClose, onJump, onOpenRequirement }: {
  readonly standalone: boolean;
  readonly machines?: readonly Machine[] | undefined;
  readonly summary: InboxSummary | null | undefined;
  readonly onChanged?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onJump?: ((target: InboxJumpTarget) => void) | undefined;
  readonly onOpenRequirement?: ((id: string) => void) | undefined;
}) {
  const t = useT();
  const [view, setView] = useState(() => {
    try { return inboxView(window.localStorage.getItem(VIEW_KEY)); } catch { return inboxView(null); }
  });
  const latestLoad = useRef(0);
  const [filterMachine, setFilterMachine] = useState("");
  const [filterWorkspace, setFilterWorkspace] = useState("");
  const [filterAi, setFilterAi] = useState("");
  const [filterType, setFilterType] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<InboxSort>(INBOX_DEFAULT_SORT);
  const [panel, setPanel] = useState<"none" | "filters" | "prefs">("none");
  const [reports, setReports] = useState<readonly InboxReportView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [known, setKnown] = useState<InboxKnown>({ machines: [], workspaces: [], ais: [] });
  const [prefs, setPrefs] = useState<InboxNotifyPrefs | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [confirm, setConfirm] = useState<InboxDeleteConfirm | null>(null);
  const [reqTitles, setReqTitles] = useState<Record<string, string>>({});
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
    const request = ++latestLoad.current;
    try {
      const answer = await getJson<{ reports: InboxReportView[] }>(`/api/inbox/reports${queryString.length > 0 ? `?${queryString}` : ""}`);
      if (request !== latestLoad.current) return;
      setReports(answer.reports);
      // Keep the selection inside what is on screen: a report deleted elsewhere or hidden by a filter is dropped from it.
      setSelected((prev) => {
        if (prev.size === 0) return prev;
        const ids = new Set(answer.reports.map((report) => report.id));
        const next = new Set([...prev].filter((id) => ids.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setKnown((prev) => mergeKnown(prev, answer.reports));
      setLoadError(false);
    } catch {
      if (request === latestLoad.current) setLoadError(true);
    } finally {
      if (request === latestLoad.current) setLoaded(true);
    }
  }, [queryString]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    void getJson<{ tasks: { id: string; plan: { title: string } | null; requirement: string }[] }>("/api/team/state?archived=1")
      .then((state) => setReqTitles(Object.fromEntries(state.tasks.map((task) => [task.id, task.plan?.title ?? task.requirement]))))
      .catch(() => undefined);
    void getJson<InboxNotifyPrefs>("/api/inbox/preferences").then(setPrefs).catch(() => undefined);
    const current = inboxBridge();
    if (current?.pinned !== undefined) {
      void Promise.resolve(current.pinned()).then(setPinned).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    if (standalone && confirm === null) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (confirm !== null) { setConfirm(null); return; }
      if (!standalone) onClose?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [standalone, onClose, confirm]);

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

  const remove = (report: InboxReportView): void => {
    setConfirm({ kind: "single", ids: [report.id], deleteRef: report.delete_ref });
  };

  const toggleSelected = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  /** Runs the confirmed delete: one report, the selected reports, or every read report. */
  const runConfirm = async (): Promise<void> => {
    if (confirm === null) return;
    const pending = confirm;
    setConfirm(null);
    if (pending.kind === "single") {
      await mutate(() => postJson("/api/inbox/delete", { id: pending.ids[0], ...(pending.deleteRef ? { delete_ref: pending.deleteRef } : {}) }));
      return;
    }
    if (pending.kind === "selected") {
      await mutate(() => postJson("/api/inbox/delete-bulk", { ids: pending.ids }));
      setSelected(new Set<string>());
      return;
    }
    await mutate(() => postJson("/api/inbox/delete-read", {}));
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

  const openLink = (rawUrl: string): void => {
    setNotice(null);
    const url = safeReportLinkUrl(rawUrl);
    if (url === null) { setNotice(t("This link is unavailable.")); return; }
    try {
      openExternal(url, "link");
    } catch {
      setNotice(t("Could not open the link."));
    }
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

  const activeFilterCount = [filterMachine, filterWorkspace, filterAi, filterType].filter((value) => value !== "").length + (showArchived ? 1 : 0);
  const query = search.trim().toLowerCase();
  const narrowing = query.length > 0 || activeFilterCount > 0;
  const matched = query.length === 0 ? reports : reports.filter((report) => [
    report.workspace, report.project ?? "", report.folder ?? "", report.machine, report.ai, typeLabel(report.type), report.body, report.requirement_id ?? "",
  ].some((text) => text.toLowerCase().includes(query)));
  const visibleReports = sortInboxReports(matched, sort, typeLabel);
  const selectedVisible = visibleReports.filter((report) => selected.has(report.id)).length;
  const allSelected = visibleReports.length > 0 && selectedVisible === visibleReports.length;
  const toggleSelectAll = (): void => {
    setSelected(allSelected ? new Set<string>() : new Set(visibleReports.map((report) => report.id)));
  };
  const clearSelection = (): void => setSelected(new Set<string>());
  const confirmCopy = confirm === null ? null : confirm.kind === "single"
    ? { title: t("Delete this report?"), text: t("This cannot be undone."), action: t("Delete") }
    : confirm.kind === "selected"
      ? { title: t("Delete {count} selected reports?", { count: confirm.ids.length }), text: t("This cannot be undone."), action: t("Delete") }
      : { title: t("Clear all read reports?"), text: t("Unread reports stay. This cannot be undone."), action: t("Clear read") };
  const clearFilters = (): void => {
    setFilterMachine(""); setFilterWorkspace(""); setFilterAi(""); setFilterType(""); setShowArchived(false); setSearch("");
  };

  const prefsList = (label: string, map: Record<string, boolean>, values: readonly string[], onToggle: (key: string, on: boolean) => void): ReactNode => {
    const keys = [...new Set([...values, ...Object.keys(map).filter((key) => map[key] === false)])].sort((a, b) => a.localeCompare(b));
    if (keys.length === 0) return null;
    return (
      <div>
        <div className="inbox-prefs-label">{label}</div>
        <div className="inbox-prefs-row">
          {keys.map((key) => (
            <label key={key} className="inbox-check">
              <input type="checkbox" checked={map[key] !== false} onChange={(event) => onToggle(key, event.target.checked)} />
              <span className="truncate max-w-[16em]">{key}</span>
            </label>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="inbox-root">
      <div className="inbox-head">
        <span className="inbox-head-badge"><Inbox aria-hidden="true" /></span>
        <span className="min-w-0">
          <span className="inbox-title">{t("AI reports")}</span>
          <span className="inbox-subtitle block">{t("Pending")} {summary?.pending ?? 0} · {t("Needs action")} {summary?.needs_action ?? 0} · {t("Unread")} {summary?.unread ?? 0}</span>
        </span>
        <span className="inbox-head-actions">
          <button type="button" className="inbox-icon-btn" title={t("Refresh")} aria-label={t("Refresh")} onClick={() => { void load(); onChanged?.(); }}>
            <RefreshCw aria-hidden="true" />
          </button>
          {!standalone && bridge?.openInbox !== undefined && (
            <button type="button" className="inbox-icon-btn" title={t("Open in separate window")} aria-label={t("Open in separate window")} onClick={openSeparate}>
              <ExternalLink aria-hidden="true" />
            </button>
          )}
          {!standalone && bridge?.setPinned !== undefined && (
            <button type="button" className={cn("inbox-icon-btn", pinned && "is-on")} aria-pressed={pinned} title={t("Pin on top")} aria-label={t("Pin on top")} onClick={togglePinned}>
              <Pin aria-hidden="true" />
            </button>
          )}
          {!standalone && onClose !== undefined && (
            <button type="button" className="inbox-icon-btn" title={t("Close")} aria-label={t("Close")} onClick={onClose}>
              <X aria-hidden="true" />
            </button>
          )}
        </span>
      </div>

      <div className="inbox-toolbar">
        <div className="inbox-segmented">
          {(["unread", "pending", "all"] as const).map((option) => (
            <button key={option} type="button" aria-pressed={view === option}
              className={cn("inbox-seg", view === option && "is-active")} onClick={() => {
                setView(option);
                try { window.localStorage.setItem(VIEW_KEY, option); } catch { /* Session only. */ }
              }}>
              {option === "all" ? t("All") : option === "unread" ? t("Unread") : t("Pending")}
              {option === "unread" && <span className={cn("inbox-seg-count", (summary?.unread ?? 0) === 0 && "is-quiet")}>{summary?.unread ?? 0}</span>}
              {option === "pending" && <span className={cn("inbox-seg-count", (summary?.pending ?? 0) === 0 && "is-quiet", (summary?.needs_action ?? 0) > 0 && "is-urgent")}>{summary?.pending ?? 0}</span>}
            </button>
          ))}
        </div>
        <span className="inbox-toolbar-actions">
          {visibleReports.length > 0 && (
            <button type="button" className="inbox-link-btn" onClick={toggleSelectAll}>{allSelected ? t("Deselect all") : t("Select all")}</button>
          )}
          <button type="button" className="inbox-link-btn" onClick={() => void markAllRead()}>{t("Mark all read")}</button>
          <button type="button" className="inbox-link-btn is-danger" onClick={() => setConfirm({ kind: "read" })}>{t("Clear read")}</button>
        </span>
      </div>

      <div className="inbox-controls">
        <label className="inbox-search">
          <Search aria-hidden="true" />
          <input type="search" value={search} placeholder={t("Search reports…")} aria-label={t("Search reports…")}
            onChange={(event) => setSearch(event.target.value)} />
          {search !== "" && (
            <button type="button" className="inbox-search-clear" aria-label={t("Clear search")} title={t("Clear search")} onClick={() => setSearch("")}>
              <X aria-hidden="true" />
            </button>
          )}
        </label>
        <label className="inbox-sort-field">
          <ArrowUpDown aria-hidden="true" />
          <select className={SELECT_CLS} value={sort} aria-label={t("Sort by")} onChange={(event) => setSort(event.target.value as InboxSort)}>
            {INBOX_SORT_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option === "newest" ? t("Newest first") : option === "oldest" ? t("Oldest first") : option === "priority" ? t("Priority") : option === "type" ? t("Type") : t("Machine")}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={cn("inbox-tool-btn", panel === "filters" && "is-on")} aria-expanded={panel === "filters"}
          onClick={() => setPanel(panel === "filters" ? "none" : "filters")}>
          <SlidersHorizontal aria-hidden="true" /><span>{t("Filters")}</span>
          {activeFilterCount > 0 && <span className="inbox-filter-count">{activeFilterCount}</span>}
        </button>
        <button type="button" className={cn("inbox-tool-btn is-icon", panel === "prefs" && "is-on")} aria-expanded={panel === "prefs"}
          aria-label={t("Notifications")} title={t("Notifications")}
          onClick={() => setPanel(panel === "prefs" ? "none" : "prefs")}>
          <Bell aria-hidden="true" />
        </button>
      </div>

      {panel === "filters" && (
        <div className="inbox-pop">
          <div className="inbox-disclosure-body inbox-filter-grid">
          <label className="inbox-field">
            <span>{t("Machine")}</span>
            <select className={SELECT_CLS} value={filterMachine} onChange={(event) => setFilterMachine(event.target.value)}>
              <option value="">{t("All machines")}</option>
              {known.machines.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label className="inbox-field">
            <span>{t("Workspace")}</span>
            <select className={SELECT_CLS} value={filterWorkspace} onChange={(event) => setFilterWorkspace(event.target.value)}>
              <option value="">{t("All workspaces")}</option>
              {known.workspaces.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label className="inbox-field">
            <span>{t("AI")}</span>
            <select className={SELECT_CLS} value={filterAi} onChange={(event) => setFilterAi(event.target.value)}>
              <option value="">{t("All AIs")}</option>
              {known.ais.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label className="inbox-field">
            <span>{t("Type")}</span>
            <select className={SELECT_CLS} value={filterType} onChange={(event) => setFilterType(event.target.value)}>
              <option value="">{t("All types")}</option>
              {REPORT_TYPES.map((type) => <option key={type} value={type}>{typeLabel(type)}</option>)}
            </select>
          </label>
          <label className="inbox-check" style={{gridColumn:"1 / -1"}}>
            <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
            <span>{t("Show archived")}</span>
          </label>
          {(activeFilterCount > 0 || search !== "") && (
            <button type="button" className="inbox-ghost inbox-clear-filters" onClick={clearFilters}>{t("Clear filters")}</button>
          )}
        </div>
        </div>
      )}
      {panel === "prefs" && (
        <div className="inbox-pop">
          {prefs !== null && (
          <div className="inbox-disclosure-body inbox-prefs">
            <label className="inbox-check">
              <input type="checkbox" checked={prefs.enabled} onChange={(event) => void savePrefs({ ...prefs, enabled: event.target.checked })} />
              <span>{t("Desktop notifications")}</span>
            </label>
            <p className="m-0 text-xs text-text-dim">{t("Turning notifications off still keeps reports in this list.")}</p>
            <div>
              <div className="inbox-prefs-label">{t("Type")}</div>
              <div className="inbox-prefs-row">
                {REPORT_TYPES.map((type) => {
                  const on = prefs.types[type] ?? REPORT_NEEDS_ACTION_TYPES.has(type);
                  return (
                    <label key={type} className="inbox-check">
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
              <button type="button" className="inbox-ghost self-start" onClick={askPermission}>{t("Enable notifications")}</button>
            )}
          </div>
        )}
        </div>
      )}

      {notice !== null && <p className="inbox-notice">{notice}</p>}
      {loadError && <div className="inbox-error"><span>{t("Could not load reports.")} {t("Check you are signed in, then retry.")}</span><button type="button" className="inbox-ghost ml-auto" onClick={() => void load()}>{t("Retry")}</button></div>}

      {selected.size > 0 && (
        <div className="inbox-selection-bar" role="status">
          <span className="inbox-selection-count">{t("{count} selected", { count: selected.size })}</span>
          <button type="button" className="inbox-link-btn is-danger" onClick={() => setConfirm({ kind: "selected", ids: [...selected] })}>{t("Delete selected")}</button>
          <button type="button" className="inbox-link-btn" onClick={clearSelection}>{t("Deselect all")}</button>
        </div>
      )}

      <div className="inbox-list">
        {!loaded && <p className="inbox-loading">{t("Loading reports…")}</p>}
        {loaded && visibleReports.length === 0 && (
          <div className="inbox-empty">
            <span className="inbox-empty-icon"><Inbox aria-hidden="true" /></span>
            <span className="inbox-empty-title">{view === "pending" && filterMachine === "" && filterWorkspace === "" && filterAi === "" && filterType === "" && query === "" ? t("No pending items.") : view === "all" && filterMachine === "" && filterWorkspace === "" && filterAi === "" && filterType === "" && !showArchived && query === "" ? t("No reports yet.") : t("No reports match these filters.")}</span>
            <span className="inbox-empty-sub">{view === "pending" && filterMachine === "" && filterWorkspace === "" && filterAi === "" && filterType === "" && query === "" ? t("Everything is handled. Open All to view history.") : t("AI reports sent with ovis report will appear here.")}</span>
            {narrowing && <button type="button" className="inbox-ghost" onClick={clearFilters}>{t("Clear filters")}</button>}
          </div>
        )}
        {visibleReports.map((report) => {
          const priority = reportPriority(report);
          return (
          <article key={report.id}
            className={cn("inbox-card", !report.state.read && "is-unread", priority === 2 && "is-action", priority === 1 && "is-important")}>
            <div className="inbox-card-top">
              <input type="checkbox" className="inbox-card-select" checked={selected.has(report.id)}
                aria-label={t("Select report")} onChange={() => toggleSelected(report.id)} />
              <span className="inbox-card-title" title={report.workspace.trim() || "unknown"}>{report.workspace.trim() || "unknown"}</span>
              <span className={cn("inbox-type", TYPE_CLASS[report.type])}>{typeLabel(report.type)}</span>
              {priority === 2 && <span className="inbox-priority is-urgent">{t("Needs action")}</span>}
              {priority === 1 && <span className="inbox-priority is-important">{t("Important delivery")}</span>}
              {report.updated_at !== undefined && <span className="inbox-state">{t("Updated")}</span>}
              <span className="inbox-time">{formatTime(report.updated_at ?? report.created_at)}</span>
            </div>
            {(() => { const source = inboxSourceIdentity(report); return (
              <div className="inbox-source" data-testid="inbox-source">
                <span className="inbox-source-item"><span className="inbox-source-label">{t("Project")}</span><span className="inbox-source-value" title={source.project}>{source.project}</span></span>
                <span className="inbox-source-item"><span className="inbox-source-label">{t("Folder")}</span><span className="inbox-source-value" title={source.folder}>{source.folder}</span></span>
                <span className="inbox-source-item"><span className="inbox-source-label">{t("Workspace")}</span><span className="inbox-source-value" title={source.workspace}>{source.workspace}</span></span>
                <span className="inbox-source-item"><span className="inbox-source-label">{t("Host")}</span><span className="inbox-source-value" title={source.host}>{source.host}</span></span>
                <span className="inbox-source-item"><AgentMark agent={report.ai_id ?? report.ai} size={15} /><span className="inbox-source-label">{t("Agent")}</span><span className="inbox-source-value" title={source.agent}>{source.agent}</span></span>
              </div>
            ); })()}
            <div className="inbox-body">{report.body.replace(/^["\u201c](.*)["\u201d]$/s, "$1")}</div>
            {report.next_step !== undefined && (
              <div className="inbox-next" data-testid="inbox-next">
                <span className="inbox-next-label">{t("Suggested next step")}</span>
                <span className="inbox-next-text">{report.next_step}</span>
              </div>
            )}
            {report.links !== undefined && report.links.length > 0 && (
              <div className="inbox-links">
                {report.links.map((link, index) => (
                  <button key={`${link.url}-${index}`} type="button" className="inbox-link-action"
                    title={link.url} onClick={() => openLink(link.url)}>
                    <ExternalLink aria-hidden="true" />{link.label}
                  </button>
                ))}
              </div>
            )}
            {report.requirement_id !== undefined && (
              <button type="button" className="inbox-req-badge" title={t("Open requirement")}
                onClick={() => {
                  const id = report.requirement_id!;
                  if (onOpenRequirement !== undefined) { onOpenRequirement(id); return; }
                  history.pushState(null, "", `?team=1&detail=${encodeURIComponent(id)}`);
                  window.dispatchEvent(new CustomEvent("ovis:open-main"));
                  window.dispatchEvent(new CustomEvent("ovis:open-team", { detail: id }));
                }}>
                {reqTitles[report.requirement_id]?.trim() || report.body} · {report.requirement_id}
              </button>
            )}
            {(!report.state.read || report.state.handled || report.state.archived) && (
              <div className="inbox-state-row">
                {!report.state.read && <span className="inbox-state is-unread">{t("Unread")}</span>}
                {report.state.handled && <span className="inbox-state">{t("Handled")}</span>}
                {report.state.archived && <span className="inbox-state">{t("Archived")}</span>}
              </div>
            )}
            <div className="inbox-actions">
              <button type="button" className="inbox-primary" onClick={() => void jump(report)}>
                {report.jump_label}<ArrowUpRight aria-hidden="true" />
              </button>
              <span className="flex-1" />
              <button type="button" className="inbox-ghost" onClick={() => void mark(report, { read: !report.state.read })}>
                {report.state.read ? <><Check aria-hidden="true" />{t("Mark unread")}</> : <><CheckCheck aria-hidden="true" />{t("Mark read")}</>}
              </button>
              <button type="button" className="inbox-ghost" onClick={() => void mark(report, { handled: !report.state.handled })}>
                {report.state.handled ? t("Mark not handled") : t("Mark handled")}
              </button>
              <button type="button" className="inbox-ghost" onClick={() => void mark(report, { archived: !report.state.archived })}>
                {report.state.archived ? <><ArchiveRestore aria-hidden="true" />{t("Unarchive")}</> : <><Archive aria-hidden="true" />{t("Archive")}</>}
              </button>
              <button type="button" className="inbox-ghost is-danger" aria-label={t("Delete")} title={t("Delete")} onClick={() => remove(report)}>
                <Trash2 aria-hidden="true" />
              </button>
            </div>
          </article>
          );
        })}
      </div>

      {confirm !== null && confirmCopy !== null && (
        <div className="inbox-confirm-backdrop" onClick={() => setConfirm(null)}>
          <div className="inbox-confirm" role="alertdialog" aria-modal="true" aria-labelledby="inbox-confirm-title"
            onClick={(event) => event.stopPropagation()}>
            <div id="inbox-confirm-title" className="inbox-confirm-title">{confirmCopy.title}</div>
            <p className="inbox-confirm-text">{confirmCopy.text}</p>
            <div className="inbox-confirm-actions">
              <button type="button" className="inbox-ghost" autoFocus onClick={() => setConfirm(null)}>{t("Cancel")}</button>
              <button type="button" className="inbox-danger" onClick={() => void runConfirm()}>{confirmCopy.action}</button>
            </div>
          </div>
        </div>
      )}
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
        className="inbox-drawer"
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
    <div className="inbox-page" data-testid="inbox-page">
      <div className="inbox-page-col">
        <InboxBoard standalone summary={inbox.summary} onChanged={inbox.refresh} />
      </div>
    </div>
  );
}


