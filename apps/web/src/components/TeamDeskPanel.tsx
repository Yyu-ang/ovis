import { useCallback, useEffect, useState } from "react";
import { X } from "lucide-react";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import type { TeamConfig, TeamTask, TeamTaskState } from "../../../../packages/protocol/team-desk.ts";
import { getJson, postJson } from "../lib/api.ts";
import { useT } from "../lib/i18n.ts";
import { AgentMark } from "./AgentMark.tsx";

interface TeamState { readonly teams: TeamConfig[]; readonly tasks: TeamTask[] }

const STATE_LABEL: Record<TeamTaskState, string> = {
  refining: "完善中", awaiting_confirm: "待确认", awaiting_dispatch: "等待派发",
  dispatched: "已派发", needs_action: "需要处理",
};
const BTN = "inline-flex items-center justify-center h-[var(--chip-h)] px-[var(--space-2)] rounded-pill border [border-width:var(--hairline)] border-border bg-transparent text-xs text-text-dim hover-fine:hover:bg-hover hover-fine:hover:text-text cursor-pointer disabled:opacity-50";
const INPUT = "w-full rounded-sm border [border-width:var(--hairline)] border-border bg-panel px-[var(--space-2)] py-[var(--space-1)] text-sm text-text";

/**
 * Team Desk （团队需求中心）: requirement cards in a 1–4 column grid. A person writes the
 * requirement, the coordinator completes it (ovis task submit-plan), the person reviews
 * and confirms, and only then does dispatch send the prompt to the executor session.
 */
function TeamBoard({ machines }: { readonly machines?: readonly Machine[] | undefined }) {
  const t = useT();
  const [state, setState] = useState<TeamState>({ teams: [], tasks: [] });
  const [teamId, setTeamId] = useState("");
  const [requirement, setRequirement] = useState("");
  const [detail, setDetail] = useState<TeamTask | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [executorId, setExecutorId] = useState("");

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await getJson<TeamState>("/api/team/state");
      setState(next);
      setTeamId((prev) => prev !== "" && next.teams.some((team) => team.id === prev) ? prev : (next.teams[0]?.id ?? ""));
      setDetail((prev) => prev === null ? null : (next.tasks.find((task) => task.id === prev.id) ?? null));
    } catch { setNotice(t("Could not load the team desk.")); }
  }, [t]);
  useEffect(() => { void load(); const timer = setInterval(() => void load(), 6000); return () => clearInterval(timer); }, [load]);

  const act = async (path: string, body: unknown = {}): Promise<void> => {
    setNotice(null);
    try {
      const task = await postJson<TeamTask>(path, body);
      setDetail(task);
      await load();
      if (task.state === "needs_action" && task.note !== null) setNotice(task.note);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : t("Could not update the card."));
    }
  };
  const create = async (): Promise<void> => {
    if (teamId === "" || requirement.trim() === "") return;
    await act("/api/team/tasks", { team_id: teamId, requirement });
    setRequirement("");
  };
  const team = state.teams.find((item) => item.id === (detail?.team_id ?? teamId));
  const discovered = (machines ?? []).flatMap((machine) =>
    (machine.snapshot?.panes ?? []).filter((pane) => pane.agent).map((pane) => ({
      machine: machine.name, workspace: machine.snapshot?.workspaces.find((ws) => ws.workspace_id === pane.workspace_id)?.label ?? pane.workspace_id,
      agent: pane.agent!, pane: pane.pane_id, status: pane.agent_status ?? "idle",
    })));

  return (
    <div className="flex flex-col min-h-0 flex-1" data-testid="team-desk">
      <div className="flex flex-wrap items-center gap-[var(--space-2)] px-[var(--space-3)] py-[var(--space-2)] border-b [border-bottom-width:var(--hairline)] border-border">
        <strong className="text-sm">{t("Team desk")}</strong>
        {state.teams.length > 1 && (
          <select className={INPUT + " w-auto"} value={teamId} onChange={(event) => setTeamId(event.target.value)} aria-label={t("Team")}>
            {state.teams.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        )}
        <span className="text-xs text-text-dim">
          {team === undefined ? t("No team yet: configure one with ovis task team --file team.json")
            : `${t("Coordinator")}: ${team.coordinator?.name ?? "—"} · ${t("Executors")}: ${team.executors.filter((m) => m.enabled).map((m) => m.name).join(", ") || "—"}`}
        </span>
      </div>
      <div className="flex gap-[var(--space-2)] px-[var(--space-3)] py-[var(--space-2)]">
        <input className={INPUT} value={requirement} placeholder={t("New requirement in plain words…")}
          onChange={(event) => setRequirement(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") void create(); }} />
        <button type="button" className={BTN} disabled={teamId === "" || requirement.trim() === ""} onClick={() => void create()}>{t("Add requirement")}</button>
      </div>
      {notice !== null && <p className="m-0 px-[var(--space-3)] pb-[var(--space-2)] text-xs text-status-blocked">{notice}</p>}
      <div className="grid gap-[var(--space-2)] px-[var(--space-3)] pb-[var(--space-3)] overflow-y-auto grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {state.tasks.map((task) => {
          const executor = state.teams.find((item) => item.id === task.team_id)?.executors.find((m) => m.id === task.plan?.executor_id);
          return (
            <article key={task.id} className="rounded-md border [border-width:var(--hairline)] border-border bg-panel p-[var(--space-2)] flex flex-col gap-[var(--space-1)]">
              <div className="flex items-center justify-between gap-[var(--space-2)]">
                <strong className="text-sm truncate">{task.plan?.title ?? task.requirement}</strong>
                <span className="text-xs text-text-dim whitespace-nowrap">{STATE_LABEL[task.state]}</span>
              </div>
              <p className="m-0 text-xs text-text-dim line-clamp-2">{task.plan?.summary ?? task.requirement}</p>
              <div className="flex items-center gap-[var(--space-1)] text-xs text-text-dim">
                {executor !== undefined && <AgentMark agent={executor.agent_id} size={14} />}
                <span>{executor?.name ?? "—"} · {task.plan?.machine ?? "—"} · {task.plan?.workspace ?? "—"}</span>
              </div>
              {task.note !== null && <p className="m-0 text-xs text-status-blocked">{task.note}</p>}
              <div className="flex gap-[var(--space-1)] mt-auto">
                <button type="button" className={BTN} onClick={() => { setDetail(task); setExecutorId(task.plan?.executor_id ?? ""); }}>{t("Details")}</button>
                {task.state === "awaiting_dispatch" && (
                  <button type="button" className={BTN} onClick={() => void act(`/api/team/tasks/${task.id}/dispatch`)}>{t("Dispatch")}</button>
                )}
                {task.state === "dispatched" && (
                  <button type="button" className={BTN} onClick={() => void act(`/api/team/tasks/${task.id}/archive`)}>{t("Archive")}</button>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {detail !== null && (
        <div className="border-t [border-top-width:var(--hairline)] border-border px-[var(--space-3)] py-[var(--space-2)] overflow-y-auto max-h-[45%] flex flex-col gap-[var(--space-2)]">
          <div className="flex items-center justify-between">
            <strong className="text-sm">{detail.plan?.title ?? detail.id} · {STATE_LABEL[detail.state]}</strong>
            <button type="button" className={BTN} onClick={() => setDetail(null)} aria-label={t("Close")}><X size={14} /></button>
          </div>
          <p className="m-0 text-xs"><b>{t("Requirement")}:</b> {detail.requirement}</p>
          {detail.plan === null
            ? <p className="m-0 text-xs text-text-dim">{t("Waiting for the coordinator to complete it (ovis task prepare / submit-plan).")}</p>
            : <>
              <p className="m-0 text-xs"><b>{t("Refined")}:</b> {detail.plan.refined_requirement}</p>
              <pre className="m-0 text-xs whitespace-pre-wrap rounded-sm border [border-width:var(--hairline)] border-border p-[var(--space-2)]">{detail.plan.prompt}</pre>
              {detail.plan.constraints.length > 0 && <p className="m-0 text-xs"><b>{t("Constraints")}:</b> {detail.plan.constraints.join("; ")}</p>}
              {detail.plan.acceptance.length > 0 && <p className="m-0 text-xs"><b>{t("Acceptance")}:</b> {detail.plan.acceptance.join("; ")}</p>}
              <label className="text-xs flex items-center gap-[var(--space-2)]">{t("Executor")}
                <select className={INPUT + " w-auto"} value={executorId} onChange={(event) => setExecutorId(event.target.value)}>
                  {(team?.executors ?? []).filter((m) => m.enabled).map((m) => (
                    <option key={m.id} value={m.id}>{m.name} ({m.agent_id} · {m.machine})</option>
                  ))}
                </select>
                <span className="text-text-dim">{detail.plan.machine} · {detail.plan.workspace}</span>
              </label>
              <div className="flex gap-[var(--space-1)]">
                {(detail.state === "awaiting_confirm" || detail.state === "needs_action") && (
                  <button type="button" className={BTN} onClick={() => void act(`/api/team/tasks/${detail.id}/confirm`, { executor_id: executorId || undefined })}>{t("Confirm plan")}</button>
                )}
                {detail.state === "awaiting_dispatch" && (
                  <button type="button" className={BTN} onClick={() => void act(`/api/team/tasks/${detail.id}/dispatch`)}>{t("Dispatch")}</button>
                )}
                {detail.state !== "dispatched" && (
                  <button type="button" className={BTN} onClick={() => void act(`/api/team/tasks/${detail.id}/return`)}>{t("Back to coordinator")}</button>
                )}
              </div>
            </>}
          {discovered.length > 0 && (
            <p className="m-0 text-xs text-text-dim">{t("Discovered sessions")}: {discovered.map((d) => `${d.agent}@${d.machine}/${d.workspace} (${d.status})`).join(" · ")}</p>
          )}
        </div>
      )}
    </div>
  );
}

export function TeamDeskPanel({ open, onClose, machines }: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly machines?: readonly Machine[] | undefined;
}) {
  const t = useT();
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[80] flex justify-end" data-testid="team-panel">
      <div className="absolute inset-0 bg-[color-mix(in_srgb,var(--text)_22%,transparent)]" aria-hidden="true" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-label={t("Team desk")}
        className="relative flex flex-col w-[min(100vw,720px)] h-full bg-panel border-l [border-left-width:var(--hairline)] border-border shadow-drawer text-text">
        <TeamBoard machines={machines} />
      </div>
    </div>
  );
}

/** `?team=1`: standalone team desk page. */
export function TeamDeskPage() {
  const t = useT();
  useEffect(() => { document.title = `${t("Team desk")} · Ovis`; }, [t]);
  return (
    <div className="flex flex-col h-[var(--app-height,100dvh)] w-full bg-panel text-text" data-testid="team-page">
      <TeamBoard />
    </div>
  );
}
