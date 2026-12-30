import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  defaultInboxNotifyPrefs, inboxNotifyAllowed, inboxNotifyPrefsFrom, isInboxReport, REPORT_DEFAULT_POLL_MS, REPORT_DETAIL_MAX_CHARS, REPORT_JUMP_LABEL, REPORT_MAX_CHARS,
  REPORT_NEEDS_ACTION_TYPES, reportInputFrom, reportIsPending, reportPriority, reportVisibleLength, type InboxFilter, type InboxNotifyPrefs, type InboxReport, type InboxReportInput,
} from "../../../../packages/protocol/inbox.ts";
import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";

export type PostOutcome =
  | { readonly ok: true; readonly outcome: "delivered" | "duplicate" | "updated"; readonly report: InboxReport }
  | { readonly ok: false; readonly status: 422; readonly error: { readonly code: "report_too_long"; readonly message: string; readonly length: number; readonly max: number } }
  | { readonly ok: false; readonly status: 400; readonly error: { readonly code: "invalid_report"; readonly message: string } };

export interface InboxPeer { readonly id: string; readonly name: string; readonly url: string; readonly token: string }

/** Last cross-PC sync outcome for one peer, as /api/inbox/summary reports it: a refused or unreachable peer is visible, never silent. */
export interface InboxPeerSyncStatus {
  readonly peer_id: string;
  readonly peer_name: string;
  readonly state: "ok" | "failed";
  readonly cursor: number;
  readonly last_attempt_at: string;
  readonly last_success_at?: string;
  readonly error?: string;
}

interface InboxCursor { readonly host_id: string; readonly seq: number }

interface InboxDocument {
  version: 1;
  host_id: string;
  seq: number;
  reports: InboxReport[];
  cursors: Record<string, InboxCursor>;
}

const MAX_REPORTS = 2000;
const DEDUPE_WINDOW_MS = 60 * 60_000;
const QUEUE_FILE = "inbox-queue.json";
const PREFS_FILE = "inbox-prefs.json";

/** Recency key of one report version: a later in-place update beats the original report. */
function reportVersion(report: Pick<InboxReport, "updated_at" | "created_at">): string {
  return report.updated_at ?? report.created_at;
}

/**
 * Durable inbox shared by local CLI reports, reports synced from other PCs, and notification preferences.
 * Mutations are synchronous and atomic (temp file + rename), so one process cannot interleave a write.
 * A report's id is its global identity; imported reports keep their id and get a local monotonic seq so every
 * client can poll incrementally.
 */
export class InboxStore {
  private readonly path: string;
  private readonly queuePath: string;
  private readonly prefsPath: string;
  private doc: InboxDocument;
  private prefs: InboxNotifyPrefs = defaultInboxNotifyPrefs();
  private timer: ReturnType<typeof setInterval> | null = null;
  private syncing = false;
  private readonly syncState = new Map<string, InboxPeerSyncStatus>();
  private readonly hostId: string;
  private readonly peers: () => readonly InboxPeer[];
  private readonly pollMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onReport: ((report: InboxReport) => void) | null;
  private readonly onDelivered: ((report: InboxReport) => void) | undefined;

  constructor(stateDir: string, options: { peers?: () => readonly InboxPeer[]; pollMs?: number; fetch?: typeof fetch; onReport?: (report: InboxReport) => void; onDelivered?: (report: InboxReport) => void } = {}) {
    this.path = join(stateDir, "inbox.json");
    this.queuePath = join(stateDir, QUEUE_FILE);
    this.prefsPath = join(stateDir, PREFS_FILE);
    this.peers = options.peers ?? (() => []);
    this.fetchImpl = options.fetch ?? fetch;
    this.onReport = options.onReport ?? null;
    this.onDelivered = options.onDelivered;
    const envPoll = Number(process.env["OVIS_INBOX_POLL_MS"] ?? "");
    this.pollMs = Math.min(60_000, Math.max(1_000, options.pollMs ?? (Number.isFinite(envPoll) && envPoll > 0 ? envPoll : REPORT_DEFAULT_POLL_MS)));
    this.doc = this.read();
    // Backfill requirement links for history: a body naming its REQ id links to that card.
    let backfilled = false;
    this.doc.reports = this.doc.reports.map((item) => {
      if (item.requirement_id !== undefined) return item;
      const found = /\bREQ-[a-f0-9]{8}\b/.exec(item.body);
      if (found === null) return item;
      backfilled = true;
      return { ...item, requirement_id: found[0] };
    });
    // One requirement keeps one active notice: collapse duplicates left by an older build by keeping
    // the newest active report and archiving the rest (they stay in history, nothing is deleted).
    const activeIndex = new Map<string, number>();
    let collapsed = false;
    const collapsedAt = new Date().toISOString();
    for (let index = 0; index < this.doc.reports.length; index++) {
      const item = this.doc.reports[index]!;
      if (item.requirement_id === undefined || item.archived_at !== null) continue;
      const seen = activeIndex.get(item.requirement_id);
      if (seen === undefined) { activeIndex.set(item.requirement_id, index); continue; }
      const kept = this.doc.reports[seen]!;
      if (reportVersion(item) > reportVersion(kept)) {
        this.doc.reports[seen] = { ...kept, archived_at: collapsedAt };
        activeIndex.set(item.requirement_id, index);
      } else {
        this.doc.reports[index] = { ...item, archived_at: collapsedAt };
      }
      collapsed = true;
    }
    if (backfilled || collapsed) this.save();
    this.hostId = this.doc.host_id;
    this.prefs = this.readPrefs();
  }

  private read(): InboxDocument {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<InboxDocument>;
      if (parsed.version === 1 && typeof parsed.host_id === "string" && Array.isArray(parsed.reports)) {
        const reports = parsed.reports.filter(isInboxReport);
        const cursors: Record<string, InboxCursor> = {};
        if (typeof parsed.cursors === "object" && parsed.cursors !== null) {
          for (const [key, value] of Object.entries(parsed.cursors as Record<string, unknown>)) {
            if (typeof value === "object" && value !== null && typeof (value as InboxCursor).host_id === "string" && typeof (value as InboxCursor).seq === "number") {
              cursors[key] = { host_id: (value as InboxCursor).host_id, seq: (value as InboxCursor).seq };
            }
          }
        }
        return {
          version: 1, host_id: parsed.host_id,
          seq: typeof parsed.seq === "number" && parsed.seq >= 0 ? parsed.seq : reports.reduce((max, item) => Math.max(max, item.seq), 0),
          reports, cursors,
        };
      }
    } catch { /* missing or unreadable: start empty rather than fail the host; saves are atomic so a partial file cannot be from this store */ }
    return { version: 1, host_id: randomUUID(), seq: 0, reports: [], cursors: {} };
  }

  private readPrefs(): InboxNotifyPrefs {
    try {
      const parsed = inboxNotifyPrefsFrom(JSON.parse(readFileSync(this.prefsPath, "utf8")));
      if (parsed !== null) return parsed;
    } catch { /* defaults */ }
    return defaultInboxNotifyPrefs();
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.doc), { mode: 0o600 });
    renameSync(temp, this.path);
  }

  private savePrefs(): void {
    mkdirSync(dirname(this.prefsPath), { recursive: true });
    const temp = `${this.prefsPath}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.prefs), { mode: 0o600 });
    renameSync(temp, this.prefsPath);
  }

  post(rawInput: InboxReportInput, now = new Date()): PostOutcome {
    // One agent identity set: the catalog/discovered kinds Settings → Agents lists.
    // A hand-typed name that resolves to none of them is refused, never shown as an agent.
    const identity = resolveReportAgent(rawInput.ai_id ?? rawInput.ai);
    if (identity === null) {
      return { ok: false, status: 400, error: { code: "invalid_report", message: `Unknown agent "${rawInput.ai}": reports carry only agents Ovis discovers (Settings → Agents).` } };
    }
    if (rawInput.detail !== undefined && rawInput.detail.length > REPORT_DETAIL_MAX_CHARS) {
      return { ok: false, status: 400, error: { code: "invalid_report", message: `Long report detail is ${rawInput.detail.length} characters; the limit is ${REPORT_DETAIL_MAX_CHARS}.` } };
    }
    const parsed = reportInputFrom(rawInput);
    if (parsed === null) {
      return { ok: false, status: 400, error: { code: "invalid_report", message: "Invalid report fields: check body, detail, next_step (<= 80 chars) and http(s) links (<= 5)." } };
    }
    const input: InboxReportInput = {
      ...parsed, ai: identity.ai, ai_id: identity.ai_id,
      action: parsed.action || REPORT_NEEDS_ACTION_TYPES.has(parsed.type),
    };
    const jumpLabel = input.jump_label ?? REPORT_JUMP_LABEL;
    const length = reportVisibleLength({ ...input, jump_label: jumpLabel });
    if (length > REPORT_MAX_CHARS) {
      return {
        ok: false, status: 422,
        error: { code: "report_too_long", length, max: REPORT_MAX_CHARS, message: `报告可见文字 ${length} 字，超过 ${REPORT_MAX_CHARS} 字上限。请压缩机器、工作区、AI、正文和跳转文字后重发；不会截断保存。` },
      };
    }
    if (input.id !== undefined) {
      const existing = this.doc.reports.find((item) => item.id === input.id);
      if (existing) return { ok: true, outcome: "duplicate", report: existing };
    }
    if (input.dedupe_key !== undefined) {
      const since = now.getTime() - DEDUPE_WINDOW_MS;
      const existing = this.doc.reports.find((item) => item.dedupe_key === input.dedupe_key && item.archived_at === null && Date.parse(item.created_at) >= since);
      if (existing) return { ok: true, outcome: "duplicate", report: existing };
    }
    // One Team Desk requirement keeps one active notification: later reports update it in place
    // instead of stacking duplicates. Archiving the report releases the card for a fresh notice.
    if (input.requirement_id !== undefined) {
      const existing = this.doc.reports.find((item) => item.requirement_id === input.requirement_id && item.archived_at === null);
      if (existing !== undefined) {
        const updated = this.updateNotice(existing, input, jumpLabel, now);
        this.replace(updated);
        this.onReport?.(updated);
        this.notifyDelivered(updated);
        return { ok: true, outcome: "updated", report: updated };
      }
    }
    const report: InboxReport = {
      ...input,
      id: input.id ?? randomUUID(),
      jump_label: jumpLabel,
      origin_host: this.hostId,
      seq: ++this.doc.seq,
      created_at: now.toISOString(),
      read_at: null, handled_at: null, archived_at: null,
    };
    this.doc.reports.push(report);
    if (this.doc.reports.length > MAX_REPORTS) {
      const drop = this.doc.reports.length - MAX_REPORTS;
      const archived = this.doc.reports.map((item, index) => ({ item, index })).filter(({ item }) => item.archived_at !== null).slice(0, drop);
      const kill = new Set(archived.map(({ item }) => item.id));
      this.doc.reports = this.doc.reports.filter((item) => !kill.has(item.id));
    }
    this.save();
    this.onReport?.(report);
    this.notifyDelivered(report);
    return { ok: true, outcome: "delivered", report };
  }

  /**
   * Fold a later report into the requirement's one active notice: new content and structured fields,
   * fresh unread/pending state, a new seq so peers sync the update, and origin_host moved to this PC.
   */
  private updateNotice(existing: InboxReport, input: InboxReportInput, jumpLabel: string, now: Date): InboxReport {
    return {
      ...(input.dedupe_key === undefined ? {} : { dedupe_key: input.dedupe_key }),
      id: existing.id,
      machine: input.machine,
      ...(input.machine_id === undefined ? {} : { machine_id: input.machine_id }),
      workspace: input.workspace,
      ...(input.workspace_id === undefined ? {} : { workspace_id: input.workspace_id }),
      ...(input.project === undefined ? {} : { project: input.project }),
      ...(input.folder === undefined ? {} : { folder: input.folder }),
      ai: input.ai,
      ...(input.ai_id === undefined ? {} : { ai_id: input.ai_id }),
      ...(input.session_id === undefined ? {} : { session_id: input.session_id }),
      ...(input.pane_id === undefined ? {} : { pane_id: input.pane_id }),
      type: input.type,
      body: input.body,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      action: input.action,
      ...(input.next_step === undefined ? {} : { next_step: input.next_step }),
      ...(input.links === undefined ? {} : { links: input.links }),
      ...(input.requirement_id === undefined ? {} : { requirement_id: input.requirement_id }),
      jump_label: jumpLabel,
      origin_host: this.hostId,
      seq: ++this.doc.seq,
      created_at: existing.created_at,
      updated_at: now.toISOString(),
      read_at: null,
      handled_at: null,
      archived_at: null,
    };
  }

  private notifyDelivered(report: InboxReport): void {
    if (report.requirement_id === undefined || this.onDelivered === undefined) return;
    try { this.onDelivered(report); } catch { /* a timeline link must not turn a saved report into a failure */ }
  }

  private static needsAction(item: InboxReport): boolean { return item.action && item.handled_at === null; }

  list(filter: InboxFilter = {}): { reports: InboxReport[]; unread: number; pending: number; total: number } {
    const visible = this.doc.reports.filter((item) => filter.include_archived === true || item.archived_at === null);
    const query = filter.q?.trim().toLowerCase();
    const matched = visible.filter((item) => {
      if (filter.id !== undefined && item.id !== filter.id) return false;
      const read = item.read_at !== null;
      if (filter.view === "unread" && read) return false;
      if (filter.view === "pending" && !reportIsPending(item)) return false;
      if (filter.machine !== undefined && item.machine !== filter.machine && item.machine_id !== filter.machine) return false;
      if (filter.workspace !== undefined && item.workspace !== filter.workspace && item.workspace_id !== filter.workspace) return false;
      if (filter.ai !== undefined && item.ai !== filter.ai) return false;
      if (filter.type !== undefined && item.type !== filter.type) return false;
      if (filter.requirement_id !== undefined && item.requirement_id !== filter.requirement_id) return false;
      if (query !== undefined && query !== "") {
        const haystack = `${item.id}\n${item.body}\n${item.detail ?? ""}\n${item.machine}\n${item.machine_id ?? ""}\n${item.workspace}\n${item.project ?? ""}\n${item.folder ?? ""}\n${item.ai}\n${item.type}\n${item.requirement_id ?? ""}`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    }).sort((a, b) => filter.view === "pending"
      ? reportPriority(b) - reportPriority(a) || b.seq - a.seq
      : filter.order === "oldest" ? a.seq - b.seq : b.seq - a.seq);
    const offset = filter.offset !== undefined && Number.isSafeInteger(filter.offset) && filter.offset > 0 ? filter.offset : 0;
    const limit = filter.limit !== undefined && Number.isSafeInteger(filter.limit) && filter.limit > 0 ? filter.limit : undefined;
    const reports = limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + limit);
    return {
      reports,
      unread: visible.filter((item) => item.read_at === null).length,
      pending: visible.filter(reportIsPending).length,
      total: matched.length,
    };
  }

  summary(): { unread: number; pending: number; needs_action: number; last_seq: number; sync: InboxPeerSyncStatus[] } {
    const visible = this.doc.reports.filter((item) => item.archived_at === null);
    const pending = visible.filter(reportIsPending).length;
    return {
      unread: visible.filter((item) => item.read_at === null).length,
      pending,
      needs_action: visible.filter((item) => InboxStore.needsAction(item)).length,
      last_seq: this.doc.seq,
      sync: [...this.syncState.values()],
    };
  }

  find(id: string): InboxReport | undefined { return this.doc.reports.find((item) => item.id === id); }

  /** Read and handled are independent: setting one never changes the other. */
  mark(id: string, patch: { read?: boolean; handled?: boolean; archived?: boolean }, now = new Date()): InboxReport | null {
    const report = this.find(id);
    if (!report) return null;
    const stamp = now.toISOString();
    const updated: InboxReport = {
      ...report,
      read_at: patch.read === undefined ? report.read_at : patch.read ? report.read_at ?? stamp : null,
      handled_at: patch.handled === undefined ? report.handled_at : patch.handled ? report.handled_at ?? stamp : null,
      archived_at: patch.archived === undefined ? report.archived_at : patch.archived ? report.archived_at ?? stamp : null,
    };
    this.replace(updated);
    return updated;
  }

  markAllRead(now = new Date()): number {
    const stamp = now.toISOString();
    let changed = 0;
    this.doc.reports = this.doc.reports.map((item) => {
      if (item.read_at !== null || item.archived_at !== null) return item;
      changed++;
      return { ...item, read_at: stamp };
    });
    if (changed > 0) this.save();
    return changed;
  }

  // Marks and same-requirement updates replace the object, even when id, seq and timestamps match.
  // Restarting the Host invalidates outstanding confirmation dialogs as well.
  private readonly revisions = new WeakMap<InboxReport, string>();
  deletionRef(report: InboxReport): string {
    const revision = this.revisions.get(report) ?? randomUUID();
    this.revisions.set(report, revision);
    return revision;
  }

  removeReadRefs(refs: ReadonlySet<string>): number {
    const previous = this.doc.reports;
    const kept = previous.filter(item => item.read_at === null || !refs.has(this.revisions.get(item) ?? ""));
    if (kept.length === previous.length) return 0;
    this.doc.reports = kept;
    try { this.save(); } catch (error) { this.doc.reports = previous; throw error; }
    return previous.length - kept.length;
  }

  remove(id: string): boolean {
    const before = this.doc.reports.length;
    this.doc.reports = this.doc.reports.filter((item) => item.id !== id);
    if (this.doc.reports.length === before) return false;
    this.save();
    return true;
  }

  /** Bulk delete: removes every report whose id is listed and returns how many were actually removed. */
  removeMany(ids: Iterable<string>): number {
    const kill = new Set(ids);
    if (kill.size === 0) return 0;
    const before = this.doc.reports.length;
    this.doc.reports = this.doc.reports.filter((item) => !kill.has(item.id));
    const removed = before - this.doc.reports.length;
    if (removed > 0) this.save();
    return removed;
  }

  /** Clear read: removes every report already marked read (archived or not); unread reports stay. */
  removeRead(): number {
    const before = this.doc.reports.length;
    this.doc.reports = this.doc.reports.filter((item) => item.read_at === null);
    const removed = before - this.doc.reports.length;
    if (removed > 0) this.save();
    return removed;
  }

  preferences(): InboxNotifyPrefs { return this.prefs; }

  setPreferences(prefs: InboxNotifyPrefs): InboxNotifyPrefs {
    this.prefs = prefs;
    this.savePrefs();
    return this.prefs;
  }

  /** Incremental export of this PC's own reports only; imported reports are not echoed back. */
  syncSince(after: number): { reports: InboxReport[]; cursor: number; host_id: string } {
    const reports = this.doc.reports.filter((item) => item.origin_host === this.hostId && item.seq > after).sort((a, b) => a.seq - b.seq);
    return { reports, cursor: this.doc.seq, host_id: this.hostId };
  }

  importReports(reports: readonly InboxReport[]): { added: number; duplicate: number; updated: number } {
    const imported: InboxReport[] = [];
    let added = 0;
    let duplicate = 0;
    let updated = 0;
    const archivedAt = new Date().toISOString();
    for (const report of reports) {
      if (!isInboxReport(report)) { duplicate++; continue; }
      const existingIndex = this.doc.reports.findIndex((item) => item.id === report.id);
      if (existingIndex >= 0) {
        const existing = this.doc.reports[existingIndex]!;
        // A notice updated in place on its origin PC arrives again with the same id and a newer updated_at.
        if (reportVersion(report) <= reportVersion(existing)) { duplicate++; continue; }
        const local: InboxReport = { ...report, seq: ++this.doc.seq, read_at: null, handled_at: null, archived_at: null };
        this.doc.reports[existingIndex] = local;
        this.onReport?.(local);
        imported.push(local);
        updated++;
        continue;
      }
      // Importing never creates a second active notice for one requirement: the newer report wins.
      if (report.requirement_id !== undefined && report.archived_at === null) {
        const active = this.doc.reports.filter((item) => item.requirement_id === report.requirement_id && item.archived_at === null);
        if (active.some((item) => reportVersion(item) >= reportVersion(report))) { duplicate++; continue; }
        if (active.length > 0) {
          const stale = new Set(active.map((item) => item.id));
          this.doc.reports = this.doc.reports.map((item) => stale.has(item.id) ? { ...item, archived_at: archivedAt } : item);
        }
      }
      const local: InboxReport = { ...report, seq: ++this.doc.seq };
      this.doc.reports.push(local);
      this.onReport?.(local);
      imported.push(local);
      added++;
    }
    if (added > 0 || updated > 0) this.save();
    for (const report of imported) this.notifyDelivered(report);
    return { added, duplicate, updated };
  }

  /** Reports newer than `after` in local seq order that should raise a desktop notification under the stored preferences. */
  notificationsSince(after: number): { reports: InboxReport[]; cursor: number } {
    const reports = this.doc.reports
      .filter((item) => item.seq > after && item.archived_at === null && inboxNotifyAllowed(this.prefs, item))
      .sort((a, b) => a.seq - b.seq);
    return { reports, cursor: this.doc.seq };
  }

  /** Reports written by `ovis report` while the host was down: deliver them now, at most once each (their ids dedupe). */
  drainQueue(): number {
    if (!existsSync(this.queuePath)) return 0;
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(this.queuePath, "utf8")); } catch { return 0; }
    const items = Array.isArray(raw) ? raw : typeof raw === "object" && raw !== null && Array.isArray((raw as { items?: unknown }).items) ? (raw as { items: unknown[] }).items : [];
    let delivered = 0;
    for (const item of items) {
      const input = reportInputFrom(item);
      if (input === null) continue;
      const outcome = this.post(input);
      if (outcome.ok) delivered++;
    }
    try { rmSync(this.queuePath, { force: true }); } catch { /* next start tries again */ }
    return delivered;
  }

  private replace(report: InboxReport): void {
    this.doc.reports = this.doc.reports.map((item) => item.id === report.id ? report : item);
    this.save();
  }

  startSync(): void {
    this.drainQueue();
    if (this.timer !== null) return;
    this.timer = setInterval(() => { void this.syncPeers(); }, this.pollMs);
    this.timer.unref?.();
    void this.syncPeers();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private async fetchSync(peer: InboxPeer, after: number): Promise<{ reports: InboxReport[]; cursor: number; host_id: string }> {
    const response = await this.fetchImpl(`${peer.url}/api/inbox/sync?after=${after}`, {
      headers: { authorization: `Bearer ${peer.token}` }, signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) throw new Error(`http_${response.status}`);
    const body = await response.json() as { reports?: unknown; cursor?: unknown; host_id?: unknown };
    if (!Array.isArray(body.reports) || typeof body.cursor !== "number" || !Number.isSafeInteger(body.cursor) || typeof body.host_id !== "string") {
      throw new Error("invalid_sync_response");
    }
    return body as { reports: InboxReport[]; cursor: number; host_id: string };
  }

  private recordSync(peer: InboxPeer, state: "ok" | "failed", cursor: number, error?: string): void {
    const previous = this.syncState.get(peer.id);
    const now = new Date().toISOString();
    this.syncState.set(peer.id, {
      peer_id: peer.id, peer_name: peer.name, state, cursor, last_attempt_at: now,
      ...(state === "ok" ? { last_success_at: now } : previous?.last_success_at === undefined ? {} : { last_success_at: previous.last_success_at }),
      ...(error === undefined ? {} : { error }),
    });
    // one log line per transition, never one per poll: a peer refusing sync (401) must be diagnosable without spamming
    if (state === "failed" && (previous?.state !== "failed" || previous.error !== error)) {
      console.warn(`inbox_sync_failed peer=${peer.id} error=${error ?? "unknown"}`);
    } else if (state === "ok" && previous?.state === "failed") {
      console.warn(`inbox_sync_recovered peer=${peer.id} cursor=${cursor}`);
    }
  }

  /** Pull each connected peer's reports after its durable cursor; failure backs off until the next poll without losing the cursor. */
  async syncPeers(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const peers = this.peers();
      for (const id of this.syncState.keys()) if (!peers.some((peer) => peer.id === id)) this.syncState.delete(id);
      for (const peer of peers) {
        const known = Object.entries(this.doc.cursors).filter(([key]) => key.startsWith(`${peer.id}:`));
        const current = known.length === 1 ? known[0]![1] : undefined;
        let after = current?.seq ?? 0;
        try {
          let body = await this.fetchSync(peer, after);
          let reset = false;
          if (after > 0 && (body.host_id !== current?.host_id || body.cursor < after)) {
            // The peer's store was reset or replaced: its reports at or below the old cursor were filtered out of
            // that answer, so pull from the start once; import dedupes by report id, so nothing doubles.
            body = await this.fetchSync(peer, 0);
            after = 0;
            reset = true;
          }
          const key = `${peer.id}:${body.host_id}`;
          const baseline = !reset && current?.host_id === body.host_id ? after : 0;
          const added = this.importReports(body.reports);
          const next = Math.max(baseline, body.cursor);
          const changed = current?.host_id !== body.host_id || current?.seq !== next || known.length !== 1;
          if (changed) {
            for (const [oldKey] of known) delete this.doc.cursors[oldKey];
            this.doc.cursors[key] = { host_id: body.host_id, seq: next };
            this.save();
          } else if (added.added + added.updated > 0) {
            this.save();
          }
          this.recordSync(peer, "ok", next);
        } catch (error) {
          // next poll retries from the last durable cursor; the failure stays visible in summary().sync
          const message = error instanceof Error ? error.message : String(error);
          this.recordSync(peer, "failed", after, message.slice(0, 200));
        }
      }
    } finally { this.syncing = false; }
  }
}

