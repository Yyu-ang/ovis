import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Plus, Settings2, Trash2, X } from "lucide-react";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import type { TeamConfig, TeamMember, TeamTask, TeamTaskState } from "../../../../packages/protocol/team-desk.ts";
import { getJson, postJson } from "../lib/api.ts";
import { useT } from "../lib/i18n.ts";
import { AgentMark } from "./AgentMark.tsx";

interface TeamState { readonly teams: TeamConfig[]; readonly tasks: TeamTask[] }
interface Discovered {
  readonly key: string; readonly machine: string; readonly machineId: string;
  readonly workspace: string; readonly workspaceId: string;
  readonly agent: string; readonly pane: string; readonly status: string;
}

const STATE_LABEL: Record<TeamTaskState, string> = {
  refining: "完善中", awaiting_confirm: "待确认", awaiting_dispatch: "等待派发",
  dispatched: "已派发", needs_action: "需要处理",
};
const BTN = "inline-flex items-center justify-center gap-[var(--space-1)] h-[var(--chip-h)] px-[var(--space-2)] rounded-pill border [border-width:var(--hairline)] border-border bg-transparent text-xs text-text-dim hover-fine:hover:bg-hover hover-fine:hover:text-text cursor-pointer disabled:opacity-50 whitespace-nowrap";
const BTN_PRIMARY = BTN + " bg-accent text-on-accent border-transparent hover-fine:hover:text-on-accent";
const INPUT = "w-full rounded-sm border [border-width:var(--hairline)] border-border bg-panel px-[var(--space-2)] py-[var(--space-1)] text-sm text-text";
const LABEL = "flex flex-col gap-[var(--space-1)] text-xs text-text-dim";

const blankMember = (id: string): TeamMember => ({
  id, name: "", agent_id: "", machine: "", capabilities: [], workspaces: [],
  session_policy: "reuse_idle", enabled: true,
});
const blankTeam = (): TeamConfig => ({
  id: `team-${Date.now().toString(36)}`, name: "默认工作团队", coordinator: null, executors: [],
  preferences: { reuse_idle_session: true, allow_new_session: true, allow_new_workspace: false },
});
const splitList = (text: string): string[] => text.split(/[,，、\n]/).map((item) => item.trim()).filter((item) => item !== "");

/**
 * Team Desk （团队需求中心）: requirement cards in a 1–4 column grid, a team
 * configuration view built from discovered machines/workspaces/sessions, and a
 * detail view. Creating a card hands it to the coordinator automatically; the
 * person reviews the structured plan and confirms before anything dispatches.
 */
function TeamBoard({ machines }: { readonly machines?: readonly Machine[] | undefined }) {
  const t = useT();
  const [state, setState] = useState<TeamState>({ teams: [], tasks: [] });
  const [teamId, setTeamId] = useState("");
  const [detailId, setDetailId] = useState<string | null>(() =>
    typeof location === "undefined" ? null : new URLSearchParams(location.search).get("detail"));
  const [notice, setNotice] = useState<string | null>(null);
  const [executorId, setExecutorId] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [tab, setTab] = useState<"all" | TeamTaskState>("all");
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [requirement, setRequirement] = useState("");
  const [references, setReferences] = useState("");
  const [configuring, setConfiguring] = useState(() =>
    typeof location !== "undefined" && new URLSearchParams(location.search).get("config") === "1");
  const [draft, setDraft] = useState<TeamConfig | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await getJson<TeamState>(`/api/team/state${showArchived ? "?archived=1" : ""}`);
      setState(next);
      setTeamId((prev) => prev !== "" && next.teams.some((team) => team.id === prev) ? prev : (next.teams[0]?.id ?? ""));
    } catch { setNotice(t("Could not load the team desk.")); }
  }, [t, showArchived]);
  useEffect(() => { void load(); const timer = setInterval(() => void load(), 6000); return () => clearInterval(timer); }, [load]);

  const act = async (path: string, body: unknown = {}): Promise<TeamTask | null> => {
    setNotice(null); setBusy(true);
    try {
      const task = await postJson<TeamTask>(path, body);
      await load();
      if (task.state === "needs_action" && task.note !== null) setNotice(task.note);
      return task;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : t("Could not update the card."));
      return null;
    } finally { setBusy(false); }
  };

  const discovered = useMemo<Discovered[]>(() => (machines ?? []).flatMap((machine) =>
    (machine.snapshot?.panes ?? []).filter((pane) => pane.agent).map((pane) => ({
      key: `${machine.id}:${pane.pane_id}`,
      machine: machine.name, machineId: machine.id,
      workspace: machine.snapshot?.workspaces.find((ws) => ws.workspace_id === pane.workspace_id)?.label ?? pane.workspace_id,
      workspaceId: pane.workspace_id,
      agent: pane.agent!, pane: pane.pane_id, status: pane.agent_status ?? "idle",
    }))), [machines]);
  const agentKinds = useMemo(() => [...new Set([
    ...discovered.map((item) => item.agent),
    ...state.teams.flatMap((team) => [team.coordinator, ...team.executors].flatMap((m) => m === null ? [] : [m.agent_id])),
  ].filter((item) => item !== ""))].sort(), [discovered, state.teams]);

  useEffect(() => {
    if (configuring && draft === null && state.teams.length > 0) {
      setDraft(state.teams.find((item) => item.id === teamId) ?? state.teams[0]!);
    }
  }, [configuring, draft, state.teams, teamId]);
  const team = state.teams.find((item) => item.id === teamId);
  const detail = state.tasks.find((task) => task.id === detailId) ?? null;
  const detailTeam = detail === null ? team : state.teams.find((item) => item.id === detail.team_id);
  const cards = state.tasks.filter((task) =>
    (teamId === "" || task.team_id === teamId)
    && (showArchived || task.archived_at === null)
    && (tab === "all" || task.state === tab));

  const create = async (): Promise<void> => {
    if (teamId === "" || requirement.trim() === "") return;
    const task = await act("/api/team/tasks", {
      team_id: teamId, requirement: requirement.trim(), references: splitList(references),
    });
    if (task !== null) { setCreating(false); setRequirement(""); setReferences(""); setDetailId(task.id); }
  };

  const openDetail = (task: TeamTask): void => {
    setDetailId(task.id);
    setExecutorId(task.plan?.executor_id ?? "");
    setWorkspace(task.plan?.workspace ?? "");
  };

  const confirmAndDispatch = async (task: TeamTask): Promise<void> => {
    const confirmed = await act(`/api/team/tasks/${task.id}/confirm`, {
      executor_id: executorId || undefined, workspace: workspace || undefined,
    });
    if (confirmed !== null && confirmed.state === "awaiting_dispatch") {
      await act(`/api/team/tasks/${task.id}/dispatch`);
    }
  };

  const saveDraft = async (): Promise<void> => {
    if (draft === null) return;
    setNotice(null); setBusy(true);
    try {
      const saved = await postJson<TeamConfig>("/api/team/teams", draft);
      setTeamId(saved.id);
      setConfiguring(false); setDraft(null);
      await load();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : t("Could not save the team."));
    } finally { setBusy(false); }
  };

  const memberEditor = (
    member: TeamMember,
    onChange: (next: TeamMember) => void,
    onRemove: (() => void) | null,
  ) => (
    <div className="rounded-md border [border-width:var(--hairline)] border-border p-[var(--space-2)] flex flex-col gap-[var(--space-2)]">
      <div className="flex items-center gap-[var(--space-2)]">
        {member.agent_id !== "" && <AgentMark agent={member.agent_id} size={16} />}
        <input className={INPUT} value={member.name} placeholder={t("Member name")}
          onChange={(event) => onChange({ ...member, name: event.target.value })} />
        <label className="text-xs flex items-center gap-[var(--space-1)] whitespace-nowrap">
          <input type="checkbox" checked={member.enabled}
            onChange={(event) => onChange({ ...member, enabled: event.target.checked })} />
          {t("Member enabled")}
        </label>
        {onRemove !== null && (
          <button type="button" className={BTN} aria-label={t("Remove member")} onClick={onRemove}><Trash2 size={14} /></button>
        )}
      </div>
      <label className={LABEL}>{t("Pick a discovered session")}
        <select className={INPUT} value="" onChange={(event) => {
          const found = discovered.find((item) => item.key === event.target.value);
          if (found === undefined) return;
          onChange({
            ...member, agent_id: found.agent, machine: found.machine, machine_id: found.machineId,
            pane_id: found.pane, workspace_id: found.workspaceId, workspace: found.workspace,
            workspaces: member.workspaces.includes(found.workspace) ? member.workspaces : [...member.workspaces, found.workspace],
            name: member.name === "" ? `${found.agent} · ${found.workspace}` : member.name,
          });
        }}>
          <option value="">{discovered.length === 0 ? t("No discovered sessions on connected PCs") : t("Choose machine / workspace / session…")}</option>
          {discovered.map((item) => (
            <option key={item.key} value={item.key}>{item.machine} / {item.workspace} / {item.agent} ({item.status})</option>
          ))}
        </select>
      </label>
      <div className="grid grid-cols-2 gap-[var(--space-2)]">
        <label className={LABEL}>{t("AI client")}
          <select className={INPUT} value={member.agent_id}
            onChange={(event) => onChange({ ...member, agent_id: event.target.value })}>
            <option value="">{t("Pick one…")}</option>
            {agentKinds.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
          </select>
        </label>
        <label className={LABEL}>{t("Target machine")}
          <select className={INPUT} value={member.machine}
            onChange={(event) => {
              const machine = (machines ?? []).find((item) => item.name === event.target.value);
              onChange({ ...member, machine: event.target.value, ...(machine === undefined ? {} : { machine_id: machine.id }) });
            }}>
            <option value="">{t("Pick one…")}</option>
            {(machines ?? []).map((machine) => <option key={machine.id} value={machine.name}>{machine.name}</option>)}
            {member.machine !== "" && !(machines ?? []).some((machine) => machine.name === member.machine)
              && <option value={member.machine}>{member.machine}</option>}
          </select>
        </label>
        <label className={LABEL}>{t("Capabilities (comma separated)")}
          <input className={INPUT} value={member.capabilities.join(", ")}
            onChange={(event) => onChange({ ...member, capabilities: splitList(event.target.value) })} />
        </label>
        <label className={LABEL}>{t("Allowed workspaces (comma separated)")}
          <input className={INPUT} value={member.workspaces.join(", ")}
            onChange={(event) => onChange({ ...member, workspaces: splitList(event.target.value) })} />
        </label>
        <label className={LABEL}>{t("Session policy")}
          <select className={INPUT} value={member.session_policy}
            onChange={(event) => onChange({ ...member, session_policy: event.target.value as TeamMember["session_policy"] })}>
            <option value="reuse_idle">{t("Reuse an idle session")}</option>
            <option value="create">{t("Create a new session")}</option>
          </select>
        </label>
        <label className={LABEL}>{t("Start command (optional)")}
          <input className={INPUT} value={member.start_command ?? ""} placeholder="codex / claude / pi …"
            onChange={(event) => onChange({ ...member, start_command: event.target.value })} />
        </label>
      </div>
      {(member.pane_id !== undefined || member.workspace !== undefined) && (
        <span className="text-xs text-text-dim">{member.machine} / {member.workspace ?? "—"} / {member.pane_id ?? "—"}</span>
      )}
    </div>
  );

  if (configuring && draft !== null) {
    return (
      <div className="flex flex-col min-h-0 flex-1" data-testid="team-config">
        <div className="flex flex-wrap items-center gap-[var(--space-2)] px-[var(--space-3)] py-[var(--space-2)] border-b [border-bottom-width:var(--hairline)] border-border">
          <button type="button" className={BTN} onClick={() => { setConfiguring(false); setDraft(null); }}>
            <ArrowLeft size={14} />{t("Back to cards")}
          </button>
          <strong className="text-sm">{t("Team configuration")}</strong>
          <span className="flex-1" />
          {state.teams.some((item) => item.id === draft.id) && (
            <button type="button" className={BTN} disabled={busy} onClick={() => {
              void (async () => {
                await fetch(`/api/team/teams/${encodeURIComponent(draft.id)}`, { method: "DELETE" }).catch(() => null);
                setConfiguring(false); setDraft(null); setTeamId(""); await load();
              })();
            }}>{t("Delete team")}</button>
          )}
          <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => void saveDraft()}>{t("Save configuration")}</button>
        </div>
        {notice !== null && <p className="m-0 px-[var(--space-3)] py-[var(--space-2)] text-xs text-status-blocked">{notice}</p>}
        <div className="overflow-y-auto px-[var(--space-3)] py-[var(--space-2)] flex flex-col gap-[var(--space-3)]">
          <label className={LABEL}>{t("Team name")}
            <input className={INPUT} value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          </label>
          <section className="flex flex-col gap-[var(--space-2)]">
            <strong className="text-sm">{t("Coordinator")}</strong>
            <span className="text-xs text-text-dim">{t("Completes requirements and recommends an executor; never dispatches before you confirm.")}</span>
            {draft.coordinator === null
              ? <button type="button" className={BTN + " self-start"}
                  onClick={() => setDraft({ ...draft, coordinator: blankMember("coordinator") })}>
                  <Plus size={14} />{t("Add coordinator")}
                </button>
              : memberEditor(draft.coordinator,
                  (next) => setDraft({ ...draft, coordinator: next }),
                  () => setDraft({ ...draft, coordinator: null }))}
          </section>
          <section className="flex flex-col gap-[var(--space-2)]">
            <div className="flex items-center justify-between">
              <strong className="text-sm">{t("Executors")}</strong>
              <button type="button" className={BTN}
                onClick={() => setDraft({ ...draft, executors: [...draft.executors, blankMember(`executor-${draft.executors.length + 1}-${Date.now().toString(36)}`)] })}>
                <Plus size={14} />{t("Add member")}
              </button>
            </div>
            {draft.executors.map((member, index) => (
              <div key={member.id}>
                {memberEditor(member,
                  (next) => setDraft({ ...draft, executors: draft.executors.map((item, at) => at === index ? next : item) }),
                  () => setDraft({ ...draft, executors: draft.executors.filter((_, at) => at !== index) }))}
              </div>
            ))}
          </section>
          <section className="flex flex-col gap-[var(--space-1)]">
            <strong className="text-sm">{t("Dispatch preferences")}</strong>
            {([
              ["reuse_idle_session", t("Prefer reusing an idle session")],
              ["allow_new_session", t("Allow creating a new session")],
              ["allow_new_workspace", t("Allow creating a new workspace")],
            ] as const).map(([key, label]) => (
              <label key={key} className="text-xs flex items-center gap-[var(--space-2)]">
                <input type="checkbox" checked={draft.preferences[key]}
                  onChange={(event) => setDraft({ ...draft, preferences: { ...draft.preferences, [key]: event.target.checked } })} />
                {label}
              </label>
            ))}
          </section>
        </div>
      </div>
    );
  }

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
          {team === undefined ? t("No team yet — open Team configuration to add a coordinator and executors.")
            : `${t("Coordinator")}: ${team.coordinator?.name ?? "—"} · ${t("Executors")}: ${team.executors.filter((m) => m.enabled).map((m) => m.name).join(", ") || "—"}`}
        </span>
        <span className="flex-1" />
        <button type="button" className={BTN} onClick={() => { setDraft(team ?? blankTeam()); setConfiguring(true); }}>
          <Settings2 size={14} />{t("Team configuration")}
        </button>
        {state.teams.length > 0 && (
          <button type="button" className={BTN} onClick={() => { setDraft(blankTeam()); setConfiguring(true); }}>
            <Plus size={14} />{t("New team")}
          </button>
        )}
        <button type="button" className={BTN_PRIMARY} disabled={teamId === ""} onClick={() => setCreating(true)}>
          <Plus size={14} />{t("New requirement")}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-[var(--space-1)] px-[var(--space-3)] py-[var(--space-2)]">
        {(["all", "refining", "awaiting_confirm", "awaiting_dispatch", "dispatched", "needs_action"] as const).map((option) => (
          <button key={option} type="button" aria-pressed={tab === option}
            className={BTN + (tab === option ? " bg-hover text-text-strong" : "")}
            onClick={() => setTab(option)}>
            {option === "all" ? t("All") : STATE_LABEL[option]}
          </button>
        ))}
        <label className="text-xs flex items-center gap-[var(--space-1)] ml-[var(--space-2)]">
          <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
          {t("Include archived")}
        </label>
      </div>
      {notice !== null && <p className="m-0 px-[var(--space-3)] pb-[var(--space-2)] text-xs text-status-blocked">{notice}</p>}
      <div className="flex min-h-0 flex-1">
        <div className="grid flex-1 content-start gap-[var(--space-2)] px-[var(--space-3)] pb-[var(--space-3)] overflow-y-auto grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {cards.length === 0 && (
            <p className="m-0 text-xs text-text-dim">{t("No requirement cards here yet.")}</p>
          )}
          {cards.map((task) => {
            const executor = state.teams.find((item) => item.id === task.team_id)?.executors.find((m) => m.id === task.plan?.executor_id);
            return (
              <article key={task.id} className="rounded-md border [border-width:var(--hairline)] border-border bg-panel p-[var(--space-2)] flex flex-col gap-[var(--space-1)]">
                <div className="flex items-center justify-between gap-[var(--space-2)]">
                  <span className="text-xs text-text-dim">● {STATE_LABEL[task.state]}{task.archived_at !== null ? ` · ${t("Archived card")}` : ""}</span>
                  <button type="button" className={BTN} onClick={() => openDetail(task)}>{t("Details")} ↗</button>
                </div>
                <strong className="text-sm">{task.plan?.title ?? task.requirement}</strong>
                <p className="m-0 text-xs text-text-dim line-clamp-2">{task.plan?.summary ?? task.requirement}</p>
                <div className="text-xs text-text-dim flex flex-col gap-[2px] border-t [border-top-width:var(--hairline)] border-border pt-[var(--space-1)]">
                  <span className="flex items-center gap-[var(--space-1)]">
                    {executor !== undefined && <AgentMark agent={executor.agent_id} size={14} />}
                    {t("Executor")}: {executor?.name ?? "—"}
                  </span>
                  <span>{t("Target machine")}: {task.plan?.machine ?? executor?.machine ?? "—"}</span>
                  <span>{t("Workspace")}: {task.plan?.workspace ?? "—"}</span>
                </div>
                {task.note !== null && <p className="m-0 text-xs text-status-blocked">{task.note.replace(/Coordinator .* not reached: session \S+ is working\..*/, "协调员正忙，空闲后会自动继续完善，不用手动重试。").replace(/Coordinator .* not reached:.*/, "暂时联系不上协调员，恢复后会自动继续完善。")}</p>}
                <div className="flex flex-wrap gap-[var(--space-1)] mt-auto">
                  {task.state === "awaiting_confirm" && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy}
                      onClick={() => { openDetail(task); void confirmAndDispatch(task); }}>{t("Confirm and dispatch")}</button>
                  )}
                  {task.state === "awaiting_dispatch" && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${task.id}/dispatch`)}>{t("Dispatch")}</button>
                  )}
                  {task.state === "refining" && (
                    <button type="button" className={BTN} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${task.id}/prepare`)}>{t("Ask coordinator again")}</button>
                  )}
                  {task.state === "dispatched" && task.archived_at === null && (
                    <button type="button" className={BTN} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${task.id}/archive`)}>{t("Archive")}</button>
                  )}
                </div>
              </article>
            );
          })}
          {team?.coordinator != null && (
            <p className="m-0 text-xs text-text-dim">● {t("Coordinator")}: {team.coordinator.name} {t("refines new requirements automatically")}</p>
          )}
        </div>
        {detail !== null && (
          <aside className="w-[min(46%,460px)] shrink-0 border-l [border-left-width:var(--hairline)] border-border px-[var(--space-3)] py-[var(--space-2)] overflow-y-auto flex flex-col gap-[var(--space-2)]" data-testid="team-detail">
            <div className="flex items-center justify-between gap-[var(--space-2)]">
              <strong className="text-sm">{detail.plan?.title ?? detail.id} · {STATE_LABEL[detail.state]}</strong>
              <button type="button" className={BTN} onClick={() => setDetailId(null)} aria-label={t("Close")}><X size={14} /></button>
            </div>
            <p className="m-0 text-xs"><b>{t("Original requirement")}:</b> {detail.requirement}</p>
            {detail.references.length > 0 && (
              <p className="m-0 text-xs"><b>{t("References")}:</b> {detail.references.join(" · ")}</p>
            )}
            {detail.note !== null && <p className="m-0 text-xs text-status-blocked">{detail.note}</p>}
            {detail.plan === null
              ? <>
                  <p className="m-0 text-xs text-text-dim">{t("The coordinator is refining this requirement; the completed plan will appear here for your confirmation.")}</p>
                  <button type="button" className={BTN + " self-start"} disabled={busy}
                    onClick={() => void act(`/api/team/tasks/${detail.id}/prepare`)}>{t("Ask coordinator again")}</button>
                </>
              : <>
                <p className="m-0 text-xs"><b>{t("Refined")}:</b> {detail.plan.refined_requirement}</p>
                <div className="flex flex-col gap-[var(--space-1)]">
                  <b className="text-xs">{t("Execution prompt")}</b>
                  <pre className="m-0 text-xs whitespace-pre-wrap rounded-sm border [border-width:var(--hairline)] border-border p-[var(--space-2)]">{detail.plan.prompt}</pre>
                </div>
                {detail.plan.constraints.length > 0 && <p className="m-0 text-xs"><b>{t("Constraints")}:</b> {detail.plan.constraints.join("; ")}</p>}
                {detail.plan.acceptance.length > 0 && <p className="m-0 text-xs"><b>{t("Acceptance")}:</b> {detail.plan.acceptance.join("; ")}</p>}
                <label className={LABEL}>{t("Executor")}
                  <select className={INPUT} value={executorId} onChange={(event) => setExecutorId(event.target.value)}>
                    {(detailTeam?.executors ?? []).filter((m) => m.enabled).map((m) => (
                      <option key={m.id} value={m.id}>{m.name} ({m.agent_id} · {m.machine})</option>
                    ))}
                  </select>
                </label>
                <label className={LABEL}>{t("Workspace")}
                  <select className={INPUT} value={workspace} onChange={(event) => setWorkspace(event.target.value)}>
                    {[...new Set([
                      detail.plan.workspace,
                      ...((detailTeam?.executors ?? []).find((m) => m.id === executorId)?.workspaces ?? []),
                    ])].map((name) => <option key={name} value={name}>{name}</option>)}
                  </select>
                </label>
                <span className="text-xs text-text-dim">{t("Target machine")}: {detail.plan.machine}</span>
                {detail.dispatch_target !== null && (
                  <span className="text-xs text-text-dim">
                    {t("Dispatched to")}: {detail.dispatch_target.machine} / {detail.dispatch_target.workspace} / {detail.dispatch_target.pane_id ?? "—"}
                  </span>
                )}
                <div className="flex flex-wrap gap-[var(--space-1)]">
                  {(detail.state === "awaiting_confirm" || detail.state === "needs_action") && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy}
                      onClick={() => void confirmAndDispatch(detail)}>{t("Confirm and dispatch")}</button>
                  )}
                  {detail.state === "awaiting_dispatch" && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${detail.id}/dispatch`)}>{t("Dispatch")}</button>
                  )}
                  {detail.state !== "dispatched" && (
                    <button type="button" className={BTN} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${detail.id}/return`)}>{t("Back to coordinator")}</button>
                  )}
                  {detail.state === "dispatched" && detail.archived_at === null && (
                    <button type="button" className={BTN} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${detail.id}/archive`)}>{t("Archive")}</button>
                  )}
                </div>
              </>}
            {discovered.length > 0 && (
              <details>
                <summary className="text-xs text-text-dim cursor-pointer">{t("Discovered sessions")} ({discovered.length})</summary>
                <p className="m-0 mt-[var(--space-1)] text-xs text-text-dim">
                  {discovered.map((d) => `${d.agent}@${d.machine}/${d.workspace} (${d.status})`).join(" · ")}
                </p>
              </details>
            )}
          </aside>
        )}
      </div>
      {creating && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center" data-testid="team-new">
          <div className="absolute inset-0 bg-[color-mix(in_srgb,var(--text)_22%,transparent)]" aria-hidden="true" onClick={() => setCreating(false)} />
          <div role="dialog" aria-modal="true" aria-label={t("New requirement")}
            className="relative w-[min(92vw,480px)] rounded-md border [border-width:var(--hairline)] border-border bg-panel p-[var(--space-3)] flex flex-col gap-[var(--space-2)] text-text shadow-drawer">
            <strong className="text-sm">{t("New requirement")}</strong>
            <label className={LABEL}>{t("What should the team do?")}
              <textarea className={INPUT} rows={4} autoFocus value={requirement}
                placeholder={t("New requirement in plain words…")}
                onChange={(event) => setRequirement(event.target.value)} />
            </label>
            <label className={LABEL}>{t("References (optional, comma separated)")}
              <input className={INPUT} value={references} placeholder={t("Links, file paths…")}
                onChange={(event) => setReferences(event.target.value)} />
            </label>
            <span className="text-xs text-text-dim">
              {team?.coordinator != null
                ? `${t("Coordinator")} ${team.coordinator.name} ${t("refines it automatically; you confirm before dispatch.")}`
                : t("No coordinator configured yet — the card will wait in refining.")}
            </span>
            <div className="flex justify-end gap-[var(--space-1)]">
              <button type="button" className={BTN} onClick={() => setCreating(false)}>{t("Cancel")}</button>
              <button type="button" className={BTN_PRIMARY} disabled={busy || requirement.trim() === ""}
                onClick={() => void create()}>{t("Submit requirement")}</button>
            </div>
          </div>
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
        className="relative flex flex-col w-[min(100vw,980px)] h-full bg-panel border-l [border-left-width:var(--hairline)] border-border shadow-drawer text-text">
        <TeamBoard machines={machines} />
      </div>
    </div>
  );
}

/** `?team=1`: standalone team desk page (also the desktop team window). */
export function TeamDeskPage({ machines }: { readonly machines?: readonly Machine[] | undefined } = {}) {
  const t = useT();
  const [fetched, setFetched] = useState<Machine[]>([]);
  useEffect(() => { document.title = `${t("Team desk")} · Ovis`; }, [t]);
  useEffect(() => {
    if (machines !== undefined) return;
    let live = true;
    const pull = (): void => { void getJson<{ machines: Machine[] }>("/api/machines").then((rows) => { if (live) setFetched(rows.machines ?? []); }).catch(() => {}); };
    pull();
    const timer = setInterval(pull, 8000);
    return () => { live = false; clearInterval(timer); };
  }, [machines]);
  return (
    <div className="flex justify-center h-[var(--app-height,100dvh)] w-full bg-[var(--bg)] text-text" data-testid="team-page">
      <div className="flex flex-col w-full max-w-[1120px] h-full bg-panel border-x [border-width:var(--hairline)] border-border shadow-drawer">
        <TeamBoard machines={machines ?? fetched} />
      </div>
    </div>
  );
}

