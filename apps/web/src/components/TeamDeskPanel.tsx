import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowUpDown, ArrowUpRight, Bell, ClipboardList, Clock, Folder, Monitor, Plus, Search, Send, Settings2, SlidersHorizontal, Sparkles, Trash2, User, X } from "lucide-react";
import "./TeamDeskPanel.css";
import { InboxBoard, type InboxSummary } from "./InboxPanel.tsx";
import { pcServerId, type Machine } from "../../../../packages/protocol/machines.ts";
import {
  applyFleetTemplates,
  authorizeTeamTarget,
  computePlanDiff,
  isSafeEnvRef,
  splitCommandArgs,
  type CoordinatorProbeResult,
  type DeliveryStatus,
  type PlanDispatchOverrides,
  type TeamAcpConfig,
  type TeamAssistResult,
  type TeamConfig,
  type TeamFleetTemplate,
  type TeamMember,
  type TeamTask,
  type TeamTaskPlan,
  type TeamTaskState,
  type TeamDispatchRecord,
} from "../../../../packages/protocol/team-desk.ts";
import { TeamDispatchEditor, type TeamMachineOption } from "./TeamDispatchEditor.tsx";
import { getJson, postJson } from "../lib/api.ts";
import { linkSearch, slugOf, workspacePane } from "../lib/deepLink.ts";
import { apiFetch } from "../lib/host.ts";
import { useT } from "../lib/i18n.ts";
import { usePhoneSheetBack } from "../lib/sheetHistory.ts";
import { AgentMark } from "./AgentMark.tsx";

interface TeamState { readonly teams: TeamConfig[]; readonly tasks: TeamTask[] }
interface Discovered {
  readonly key: string; readonly machine: string; readonly machineId: string;
  readonly workspace: string; readonly workspaceId: string;
  readonly agent: string; readonly pane: string; readonly status: string;
}

const STATE_LABEL: Record<TeamTaskState, string> = {
  refining: "完善中", awaiting_confirm: "待确认", awaiting_dispatch: "待派发",
  dispatching: "派发中", dispatched: "已派发", dispatch_failed: "可重试失败", needs_action: "需人工处理",
};
/** Three user-facing lifecycle groups; the seven internal states stay for automation and sorting. */
export type TeamTaskGroup = "pending" | "active" | "done";
export const TEAM_TASK_GROUPS: readonly TeamTaskGroup[] = ["pending", "active", "done"];
export const TASK_GROUP_LABEL: Record<TeamTaskGroup, string> = { pending: "待处理", active: "进行中", done: "已完成" };
/** A dispatched card with a delivery report is done; dispatched without one is still in progress. */
export function teamTaskGroup(task: Pick<TeamTask, "state">, hasDeliveryReport = false): TeamTaskGroup {
  if (task.state === "dispatched") return hasDeliveryReport ? "done" : "active";
  if (task.state === "dispatching") return "active";
  return "pending";
}
/** Recover and retry entry points only apply while a dispatch target has actually failed. */
export function hasRecoverableDispatchFailure(task: {
  readonly state: TeamTask["state"];
  readonly dispatch_records?: readonly { readonly state: TeamDispatchRecord["state"] }[] | undefined;
}): boolean {
  if (task.state !== "dispatch_failed" && task.state !== "needs_action") return false;
  return (task.dispatch_records ?? []).some((record) =>
    record.state !== "succeeded" && record.state !== "pending" && record.state !== "dispatching");
}
const REPORT_TYPE_LABEL: Record<string, string> = { delivery: "交付汇报", progress: "进展汇报", finding: "发现", decision: "需决策", blocked: "阻塞", error: "错误" };
const THINKING_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const DISPATCH_LABEL: Record<string, string> = {
  pending: "待派发", dispatching: "派发中", succeeded: "成功",
  retryable_failed: "可重试失败", needs_action: "需人工处理",
};
const DELIVERY_LABEL: Record<DeliveryStatus, string> = {
  submitted: "已提交待发", queued: "排队等待", sending: "发送中", delivered: "已送达",
  acknowledged: "已确认接收", processing: "处理中", plan_submitted: "已回交新版",
  failed: "投递失败", timeout: "等待超时",
};
const REWORK_TAG_OPTIONS: readonly { id: string; label: string }[] = [
  { id: "executor", label: "更换舰队成员" },
  { id: "workspace", label: "调整工作区" },
  { id: "constraints", label: "补充约束" },
  { id: "acceptance", label: "修改验收" },
  { id: "prompt", label: "修改提示词" },
  { id: "other", label: "其他" },
];
const BTN = "team-btn";
const BTN_PRIMARY = "team-primary";
const INPUT = "team-input";
const LABEL = "team-field";
const ASSIST_TEMPLATES_KEY = "ovis:team-assist-prompt-templates";
interface AssistPromptTemplate { readonly id: string; readonly name: string; readonly text: string }
function loadAssistTemplates(): AssistPromptTemplate[] {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(ASSIST_TEMPLATES_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is AssistPromptTemplate => item !== null && typeof item === "object"
      && typeof (item as AssistPromptTemplate).id === "string" && typeof (item as AssistPromptTemplate).name === "string"
      && typeof (item as AssistPromptTemplate).text === "string");
  } catch { return []; }
}
const PROVISION_ORDER: Record<string, number> = {
  prepare: 0, create: 1, ready: 2, deliver: 3, started: 4, failed: 5,
};

const blankMember = (id: string): TeamMember => ({
  id, name: "", agent_id: "", machine: "", capabilities: [], workspaces: [],
  session_policy: "create", enabled: true,
});
const blankTeam = (): TeamConfig => ({
  id: `team-${Date.now().toString(36)}`, name: "默认工作团队", coordinator: null, executors: [],
  preferences: { reuse_idle_session: false, allow_new_session: true, allow_new_workspace: false },
  fleet_templates: [],
});
/** Trim a member and fill what the server requires, so a half-filled row never fails with a raw parser error. */
export function normalizeMemberForSave(member: TeamMember): TeamMember {
  const { model: rawModel, thinking_level: rawThinking, start_command: rawStart, purpose: rawPurpose, ...rest } = member;
  const agentId = (member.mode === "acp" ? "acp" : member.agent_id).trim();
  const workspace = (member.workspace ?? member.workspaces[0] ?? "").trim();
  const workspaces = member.workspaces.length > 0 ? member.workspaces : (workspace !== "" ? [workspace] : []);
  const name = member.name.trim() || `${agentId || "成员"}${workspace !== "" ? ` · ${workspace}` : ""}`;
  const model = rawModel?.trim() ?? "";
  const thinking = rawThinking?.trim() ?? "";
  const startCommand = rawStart?.trim() ?? "";
  const purpose = rawPurpose?.trim() ?? "";
  return {
    ...rest, name, agent_id: agentId, workspaces,
    ...(workspace === "" ? {} : { workspace }),
    ...(model === "" ? {} : { model }),
    ...(thinking === "" ? {} : { thinking_level: thinking }),
    ...(startCommand === "" ? {} : { start_command: startCommand }),
    ...(purpose === "" ? {} : { purpose }),
  };
}
/** First blocking reason a team draft cannot be saved, or null when it can. */
export function teamDraftError(draft: TeamConfig): string | null {
  if (draft.name.trim() === "") return "请填写团队名称。";
  const members: { role: string; member: TeamMember }[] = [
    ...(draft.coordinator === null ? [] : [{ role: "协调员", member: draft.coordinator }]),
    ...draft.executors.map((member, index) => ({ role: `舰队成员 ${index + 1}`, member })),
  ];
  for (const { role, member } of members) {
    const normalized = normalizeMemberForSave(member);
    if (normalized.agent_id === "") return `${role}（${normalized.name}）还没有选择 Agent 类型。`;
    if (normalized.machine.trim() === "") return `${role}（${normalized.name}）还没有选择目标机器。`;
    if (normalized.mode !== "acp" && normalized.workspaces.length === 0) return `${role}（${normalized.name}）还没有填写工作区。`;
  }
  for (let index = 0; index < (draft.fleet_templates ?? []).length; index++) {
    const entry = draft.fleet_templates![index]!;
    if (entry.machine.trim() === "" || entry.workspace.trim() === "" || entry.agent_id.trim() === "") {
      return `舰队模板 ${index + 1} 还缺机器、工作区或 Agent 类型。`;
    }
  }
  return null;
}
const splitList = (text: string): string[] => text.split(/[,，、\n]/).map((item) => item.trim()).filter((item) => item !== "");
const capabilitiesForAgent = (agent: string): string[] =>
  agent.includes("pi") || agent.includes("codex") || agent.includes("claude") ? ["代码开发", "软件维护"]
    : agent.includes("hermes") ? ["科研计算", "数值模拟"] : ["通用任务"];
/** Keep machine/workspace ids in sync with their labels when a fleet row is edited. */
export const updateFleetTemplateEntry = (entry: TeamFleetTemplate, patch: Partial<TeamFleetTemplate>, machines?: readonly Machine[]): TeamFleetTemplate => {
  const { machine_id: _dropMachineId, workspace_id: _dropWorkspaceId, model: _dropModel, ...rest } = entry;
  const { model: patchModel, ...otherPatch } = patch;
  const machine = otherPatch.machine ?? entry.machine;
  const workspace = otherPatch.workspace ?? entry.workspace;
  const machineRow = (machines ?? []).find((item) => item.name === machine);
  const machineChanged = otherPatch.machine !== undefined || otherPatch.machine_id !== undefined;
  const machineLabelChanged = otherPatch.machine !== undefined;
  const workspaceChanged = otherPatch.workspace !== undefined || otherPatch.workspace_id !== undefined;
  const machineId = machineChanged ? (otherPatch.machine_id ?? machineRow?.id) : entry.machine_id;
  const workspaceId = workspaceChanged || machineLabelChanged
    ? (otherPatch.workspace_id ?? machineRow?.snapshot?.workspaces.find((ws) => ws.label === workspace)?.workspace_id)
    : entry.workspace_id;
  const nextModel = patchModel !== undefined ? patchModel.trim() : (entry.model ?? "");
  const merged = { ...rest, ...otherPatch, machine, workspace };
  return {
    ...merged,
    ...(machineId === undefined ? {} : { machine_id: machineId }),
    ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ...(nextModel === "" ? {} : { model: nextModel }),
  } as TeamFleetTemplate;
};
export type TeamSort = "priority" | "updated" | "newest" | "oldest" | "machine";
const TEAM_SORT_OPTIONS: readonly TeamSort[] = ["priority", "updated", "newest", "oldest", "machine"];
/** Default keeps pending cards in state-priority order instead of re-sorting by recency. */
export const TEAM_DEFAULT_SORT: TeamSort = "priority";
const STATE_RANK: Record<TeamTaskState, number> = { needs_action: 0, dispatch_failed: 1, awaiting_confirm: 2, awaiting_dispatch: 3, dispatching: 4, refining: 5, dispatched: 6 };
const teamTime = (iso: string | null | undefined): number => { if (iso === null || iso === undefined) return 0; const value = Date.parse(iso); return Number.isNaN(value) ? 0 : value; };
/** Orders requirement cards by the chosen sort key; priority (the default) ranks pending states first. */
export function sortTeamTasks(tasks: readonly TeamTask[], sort: TeamSort, machineOf: (task: TeamTask) => string): TeamTask[] {
  return [...tasks].sort((a, b) => {
    switch (sort) {
      case "newest": return teamTime(b.created_at) - teamTime(a.created_at);
      case "oldest": return teamTime(a.created_at) - teamTime(b.created_at);
      case "machine": return machineOf(a).localeCompare(machineOf(b)) || teamTime(b.updated_at) - teamTime(a.updated_at);
      case "updated": return teamTime(b.updated_at) - teamTime(a.updated_at);
      case "priority":
      default: return STATE_RANK[a.state] - STATE_RANK[b.state] || teamTime(b.updated_at) - teamTime(a.updated_at);
    }
  });
}
const formatTeamTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = new Date().toDateString() === date.toDateString();
  return sameDay ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : date.toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
};
const probeModeOf = (value: TeamMember["mode"]): "session" | "acp" => value === "acp" ? "acp" : "session";

/** Read both flat `{message}` and nested `{error:{message}}` failure bodies. */
export function coordinatorFailureMessage(body: unknown): string {
  const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const rawError = record?.["error"];
  const detail = rawError !== null && typeof rawError === "object" && !Array.isArray(rawError) ? rawError as Record<string, unknown> : null;
  return typeof record?.["message"] === "string" ? record["message"]
    : detail !== null && typeof detail["message"] === "string" ? detail["message"]
      : typeof rawError === "string" ? rawError : "";
}

/** Parse coordinator probe HTTP/network failures into a displayable result; old builds answer 404 No team route. */
export function coordinatorProbeFailure(status: number, mode: TeamMember["mode"], body: unknown, revision?: string | null): CoordinatorProbeResult {
  const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const rawError = record?.["error"];
  const detail = rawError !== null && typeof rawError === "object" && !Array.isArray(rawError) ? rawError as Record<string, unknown> : null;
  const rawCode = typeof record?.["code"] === "string" ? record["code"]
    : typeof detail?.["code"] === "string" ? detail["code"] : undefined;
  const message = coordinatorFailureMessage(body) || `Coordinator probe failed (HTTP ${status})`;
  const resolvedMode = probeModeOf(mode);
  if (message.includes("No team route /api/team/coordinator/test") && (rawCode === undefined || rawCode === "not_found" || status === 404)) {
    const rev = typeof revision === "string" && revision.trim() !== "" ? revision : "未知";
    return {
      ok: false, mode: resolvedMode, warnings: [], code: rawCode ?? "not_found",
      error: `当前运行的 Ovis 版本不支持协调员检测，请先升级到含该接口的版本。当前运行 revision: ${rev}。${message}`,
    };
  }
  return { ok: false, mode: resolvedMode, warnings: [], error: message, ...(rawCode === undefined ? {} : { code: rawCode }) };
}

async function currentWebUiRevision(): Promise<string | null> {
  try {
    const res = await apiFetch("/api/health");
    if (!res.ok) return null;
    const data = await res.json() as { web_ui?: { revision?: unknown } };
    return typeof data?.web_ui?.revision === "string" && data.web_ui.revision.trim() !== "" ? data.web_ui.revision : null;
  } catch { return null; }
}

export interface TeamJumpSource {
  readonly machine?: string | undefined;
  readonly machine_id?: string | undefined;
  readonly workspace?: string | undefined;
  readonly workspace_id?: string | undefined;
  readonly pane_id?: string | undefined;
}
export type TeamJumpReason = "machine" | "offline" | "workspace";
export type TeamJumpTarget =
  | { readonly kind: "pane"; readonly machineId: string; readonly paneId: string; readonly workspaceId: string | null }
  | { readonly kind: "workspace"; readonly machineId: string; readonly paneId: string; readonly workspaceId: string }
  | { readonly kind: "missing"; readonly machineId: string | null; readonly paneId: null; readonly workspaceId: string | null; readonly reason: TeamJumpReason };

/**
 * Three-tier jump resolution for a dispatched requirement against the live roster:
 * the dispatched session while it still exists; the same workspace (its focused pane)
 * when the session has closed; missing when the workspace or machine is gone too,
 * so the panel stays put and says why instead of opening a wrong session.
 */
export function resolveTeamJumpTarget(machines: readonly Machine[], source: TeamJumpSource): TeamJumpTarget {
  const machineKey = source.machine_id?.trim() ?? "";
  const machineName = source.machine?.trim() ?? "";
  const target = machines.find((item) =>
    (machineKey !== "" && (item.id === machineKey || pcServerId(item) === machineKey))
    || (machineName !== "" && item.name === machineName));
  if (target === undefined) return { kind: "missing", machineId: null, paneId: null, workspaceId: null, reason: "machine" };
  const snapshot = target.snapshot;
  if (snapshot === null || snapshot === undefined) {
    return { kind: "missing", machineId: target.id, paneId: null, workspaceId: source.workspace_id ?? null, reason: "offline" };
  }
  const workspaceKey = source.workspace_id?.trim() ?? "";
  const workspaceName = source.workspace?.trim() ?? "";
  const workspace = snapshot.workspaces.find((item) =>
    (workspaceKey !== "" && item.workspace_id === workspaceKey)
    || (workspaceName !== "" && item.label.trim() === workspaceName));
  const pane = source.pane_id === undefined || source.pane_id === ""
    ? undefined
    : snapshot.panes.find((item) => item.pane_id === source.pane_id);
  if (pane !== undefined && (workspace === undefined || pane.workspace_id === workspace.workspace_id)) {
    return { kind: "pane", machineId: target.id, paneId: pane.pane_id, workspaceId: pane.workspace_id };
  }
  if (workspace !== undefined) {
    const paneId = workspacePane(snapshot, workspace.workspace_id);
    if (paneId !== null) return { kind: "workspace", machineId: target.id, paneId, workspaceId: workspace.workspace_id };
  }
  return { kind: "missing", machineId: target.id, paneId: null, workspaceId: workspace?.workspace_id ?? null, reason: "workspace" };
}

/** The primary dispatched target of a task: the preferred succeeded record, else the stored dispatch target. */
export function taskJumpSource(task: Pick<TeamTask, "dispatch_target" | "dispatch_records">): TeamJumpSource | null {
  const succeeded = (task.dispatch_records ?? []).filter((record) => record.state === "succeeded");
  const primary = succeeded.find((record) => record.target_id === "t1") ?? succeeded[0];
  if (primary !== undefined) {
    return {
      machine: primary.target.machine,
      machine_id: primary.target.machine_id,
      workspace: primary.target.workspace,
      workspace_id: primary.target.workspace_id ?? primary.session?.workspace_id,
      pane_id: primary.session?.pane_id ?? primary.pane_id ?? primary.target.pane_id,
    };
  }
  if (task.dispatch_target !== null) {
    return { machine: task.dispatch_target.machine, workspace: task.dispatch_target.workspace, pane_id: task.dispatch_target.pane_id };
  }
  return null;
}

/** A single dispatch record's own jump source (multi-target tasks jump to that record's session). */
export function recordJumpSource(record: TeamDispatchRecord): TeamJumpSource {
  return {
    machine: record.session?.machine ?? record.target.machine,
    machine_id: record.target.machine_id,
    workspace: record.session?.workspace ?? record.target.workspace,
    workspace_id: record.session?.workspace_id ?? record.target.workspace_id,
    pane_id: record.session?.pane_id ?? record.pane_id ?? record.target.pane_id,
  };
}

/** Deep link for the standalone team page: swaps to the main app in place without a reload. */
export function teamJumpSearch(machines: readonly Machine[], source: TeamJumpSource): string | null {
  const target = resolveTeamJumpTarget(machines, source);
  if (target.kind === "missing") return null;
  const machine = machines.find((item) => item.id === target.machineId);
  if (machine === undefined) return null;
  const workspaceId = target.workspaceId;
  const label = workspaceId === null ? undefined : machine.snapshot?.workspaces.find((item) => item.workspace_id === workspaceId)?.label;
  const slug = label === undefined ? "" : slugOf(label);
  return linkSearch({
    machine: target.machineId,
    workspace: workspaceId,
    workspaceSlug: slug.length > 0 ? slug : null,
    pane: target.kind === "pane" ? target.paneId : (source.pane_id ?? null),
    view: null,
    settings: null,
  });
}

/** Why confirming the stored plan as-is must go to the dispatch editor instead of POSTing /confirm:
 * a stale plan would fail team authorization (issue #49). */
export function planConfirmProblem(team: TeamConfig | undefined, plan: TeamTaskPlan): string | null {
  for (const target of [plan, ...(plan.targets ?? [])]) {
    const check = authorizeTeamTarget(team, target);
    if (check.ok) continue;
    return target === plan
      ? `${check.message}，请在派发配置中重新选择后再确认派发。`
      : `方案的附加派发目标已失效（${check.message}），请退回协调员重新提交方案。`;
  }
  return null;
}

/**
 * Team Desk (team requirement center): requirement cards in a 1-4 column grid, a team
 * configuration view built from discovered machines/workspaces/sessions, and a
 * detail view. Creating a card hands it to the coordinator automatically; the
 * person reviews the structured plan and confirms before anything dispatches.
 */
function TeamBoard({ machines, onJump }: { readonly machines?: readonly Machine[] | undefined; readonly onJump?: ((machineId: string, paneId: string, degraded?: boolean) => void) | undefined }) {
  const t = useT();
  const [state, setState] = useState<TeamState>({ teams: [], tasks: [] });
  const [teamId, setTeamId] = useState("");
  const [detailId, setDetailId] = useState<string | null>(() =>
    typeof location === "undefined" ? null : new URLSearchParams(location.search).get("detail"));
  const [notice, setNotice] = useState<string | null>(null);
  const [executorId, setExecutorId] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [machine, setMachine] = useState("");
  const [model, setModel] = useState("");
  const [preflight, setPreflight] = useState<{ taskId: string; result: { ok: boolean; targets: { target_id: string; preflight: { ok: boolean; checked_at: string; code?: string; message?: string; checks: { name: string; ok: boolean; message: string }[] } }[] } } | null>(null);
  const [tab, setTab] = useState<"pending" | "active" | "done" | "all">("pending");
  const [view, setView] = useState<"tasks" | "reports">("tasks");
  const [inboxSummary, setInboxSummary] = useState<InboxSummary | null>(null);
  const [teamOptions, setTeamOptions] = useState<{ machines: TeamMachineOption[]; agents: string[] }>({ machines: [], agents: [] });
  const [probeResult, setProbeResult] = useState<CoordinatorProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<TeamSort>(TEAM_DEFAULT_SORT);
  const [filterExecutor, setFilterExecutor] = useState("");
  const [filterMachine, setFilterMachine] = useState("");
  const [filterWorkspace, setFilterWorkspace] = useState("");
  const [creating, setCreating] = useState(false);
  const [requirement, setRequirement] = useState("");
  const [references, setReferences] = useState("");
  const [configuring, setConfiguring] = useState(() =>
    typeof location !== "undefined" && new URLSearchParams(location.search).get("config") === "1");
  const [draft, setDraft] = useState<TeamConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [linked, setLinked] = useState<Record<string, { count: number; latest: string; latestType: string; delivery: boolean; items: { id: string; type: string; body: string; created_at: string }[] }>>({});
  const [reworkNote, setReworkNote] = useState("");
  const [returning, setReturning] = useState<TeamTask | null>(null);
  const [reworkTags, setReworkTags] = useState<string[]>([]);
  const [reworkNoNote, setReworkNoNote] = useState(false);
  const [reworkError, setReworkError] = useState<string | null>(null);
  const [assistResult, setAssistResult] = useState<TeamAssistResult | null>(null);
  const [assistLoading, setAssistLoading] = useState(false);
  const [assistPrompt, setAssistPrompt] = useState("");
  const [assistTemplates, setAssistTemplates] = useState<AssistPromptTemplate[]>(() => loadAssistTemplates());
  const [assistError, setAssistError] = useState<string | null>(null);
  const [assistBefore, setAssistBefore] = useState<TeamConfig | null>(null);
  usePhoneSheetBack(() => setCreating(false), creating);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [next, opts] = await Promise.all([
        getJson<TeamState>(`/api/team/state${showArchived ? "?archived=1" : ""}`),
        getJson<{ machines: TeamMachineOption[]; agents: string[] }>("/api/team/options").catch(() => ({ machines: [], agents: [] })),
      ]);
      setState(next);
      setTeamOptions(opts);
      setTeamId((prev) => prev !== "" && next.teams.some((team) => team.id === prev) ? prev : (next.teams[0]?.id ?? ""));
    } catch { setNotice(t("Could not load the team desk.")); }
  }, [t, showArchived]);
  useEffect(() => { void load(); const timer = setInterval(() => void load(), 6000); return () => clearInterval(timer); }, [load]);
  useEffect(() => { setFilterExecutor(""); setFilterMachine(""); setFilterWorkspace(""); setSearch(""); }, [teamId]);
  useEffect(() => {
    const openDetail = (event: Event): void => {
      const id = (event as CustomEvent<string>).detail;
      if (typeof id === "string") { setView("tasks"); setDetailId(id); void load(); }
    };
    window.addEventListener("ovis:open-team", openDetail);
    return () => window.removeEventListener("ovis:open-team", openDetail);
  }, [load]);
  useEffect(() => {
    let live = true;
    const pull = (): void => {
      void getJson<{ reports: { id: string; type: string; body: string; created_at: string; requirement_id?: string }[] }>("/api/inbox/reports?archived=1")
        .then((answer) => {
          if (!live) return;
          const grouped: typeof linked = {};
          for (const report of answer.reports) {
            if (report.requirement_id === undefined) continue;
            const entry = grouped[report.requirement_id] ?? { count: 0, latest: "", latestType: report.type, delivery: false, items: [] };
            entry.count += 1;
            if (entry.latest === "") { entry.latest = report.body; entry.latestType = report.type; }
            if (report.type === "delivery") entry.delivery = true;
            entry.items.push(report);
            grouped[report.requirement_id] = entry;
          }
          setLinked(grouped);
        }).catch(() => undefined);
      void getJson<InboxSummary>("/api/inbox/summary").then((next) => { if (live) setInboxSummary(next); }).catch(() => undefined);
    };
    pull();
    const timer = setInterval(pull, 8000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  useEffect(() => {
    if (!creating) return;
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") setCreating(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [creating]);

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
  const detailJump = detail === null ? null : taskJumpSource(detail);
  const detailTeam = detail === null ? team : state.teams.find((item) => item.id === detail.team_id);
  const groupOfTask = (task: TeamTask): TeamTaskGroup => teamTaskGroup(task, linked[task.id]?.delivery === true);
  const activeTasks = state.tasks.filter((task) =>
    (teamId === "" || task.team_id === teamId) && task.archived_at === null && groupOfTask(task) === "pending");
  const urgentTasks = activeTasks.filter((task) => task.state === "needs_action");
  const executorOf = (task: TeamTask): TeamMember | undefined =>
    state.teams.find((item) => item.id === task.team_id)?.executors.find((member) => member.id === task.plan?.executor_id);
  const taskMachine = (task: TeamTask): string => task.plan?.machine ?? executorOf(task)?.machine ?? "";
  const taskWorkspace = (task: TeamTask): string => task.plan?.workspace ?? "";
  const taskMachineId = (task: TeamTask): string => task.plan?.machine_id ?? executorOf(task)?.machine_id ?? taskMachine(task);
  const taskWorkspaceId = (task: TeamTask): string => task.plan?.workspace_id ?? executorOf(task)?.workspace_id ?? taskWorkspace(task);
  const activeFilterCount = [filterExecutor, filterMachine, filterWorkspace].filter((value) => value !== "").length;
  const query = search.trim().toLowerCase();
  const narrowing = query.length > 0 || activeFilterCount > 0;
  const teamScoped = state.tasks.filter((task) => teamId === "" || task.team_id === teamId);
  const executorOptions = state.teams.flatMap((item) => item.executors.map((member) => ({
    value: `${item.id}:${member.id}`, label: member.name || member.agent_id,
  })));
  const machineOptionMap = new Map<string, string>();
  for (const task of teamScoped) {
    const value = taskMachineId(task);
    if (value !== "") machineOptionMap.set(value, taskMachine(task));
  }
  const machineOptions = [...machineOptionMap.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  const workspaceOptionMap = new Map<string, string>();
  for (const task of teamScoped) {
    const value = taskWorkspaceId(task);
    if (value !== "") workspaceOptionMap.set(value, taskWorkspace(task));
  }
  const workspaceOptions = [...workspaceOptionMap.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  const clearFilters = (): void => { setFilterExecutor(""); setFilterMachine(""); setFilterWorkspace(""); setSearch(""); };
  const filteredCards = teamScoped.filter((task) => {
    if (!showArchived && task.archived_at !== null) return false;
    if (tab !== "all" && groupOfTask(task) !== tab) return false;
    if (filterExecutor !== "" && `${task.team_id}:${task.plan?.executor_id ?? ""}` !== filterExecutor) return false;
    if (filterMachine !== "" && taskMachineId(task) !== filterMachine) return false;
    if (filterWorkspace !== "" && taskWorkspaceId(task) !== filterWorkspace) return false;
    if (query !== "") {
      const haystack = [task.id, task.requirement, task.plan?.title ?? "", task.plan?.summary ?? "", task.plan?.refined_requirement ?? "",
        executorOf(task)?.name ?? "", taskMachine(task), taskWorkspace(task), task.note ?? ""].join("\n").toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
  const cards = sortTeamTasks(filteredCards, sort, taskMachine);
  const jumpToSource = (source: TeamJumpSource | null): void => {
    if (source === null) return;
    const roster = machines ?? [];
    const target = resolveTeamJumpTarget(roster, source);
    if (target.kind === "missing") {
      setNotice(target.reason === "machine" ? t("Target machine is not available here.")
        : target.reason === "offline" ? t("Target machine is offline; cannot locate its session.")
        : t("The dispatched session and its workspace are closed."));
      return;
    }
    setNotice(null);
    const degraded = target.kind === "workspace";
    if (onJump !== undefined) { onJump(target.machineId, target.paneId, degraded); return; }
    const search = teamJumpSearch(roster, source);
    if (search !== null && typeof window !== "undefined") {
      window.history.pushState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
      window.dispatchEvent(new CustomEvent("ovis:open-main"));
      return;
    }
    setNotice(t("Cannot locate the target machine or workspace for this requirement."));
  };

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
    setMachine(task.plan?.machine ?? "");
    setModel(task.plan?.model ?? "");
    setPreflight(null);
  };

  const confirmAndDispatch = async (task: TeamTask, overrides: PlanDispatchOverrides = {}): Promise<void> => {
    // The stored plan can outlive its executor (team config edited since the coordinator replied).
    // Confirm as-is would fail team authorization, so open the dispatch editor to pick a valid member (#49).
    if (Object.keys(overrides).length === 0 && task.plan !== null) {
      const problem = planConfirmProblem(state.teams.find((item) => item.id === task.team_id), task.plan);
      if (problem !== null) {
        openDetail(task);
        setNotice(problem);
        return;
      }
    }
    const confirmed = await act(`/api/team/tasks/${task.id}/confirm`, overrides);
    if (confirmed !== null && confirmed.state === "awaiting_dispatch") {
      const dispatched = await act(`/api/team/tasks/${task.id}/dispatch`);
      if (dispatched !== null && dispatched.state === "dispatched") setNotice("已确认并派发成功。");
    }
  };

  const retryDispatch = async (task: TeamTask, targetId?: string, newAttempt = false): Promise<void> => {
    const taskWithRecords = state.tasks.find((item) => item.id === task.id) ?? task;
    const failedTargets = (taskWithRecords.dispatch_records ?? []).filter((record) => record.state !== "succeeded");
    const plan = taskWithRecords.plan;
    const body: Record<string, unknown> = {};
    if (executorId && executorId !== plan?.executor_id) body.executor_id = executorId;
    if (machine && machine !== plan?.machine) body.machine = machine;
    if (workspace && workspace !== plan?.workspace) body.workspace = workspace;
    if (model.trim() !== (plan?.model ?? "")) body.model = model.trim();
    if (targetId !== undefined) body.target_id = targetId;
    else if (failedTargets.length === 1) body.target_id = failedTargets[0]!.target_id;
    if (newAttempt) body.new_attempt = true;
    await act(`/api/team/tasks/${task.id}/retry`, body);
  };

  const runPreflight = async (task: TeamTask): Promise<void> => {
    setNotice(null); setBusy(true);
    try {
      const result = await postJson<{ ok: boolean; targets: { target_id: string; preflight: { ok: boolean; checked_at: string; code?: string; message?: string; checks: { name: string; ok: boolean; message: string }[] } }[] }>(`/api/team/tasks/${task.id}/preflight`, {});
      setPreflight({ taskId: task.id, result });
      const failures = result.targets.filter((item) => !item.preflight.ok);
      if (failures.length > 0) setNotice(`预检未通过：${failures.map((item) => `${item.target_id} ${item.preflight.message ?? item.preflight.code ?? "不可用"}`).join("；")}`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : t("Could not update the card."));
    } finally { setBusy(false); }
  };

  const saveAndRetry = async (task: TeamTask, overrides: PlanDispatchOverrides): Promise<void> => {
    const confirmed = await act(`/api/team/tasks/${task.id}/confirm`, { ...overrides, save_only: false });
    if (confirmed !== null && confirmed.state === "awaiting_dispatch") {
      await act(`/api/team/tasks/${task.id}/dispatch`);
    }
  };

  const saveConfig = async (task: TeamTask, overrides: PlanDispatchOverrides): Promise<void> => {
    const saved = await act(`/api/team/tasks/${task.id}/confirm`, { ...overrides, save_only: true });
    if (saved !== null) setNotice("已保存派发配置。");
  };

  const testCoordinator = async (coordinator: TeamMember): Promise<void> => {
    setProbing(true); setProbeResult(null);
    const payload: TeamMember = coordinator.mode === "acp" ? { ...coordinator, agent_id: "acp" } : coordinator;
    const mode = payload.mode ?? "session";
    try {
      const res = await apiFetch("/api/team/coordinator/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ coordinator: payload }),
      });
      const data: unknown = await res.json().catch(() => null);
      const record = data !== null && typeof data === "object" ? data as Record<string, unknown> : null;
      if (record !== null && typeof record["ok"] === "boolean") {
        setProbeResult(record as unknown as CoordinatorProbeResult);
        return;
      }
      const revision = coordinatorFailureMessage(data).includes("No team route /api/team/coordinator/test") ? await currentWebUiRevision() : null;
      setProbeResult(coordinatorProbeFailure(res.status, mode, data, revision));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
      const revision = message.includes("No team route /api/team/coordinator/test") ? await currentWebUiRevision() : null;
      setProbeResult(coordinatorProbeFailure(0, mode, { ...(code === undefined ? {} : { code }), message }, revision));
    } finally { setProbing(false); }
  };

  const openReturnModal = (task: TeamTask): void => {
    setReturning(task); setReworkNote(""); setReworkTags([]); setReworkNoNote(false); setReworkError(null);
  };

  const submitReturn = async (): Promise<void> => {
    if (returning === null) return;
    if (reworkNote.trim() === "" && reworkTags.length === 0 && !reworkNoNote) {
      setReworkError("请填写具体修改意见、勾选至少一项问题类型，或明确勾选「不附加意见，要求重新完善」。");
      return;
    }
    setReworkError(null);
    const updated = await act(`/api/team/tasks/${returning.id}/return`, {
      note: reworkNote.trim() || undefined,
      tags: reworkTags.length > 0 ? reworkTags : undefined,
      no_note_explicit: reworkNoNote,
    });
    if (updated !== null) { setReturning(null); setReworkNote(""); setReworkTags([]); setReworkNoNote(false); }
  };

  const saveDraft = async (): Promise<void> => {
    if (draft === null) return;
    const problem = teamDraftError(draft);
    if (problem !== null) { setNotice(problem); return; }
    setNotice(null); setBusy(true);
    try {
      const coordinator = draft.coordinator !== null && draft.coordinator.mode === "acp"
        ? { ...normalizeMemberForSave(draft.coordinator), agent_id: "acp" } : (draft.coordinator === null ? null : normalizeMemberForSave(draft.coordinator));
      const payload: TeamConfig = {
        ...draft, name: draft.name.trim(), coordinator,
        executors: draft.executors.map(normalizeMemberForSave),
        fleet_templates: (draft.fleet_templates ?? []).map((entry) => ({ ...entry, machine: entry.machine.trim(), workspace: entry.workspace.trim(), agent_id: entry.agent_id.trim(), purpose: entry.purpose.trim() })),
      };
      const saved = await postJson<TeamConfig>("/api/team/teams", payload);
      setTeamId(saved.id);
      setConfiguring(false); setDraft(null); setAssistResult(null); setAssistBefore(null); setAssistError(null);
      await load();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : t("Could not save the team."));
    } finally { setBusy(false); }
  };

  const runAssist = async (): Promise<void> => {
    if (draft === null) return;
    const prompt = assistPrompt.trim();
    if (prompt === "") { setAssistError("请输入提示词：说明希望如何配置团队与舰队，再点「生成配置」。"); return; }
    setAssistLoading(true); setAssistError(null); setNotice(null);
    const before = draft;
    try {
      const result = await postJson<TeamAssistResult>("/api/team/assist", { draft, prompt });
      if (result.config === undefined) throw new Error(result.note ?? "协调员未返回可用的团队配置。");
      setAssistBefore(before);
      setDraft(result.config);
      setAssistResult(result);
      setNotice("协调员已生成配置预览：下方表单已填入结果并可直接修改；确认无误后点「确认保存生成配置」或右上角「保存配置」。");
    } catch (error) {
      setAssistResult(null);
      setAssistError(`生成失败：${error instanceof Error ? error.message : String(error)}`);
    } finally { setAssistLoading(false); }
  };

  const saveAssistTemplate = (): void => {
    const text = assistPrompt.trim();
    if (text === "") { setAssistError("提示词为空：先输入一段提示词，再保存为模板。"); return; }
    const name = text.replace(/\s+/g, " ").slice(0, 24);
    const next = [...assistTemplates.filter((item) => item.text !== text), {
      id: `prompt-${Date.now().toString(36)}`, name, text,
    }].slice(-10);
    setAssistTemplates(next);
    try { localStorage.setItem(ASSIST_TEMPLATES_KEY, JSON.stringify(next)); } catch { /* storage may be unavailable */ }
    setAssistError(null);
    setNotice(`已保存提示词模板「${name}」，下次可从模板下拉框直接选择。`);
  };

  const discardAssist = (): void => {
    if (assistBefore === null) return;
    setDraft(assistBefore);
    setAssistBefore(null); setAssistResult(null); setAssistError(null);
    setNotice("已放弃本次生成结果，恢复生成前的表单内容。");
  };

  const updateFleetTemplates = (updater: (entries: TeamFleetTemplate[]) => TeamFleetTemplate[]): void => {
    setDraft((prev) => prev === null ? prev : { ...prev, fleet_templates: updater([...(prev.fleet_templates ?? [])]) });
  };

  const updateFleetEntry = (index: number, patch: Partial<TeamFleetTemplate>): void => {
    updateFleetTemplates((entries) => entries.map((entry, at) => at === index ? updateFleetTemplateEntry(entry, patch, machines) : entry));
  };

  const addFleetTemplate = (): void => {
    const sample = discovered[0];
    const machine = sample?.machine ?? machines?.[0]?.name ?? "";
    const workspace = sample?.workspace ?? "";
    const agent = sample?.agent ?? agentKinds[0] ?? "pi";
    updateFleetTemplates((entries) => [...entries, {
      id: `tpl-${Date.now().toString(36)}-${entries.length + 1}`,
      machine, ...(sample?.machineId ? { machine_id: sample.machineId } : {}),
      workspace, ...(sample?.workspaceId ? { workspace_id: sample.workspaceId } : {}),
      agent_id: agent, thinking_level: "medium", purpose: capabilitiesForAgent(agent).join(" / "),
      capabilities: capabilitiesForAgent(agent), session_policy: "create", enabled: true,
    }]);
  };

  const applyFleetToDraft = (): void => {
    if (draft === null) return;
    const result = applyFleetTemplates(draft, draft.fleet_templates ?? []);
    setDraft(result.team);
    setNotice(`已套用舰队清单：新增 ${result.added}、更新 ${result.updated}、移除 ${result.removed} 个舰队成员。检查后点「保存配置」。`);
  };

  const autoRecover = async (task: TeamTask): Promise<void> => {
    const updated = await act(`/api/team/tasks/${task.id}/recover`);
    if (updated !== null) setNotice("已交给协调者自动处理：协调员会结合舰队模板清单重新给出方案，确认后再派发。");
  };

  const retryFailedDirect = async (task: TeamTask): Promise<void> => {
    const latest = state.tasks.find((item) => item.id === task.id) ?? task;
    const failed = (latest.dispatch_records ?? []).filter((record) => record.state !== "succeeded");
    const body: Record<string, unknown> = failed.length === 1 ? { target_id: failed[0]!.target_id } : {};
    const updated = await act(`/api/team/tasks/${task.id}/retry`, body);
    if (updated !== null && updated.state === "dispatched") setNotice("派发成功。");
  };

  const memberEditor = (
    member: TeamMember,
    onChange: (next: TeamMember) => void,
    onRemove: (() => void) | null,
  ) => {
    const currentWorkspace = member.workspace ?? member.workspaces[0] ?? "";
    const machineRow = (machines ?? []).find((item) => (member.machine_id !== undefined && item.id === member.machine_id) || item.name === member.machine);
    const workspaceChoices = [...new Set([
      ...(machineRow?.snapshot?.workspaces ?? []).map((ws) => ws.label),
      ...(machines ?? []).flatMap((item) => (item.snapshot?.workspaces ?? []).map((ws) => ws.label)),
      ...member.workspaces,
      ...(currentWorkspace === "" ? [] : [currentWorkspace]),
    ])].sort();
    const agentChoices = [...new Set([...agentKinds, ...(member.agent_id === "" ? [] : [member.agent_id]), "pi", "claude", "codex", "hermes"])].sort();
    const sessionsHere = discovered.filter((item) =>
      (member.machine === "" || item.machine === member.machine)
      && (currentWorkspace === "" || item.workspace === currentWorkspace));
    const boundSession = member.pane_id === undefined ? "" : (discovered.find((item) => item.pane === member.pane_id)?.key ?? `pane:${member.pane_id}`);
    const machineHint = member.machine.trim() === "" ? ""
      : machineRow === undefined ? "未在已添加的机器中找到这个名字"
      : !machineRow.enabled ? "该机器已停用"
      : machineRow.state === "connected" ? "在线"
      : `当前状态：${machineRow.state}`;
    return (
      <div className="team-member">
        <div className="team-member-head">
          {member.agent_id !== "" && <AgentMark agent={member.agent_id} size={20} />}
          <input className={INPUT} value={member.name} placeholder="成员名称（留空自动用 Agent · 工作区）" aria-label={t("Member name")}
            onChange={(event) => onChange({ ...member, name: event.target.value })} />
          <label className="team-check whitespace-nowrap">
            <input type="checkbox" checked={member.enabled}
              onChange={(event) => onChange({ ...member, enabled: event.target.checked })} />
            {t("Member enabled")}
          </label>
          {onRemove !== null && (
            <button type="button" className="team-ghost" aria-label={t("Remove member")} onClick={onRemove}><Trash2 size={15} /></button>
          )}
        </div>
        <div className="team-member-grid">
          <label className={LABEL}>{t("Workspace")}
            <input className={INPUT} list="team-member-workspaces" value={currentWorkspace} placeholder="先填工作区，如 ovis"
              onChange={(event) => {
                const next = event.target.value;
                const { workspace_id: _wsId, pane_id: _paneId, ...rest } = member;
                const trimmed = next.trim();
                const workspaces = trimmed === "" ? member.workspaces.filter((item) => item !== currentWorkspace)
                  : member.workspaces.includes(trimmed) ? member.workspaces
                  : [trimmed, ...member.workspaces.filter((item) => item !== currentWorkspace)];
                onChange({ ...rest, workspace: next, workspaces });
              }} />
          </label>
          <label className={LABEL}>{t("Target machine")}
            <input className={INPUT} list="team-member-machines" value={member.machine} placeholder="如 我的开发机"
              onChange={(event) => {
                const next = event.target.value;
                const row = (machines ?? []).find((item) => item.name === next);
                const { machine_id: _machineId, ...rest } = member;
                onChange({ ...rest, machine: next, ...(row === undefined ? {} : { machine_id: row.id }) });
              }} />
            {machineHint !== "" && <span className="team-member-hint">{machineHint}</span>}
          </label>
          <label className={LABEL}>{t("AI client")}
            <select className={INPUT} value={member.agent_id}
              onChange={(event) => onChange({ ...member, agent_id: event.target.value })}>
              <option value="">{t("Pick one…")}</option>
              {agentChoices.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
            </select>
          </label>
          <label className={LABEL}>{t("Pick a discovered session")}
            <select className={INPUT} value={boundSession} onChange={(event) => {
              const key = event.target.value;
              if (key === "") { const { pane_id: _drop, ...rest } = member; onChange(rest); return; }
              const found = discovered.find((item) => item.key === key);
              if (found === undefined) return;
              onChange({
                ...member, agent_id: found.agent, machine: found.machine, machine_id: found.machineId,
                pane_id: found.pane, workspace_id: found.workspaceId, workspace: found.workspace,
                workspaces: member.workspaces.includes(found.workspace) ? member.workspaces : [...member.workspaces, found.workspace],
                name: member.name === "" ? `${found.agent} · ${found.workspace}` : member.name,
              });
            }}>
              <option value="">
                {discovered.length === 0 ? t("No discovered sessions on connected PCs")
                  : sessionsHere.length === 0 ? "这台机器/工作区下没有发现会话：不绑定，按会话策略自动处理"
                  : t("Choose machine / workspace / session…")}
              </option>
              {sessionsHere.map((item) => (
                <option key={item.key} value={item.key}>{item.machine} / {item.workspace} / {item.agent} ({item.status})</option>
              ))}
              {boundSession !== "" && !sessionsHere.some((item) => item.key === boundSession) && (
                <option value={boundSession}>当前绑定：{boundSession.replace(/^pane:/, "pane ")}</option>
              )}
            </select>
          </label>
          <label className={LABEL}>模型（可选）
            <input className={INPUT} value={member.model ?? ""} placeholder="留空用 Agent 默认模型"
              onChange={(event) => onChange({ ...member, model: event.target.value })} />
          </label>
          <label className={LABEL}>思考等级（可选）
            <input className={INPUT} list="team-thinking-levels" value={member.thinking_level ?? ""} placeholder={THINKING_LEVELS.slice(0, 4).join(" / ")}
              onChange={(event) => onChange({ ...member, thinking_level: event.target.value })} />
          </label>
          <label className={LABEL}>{t("Session policy")}
            <select className={INPUT} value={member.session_policy}
              onChange={(event) => onChange({ ...member, session_policy: event.target.value as TeamMember["session_policy"] })}>
              <option value="create">{t("Create a new session")}（默认）</option>
              <option value="reuse_idle">{t("Reuse an idle session")}</option>
            </select>
          </label>
          <label className={LABEL}>{t("Start command (optional)")}
            <input className={INPUT} value={member.start_command ?? ""} placeholder="codex / claude / pi …"
              onChange={(event) => onChange({ ...member, start_command: event.target.value })} />
          </label>
          <label className={LABEL}>{t("Capabilities (comma separated)")}
            <input className={INPUT} value={member.capabilities.join(", ")}
              onChange={(event) => onChange({ ...member, capabilities: splitList(event.target.value) })} />
          </label>
          <label className={LABEL}>{t("Allowed workspaces (comma separated)")}
            <input className={INPUT} value={member.workspaces.join(", ")}
              onChange={(event) => onChange({ ...member, workspaces: splitList(event.target.value) })} />
          </label>
        </div>
        <span className="team-hint">会话策略默认创建新会话；已有会话只是可选绑定，不绑定也不影响保存。启动命令用于「通过指令运行其他 Agent」：创建新会话时先启动该命令再下发任务（如 codex --full-auto）；绑定已有会话时不需要。</span>
        <datalist id="team-member-workspaces">{workspaceChoices.map((name) => <option key={name} value={name} />)}</datalist>
        <datalist id="team-member-machines">{(machines ?? []).map((machine) => <option key={machine.id} value={machine.name} />)}</datalist>
        {(member.pane_id !== undefined || member.workspace !== undefined) && (
          <span className="team-member-foot"><Monitor aria-hidden="true" size={14} />{member.machine} / {member.workspace ?? "—"} / {member.pane_id ?? "—"}</span>
        )}
      </div>
    );
  };

  if (configuring && draft !== null) {
    return (
      <div className="team-root" data-testid="team-config">
        <div className="team-head">
          <span className="team-head-badge"><Settings2 aria-hidden="true" /></span>
          <span><span className="team-title">{t("Team configuration")}</span>
          <span className="team-subtitle block">{t("Completes requirements and recommends an executor; never dispatches before you confirm.")}</span></span>
          <span className="team-head-actions">
            <button type="button" className={BTN} onClick={() => { setConfiguring(false); setDraft(null); }}>
              <ArrowLeft size={15} />{t("Back to cards")}
            </button>
            {state.teams.some((item) => item.id === draft.id) && (
              <button type="button" className={BTN} disabled={busy} onClick={() => {
                void (async () => {
                  await fetch(`/api/team/teams/${encodeURIComponent(draft.id)}`, { method: "DELETE" }).catch(() => null);
                  setConfiguring(false); setDraft(null); setTeamId(""); await load();
                })();
              }}>{t("Delete team")}</button>
            )}
            <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => void saveDraft()}>{t("Save configuration")}</button>
          </span>
        </div>
        {notice !== null && <p className="team-notice">{notice}</p>}
        <div className="team-config-scroll">
          <section className="team-config-section">
            <label className={LABEL}>{t("Team name")}
              <input className={INPUT} value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </label>
            <datalist id="team-thinking-levels">{THINKING_LEVELS.map((level) => <option key={level} value={level} />)}</datalist>
          </section>
          <section className="team-config-section team-assist" data-testid="team-assist">
            <div className="team-config-section-head"><Sparkles size={17} aria-hidden="true" /><span className="team-config-section-title">AI 协助配置</span><span className="flex-1" />
              <button type="button" className={BTN_PRIMARY} disabled={assistLoading || busy} onClick={() => void runAssist()}>
                {assistLoading ? "协调员生成中…" : "生成配置"}
              </button>
            </div>
            <span className="team-config-section-sub">写一段提示词说明你希望如何配置团队与舰队（机器、工作区、Agent、模型、分工等）；协调员会结合已发现会话和舰队清单生成配置，结果只填入下方可编辑表单，不会自动保存，需你确认后点保存。</span>
            <div className="team-assist-prompt-row">
              <textarea className={INPUT + " team-assist-prompt"} data-testid="team-assist-prompt" rows={4}
                value={assistPrompt} disabled={assistLoading || busy}
                placeholder="例如：用本机空闲的 claude 会话做协调员；舰队用 ovis 工作区的 pi 做代码开发、codex 做审查，思考等级都用 high。"
                onChange={(event) => setAssistPrompt(event.target.value)} />
              <div className="team-assist-template-row">
                <select className={INPUT} data-testid="team-assist-templates" value="" disabled={assistTemplates.length === 0 || assistLoading}
                  aria-label="提示词模板"
                  onChange={(event) => {
                    const found = assistTemplates.find((item) => item.id === event.target.value);
                    if (found !== undefined) { setAssistPrompt(found.text); setAssistError(null); }
                  }}>
                  <option value="">{assistTemplates.length === 0 ? "暂无已保存的提示词模板" : "选择已保存的提示词模板…"}</option>
                  {assistTemplates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
                <button type="button" className={BTN} disabled={assistLoading || busy || assistPrompt.trim() === ""} onClick={saveAssistTemplate}>保存为模板</button>
              </div>
            </div>
            {assistError !== null && <div className="team-inline-err" data-testid="team-assist-error">{assistError}</div>}
            {assistResult?.config !== undefined && (
              <div className="team-assist-card" data-testid="team-assist-preview">
                <div className="team-assist-head">
                  <b>协调员生成结果预览</b>
                  <span className="team-badge team-badge-awaiting_dispatch">来自 {assistResult.coordinator_name ?? "协调员"} · {assistResult.coordinator_mode === "acp" ? "ACP 模式" : "会话模式"}</span>
                </div>
                {assistResult.summary !== undefined && assistResult.summary !== "" && <div className="team-assist-summary">{assistResult.summary}</div>}
                <div className="team-hint">团队名称：{assistResult.config.name} · 已参考发现 {assistResult.discovered_sessions} 个会话</div>
                <div className="team-hint">舰队成员（{assistResult.config.executors.length}）：{assistResult.config.executors.length === 0 ? "暂无" : assistResult.config.executors.map((member) => `${member.name}（${member.agent_id}@${member.machine}/${member.workspace ?? "—"}${member.model ? ` · ${member.model}` : ""}${member.thinking_level ? ` · ${member.thinking_level}` : ""}）`).join("；")}</div>
                <div className="team-hint">舰队模板（{(assistResult.config.fleet_templates ?? []).length}）：{(assistResult.config.fleet_templates ?? []).length === 0 ? "暂无" : (assistResult.config.fleet_templates ?? []).map((entry) => `${entry.agent_id}@${entry.machine}/${entry.workspace}${entry.model ? ` · ${entry.model}` : ""} · ${entry.thinking_level}`).join("；")}</div>
                {(assistResult.rationale ?? []).length > 0 && <ul className="team-assist-reasons">{(assistResult.rationale ?? []).map((line, index) => <li key={index}>{line}</li>)}</ul>}
                {(assistResult.warnings ?? []).length > 0 && <div className="team-hint">提示：{(assistResult.warnings ?? []).join("；")}</div>}
                <div className="team-assist-confirm-row">
                  <span className="team-hint">下方表单已是可编辑预览，改完再确认保存。</span>
                  <span className="flex-1" />
                  <button type="button" className={BTN} disabled={busy} onClick={discardAssist}>放弃生成结果</button>
                  <button type="button" className={BTN_PRIMARY} data-testid="team-assist-confirm-save" disabled={busy} onClick={() => void saveDraft()}>确认保存生成配置</button>
                </div>
              </div>
            )}
          </section>

          <section className="team-config-section">
            <div className="team-config-section-head"><Sparkles size={17} aria-hidden="true" /><span className="team-config-section-title">{t("Coordinator")}</span></div>
            <span className="team-config-section-sub">{t("Completes requirements and recommends an executor; never dispatches before you confirm.")}</span>
            {draft.coordinator === null
              ? <button type="button" className={BTN + " self-start"}
                  onClick={() => setDraft({ ...draft, coordinator: blankMember("coordinator") })}>
                  <Plus size={14} />{t("Add coordinator")}
                </button>
              : (() => {
                  const coord = draft.coordinator;
                  const mode = coord.mode ?? "session";
                  const acp: TeamAcpConfig = coord.acp ?? { command: "hermes", args: ["acp"], lifecycle: "on_demand", permission_mode: "read_only" };
                  const setCoord = (next: TeamMember): void => {
                    const normalized = next.mode === "acp" ? { ...next, agent_id: "acp" } : next;
                    setDraft({ ...draft, coordinator: normalized }); setProbeResult(null);
                  };
                  return (
                    <div className="flex flex-col gap-2">
                      <div className="team-dispatch-grid">
                        <label className={LABEL}>协调员运行模式
                          <select className={INPUT} value={mode} onChange={(e) => {
                            const nextMode = e.target.value as "session" | "acp";
                            if (nextMode === "acp") {
                              setCoord({ ...coord, mode: "acp", agent_id: "acp", machine: coord.machine || (machines?.[0]?.name ?? "local"), acp });
                            } else {
                              const { acp: _drop, ...rest } = coord;
                              setCoord({ ...rest, mode: "session" });
                            }
                          }}>
                            <option value="session">会话绑定（复用已有终端会话）</option>
                            <option value="acp">ACP Agent（自动启动 / 按需或常驻）</option>
                          </select>
                        </label>
                        <div className={LABEL} style={{ justifyContent: "flex-end" }}>
                          <button type="button" className={BTN} disabled={probing} onClick={() => void testCoordinator(mode === "acp" ? { ...coord, agent_id: "acp" } : coord)}>
                            {probing ? "检测中…" : "测试协调员连接"}
                          </button>
                        </div>
                      </div>
                      {mode === "acp" ? (
                        <div className="team-member">
                          <div className="team-member-head">
                            <input className={INPUT} value={coord.name} placeholder="协调员名称（如 Hermes ACP）"
                              onChange={(e) => setCoord({ ...coord, name: e.target.value })} />
                            <label className="team-check whitespace-nowrap">
                              <input type="checkbox" checked={coord.enabled}
                                onChange={(e) => setCoord({ ...coord, enabled: e.target.checked })} />
                              {t("Member enabled")}
                            </label>
                            <button type="button" className="team-ghost" aria-label={t("Remove member")}
                              onClick={() => { setDraft({ ...draft, coordinator: null }); setProbeResult(null); }}><Trash2 size={15} /></button>
                          </div>
                          <div className="team-dispatch-grid">
                            <label className={LABEL}>ACP 启动命令
                              <input className={INPUT} value={acp.command} placeholder="例如 hermes / bun"
                                onChange={(e) => setCoord({ ...coord, acp: { ...acp, command: e.target.value } })} />
                            </label>
                            <label className={LABEL}>命令参数（支持引号）
                              <input className={INPUT} value={(acp.args ?? []).map((a) => /\s/.test(a) ? `"${a}"` : a).join(" ")} placeholder="例如 acp"
                                onChange={(e) => {
                                  const parsed = splitCommandArgs(e.target.value);
                                  if (parsed.ok) {
                                    setCoord({ ...coord, acp: { ...acp, args: parsed.args } });
                                    setNotice(null);
                                  } else {
                                    setNotice(parsed.error);
                                  }
                                }} />
                            </label>
                            <label className={LABEL}>工作目录（最小权限边界）
                              <input className={INPUT} value={acp.cwd ?? ""} placeholder="留空使用宿主默认目录"
                                onChange={(e) => { const { cwd: _drop, ...rest } = acp; setCoord({ ...coord, acp: e.target.value ? { ...rest, cwd: e.target.value } : rest }); }} />
                            </label>
                            <div className={LABEL}>Agent 类型标识
                              <div className="team-hint">acp（固定；实际执行的是 acp.command）</div>
                            </div>
                            <label className={LABEL}>生命周期
                              <select className={INPUT} value={acp.lifecycle ?? "on_demand"}
                                onChange={(e) => setCoord({ ...coord, acp: { ...acp, lifecycle: e.target.value as "on_demand" | "persistent" } })}>
                                <option value="on_demand">按需启动（用完即退）</option>
                                <option value="persistent">常驻复用（断开自动重连）</option>
                              </select>
                            </label>
                            <label className={LABEL}>权限策略（最小权限）
                              <select className={INPUT} value={acp.permission_mode ?? "read_only"}
                                onChange={(e) => setCoord({ ...coord, acp: { ...acp, permission_mode: e.target.value as "read_only" | "ask" | "auto_read" } })}>
                                <option value="read_only">仅只读（自动拒绝权限请求）</option>
                                <option value="ask">需人工授权（暂停等待批准/拒绝）</option>
                                <option value="auto_read">自动允许只读操作（allow_once）</option>
                              </select>
                            </label>
                            <label className={LABEL}>首选模型（若协议支持）
                              <input className={INPUT} value={acp.model ?? ""} placeholder="留空由 Agent 决定"
                                onChange={(e) => { const { model: _drop, ...rest } = acp; setCoord({ ...coord, acp: e.target.value ? { ...rest, model: e.target.value } : rest }); }} />
                            </label>
                            <label className={LABEL}>环境变量名引用（逗号分隔，严禁填密钥或危险变量）
                              <input className={INPUT} value={(acp.env_refs ?? []).join(", ")} placeholder="如 OPENAI_BASE_URL"
                                onChange={(e) => {
                                  const refs = splitList(e.target.value);
                                  const bad = refs.find((r) => !isSafeEnvRef(r));
                                  setCoord({ ...coord, acp: { ...acp, env_refs: refs } });
                                  if (bad) setNotice(`环境变量引用「${bad}」不合法或被禁止（不能为明文密钥、赋值语句或 loader/Ovis 敏感变量）。`);
                                  else setNotice(null);
                                }} />
                            </label>
                          </div>
                          <span className="team-hint">实际执行的是 acp.command：<code>{acp.command || "（未填写）"}{(acp.args ?? []).length > 0 ? " " + (acp.args ?? []).join(" ") : ""}</code>；Agent 类型固定为 <code>acp</code>。</span>
                          <span className="team-hint">通过标准 ACP (JSON-RPC 2.0 over stdio) 协商能力；若 Agent 不支持 loadSession 或模型选择，会给出兼容提示。</span>
                        </div>
                      ) : memberEditor(coord, setCoord, () => { setDraft({ ...draft, coordinator: null }); setProbeResult(null); })}
                      {probeResult !== null && (
                        <div className={"team-probe-result " + (probeResult.ok ? "is-ok" : "is-err")}>
                          <div><b>{probeResult.ok ? "连接/能力检测通过" : "检测未通过"}</b> · 模式: {probeResult.mode}{probeResult.protocol_version !== undefined ? ` · 协议 v${probeResult.protocol_version}` : ""}{probeResult.status ? ` · 状态: ${probeResult.status}` : ""}</div>
                          {probeResult.agent_info?.name && <div>Agent: {probeResult.agent_info.name}{probeResult.agent_info.version ? ` ${probeResult.agent_info.version}` : ""}</div>}
                          {probeResult.mode === "acp" && probeResult.ok && (
                            <div>会话恢复 (loadSession): {probeResult.supports_load_session ? "支持" : "不支持（重启后将新开会话）"} · 模型切换: {probeResult.supports_model ? "支持" : "未声明"}</div>
                          )}
                          {probeResult.code && <div>错误码：<code>{probeResult.code}</code></div>}
                          {probeResult.error && <div>{probeResult.error}</div>}
                          {probeResult.warnings.length > 0 && <div>提示：{probeResult.warnings.join("；")}</div>}
                        </div>
                      )}
                    </div>
                  );
                })()}
          </section>
          <section className="team-config-section" data-testid="team-fleet-members">
            <div className="team-config-section-head"><User size={17} aria-hidden="true" /><span className="team-config-section-title">{t("Executors")}</span><span className="flex-1" />
              <button type="button" className={BTN}
                onClick={() => setDraft({ ...draft, executors: [...draft.executors, blankMember(`executor-${draft.executors.length + 1}-${Date.now().toString(36)}`)] })}>
                <Plus size={14} />{t("Add member")}
              </button>
            </div>
            <span className="team-config-section-sub">舰队成员实际执行需求（协调员只做规划与派发建议）。每人可直接填工作区、目标机器、Agent 类型、模型和思考等级；已有会话只作为可选绑定。</span>
            {draft.executors.length === 0 && <span className="team-hint">还没有舰队成员：点「添加成员」手工填写，或先用上方「AI 协助配置」生成建议。</span>}
            {draft.executors.map((member, index) => (
              <div key={member.id}>
                {memberEditor(member,
                  (next) => setDraft({ ...draft, executors: draft.executors.map((item, at) => at === index ? next : item) }),
                  () => setDraft({ ...draft, executors: draft.executors.filter((_, at) => at !== index) }))}
              </div>
            ))}
          </section>
          <section className="team-config-section team-fleet" data-testid="team-fleet">
            <div className="team-config-section-head"><SlidersHorizontal size={17} aria-hidden="true" /><span className="team-config-section-title">舰队模板配置清单</span><span className="flex-1" />
              <button type="button" className={BTN} disabled={busy} onClick={addFleetTemplate}><Plus size={14} />新增模板</button>
              <button type="button" className={BTN} disabled={busy || (draft.fleet_templates ?? []).length === 0} onClick={applyFleetToDraft}>套用到团队</button>
            </div>
            <span className="team-config-section-sub">维护每台机器的模型 / Agent / 思考等级 / 用途；可编辑保存，点「套用到团队」按清单生成舰队成员，协调员完善方案时会从清单挑选舰队成员。</span>
            {(draft.fleet_templates ?? []).length === 0 && <span className="team-hint">还没有舰队模板：点「新增模板」，或先使用上方 AI 协助配置生成建议。</span>}
            {(draft.fleet_templates ?? []).map((entry, index) => (
              <div key={entry.id} className="team-fleet-row" data-testid={`team-fleet-row-${index}`}>
                <div className="team-fleet-head">
                  <b>模板 {index + 1}</b>
                  <span className="team-hint">{entry.id}</span>
                  <span className="flex-1" />
                  <label className="team-check"><input type="checkbox" checked={entry.enabled} onChange={(event) => updateFleetEntry(index, { enabled: event.target.checked })} />启用</label>
                  <button type="button" className="team-ghost" aria-label="删除模板" onClick={() => updateFleetTemplates((entries) => entries.filter((_, at) => at !== index))}><Trash2 size={15} /></button>
                </div>
                <div className="team-fleet-grid">
                  <label className={LABEL}>机器<input className={INPUT} list="team-fleet-machines" value={entry.machine} placeholder="如 开发机 / 渲染机" onChange={(event) => updateFleetEntry(index, { machine: event.target.value })} /></label>
                  <label className={LABEL}>工作区<input className={INPUT} list="team-fleet-workspaces" value={entry.workspace} placeholder="如 ovis" onChange={(event) => updateFleetEntry(index, { workspace: event.target.value })} /></label>
                  <label className={LABEL}>Agent<input className={INPUT} list="team-fleet-agents" value={entry.agent_id} placeholder="如 pi / claude / codex / hermes" onChange={(event) => updateFleetEntry(index, { agent_id: event.target.value })} /></label>
                  <label className={LABEL}>模型<input className={INPUT} value={entry.model ?? ""} placeholder="留空使用 Agent 默认模型" onChange={(event) => updateFleetEntry(index, { model: event.target.value })} /></label>
                  <label className={LABEL}>思考等级<input className={INPUT} list="team-thinking-levels" value={entry.thinking_level} placeholder="如 medium / high" onChange={(event) => updateFleetEntry(index, { thinking_level: event.target.value })} /></label>
                  <label className={LABEL}>用途<input className={INPUT} value={entry.purpose} placeholder="如 代码开发 / 科研计算" onChange={(event) => updateFleetEntry(index, { purpose: event.target.value })} /></label>
                </div>
              </div>
            ))}
            <datalist id="team-fleet-machines">{(machines ?? []).map((row) => <option key={row.id} value={row.name} />)}</datalist>
            <datalist id="team-fleet-workspaces">{((machines ?? []).flatMap((row) => row.snapshot?.workspaces ?? []).map((ws) => ws.label).filter((label, index, list) => list.indexOf(label) === index)).map((label) => <option key={label} value={label} />)}</datalist>
            <datalist id="team-fleet-agents">{[...new Set([...agentKinds, "pi", "claude", "codex", "hermes"])].map((kind) => <option key={kind} value={kind} />)}</datalist>
          </section>
          <section className="team-config-section">
            <div className="team-config-section-head"><Settings2 size={17} aria-hidden="true" /><span className="team-config-section-title">{t("Dispatch preferences")}</span></div>
            <span className="team-config-section-sub">默认创建新会话；只有勾选「优先复用空闲会话」时才复用已打开的空闲会话。</span>
            {([
              ["allow_new_session", t("Allow creating a new session")],
              ["reuse_idle_session", t("Prefer reusing an idle session")],
              ["allow_new_workspace", t("Allow creating a new workspace")],
            ] as const).map(([key, label]) => (
              <label key={key} className="team-pref-row">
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
    <div className="team-root" data-testid="team-desk">
      <div className="team-head">
        <span className="team-head-badge"><ClipboardList aria-hidden="true" /></span>
        <span className="min-w-0">
          <span className="team-title">{t("Team desk")}</span>
          <span className="team-subtitle block">
            {team === undefined ? t("No team yet — open Team configuration to add a coordinator and executors.")
              : `${t("Coordinator")}: ${team.coordinator?.name ?? "—"} · ${t("Executors")}: ${team.executors.filter((m) => m.enabled).map((m) => m.name).join(", ") || "—"}`}
            {` · ${t("Pending")} ${activeTasks.length}`}
          </span>
        </span>
        {state.teams.length > 0 && (
          <label className="team-switcher" data-testid="team-switcher-label">
            <span className="team-switcher-caption">{t("Current team")}</span>
            <select className="team-switcher-select" data-testid="team-switcher" value={teamId} onChange={(event) => setTeamId(event.target.value)} aria-label={t("Team")}>
              {state.teams.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
        )}
        <span className="team-head-actions">
          <button type="button" className={BTN} onClick={() => { setDraft(team ?? blankTeam()); setConfiguring(true); setAssistResult(null); }}>
            <Settings2 size={15} />{t("Team configuration")}
          </button>
          {state.teams.length > 0 && (
            <button type="button" className={BTN} onClick={() => { setDraft(blankTeam()); setConfiguring(true); setAssistResult(null); }}>
              <Plus size={15} />{t("New team")}
            </button>
          )}
          <button type="button" className={BTN_PRIMARY} disabled={teamId === ""} onClick={() => setCreating(true)}>
            <Plus size={15} />{t("New requirement")}
          </button>
        </span>
      </div>
      <div className="team-segmented team-view-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={view === "tasks"} aria-pressed={view === "tasks"}
          className={"team-seg" + (view === "tasks" ? " is-active" : "")} onClick={() => setView("tasks")}>
          <ClipboardList size={14} aria-hidden="true" />{t("Requirement center")}
          <span className="team-seg-count">{state.tasks.filter((task) => teamId === "" || task.team_id === teamId).length}</span>
        </button>
        <button type="button" role="tab" aria-selected={view === "reports"} aria-pressed={view === "reports"}
          className={"team-seg" + (view === "reports" ? " is-active" : "")} onClick={() => {
            setView("reports");
            void getJson<InboxSummary>("/api/inbox/summary").then(setInboxSummary).catch(() => undefined);
          }}>
          <Bell size={14} aria-hidden="true" />{t("Report center")}
          {inboxSummary !== null && inboxSummary.unread + inboxSummary.needs_action > 0 && (
            <span className="team-seg-count is-urgent">{inboxSummary.unread + inboxSummary.needs_action}</span>
          )}
        </button>
      </div>
      {view === "reports" ? (
        <div className="team-reports-pane" data-testid="team-reports">
          <InboxBoard standalone={false} machines={machines} summary={inboxSummary}
            onOpenRequirement={(id) => { setView("tasks"); setDetailId(id); void load(); }}
            onChanged={() => { void load(); void getJson<InboxSummary>("/api/inbox/summary").then(setInboxSummary).catch(() => undefined); }} />
        </div>
      ) : (
      <>
      {urgentTasks.length > 0 && (
        <div className="team-needs-action" data-testid="team-needs-action">
          <Bell size={15} aria-hidden="true" />
          <span><b>{t("Needs you ({count})", { count: urgentTasks.length })}</b>{t("Dispatch results are uncertain or could not be handled automatically; confirm before continuing.")}</span>
          <button type="button" className={BTN} onClick={() => { setDetailId(urgentTasks[0]!.id); }}>{t("Open first item")}</button>
        </div>
      )}
      <div className="team-toolbar">
        <div className="team-segmented">
          {([...TEAM_TASK_GROUPS, "all"] as const).map((option) => {
            const count = state.tasks.filter((task) => (teamId === "" || task.team_id === teamId)
              && (showArchived || task.archived_at === null)
              && (option === "all" || groupOfTask(task) === option)).length;
            const urgent = option === "pending" && urgentTasks.length > 0;
            return (
              <button key={option} type="button" aria-pressed={tab === option}
                className={"team-seg" + (tab === option ? " is-active" : "")} onClick={() => setTab(option)}>
                {option === "all" ? t("All") : TASK_GROUP_LABEL[option]}
                <span className={"team-seg-count" + (urgent ? " is-urgent" : "")}>{count}</span>
              </button>
            );
          })}
        </div>
        <label className="team-check">
          <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
          {t("Include archived")}
        </label>
      </div>
      <div className="team-controls">
        <label className="team-search">
          <Search aria-hidden="true" />
          <input type="search" value={search} placeholder={t("Search requirements…")} aria-label={t("Search requirements…")}
            onChange={(event) => setSearch(event.target.value)} />
          {search !== "" && (
            <button type="button" className="team-search-clear" aria-label={t("Clear search")} title={t("Clear search")} onClick={() => setSearch("")}>
              <X aria-hidden="true" />
            </button>
          )}
        </label>
        <label className="team-sort-field">
          <ArrowUpDown aria-hidden="true" />
          <select className={INPUT} value={sort} aria-label={t("Sort by")} onChange={(event) => setSort(event.target.value as TeamSort)}>
            {TEAM_SORT_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option === "updated" ? t("Recently updated") : option === "newest" ? t("Newest first") : option === "oldest" ? t("Oldest first") : option === "priority" ? t("By priority") : t("Machine")}
              </option>
            ))}
          </select>
        </label>
      </div>
      <details className="team-disclosure">
        <summary>
          <SlidersHorizontal aria-hidden="true" />{t("Filters")}
          {activeFilterCount > 0 && <span className="team-filter-count">{activeFilterCount}</span>}
        </summary>
        <div className="team-disclosure-body team-filter-grid">
          <label className={LABEL}>{t("Executor")}
            <select className={INPUT} value={filterExecutor} onChange={(event) => setFilterExecutor(event.target.value)}>
              <option value="">{t("All executors")}</option>
              {executorOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <label className={LABEL}>{t("Machine")}
            <select className={INPUT} value={filterMachine} onChange={(event) => setFilterMachine(event.target.value)}>
              <option value="">{t("All machines")}</option>
              {machineOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <label className={LABEL}>{t("Workspace")}
            <select className={INPUT} value={filterWorkspace} onChange={(event) => setFilterWorkspace(event.target.value)}>
              <option value="">{t("All workspaces")}</option>
              {workspaceOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          {(activeFilterCount > 0 || search !== "") && (
            <button type="button" className={BTN + " self-start"} onClick={clearFilters}>{t("Clear filters")}</button>
          )}
        </div>
      </details>
      {notice !== null && <p className="team-notice">{notice}</p>}
      <div className="team-main">
        <div className="team-scroll"><div className="team-grid">
          {cards.length === 0 && (
            <div className="team-empty">
              <span className="team-empty-icon"><ClipboardList aria-hidden="true" /></span>
              <span className="team-empty-title">{narrowing ? t("No requirement cards match these filters.") : tab === "pending" ? t("No pending requirement cards.") : t("No requirement cards here yet.")}</span>
              <span className="team-empty-sub">{narrowing ? t("Try another search or clear the filters.") : tab === "pending" ? t("Open All to view dispatched or archived cards.") : teamId === "" ? "还没有团队：点「团队配置」添加协调员与舰队成员。" : t("What should the team do?")}</span>
              {narrowing
                ? <button type="button" className={BTN} onClick={clearFilters}>{t("Clear filters")}</button>
                : <button type="button" className={BTN_PRIMARY} disabled={teamId === ""} onClick={() => setCreating(true)}>
                    <Plus size={15} />{t("New requirement")}
                  </button>}
            </div>
          )}
          {cards.map((task) => {
            const executor = state.teams.find((item) => item.id === task.team_id)?.executors.find((m) => m.id === task.plan?.executor_id);
            const jumpSource = taskJumpSource(task);
            return (
              <article key={task.id} className={"team-card" + (task.state === "needs_action" ? " is-urgent" : "")} onClick={() => openDetail(task)}>
                <div className="team-card-top">
                  <span className="team-card-group">{TASK_GROUP_LABEL[groupOfTask(task)]}</span>
                  <span className={"team-badge team-badge-" + task.state}>{STATE_LABEL[task.state]}{task.archived_at !== null ? ` · ${t("Archived card")}` : ""}</span>
                  <button type="button" className="team-ghost" onClick={(event) => { event.stopPropagation(); openDetail(task); }}>
                    {t("Details")}<ArrowUpRight size={14} aria-hidden="true" />
                  </button>
                </div>
                <span className="team-card-title">{task.plan?.title ?? task.requirement}</span>
                <p className="team-card-summary">{task.plan?.summary ?? task.requirement}</p>
                {task.queue_position != null && (
                  <p className="team-card-note">排队第 {task.queue_position} 位，协调员处理完上一条自动轮到它。
                    <button type="button" className="team-ghost" onClick={(event) => { event.stopPropagation(); void act(`/api/team/tasks/${task.id}/queue-up`); }}>上移</button>
                    <button type="button" className="team-ghost" onClick={(event) => { event.stopPropagation(); void act(`/api/team/tasks/${task.id}/queue-cancel`); }}>取消排队</button>
                  </p>
                )}
                {linked[task.id] !== undefined && (
                  <p className="team-linked">
                    <span className="team-linked-type">{REPORT_TYPE_LABEL[linked[task.id]!.latestType] ?? linked[task.id]!.latestType}</span>
                    <span className="team-linked-text">关联汇报 {linked[task.id]!.count} 条{linked[task.id]!.delivery ? " · 已交付" : ""}：{linked[task.id]!.latest}</span>
                    <button type="button" className="team-ghost" onClick={(event) => { event.stopPropagation(); setView("reports"); }}>查看汇报</button>
                  </p>
                )}
                {task.state === "refining" && task.queue_position == null && (
                  <p className="team-coord-status">
                    <span className={"team-live-dot" + (task.coordinator_status === "working" ? "" : " is-busy")} />
                    {task.refine_sent_at ? `已发送完善请求 ${new Date(task.refine_sent_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · 协调员${task.coordinator_status === "working" ? "工作中" : task.coordinator_status === "blocked" ? "等待回应" : "空闲未响应"} · 已用时 ${Math.max(0, Math.round((Date.now() - Date.parse(task.refine_sent_at)) / 60000))} 分钟` : "等待发送完善请求…"}
                  </p>
                )}
                {task.note !== null && <p className="team-card-note">{task.note.replace(/Coordinator .* not reached: session \S+ is working\..*/, "协调员正忙，空闲后会自动继续完善，不用手动重试。").replace(/Coordinator .* not reached:.*/, "暂时联系不上协调员，恢复后会自动继续完善。")}</p>}
                {(task.state === "dispatch_failed" || task.state === "needs_action") && (() => {
                  const failure = (task.dispatch_records ?? []).map((record) => record.failure).find((item) => item !== undefined);
                  return failure === undefined ? null : <p className="team-card-note team-inline-err">派发失败：{failure.message}（{failure.code}）</p>;
                })()}
                <div className="team-meta">
                  <span className="team-meta-row">
                    {executor !== undefined ? <AgentMark agent={executor.agent_id} size={15} /> : <User aria-hidden="true" />}
                    {t("Executor")} <b>{executor?.name ?? task.plan?.executor_id ?? "—"}</b>
                  </span>
                  <span className="team-meta-row"><Monitor aria-hidden="true" />{t("Target machine")} <b>{task.plan?.machine ?? executor?.machine ?? "—"}</b></span>
                  <span className="team-meta-row"><Folder aria-hidden="true" />{t("Workspace")} <b>{task.plan?.workspace ?? "—"}</b></span>
                  <span className="team-meta-row team-card-times">
                    <Clock aria-hidden="true" />
                    <span>{t("Created")} <b>{formatTeamTime(task.created_at)}</b></span>
                    <span>{t("Updated")} <b>{formatTeamTime(task.updated_at)}</b></span>
                  </span>
                </div>
                <div className="team-card-actions" onClick={(event) => event.stopPropagation()}>
                  {task.state === "awaiting_confirm" && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy} data-testid={`team-card-confirm-${task.id}`}
                      onClick={() => void confirmAndDispatch(task)}><Send size={15} aria-hidden="true" />{t("Confirm and dispatch")}</button>
                  )}
                  {task.state === "awaiting_dispatch" && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${task.id}/dispatch`)}><Send size={15} aria-hidden="true" />{t("Dispatch")}</button>
                  )}
                  {task.state === "dispatching" && (
                    <span className="team-dispatch-live">正在派发，请稍候…</span>
                  )}
                  {(task.state === "dispatch_failed" || (task.state === "needs_action" && (task.dispatch_records?.length ?? 0) > 0)) && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy} data-testid={`team-card-retry-${task.id}`}
                      onClick={() => void retryFailedDirect(task)}><Send size={15} aria-hidden="true" />重试派发</button>
                  )}
                  {hasRecoverableDispatchFailure(task) && (
                    <button type="button" className={BTN} disabled={busy} data-testid={`team-card-auto-recover-${task.id}`}
                      onClick={() => void autoRecover(task)}><Sparkles size={15} aria-hidden="true" />协调者自动处理</button>
                  )}
                  {task.state === "needs_action" && (task.dispatch_records?.length ?? 0) === 0 && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy} data-testid={`team-card-confirm-${task.id}`}
                      onClick={() => void confirmAndDispatch(task)}><Send size={15} aria-hidden="true" />{t("Confirm and dispatch")}</button>
                  )}
                  {task.state === "refining" && (
                    <button type="button" className={BTN} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${task.id}/prepare`)}>{t("Ask coordinator again")}</button>
                  )}
                  {task.state === "dispatched" && jumpSource !== null && (
                    <button type="button" className={BTN_PRIMARY} data-testid={"task-jump-" + task.id} disabled={busy}
                      onClick={() => jumpToSource(jumpSource)}><ArrowUpRight size={15} aria-hidden="true" />{t("Jump to session")}</button>
                  )}
                  <button type="button" className={BTN} disabled={busy}
                    onClick={() => { if (window.confirm(`删除需求 ${task.id}？此操作不可恢复。`)) void act(`/api/team/tasks/${task.id}/delete`); }}>删除</button>
                  {task.state === "dispatched" && task.archived_at === null && (
                    <button type="button" className={BTN} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${task.id}/archive`)}>{t("Archive")}</button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
        {team?.coordinator != null && (
          <div className="team-coordinator-bar">
            <span className="team-live-dot" />
            <span>{t("Coordinator")} <b>{team.coordinator.name}</b> {t("refines new requirements automatically")}</span>
          </div>
        )}
        </div>
        {detail !== null && (
          <aside className="team-detail" data-testid="team-detail">
            <div className="team-detail-head">
              <span className="team-detail-title">{detail.plan?.title ?? detail.id}</span>
              <span className={"team-badge team-badge-" + detail.state}>{STATE_LABEL[detail.state]}</span>
              <span className="flex-1" />
              <button type="button" className="team-ghost" onClick={() => setDetailId(null)} aria-label={t("Close")}><X size={16} /></button>
            </div>
            <div><div className="team-section-label">{t("Original requirement")}</div><p className="team-section-body">{detail.requirement}</p></div>
            {detail.references.length > 0 && (
              <div><div className="team-section-label">{t("References")}</div><p className="team-section-body">{detail.references.join(" · ")}</p></div>
            )}
            {detail.pending_permission ? (
              <div className="team-perm-alert" data-testid="team-pending-permission">
                <div><b>ACP 协调员等待人工授权：</b>{detail.pending_permission.description}</div>
                <div className="team-detail-actions" style={{ marginTop: 6 }}>
                  {detail.pending_permission.options.map((opt) => (
                    <button key={opt.option_id} type="button" className={opt.kind?.startsWith("allow") ? BTN_PRIMARY : BTN} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${detail.id}/permission`, { permission_id: detail.pending_permission!.id, option_id: opt.option_id })}>
                      {opt.name ?? opt.option_id}{opt.kind ? ` (${opt.kind})` : ""}
                    </button>
                  ))}
                  <button type="button" className={BTN} disabled={busy}
                    onClick={() => void act(`/api/team/tasks/${detail.id}/permission`, { permission_id: detail.pending_permission!.id, action: "cancel" })}>
                    取消请求
                  </button>
                </div>
              </div>
            ) : detail.coordinator_waiting_permission && (
              <p className="team-perm-alert">ACP 协调员等待授权：{detail.coordinator_waiting_permission}</p>
            )}
            {detail.note !== null && <p className="team-card-note">{detail.note}</p>}
            {(detail.feedback_history ?? []).length > 0 && (
              <div>
                <div className="team-section-label">退回意见与送达回执</div>
                <div className="team-feedback-list">
                  {[...(detail.feedback_history ?? [])].reverse().map((fb) => (
                    <div key={fb.id} className="team-feedback-card">
                      <div className="team-feedback-top">
                        <span className={"team-delivery-badge team-delivery-" + fb.delivery_status}>{DELIVERY_LABEL[fb.delivery_status]}</span>
                        <span className="team-hint">第 {fb.version} 版 · {new Date(fb.created_at).toLocaleString()}</span>
                        {fb.delivery_receipt && <span className="team-hint">回执: {fb.delivery_receipt}</span>}
                      </div>
                      <div>{fb.no_note_explicit ? "（用户明确未附加具体意见，要求重新完善）" : fb.note}</div>
                      {fb.tags.length > 0 && <div className="team-hint">类型：{fb.tags.join(" / ")}</div>}
                      {fb.delivered_at && <div className="team-hint">送达：{new Date(fb.delivered_at).toLocaleTimeString()}{fb.acknowledged_at ? ` · 已接收：${new Date(fb.acknowledged_at).toLocaleTimeString()}` : ""}{fb.completed_at ? ` · 已回交：${new Date(fb.completed_at).toLocaleTimeString()}` : ""}</div>}
                      {fb.coordinator_response && <div className="team-hint"><b>协调员回应</b>：{fb.coordinator_response}</div>}
                      {fb.failure_reason && <div className="team-inline-err">{fb.failure_reason}</div>}
                      {detail.state === "refining"
                        && fb.version === (detail.version ?? 1)
                        && fb.id === detail.feedback_history?.[detail.feedback_history.length - 1]?.id
                        && (fb.delivery_status === "failed" || fb.delivery_status === "timeout") && (
                        <button type="button" className={BTN + " self-start"} disabled={busy}
                          onClick={() => void act(`/api/team/tasks/${detail.id}/retry-feedback`, { delivery_id: fb.id })}>重发反馈</button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div><div className="team-section-label">活动时间线</div>
              {(detail.activity ?? [{ at: detail.created_at, kind: "created", text: "需求已创建" }]).map((a, i) => (
                <p key={i} className="team-section-body">{new Date(a.at).toLocaleString()} · {a.text}{a.detail ? `（${a.detail}）` : ""}</p>
              ))}
              {detail.refine_sent_at && <p className="team-section-body">协调员模式 {detail.coordinator_mode ?? "session"} · {detail.coordinator_mode === "acp" ? `ACP 会话 ${detail.acp_session_id ?? "初始化中"}` : `会话 ${detail.coordinator_pane_id ?? "—"}`} · 状态 {detail.coordinator_status ?? "未知"}{detail.coordinator_delivery ? ` · 送达状态 ${DELIVERY_LABEL[detail.coordinator_delivery]}` : ""} · 发送于 {new Date(detail.refine_sent_at).toLocaleString()}</p>}
              <button type="button" className={BTN} disabled={busy}
                onClick={() => { if (window.confirm(`删除需求 ${detail.id}？此操作不可恢复。`)) { void act(`/api/team/tasks/${detail.id}/delete`); setDetailId(null); } }}>删除需求</button>
            </div>
            {detail.queue_position != null && <p className="team-card-note">协调员队列第 {detail.queue_position} 位（第 {detail.version ?? 1} 版）</p>}
            {linked[detail.id] !== undefined && (
              <div><div className="team-section-label">关联汇报（{linked[detail.id]!.count}）<button type="button" className="team-ghost" onClick={() => setView("reports")}>打开汇报中心</button></div>
                {linked[detail.id]!.items.map((item) => (
                  <p key={item.id} className="team-section-body">[{REPORT_TYPE_LABEL[item.type] ?? item.type}] {item.body}</p>
                ))}
              </div>
            )}
            {detail.plan === null
              ? <>
                  <p className="team-section-body" style={{color:"var(--text-dim)"}}>{t("The coordinator is refining this requirement; the completed plan will appear here for your confirmation.")}</p>
                  <button type="button" className={BTN + " self-start"} disabled={busy}
                    onClick={() => void act(`/api/team/tasks/${detail.id}/prepare`)}>{t("Ask coordinator again")}</button>
                </>
              : <>
                <div><div className="team-section-label">{t("Refined")}</div><p className="team-section-body">{detail.plan.refined_requirement}</p></div>
                {detail.plan.coordinator_response && (
                  <div><div className="team-section-label">协调员对上一轮意见的回应</div><p className="team-section-body">{detail.plan.coordinator_response}</p></div>
                )}
                {(detail.plan_history ?? []).length > 0 && (() => {
                  const prev = detail.plan_history![detail.plan_history!.length - 1]!;
                  const diff = computePlanDiff(prev, detail.plan);
                  if (diff.length === 0) return null;
                  return (
                    <details className="team-diff-box">
                      <summary className="text-xs cursor-pointer"><b>计划版本差异</b>（v{prev.version} → v{detail.plan.version}，共 {diff.length} 项变更）</summary>
                      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 3 }}>
                        {diff.map((d) => (
                          <div key={d.field} className="team-diff-row">
                            <b>{d.label}</b>: <span className="team-diff-before">{d.before}</span> → <span className="team-diff-after">{d.after}</span>
                          </div>
                        ))}
                      </div>
                    </details>
                  );
                })()}
                {detail.plan.constraints.length > 0 && <div><div className="team-section-label">{t("Constraints")}</div><p className="team-section-body">{detail.plan.constraints.join("; ")}</p></div>}
                {detail.plan.acceptance.length > 0 && <div><div className="team-section-label">{t("Acceptance")}</div><p className="team-section-body">{detail.plan.acceptance.join("; ")}</p></div>}
                {detail.state !== "dispatched" ? (
                  <TeamDispatchEditor
                    task={detail}
                    team={detailTeam}
                    machines={teamOptions.machines}
                    agents={teamOptions.agents.length > 0 ? teamOptions.agents : agentKinds}
                    busy={busy}
                    onConfirmAndDispatch={(overrides) => confirmAndDispatch(detail, overrides)}
                    onSaveAndRetry={(overrides) => saveAndRetry(detail, overrides)}
                    onSave={(overrides) => saveConfig(detail, overrides)}
                  />
                ) : (
                  <div><div className="team-section-label">{t("Execution prompt")}</div><pre className="team-prompt">{detail.plan.prompt}</pre></div>
                )}
                {detail.dispatch_target !== null && (
                  <div className="team-dispatch-session" data-testid="detail-dispatched">
                    <span className="text-xs text-text-dim">
                      {t("Dispatched to")}: {detail.dispatch_target.machine} / {detail.dispatch_target.workspace} / {detail.dispatch_target.pane_id ?? "—"}
                      {detail.plan.model ? ` · 模型: ${detail.plan.model}` : ""}
                    </span>
                    {detailJump !== null && (
                      <button type="button" className={BTN} data-testid="detail-jump" onClick={() => jumpToSource(detailJump)}>
                        <ArrowUpRight size={14} aria-hidden="true" />{t("Jump to session")}
                      </button>
                    )}
                  </div>
                )}
                {preflight?.taskId === detail.id && (
                  <div className="team-preflight-box">
                    <div className="team-section-label">派发前预检结果（{new Date(preflight.result.targets[0]?.preflight.checked_at ?? Date.now()).toLocaleString()}）</div>
                    {preflight.result.targets.map((item) => (
                      <div key={item.target_id} className={"team-preflight-item" + (item.preflight.ok ? " is-ok" : " is-fail")}>
                        <b>{item.target_id} · {item.preflight.ok ? "可派发" : (item.preflight.message ?? item.preflight.code ?? "不可用")}</b>
                        {item.preflight.checks.map((check, index) => (
                          <span key={index} className={check.ok ? "is-ok" : "is-fail"}>{check.ok ? "✓" : "✗"} {check.name}：{check.message}</span>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
                {(detail.dispatch_records ?? []).length > 0 && (
                  <div className="team-dispatch-records">
                    <div className="team-section-label">派发结果（{detail.dispatch_summary?.succeeded ?? 0}/{(detail.dispatch_records ?? []).length} 成功）</div>
                    {(detail.dispatch_records ?? []).map((record) => (
                      <div key={record.dispatch_id} className={"team-dispatch-record is-" + record.state} data-testid={"dispatch-record-" + record.target_id}>
                        <div className="team-dispatch-head">
                          <b>{record.target.executor_id} · {record.target.machine} / {record.target.workspace}</b>
                          <span className={"team-dispatch-badge is-" + record.state}>{DISPATCH_LABEL[record.state] ?? record.state}</span>
                        </div>
                        <div className="team-dispatch-meta">
                          目标 {record.target_id} · 派发标识 {record.dispatch_id} · 第 {record.attempt} 次 · {new Date(record.updated_at).toLocaleString()}
                          {record.pane_id ? ` · 会话 ${record.pane_id}` : ""}
                          {record.target.model ? ` · 模型 ${record.target.model}` : ""}
                        </div>
                        {(record.progress ?? []).length > 0 && (
                          <ol className="team-provision-steps" aria-label={t("Session preparation progress")} data-testid={"dispatch-progress-" + record.target_id}>
                            {[...(record.progress ?? [])].sort((a, b) => (PROVISION_ORDER[a.stage] ?? 99) - (PROVISION_ORDER[b.stage] ?? 99)).map((step, index) => (
                              <li key={`${step.stage}-${index}`} className={"team-provision-step is-" + step.state}>
                                <span className="team-provision-dot" aria-hidden="true" />
                                <span className="team-provision-stage">{step.stage === "prepare" ? t("Prepare environment") : step.stage === "create" ? t("Create session") : step.stage === "ready" ? t("Wait until ready") : step.stage === "deliver" ? t("Deliver task") : step.stage === "started" ? t("Started") : t("Failed")}</span>
                                <span className="team-provision-message">{step.message}</span>
                              </li>
                            ))}
                          </ol>
                        )}
                        {record.session !== undefined && (
                          <div className="team-dispatch-session">
                            <span>{record.session.action === "created" ? t("Created session") : t("Reused idle session")} · {record.session.session_id}</span>
                            {(record.session.pane_id ?? record.pane_id) !== undefined && (
                              <button type="button" className={BTN} data-testid={"dispatch-jump-" + record.target_id}
                                onClick={() => jumpToSource(recordJumpSource(record))}>
                                {t("Open session")}
                              </button>
                            )}
                          </div>
                        )}
                        {record.session === undefined && record.pane_id !== undefined && record.pane_id !== "" && (
                          <div className="team-dispatch-session">
                            <span>会话 · {record.pane_id}</span>
                            <button type="button" className={BTN} data-testid={"dispatch-jump-" + record.target_id}
                              onClick={() => jumpToSource(recordJumpSource(record))}>{t("Open session")}</button>
                          </div>
                        )}
                        {record.failure !== undefined && (
                          <div className="team-dispatch-failure">
                            <div><b>{record.failure.message}</b></div>
                            <div>原因代码：{record.failure.code} · 发生时间：{new Date(record.failure.at).toLocaleString()} · {record.failure.retryable ? "可重试" : "需人工处理"}</div>
                            <ul>{record.failure.hints.map((hint, index) => <li key={index}>{hint}</li>)}</ul>
                          </div>
                        )}
                        {record.state !== "succeeded" && record.state !== "dispatching" && (
                          <span className="team-dispatch-actions">
                            <button type="button" className={BTN} disabled={busy}
                              onClick={() => void retryDispatch(detail, record.target_id)}>仅重试此目标</button>
                            {record.failure?.code === "delivery_unknown" && (
                              <button type="button" className={BTN} disabled={busy}
                                onClick={() => void retryDispatch(detail, record.target_id, true)}>确认未执行并新尝试重发</button>
                            )}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <div className="team-detail-actions">
                  {detail.state === "awaiting_dispatch" && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy}
                      onClick={() => void act(`/api/team/tasks/${detail.id}/dispatch`)}>{t("Dispatch")}</button>
                  )}
                  {(detail.state === "awaiting_confirm" || detail.state === "awaiting_dispatch" || detail.state === "dispatch_failed" || detail.state === "needs_action") && (
                    <button type="button" className={BTN} disabled={busy}
                      onClick={() => void runPreflight(detail)}>派发前预检</button>
                  )}
                  {detail.state === "dispatching" && (
                    <span className="team-dispatch-live">正在派发，服务重启后会自动恢复为可追踪状态…</span>
                  )}
                  {(detail.state === "dispatch_failed" || (detail.state === "needs_action" && (detail.dispatch_records?.length ?? 0) > 0)) && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy}
                      onClick={() => void retryDispatch(detail)}>重试失败目标</button>
                  )}
                  {hasRecoverableDispatchFailure(detail) && (
                    <button type="button" className={BTN} disabled={busy} data-testid={`team-detail-auto-recover-${detail.id}`}
                      onClick={() => void autoRecover(detail)}><Sparkles size={15} aria-hidden="true" />协调者自动处理</button>
                  )}
                  {detail.state === "needs_action" && (detail.dispatch_records?.length ?? 0) === 0 && (
                    <button type="button" className={BTN_PRIMARY} disabled={busy}
                      onClick={() => void confirmAndDispatch(detail)}>{t("Confirm and dispatch")}</button>
                  )}
                  <button type="button" className={BTN} disabled={busy}
                    onClick={() => openReturnModal(detail)}>{t("Back to coordinator")}</button>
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
      </>
      )}
      {creating && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center" data-testid="team-new">
          <div className="team-modal-scrim" aria-hidden="true" onClick={() => setCreating(false)} />
          <div role="dialog" aria-modal="true" aria-label={t("New requirement")}
            className="team-modal">
            <span className="team-modal-title">{t("New requirement")}</span>
            <label className={LABEL}>{t("What should the team do?")}
              <textarea className={INPUT} rows={4} autoFocus value={requirement}
                placeholder={t("New requirement in plain words…")}
                onChange={(event) => setRequirement(event.target.value)} />
            </label>
            <label className={LABEL}>{t("References (optional, comma separated)")}
              <input className={INPUT} value={references} placeholder={t("Links, file paths…")}
                onChange={(event) => setReferences(event.target.value)} />
            </label>
            <p className="team-modal-sub">
              {team?.coordinator != null
                ? `${t("Coordinator")} ${team.coordinator.name} ${t("refines it automatically; you confirm before dispatch.")}`
                : t("No coordinator configured yet — the card will wait in refining.")}
            </p>
            <div className="team-modal-actions">
              <button type="button" className={BTN} onClick={() => setCreating(false)}>{t("Cancel")}</button>
              <button type="button" className={BTN_PRIMARY} disabled={busy || requirement.trim() === ""}
                onClick={() => void create()}>{t("Submit requirement")}</button>
            </div>
          </div>
        </div>
      )}
      {returning !== null && (
        <div className="fixed inset-0 z-[92] flex items-center justify-center" data-testid="team-return-modal">
          <div className="team-modal-scrim" aria-hidden="true" onClick={() => setReturning(null)} />
          <div role="dialog" aria-modal="true" aria-label="退回协调者" className="team-modal">
            <span className="team-modal-title">退回协调者 · {returning.id}</span>
            <span className="team-hint">原需求与当前计划（{returning.plan ? `v${returning.plan.version} · ${returning.plan.machine}/${returning.plan.workspace}` : "暂无计划"}）将一并保留并投递给协调者。</span>
            <div className="team-tag-row">
              {REWORK_TAG_OPTIONS.map((opt) => (
                <label key={opt.id} className="team-tag-check">
                  <input type="checkbox" checked={reworkTags.includes(opt.id)}
                    onChange={(e) => setReworkTags((prev) => e.target.checked ? [...prev, opt.id] : prev.filter((t) => t !== opt.id))} />
                  {opt.label}
                </label>
              ))}
            </div>
            <label className={LABEL}>具体修改意见
              <textarea className={INPUT} rows={4} autoFocus value={reworkNote}
                placeholder="请说明要调整什么（例如：更换到另一台机器上的 codex，补充回滚约束，修改验收标准）…"
                onChange={(e) => { setReworkNote(e.target.value); if (reworkError) setReworkError(null); }} />
            </label>
            <label className="team-check">
              <input type="checkbox" checked={reworkNoNote}
                onChange={(e) => { setReworkNoNote(e.target.checked); if (reworkError) setReworkError(null); }} />
              不附加具体意见，要求协调员重新完善
            </label>
            {reworkError && <p className="team-inline-err">{reworkError}</p>}
            <div className="team-modal-actions">
              <button type="button" className={BTN} onClick={() => setReturning(null)}>{t("Cancel")}</button>
              <button type="button" className={BTN_PRIMARY} disabled={busy}
                onClick={() => void submitReturn()}>提交退回并投递</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function TeamDeskPanel({ open, onClose, machines, onJump }: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly machines?: readonly Machine[] | undefined;
  readonly onJump?: ((machineId: string, paneId: string, degraded?: boolean) => void) | undefined;
}) {
  const t = useT();
  usePhoneSheetBack(onClose, open);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[80] flex justify-end" data-testid="team-panel">
      <div className="absolute inset-0 bg-[color-mix(in_srgb,var(--text)_22%,transparent)]" aria-hidden="true" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-label={t("Team desk")}
        className="team-drawer">
        <TeamBoard machines={machines} onJump={onJump} />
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
    <div className="team-page" data-testid="team-page">
      <div className="team-page-col">
        <TeamBoard machines={machines ?? fetched} />
      </div>
    </div>
  );
}
