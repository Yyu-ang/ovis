/**
 * The work-cluster overview page (#64), opened at `?overview=1` like the inbox and team pages:
 * left, the cluster canvas (ClusterCanvas); right, what the selected session, workspace or cluster is.
 * The live page reads the host roster. Tests can supply an isolated overview and write API.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, Folder, LayoutGrid, Lock, Plus, Send, X } from "lucide-react";
import {
  SESSION_STATUSES,
  UNASSIGNED_ID,
  addCluster,
  browserDraftStorage,
  buildBoard,
  clusterApiHttp,
  changedAssignments,
  clusterCommandHttp,
  commandFailureReason,
  sessionStatusLabel,
  describeSelection,
  effectiveClusterId,
  jumpLinkForSession,
  moveSession,
  moveWorkspace,
  orderedClusters,
  saveDraft,
  sessionIndex,
  type Assignment,
  type BoardStats,
  type BoardWorkspaceGroup,
  type Cluster,
  type ClusterCommandApi,
  type ClusterWriteApi,
  type DraftStorage,
  type Overview,
  type OverviewDetail,
  type OverviewSelection,
  type OverviewWrite,
  type SessionStatus,
} from "../lib/clusterOverview.ts";
import { t } from "../lib/i18n.ts";
import { ClusterCanvas } from "./ClusterCanvas.tsx";
import "./ClusterOverviewPage.css";

export interface ClusterOverviewPageProps {
  /** a given overview bypasses live loading and polling */
  readonly overview?: Overview;
  readonly writeApi?: ClusterWriteApi;
  readonly commandApi?: ClusterCommandApi;
  readonly storage?: DraftStorage | null;
  /** the clock moves and new assignments are stamped with; injectable for tests */
  readonly now?: () => string;
}

type SaveState = "idle" | "saving" | "saved" | "failed";

function saveLabel(state: SaveState): string {
  if (state === "saving") return t("Saving…|cluster overview");
  if (state === "failed") return t("Could not reach the data layer; kept locally");
  return t("All changes saved");
}

function detailKindLabel(kind: OverviewDetail["kind"]): string {
  if (kind === "session") return t("Session");
  if (kind === "workspace") return t("Workspace");
  return t("Cluster");
}

function formatWhen(value: string | null): string {
  if (value === null || value === "") return "—";
  const at = Date.parse(value);
  if (Number.isNaN(at)) return value;
  return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function StatsRow({ stats }: { readonly stats: BoardStats }) {
  return (
    <div className="ov-detail-stats">
      {SESSION_STATUSES.map((status) => (
        <span key={status} className={`ov-count ov-status-${status}`}>
          <i className="ov-dot" aria-hidden="true" />
          {sessionStatusLabel(status)} {stats.byStatus[status]}
        </span>
      ))}
    </div>
  );
}

function DetailPanel({ detail, status }: { readonly detail: OverviewDetail; readonly status: SessionStatus | null }) {
  return (
    <div className="ov-detail" data-testid="ov-detail">
      <div className="ov-detail-head">
        <span className="ov-detail-kind">{detailKindLabel(detail.kind)}</span>
        {status !== null && <span className={`ov-detail-status ov-status-${status}`} data-testid="ov-detail-status"><i className="ov-dot" aria-hidden="true" />{sessionStatusLabel(status)}</span>}
      </div>
      <h2 className="ov-detail-title" data-testid="ov-detail-title">{detail.title}</h2>
      {detail.sessionCount > 1 && <div className="ov-detail-count">{t("{count} sessions", { count: detail.sessionCount })}</div>}
      <StatsRow stats={detail.statusCounts} />

      <dl className="ov-fields">
        <dt>{t("Machine")}</dt>
        <dd data-testid="ov-detail-machine">{detail.machineNames.join(", ") || "—"}</dd>
        <dt>{detail.kind === "cluster" ? t("Workspaces here") : t("Workspace")}</dt>
        <dd data-testid="ov-detail-workspace">{detail.workspaceNames.join(", ") || "—"}</dd>
        <dt>{t("Cluster")}</dt>
        <dd data-testid="ov-detail-cluster">{detail.clusterNames.join(", ") || "—"}</dd>
        <dt>{t("Last activity")}</dt>
        <dd data-testid="ov-detail-activity">{formatWhen(detail.lastActivity)}</dd>
        <dt>{t("Blocked reason")}</dt>
        <dd data-testid="ov-detail-blocked">
          {detail.blockedReasons.length === 0 ? t("None") : (
            <ul className="ov-reasons">{detail.blockedReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
          )}
        </dd>
        <dt>{t("Latest report")}</dt>
        <dd data-testid="ov-detail-report">{detail.latestReport ?? "—"}</dd>
      </dl>

      {detail.kind === "session" && (
        <div className="ov-assignment" data-testid="ov-detail-assignment">
          <span>{t("Source: {source}", { source: detail.source ?? "—" })}</span>
          {detail.locked === true && <span className="ov-lock-tag"><Lock size={11} aria-hidden="true" />{t("Locked by hand")}</span>}
          {detail.suggestion !== null && (
            <p className="ov-suggestion">{t("Agent suggests “{reason}”", { reason: detail.suggestion.reason })}</p>
          )}
        </div>
      )}
    </div>
  );
}

function Legend({ overview }: { readonly overview: Overview }) {
  return (
    <div className="ov-legend" data-testid="ov-legend">
      <h2 className="ov-legend-title">{t("Select something on the canvas")}</h2>
      <p className="ov-legend-copy">
        {t("Click a session, a workspace box or a cluster to see its machine, status, recent activity, blocked reason and latest report here. Drag a session or a workspace box onto another cluster to move it; right-click a session for its actions.")}
      </p>
      <div className="ov-legend-statuses">
        {SESSION_STATUSES.map((status) => (
          <span key={status} className={`ov-legend-row ov-status-${status}`}>
            <i className="ov-dot" aria-hidden="true" />
            {sessionStatusLabel(status)}
          </span>
        ))}
      </div>
      <p className="ov-legend-foot">{t("{machines} machines · {clusters} clusters", { machines: overview.machines.length, clusters: overview.clusters.length })}</p>
    </div>
  );
}

export function ClusterOverviewPage({
  overview: provided, writeApi = clusterApiHttp, commandApi, storage, now = () => new Date().toISOString(),
}: ClusterOverviewPageProps = {}) {
  const persists = provided === undefined;
  const draftStorage = persists ? (storage === undefined ? browserDraftStorage() : storage) : null;
  const [overview, setOverview] = useState<Overview>(() => provided ?? { clusters: [], assignments: [], machines: [] });
  const [source, setSource] = useState<"fixture" | "loading" | "live" | "failed">(persists ? "loading" : "fixture");
  const [reload, setReload] = useState(0);
  const revision = useRef(0);
  const unsaved = useRef(false);
  const commands: ClusterCommandApi | null = commandApi ?? (source === "live" ? clusterCommandHttp : null);
  const [selection, setSelection] = useState<OverviewSelection>(null);
  const [menu, setMenu] = useState<({ x: number; y: number } & ({ sessionId: string } | { group: BoardWorkspaceGroup })) | null>(null);
  const [instruction, setInstruction] = useState<{ sessionId: string; text: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [clusterName, setClusterName] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const pendingWrites = useRef(0);
  const overviewRef = useRef(overview);
  overviewRef.current = overview;

  useEffect(() => { document.title = t("Cluster overview · Ovis"); }, []);

  // A failed or slow host must never leave synthetic sessions on the production canvas.
  // One request at a time. A move made since it started owns the newer revision.
  useEffect(() => {
    if (!persists) return;
    let live = true;
    let reading = false;
    const refresh = async () => {
      if (reading || pendingWrites.current || unsaved.current) return;
      reading = true;
      const before = revision.current;
      try {
        if (!writeApi.fetchOverview) throw new Error("Missing overview route");
        const remote = await writeApi.fetchOverview();
        if (!live || before !== revision.current) return;
        const sessions = sessionIndex(remote);
        setOverview(remote);
        setSource("live");
        setSelection(current => current && describeSelection(remote, current) === null ? null : current);
        setMenu(current => current && ("group" in current || !sessions.has(current.sessionId)) ? null : current);
        setInstruction(current => current && !sessions.has(current.sessionId) ? null : current);
      } catch {
        if (live && before === revision.current) setSource("failed");
      } finally {
        reading = false;
      }
    };
    const whenVisible = () => { if (document.visibilityState !== "hidden") void refresh(); };
    void refresh();
    const timer = setInterval(whenVisible, 15_000);
    window.addEventListener("focus", whenVisible);
    document.addEventListener("visibilitychange", whenVisible);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener("focus", whenVisible);
      document.removeEventListener("visibilitychange", whenVisible);
    };
  }, [persists, writeApi, reload]);

  useEffect(() => {
    if (menu === null) return;
    const close = (): void => setMenu(null);
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") setMenu(null); };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("pointerdown", close); window.removeEventListener("keydown", onKey); };
  }, [menu]);

  const board = useMemo(() => buildBoard(overview), [overview]);
  const detail = useMemo(() => describeSelection(overview, selection), [overview, selection]);

  /** What the data layer answered, folded back into the page's own state. */
  const reconcile = (outcome: SaveOutcome): void => {
    const current = overviewRef.current;
    let next = current;
    for (const rename of outcome.renames ?? []) {
      if (rename.to === undefined || rename.to === null) continue;
      next = {
        ...next,
        clusters: next.clusters.map((cluster) => cluster.id === rename.from ? rename.to : cluster),
        assignments: next.assignments.map((assignment) => assignment.clusterId === rename.from ? { ...assignment, clusterId: rename.to.id } : assignment),
      };
    }
    if (outcome.assignments !== undefined && outcome.assignments.length > 0) {
      const saved = new Map(outcome.assignments.map((assignment) => [assignment.sessionId, assignment]));
      next = { ...next, assignments: next.assignments.map((assignment) => saved.get(assignment.sessionId) ?? assignment) };
    }
    if (next !== current) {
      setOverview(next);
      overviewRef.current = next;
      saveDraft(draftStorage, next);
    }
    if (outcome.renames?.length) setSelection(selected => {
      if (selected?.kind !== "cluster") return selected;
      const renamed = outcome.renames?.find(rename => rename.from === selected.clusterId);
      return renamed ? { kind: "cluster", clusterId: renamed.to.id } : selected;
    });
  };

  // Never overlap optimistic writes: a late reply could replace a more recent move,
  // or a move could reach the host with a new cluster's temporary client-side id.
  const editingDisabled = saveState === "saving" || saveState === "failed";
  const runWrites = (writes: OverviewWrite[]): void => {
    if (writes.length === 0) return;
    revision.current++;
    pendingWrites.current += 1;
    if (!unsaved.current) setSaveState("saving");
    const assignments = writes.flatMap((write) => write.kind === "assignment" ? [write.assignment] : []);
    const clusters = writes.flatMap((write) => write.kind === "cluster" ? [write.cluster] : []);
    const jobs: Promise<SaveOutcome>[] = [];
    if (assignments.length > 0) {
      if (assignments.length > 1 && writeApi.saveAssignments !== undefined) {
        jobs.push(writeApi.saveAssignments(assignments).then((saved) => ({ assignments: saved })));
      } else {
        jobs.push(Promise.all(assignments.map((assignment) => writeApi.saveAssignment(assignment))).then((saved) => ({ assignments: saved })));
      }
    }
    for (const cluster of clusters) {
      const localId = cluster.id;
      jobs.push(writeApi.saveCluster(cluster).then((saved) => ({ renames: [{ from: localId, to: saved }] })));
    }
    void Promise.all(jobs)
      .then((outcomes) => {
        reconcile({
          assignments: outcomes.flatMap((outcome) => outcome.assignments ?? []),
          renames: outcomes.flatMap((outcome) => outcome.renames ?? []),
        });
        pendingWrites.current -= 1;
        if (pendingWrites.current === 0 && !unsaved.current) setSaveState("saved");
      })
      .catch(() => {
        pendingWrites.current -= 1;
        unsaved.current = true;
        setSaveState("failed");
        setNotice(t("Could not reach the data layer; the change is kept on this page."));
      });
  };

  const apply = (next: Overview, extra: OverviewWrite[] = []): void => {
    if (next === overview) return;
    const moves: OverviewWrite[] = changedAssignments(overview, next).map((assignment) => ({ kind: "assignment", assignment }));
    overviewRef.current = next;
    setOverview(next);
    saveDraft(draftStorage, next);
    runWrites([...moves, ...extra]);
  };

  const moveSessionToColumn = (sessionId: string, toColumn: string): void => {
    if (pendingWrites.current || unsaved.current) return;
    const before = overview;
    const next = moveSession(before, sessionId, toColumn === UNASSIGNED_ID ? null : toColumn, now());
    if (next === before) return;
    setNotice(null);
    setSelection({ kind: "session", sessionId });
    apply(next);
  };

  const moveWorkspaceToColumn = (workspaceId: string, fromColumn: string, toColumn: string): void => {
    if (pendingWrites.current || unsaved.current) return;
    const before = overview;
    const from = fromColumn === UNASSIGNED_ID ? null : fromColumn;
    const to = toColumn === UNASSIGNED_ID ? null : toColumn;
    const next = moveWorkspace(before, workspaceId, from, to, now());
    if (next === before) return;
    setNotice(null);
    setSelection({ kind: "workspace", workspaceId });
    apply(next);
  };

  const createCluster = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (pendingWrites.current || unsaved.current) return;
    const { overview: next, cluster } = addCluster(overview, clusterName);
    if (next === overview) return;
    setNotice(null);
    overviewRef.current = next;
    setOverview(next);
    saveDraft(draftStorage, next);
    runWrites([{ kind: "cluster", cluster }]);
    setClusterName("");
    setCreating(false);
    setSelection({ kind: "cluster", clusterId: cluster.id });
  };

  const deleteCluster = async (cluster: Cluster) => {
    if (!writeApi.deleteCluster || pendingWrites.current || unsaved.current || typeof window.confirm !== "function") return;
    if (!window.confirm(t("Delete cluster “{cluster}”? Its sessions will move to Unassigned and stay open.", { cluster: cluster.name }))) return;
    revision.current++;
    pendingWrites.current++;
    setSource("loading");
    try {
      await writeApi.deleteCluster(cluster.id);
      setNotice(null);
      setSelection(null);
      setSaveState("saved");
    } catch {
      setNotice(t("Could not delete the cluster."));
    } finally {
      pendingWrites.current--;
      setReload(n => n + 1);
    }
  };

  const jumpToSession = (sessionId: string): void => {
    const link = jumpLinkForSession(overview, sessionId);
    if (link === null) { setNotice(t("That session is no longer on the canvas.")); return; }
    window.history.pushState(window.history.state, "", `${window.location.pathname}${link}${window.location.hash}`);
    window.dispatchEvent(new CustomEvent("ovis:open-main"));
  };

  const sendInstruction = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (instruction === null) return;
    if (!sessionIndex(overview).has(instruction.sessionId)) return;
    const text = instruction.text.trim();
    if (text === "") return;
    const sessionId = instruction.sessionId;
    if (commands === null) {
      setNotice(t("Fixture mode: the instruction was not sent because no host is connected."));
      setInstruction(null);
      return;
    }
    void commands.sendInstruction(sessionId, text)
      .then(() => setNotice(t("Instruction sent to the session.")))
      .catch((error: unknown) => {
        const { code, detail } = commandFailureReason(error);
        const reason = code === "session_not_found"
          ? t("The session is closed or no longer open.")
          : code === "machine_offline"
            ? t("The PC with this session is offline. Nothing was sent.")
            : code === "machine_timeout"
              ? t("The PC did not answer in time; the instruction may not have been sent.")
              : code === "read_only"
                ? t("This device can only watch.")
                : code === "delivery_unknown"
                  ? t("The session did not confirm the instruction; check the terminal before sending again.")
                  : code === "delivery_failed"
                    ? t("The host did not confirm the instruction.")
                    : detail !== ""
                      ? detail
                      : t("The host refused the instruction.");
        setNotice(t("Could not send the instruction: {reason}", { reason }));
      })
      .finally(() => setInstruction(null));
  };

  if (source === "loading" || source === "failed") return (
    <div className="ov-page" data-testid="cluster-page">
      <header className="ov-top">
        <h1>{t("Cluster overview")}</h1>
        <span role="status" data-testid="ov-source" data-source={source}>
          {source === "loading" ? t("Loading…") : t("Could not load the cluster overview.")}
        </span>
        {source === "failed" && (
          <button type="button" className="ov-new" data-testid="ov-retry" onClick={() => {
            setSource("loading");
            setReload(n => n + 1);
          }}>{t("Retry")}</button>
        )}
      </header>
    </div>
  );

  const chosenCluster = selection?.kind === "cluster" ? overview.clusters.find(cluster => cluster.id === selection.clusterId) : undefined;
  const proposed = detail?.suggestion?.clusterId;
  const target = proposed === UNASSIGNED_ID ? t("Unassigned") : overview.clusters.find(cluster => cluster.id === proposed)?.name;
  const menuSession = menu === null || "group" in menu ? null : sessionIndex(overview).get(menu.sessionId)?.session ?? null;
  const menuLeft = menu === null ? 0 : Math.min(menu.x, Math.max(8, (typeof window === "undefined" ? 800 : window.innerWidth) - 232));
  const menuTop = menu === null ? 0 : Math.min(menu.y, Math.max(8, (typeof window === "undefined" ? 600 : window.innerHeight) - ("group" in menu ? 328 : 168)));

  return (
    <div className="ov-page" data-testid="cluster-page">
      <header className="ov-top">
        <div className="ov-brand">
          <span className="ov-brand-mark" aria-hidden="true"><LayoutGrid size={17} /></span>
          <div className="ov-brand-text">
            <h1>{t("Cluster overview")}</h1>
            <p>{t("Work sessions grouped by cluster, across every machine")}</p>
          </div>
        </div>
        <div className="ov-top-actions">
          <span className={`ov-source ov-source-${source}`} data-testid="ov-source" data-source={source}>{source === "live" ? t("Live overview") : t("Fixture overview")}</span>
          <span className={`ov-save ov-save-${saveState}`} data-testid="ov-save-state" data-state={saveState}>{saveLabel(saveState)}</span>
          {saveState === "failed" && persists && (
            <button type="button" className="ov-new" onClick={() => {
              if (pendingWrites.current || typeof window.confirm !== "function" || !window.confirm(t("Discard unsaved changes and reload the overview?"))) return;
              unsaved.current = false;
              setNotice(null);
              setSaveState("idle");
              setSource("loading");
              setReload(n => n + 1);
            }}>{t("Refresh")}</button>
          )}
          {creating ? (
            <form className="ov-new-form" onSubmit={createCluster}>
              <input
                className="ov-new-input"
                data-testid="ov-new-cluster-input"
                value={clusterName}
                onChange={(event) => setClusterName(event.target.value)}
                placeholder={t("Cluster name")}
                aria-label={t("New cluster name")}
                autoFocus
                maxLength={60}
              />
              <button type="submit" className="ov-new-submit" data-testid="ov-new-cluster-submit" disabled={editingDisabled}>{t("Create")}</button>
              <button type="button" className="ov-new-cancel" onClick={() => { setCreating(false); setClusterName(""); }} aria-label={t("Cancel new cluster")}><X size={13} /></button>
            </form>
          ) : (
            <button type="button" className="ov-new" data-testid="ov-new-cluster" disabled={editingDisabled} onClick={() => setCreating(true)}>
              <Plus size={14} aria-hidden="true" />{t("New cluster")}
            </button>
          )}
        </div>
      </header>

      {notice !== null && (
        <div className="ov-notice" role="status" data-testid="ov-notice">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label={t("Dismiss notice|cluster overview")}><X size={12} /></button>
        </div>
      )}

      <div className="ov-body">
        <main className="ov-main" onDragStartCapture={event => {
          if (editingDisabled) { event.preventDefault(); event.stopPropagation(); }
        }}>
          <ClusterCanvas
            board={board}
            selection={selection}
            onSelect={setSelection}
            onMoveSession={moveSessionToColumn}
            onMoveWorkspace={moveWorkspaceToColumn}
            onWorkspaceMenu={(group, at) => setMenu({ group, ...at })}
            onSessionMenu={(sessionId, at) => setMenu({ sessionId, x: at.x, y: at.y })}
          />
        </main>

        <aside className="ov-side" data-testid="ov-sidebar">
          {instruction !== null ? (
            <form className="ov-composer" onSubmit={sendInstruction} data-testid="ov-instruction-form">
              <label className="ov-composer-label" htmlFor="ov-instruction-text">
                {t("Send an instruction to")} <strong>{sessionIndex(overview).get(instruction.sessionId)?.session.title ?? instruction.sessionId}</strong>
              </label>
              <textarea
                id="ov-instruction-text"
                className="ov-composer-text"
                data-testid="ov-instruction-text"
                value={instruction.text}
                onChange={(event) => setInstruction({ sessionId: instruction.sessionId, text: event.target.value })}
                rows={4}
                placeholder={t("e.g. Re-run the failing tests and report back")}
                autoFocus
              />
              <div className="ov-composer-actions">
                <button type="submit" className="ov-composer-send" data-testid="ov-instruction-send" disabled={instruction.text.trim() === ""}>
                  <Send size={13} aria-hidden="true" />{t("Send")}
                </button>
                <button type="button" className="ov-composer-cancel" onClick={() => setInstruction(null)}>{t("Cancel")}</button>
              </div>
            </form>
          ) : null}

          {detail === null ? <Legend overview={overview} /> : <DetailPanel detail={detail} status={detail.status} />}

          {chosenCluster && source === "live" && writeApi.deleteCluster && (
            <div className="ov-actions">
              <button type="button" className="ov-action" data-testid="ov-delete-cluster"
                disabled={editingDisabled} onClick={() => { void deleteCluster(chosenCluster); }}>
                {t("Delete cluster")}
              </button>
            </div>
          )}
          {selection?.kind === "session" && (
            <div className="ov-actions">
              <button type="button" className="ov-action" onClick={() => jumpToSession(selection.sessionId)}>
                <ArrowUpRight size={13} aria-hidden="true" />{t("Jump to session|cluster overview")}
              </button>
              <button type="button" className="ov-action" onClick={() => setInstruction({ sessionId: selection.sessionId, text: "" })}>
                <Send size={13} aria-hidden="true" />{t("Send instruction")}
              </button>
              {target && proposed && proposed !== (effectiveClusterId(overview, selection.sessionId) ?? UNASSIGNED_ID) && (
                <button type="button" className="ov-action" data-testid="ov-accept-suggestion"
                  disabled={editingDisabled} onClick={() => moveSessionToColumn(selection.sessionId, proposed)}>
                  {t("Accept suggestion and move to {cluster}", { cluster: target })}
                </button>
              )}
              <label className="ov-move-field">
                <span>{t("Move to")}</span>
                <select
                  className="ov-move-select"
                  data-testid="ov-move-select" disabled={editingDisabled}
                  value={effectiveClusterId(overview, selection.sessionId) ?? UNASSIGNED_ID}
                  onChange={(event) => moveSessionToColumn(selection.sessionId, event.target.value)}
                >
                  <option value={UNASSIGNED_ID}>{t("Unassigned")}</option>
                  {orderedClusters(overview).map((cluster) => <option key={cluster.id} value={cluster.id}>{cluster.name}</option>)}
                </select>
              </label>
            </div>
          )}
        </aside>
      </div>

      {menu !== null && (
        <div
          className="ov-menu"
          data-testid="ov-context-menu"
          style={{ left: `${menuLeft}px`, top: `${menuTop}px` }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {"group" in menu ? (
            <>
              <div className="ov-menu-head">{t("Choose a session")}</div>
              {menu.group.sessions.map(({ session }) => (
                <button key={session.id} type="button" className="ov-menu-item" data-testid="ov-menu-session"
                  onClick={() => setMenu({ sessionId: session.id, x: menu.x, y: menu.y })}>{session.title}</button>
              ))}
            </>
          ) : (
            <>
              <div className="ov-menu-head">{menuSession?.title ?? t("Session")}</div>
              <button type="button" className="ov-menu-item" data-testid="ov-menu-jump" onClick={() => { const id = menu.sessionId; setMenu(null); jumpToSession(id); }}>
                <ArrowUpRight size={13} aria-hidden="true" />{t("Jump to session|cluster overview")}
              </button>
              <button type="button" className="ov-menu-item" data-testid="ov-menu-send" onClick={() => { const id = menu.sessionId; setMenu(null); setInstruction({ sessionId: id, text: "" }); }}>
                <Send size={13} aria-hidden="true" />{t("Send instruction")}
              </button>
              <div className="ov-menu-sep" aria-hidden="true" />
              <button type="button" className="ov-menu-item ov-menu-more" disabled title={t("Reserved: more actions can be added here")}>
                <Folder size={13} aria-hidden="true" />{t("More actions…")}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

interface SaveOutcome {
  readonly assignments?: readonly Assignment[];
  readonly renames?: readonly { readonly from: string; readonly to: Cluster }[];
}
