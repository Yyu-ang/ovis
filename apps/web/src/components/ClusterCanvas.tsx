/**
 * The left of the cluster overview (#64): one box per cluster, workspace boxes inside them, session
 * tiles inside those. A workspace whose sessions fall in two clusters shows once under each, holding
 * only the sessions of that cluster. Sessions and workspace boxes drag from one box to another.
 */
import { useState, type DragEvent } from "react";
import { Folder, Lock } from "lucide-react";
import {
  SESSION_STATUSES,
  sessionStatusLabel,
  type BoardColumn,
  type BoardWorkspaceGroup,
  type OverviewBoard,
  type OverviewSelection,
  type OverviewSessionRef,
} from "../lib/clusterOverview.ts";
import { t } from "../lib/i18n.ts";
import "./ClusterOverviewPage.css";

interface CanvasDrag {
  kind: "session" | "workspace";
  id: string;
  from: string;
}

export interface ClusterCanvasProps {
  readonly board: OverviewBoard;
  readonly selection: OverviewSelection;
  readonly onSelect: (selection: OverviewSelection) => void;
  /** column is a cluster id, or UNASSIGNED_ID for the unassigned box */
  readonly onMoveSession: (sessionId: string, toColumn: string) => void;
  readonly onMoveWorkspace: (workspaceId: string, fromColumn: string, toColumn: string) => void;
  readonly onWorkspaceMenu: (group: BoardWorkspaceGroup, at: { x: number; y: number }) => void;
  readonly onSessionMenu: (sessionId: string, at: { x: number; y: number }) => void;
}

/** The five status counts a cluster's header shows, each in its own colour. */
function StatusCounts({ column }: { readonly column: BoardColumn }) {
  return (
    <div className="ov-cluster-counts" data-testid="cluster-counts">
      {SESSION_STATUSES.map((status) => (
        <span key={status} className={`ov-count ov-status-${status}`} data-status={status} title={sessionStatusLabel(status)}>
          <i className="ov-dot" aria-hidden="true" />
          {column.stats.byStatus[status]}
        </span>
      ))}
    </div>
  );
}

function SessionTile({
  sessionRef, selected, onSelect, onDragStart, onDragEnd, onMenu,
}: {
  readonly sessionRef: OverviewSessionRef;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly onDragStart: (event: DragEvent<HTMLElement>) => void;
  readonly onDragEnd: () => void;
  readonly onMenu: (at: { x: number; y: number }) => void;
}) {
  const { session } = sessionRef;
  return (
    <button
      type="button"
      className={`ov-session ov-status-${session.status}${selected ? " is-selected" : ""}`}
      draggable
      data-testid="ov-session"
      data-session-id={session.id}
      data-status={session.status}
      onClick={onSelect}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onContextMenu={(event) => { event.preventDefault(); onMenu({ x: event.clientX, y: event.clientY }); }}
      title={`${session.title} — ${sessionStatusLabel(session.status)}`}
    >
      <span className="ov-session-title">{session.title}</span>
      <span className="ov-session-meta">
        <i className="ov-dot" aria-hidden="true" />
        <span className="ov-session-status">{sessionStatusLabel(session.status)}</span>
        {session.blockedReason !== null && <Lock className="ov-session-lock" size={11} aria-label={t("Blocked|cluster status")} />}
      </span>
    </button>
  );
}

function WorkspaceBox({
  group, columnId, selectedWorkspaceId, selectedSessionId, onSelectWorkspace, onSelectSession,
  onDragWorkspaceStart, onDragSessionStart, onDragEnd, onSessionMenu, onWorkspaceMenu,
}: {
  readonly group: BoardWorkspaceGroup;
  readonly columnId: string;
  readonly selectedWorkspaceId: string | null;
  readonly selectedSessionId: string | null;
  readonly onSelectWorkspace: (workspaceId: string) => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onDragWorkspaceStart: (workspaceId: string, columnId: string, event: DragEvent<HTMLElement>) => void;
  readonly onDragSessionStart: (sessionId: string, columnId: string, event: DragEvent<HTMLElement>) => void;
  readonly onDragEnd: () => void;
  readonly onWorkspaceMenu: (group: BoardWorkspaceGroup, at: { x: number; y: number }) => void;
  readonly onSessionMenu: (sessionId: string, at: { x: number; y: number }) => void;
}) {
  return (
    <article
      className={`ov-workspace${selectedWorkspaceId === group.workspaceId ? " is-selected" : ""}`}
      data-testid="ov-workspace"
      data-workspace-id={group.workspaceId}
      data-cluster-id={columnId}
      onContextMenu={event => {
        if (event.defaultPrevented) return;
        event.preventDefault();
        onSelectWorkspace(group.workspaceId);
        onWorkspaceMenu(group, { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        className="ov-workspace-head"
        draggable
        data-testid="ov-workspace-head"
        onClick={() => onSelectWorkspace(group.workspaceId)}
        onDragStart={(event) => onDragWorkspaceStart(group.workspaceId, columnId, event)}
        onDragEnd={onDragEnd}
        title={t("Drag the workspace box to move its sessions in this cluster")}
      >
        <Folder size={13} aria-hidden="true" />
        <span className="ov-workspace-name">{group.workspaceName}</span>
        <span className="ov-workspace-machine">{group.machineName}</span>
      </button>
      <div className="ov-workspace-sessions">
        {group.sessions.map((sessionRef) => (
          <SessionTile
            key={sessionRef.session.id}
            sessionRef={sessionRef}
            selected={selectedSessionId === sessionRef.session.id}
            onSelect={() => onSelectSession(sessionRef.session.id)}
            onDragStart={(event) => onDragSessionStart(sessionRef.session.id, columnId, event)}
            onDragEnd={onDragEnd}
            onMenu={(at) => onSessionMenu(sessionRef.session.id, at)}
          />
        ))}
      </div>
    </article>
  );
}

export function ClusterCanvas({ board, selection, onSelect, onMoveSession, onMoveWorkspace, onSessionMenu, onWorkspaceMenu }: ClusterCanvasProps) {
  const [drag, setDrag] = useState<CanvasDrag | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const selectedWorkspaceId = selection?.kind === "workspace" ? selection.workspaceId : null;
  const selectedSessionId = selection?.kind === "session" ? selection.sessionId : null;

  const startDrag = (next: CanvasDrag, event: DragEvent<HTMLElement>): void => {
    event.stopPropagation();
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", next.id);
    setDrag(next);
  };
  const endDrag = (): void => { setDrag(null); setDropTarget(null); };
  const enter = (columnId: string, event: DragEvent<HTMLElement>): void => {
    if (drag === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTarget(columnId);
  };
  const leave = (columnId: string, event: DragEvent<HTMLElement>): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setDropTarget((previous) => previous === columnId ? null : previous);
  };
  const drop = (columnId: string, event: DragEvent<HTMLElement>): void => {
    event.preventDefault();
    const current = drag;
    setDrag(null);
    setDropTarget(null);
    if (current === null || current.from === columnId) return;
    if (current.kind === "session") onMoveSession(current.id, columnId);
    else onMoveWorkspace(current.id, current.from, columnId);
  };

  const renderColumn = (column: BoardColumn, kind: "cluster" | "unassigned") => {
    const active = dropTarget === column.id && drag !== null && drag.from !== column.id;
    const selected = kind === "cluster" && selection?.kind === "cluster" && selection.clusterId === column.id;
    return (
      <section
        key={column.id}
        className={`ov-cluster ov-cluster-${kind}${active ? " is-drop" : ""}${selected ? " is-selected" : ""}${drag !== null && drag.from !== column.id ? " is-target" : ""}`}
        data-testid={kind === "cluster" ? "ov-cluster" : "ov-unassigned"}
        data-cluster-id={column.id}
        onDragOver={(event) => enter(column.id, event)}
        onDragLeave={(event) => leave(column.id, event)}
        onDrop={(event) => drop(column.id, event)}
      >
        <header
          className="ov-cluster-head"
          onClick={() => { if (kind === "cluster") onSelect({ kind: "cluster", clusterId: column.id }); }}
        >
          <div className="ov-cluster-title">
            <h2 className="ov-cluster-name">{column.name}</h2>
            <span className="ov-cluster-total" data-testid="cluster-total">{column.stats.total === 1 ? t("{count} session", { count: column.stats.total }) : t("{count} sessions", { count: column.stats.total })}</span>
          </div>
          <StatusCounts column={column} />
        </header>
        <div className="ov-cluster-body">
          {column.groups.length === 0
            ? <p className="ov-empty">{t("Drop a session or workspace here")}</p>
            : column.groups.map((group) => (
              <WorkspaceBox
                key={`${column.id}-${group.workspaceId}`}
                group={group}
                columnId={column.id}
                selectedWorkspaceId={selectedWorkspaceId}
                selectedSessionId={selectedSessionId}
                onSelectWorkspace={(workspaceId) => onSelect({ kind: "workspace", workspaceId })}
                onSelectSession={(sessionId) => onSelect({ kind: "session", sessionId })}
                onDragWorkspaceStart={(workspaceId, from, event) => startDrag({ kind: "workspace", id: workspaceId, from }, event)}
                onDragSessionStart={(sessionId, from, event) => startDrag({ kind: "session", id: sessionId, from }, event)}
                onDragEnd={endDrag}
                onSessionMenu={onSessionMenu}
                onWorkspaceMenu={onWorkspaceMenu}
              />
            ))}
        </div>
      </section>
    );
  };

  return (
    <div className={`ov-canvas${drag !== null ? " is-dragging" : ""}`} data-testid="cluster-canvas" data-drag-kind={drag?.kind ?? ""}>
      {board.columns.map((column) => renderColumn(column, "cluster"))}
      {renderColumn(board.unassigned, "unassigned")}
      <div className="ov-canvas-hint" aria-hidden="true">{t("Drag a session or a workspace box onto another cluster to move it")}</div>
    </div>
  );
}
