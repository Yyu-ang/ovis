import { useEffect, useMemo, useState } from "react";
import { Maximize2, RefreshCw, Save, Send, X } from "lucide-react";
import {
  authorizeTeamTarget,
  computePlanDiff,
  isSafeEnvRef,
  splitCommandArgs,
  type PlanDispatchOverrides,
  type TeamConfig,
  type TeamTask,
  type TeamTaskPlan,
} from "../../../../packages/protocol/team-desk.ts";
import type { PaneModelState } from "../../../../packages/protocol/pane-model.ts";
import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";
import { getJson } from "../lib/api.ts";

export interface TeamMachineOption {
  readonly id: string;
  readonly name: string;
  readonly state: string;
  readonly enabled: boolean;
  readonly error?: string | null;
  readonly workspaces: readonly { readonly id: string; readonly label: string }[];
  readonly panes: readonly {
    readonly pane_id: string;
    readonly workspace_id: string;
    readonly workspace: string;
    readonly agent: string;
    readonly status: string;
  }[];
}

interface Props {
  readonly task: TeamTask;
  readonly team: TeamConfig | undefined;
  readonly machines: readonly TeamMachineOption[];
  readonly agents: readonly string[];
  readonly busy: boolean;
  readonly onConfirmAndDispatch: (overrides: PlanDispatchOverrides) => Promise<void>;
  readonly onSaveAndRetry: (overrides: PlanDispatchOverrides) => Promise<void>;
  readonly onSave: (overrides: PlanDispatchOverrides) => Promise<void>;
}

const BTN = "team-btn";
const BTN_PRIMARY = "team-primary";
const INPUT = "team-input";
const LABEL = "team-field";

function canonicalAgentId(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  return resolveReportAgent(trimmed)?.ai_id ?? trimmed.toLowerCase();
}

function isIdlePane(status: string): boolean {
  return status === "idle" || status === "done";
}

function differentStatuses(panes: readonly { readonly status: string }[]): string[] {
  return panes.map((p) => p.status).filter((status, index, all) => all.indexOf(status) === index);
}

function formatArgsInput(args: readonly string[] | undefined): string {
  if (!args || args.length === 0) return "";
  return args.map((arg) => (/\s|"/.test(arg) ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg)).join(" ");
}

/** The plan's own executor while it is still an enabled team member, otherwise the closest enabled
 * member (same machine, then any), so the dispatch editor never starts on a stale executor (#49). */
export function defaultDispatchExecutor(
  plan: TeamTaskPlan, enabledExecutors: readonly TeamConfig["executors"][number][],
): TeamConfig["executors"][number] | undefined {
  const usable = enabledExecutors.filter((m) => m.enabled);
  const exact = usable.find((m) => m.id === plan.executor_id);
  if (exact !== undefined) return exact;
  return usable.find((m) => plan.machine_id !== undefined && m.machine_id === plan.machine_id)
    ?? usable.find((m) => m.machine === plan.machine)
    ?? usable[0];
}

/**
 * Issue #8: Editable dispatch configuration preview shown before confirming or retrying a failed dispatch.
 * Uses coordinator recommendation as default, links machine (by id when available) → executor → workspace → pane/model,
 * never fabricates unsupported model lists, supports clearing optional fields explicitly, and uses quote-aware args parsing.
 */
export function TeamDispatchEditor({
  task, team, machines, agents, busy, onConfirmAndDispatch, onSaveAndRetry, onSave,
}: Props) {
  const plan = task.plan!;
  const recommended = task.recommended_plan ?? plan;
  const enabledExecutors = useMemo(() => (team?.executors ?? []).filter((m) => m.enabled), [team]);

  const [machineId, setMachineId] = useState(plan.machine_id ?? "");
  const [machineName, setMachineName] = useState(plan.machine);
  const [executorId, setExecutorId] = useState(plan.executor_id);
  const [workspace, setWorkspace] = useState(plan.workspace);
  const [paneId, setPaneId] = useState(plan.pane_id ?? "");
  const [agentId, setAgentId] = useState(plan.agent_id ?? "");
  const [model, setModel] = useState(plan.model ?? "");
  const [customModel, setCustomModel] = useState(false);
  const [sessionPolicy, setSessionPolicy] = useState<"reuse_idle" | "create">(plan.session_policy ?? "reuse_idle");
  const [startCommand, setStartCommand] = useState(plan.start_command ?? "");
  const [launchArgsText, setLaunchArgsText] = useState(formatArgsInput(plan.launch_args));
  const [envRef, setEnvRef] = useState(plan.env_ref ?? "");
  const [prompt, setPrompt] = useState(plan.prompt);
  const [promptModal, setPromptModal] = useState(false);

  const [modelState, setModelState] = useState<PaneModelState | null>(null);
  const [modelNote, setModelNote] = useState<string | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);

  // Sync editor when the user opens a different card or a new plan version lands.
  // Do not depend on the team object: the desk reloads state on a timer and every reload
  // creates a new team/executor identity, which would throw away edits still in progress.
  useEffect(() => {
    const nextPlan = task.plan!;
    const exec = defaultDispatchExecutor(nextPlan, enabledExecutors);
    // The plan can outlive its executor or the executor's machine/workspace authorization (team config
    // edited since the coordinator replied); realign with a valid member so confirm passes (#49).
    const substituted = exec !== undefined && (exec.id !== nextPlan.executor_id || !authorizeTeamTarget(team, nextPlan).ok);
    setMachineId(substituted ? (exec?.machine_id ?? "") : (nextPlan.machine_id ?? exec?.machine_id ?? ""));
    setMachineName(substituted ? (exec?.machine ?? nextPlan.machine) : nextPlan.machine);
    setExecutorId(exec?.id ?? nextPlan.executor_id);
    setWorkspace(substituted && exec !== undefined && exec.workspaces.length > 0 && !exec.workspaces.includes(nextPlan.workspace)
      ? (exec.workspaces[0] ?? nextPlan.workspace) : nextPlan.workspace);
    setPaneId(substituted ? (exec?.pane_id ?? "") : (nextPlan.pane_id ?? exec?.pane_id ?? ""));
    setAgentId(substituted ? (exec?.agent_id ?? "") : (nextPlan.agent_id ?? exec?.agent_id ?? ""));
    setModel(substituted ? (exec?.model ?? "") : (nextPlan.model ?? ""));
    setSessionPolicy(substituted ? (exec?.session_policy ?? "reuse_idle") : (nextPlan.session_policy ?? exec?.session_policy ?? "reuse_idle"));
    setStartCommand(substituted ? (exec?.start_command ?? "") : (nextPlan.start_command ?? exec?.start_command ?? ""));
    setLaunchArgsText(substituted ? "" : formatArgsInput(nextPlan.launch_args));
    setEnvRef(nextPlan.env_ref ?? "");
    setPrompt(nextPlan.prompt);
    setCustomModel(false);
  }, [task.id, task.plan?.version]);

  const selectedMachine = useMemo(() => {
    if (machineId !== "") {
      const byId = machines.find((m) => m.id === machineId);
      if (byId !== undefined) return byId;
      return null;
    }
    const byName = machines.filter((m) => m.name === machineName);
    return byName.length === 1 ? byName[0]! : null;
  }, [machines, machineId, machineName]);

  const executorsOnMachine = useMemo(
    () => enabledExecutors.filter((m) =>
      machineId !== "" && m.machine_id !== undefined ? m.machine_id === machineId : m.machine === machineName),
    [enabledExecutors, machineId, machineName],
  );
  const selectedExecutor = useMemo(
    () => enabledExecutors.find((m) => m.id === executorId) ?? null,
    [enabledExecutors, executorId],
  );
  const workspaceOptions = useMemo(() => {
    const execWs = selectedExecutor?.workspaces ?? [];
    const liveWs = (selectedMachine?.workspaces ?? []).map((ws) => ws.label);
    if (execWs.length > 0) return [...new Set(execWs)];
    return [...new Set([...liveWs, workspace].filter((x) => x !== ""))];
  }, [selectedExecutor, selectedMachine, workspace]);
  const paneOptions = useMemo(() => {
    const wantAgent = canonicalAgentId(agentId);
    return (selectedMachine?.panes ?? []).filter((p) => {
      const wsMatch = workspace === "" || p.workspace === workspace || p.workspace_id === workspace;
      const agentMatch = wantAgent === "" || canonicalAgentId(p.agent) === wantAgent;
      return wsMatch && agentMatch;
    });
  }, [selectedMachine, workspace, agentId]);
  const idlePaneOptions = useMemo(() => paneOptions.filter((p) => isIdlePane(p.status)), [paneOptions]);
  const busyPaneOptions = useMemo(() => paneOptions.filter((p) => !isIdlePane(p.status)), [paneOptions]);
  const sessionSelectValue = paneId !== "" ? paneId : sessionPolicy === "create" ? "__create__" : "__auto__";
  const sessionNote = useMemo((): string | null => {
    if (selectedMachine === null) return "目标机器未发现或未连接，无法列出空闲会话。";
    if (!selectedMachine.enabled) return "目标机器已禁用，无法列出空闲会话。";
    if (idlePaneOptions.length > 0) return null;
    if (paneOptions.length === 0) {
      return `机器「${selectedMachine.name}」的工作区「${workspace || "（未选）"}」下未发现${agentId ? ` ${agentId} ` : ""}会话；可选择“新建会话”派发。`;
    }
    const states = differentStatuses(paneOptions);
    return `发现 ${paneOptions.length} 个匹配会话但当前都不是空闲状态（${states.join("、")}）；可等待空闲或选择“新建会话”。`;
  }, [selectedMachine, workspace, agentId, idlePaneOptions.length, paneOptions]);
  const agentOptions = useMemo(
    () => [...new Set([...agents, selectedExecutor?.agent_id ?? "", agentId].filter((x) => x !== ""))].sort(),
    [agents, selectedExecutor, agentId],
  );

  const parsedLaunchArgs = useMemo(() => {
    if (launchArgsText.trim() === "") return { ok: true as const, args: [] as string[] };
    return splitCommandArgs(launchArgsText);
  }, [launchArgsText]);

  // Query live model choices from /api/pane/model for the chosen target session.
  useEffect(() => {
    if (paneId === "") {
      setModelState(null);
      setModelNote("未指定具体会话：无法实时枚举模型；如需指定请填自定义值（派发时将按宿主能力校验是否生效）。");
      return;
    }
    let live = true;
    setLoadingModels(true);
    setModelNote(null);
    void getJson<PaneModelState>(`/api/pane/model?pane_id=${encodeURIComponent(paneId)}`)
      .then((res) => {
        if (!live) return;
        setModelState(res);
        setModelNote(res.models.length > 0 ? null : "当前会话 Agent 未提供可切换的模型列表。");
      })
      .catch((err: unknown) => {
        if (!live) return;
        setModelState(null);
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("model_in_terminal")) setModelNote("此 Agent 仅支持在终端内切换模型，不能在此直接覆盖。");
        else setModelNote("当前会话不支持实时查询/切换模型（可留空使用默认，或手动输入自定义模型）。");
      })
      .finally(() => { if (live) setLoadingModels(false); });
    return () => { live = false; };
  }, [paneId]);

  const machineEntries = useMemo(() => {
    const out: { key: string; id: string; name: string; info: TeamMachineOption | null }[] = [];
    const seen = new Set<string>();
    for (const m of machines) {
      out.push({ key: `id:${m.id}`, id: m.id, name: m.name, info: m });
      seen.add(m.id);
      seen.add(`name:${m.name}`);
    }
    for (const exec of enabledExecutors) {
      if (exec.machine_id && !seen.has(exec.machine_id)) {
        out.push({ key: `id:${exec.machine_id}`, id: exec.machine_id, name: exec.machine, info: null });
        seen.add(exec.machine_id);
      } else if (!exec.machine_id && !seen.has(`name:${exec.machine}`)) {
        out.push({ key: `name:${exec.machine}`, id: "", name: exec.machine, info: null });
        seen.add(`name:${exec.machine}`);
      }
    }
    if (machineName !== "" && !out.some((item) => (machineId !== "" ? item.id === machineId : item.name === machineName))) {
      out.push({ key: machineId ? `id:${machineId}` : `name:${machineName}`, id: machineId, name: machineName, info: null });
    }
    return out;
  }, [machines, enabledExecutors, machineId, machineName]);

  const currentMachineValue = useMemo(() => {
    const found = machineEntries.find((item) => (machineId !== "" ? item.id === machineId : item.name === machineName));
    return found?.key ?? "";
  }, [machineEntries, machineId, machineName]);

  const handleMachineChange = (selectedKey: string): void => {
    const entry = machineEntries.find((item) => item.key === selectedKey);
    if (entry === undefined) return;
    setMachineId(entry.id);
    setMachineName(entry.name);
    const matches = enabledExecutors.filter((m) =>
      entry.id !== "" && m.machine_id !== undefined ? m.machine_id === entry.id : m.machine === entry.name);
    const nextExec = matches[0];
    if (nextExec !== undefined) {
      setExecutorId(nextExec.id);
      setAgentId(nextExec.agent_id);
      setPaneId(nextExec.pane_id ?? "");
      setSessionPolicy(nextExec.session_policy);
      setStartCommand(nextExec.start_command ?? "");
      const nextWs = nextExec.workspaces[0] ?? entry.info?.workspaces[0]?.label ?? "";
      setWorkspace(nextWs);
    } else {
      setExecutorId("");
      setPaneId("");
      setWorkspace("");
    }
  };

  const handleExecutorChange = (nextId: string): void => {
    setExecutorId(nextId);
    const nextExec = enabledExecutors.find((m) => m.id === nextId);
    if (nextExec === undefined) return;
    setMachineId(nextExec.machine_id ?? "");
    setMachineName(nextExec.machine);
    setAgentId(nextExec.agent_id);
    setPaneId(nextExec.pane_id ?? "");
    setSessionPolicy(nextExec.session_policy);
    setStartCommand(nextExec.start_command ?? "");
    if (nextExec.workspaces.length > 0 && !nextExec.workspaces.includes(workspace)) {
      setWorkspace(nextExec.workspaces[0]!);
    }
  };

  const validationError = useMemo((): string | null => {
    if (machineId !== "" && selectedMachine === null) {
      return `目标机器 ID「${machineId}」当前不存在或未连接（不会改按名称匹配）。`;
    }
    if (selectedMachine !== null && !selectedMachine.enabled) return `目标机器「${selectedMachine.name}」已禁用，无法派发。`;
    if (selectedMachine !== null && selectedMachine.state !== "connected") {
      return `目标机器「${selectedMachine.name}」当前离线/未连接（${selectedMachine.state}${selectedMachine.error ? `: ${selectedMachine.error}` : ""}）。`;
    }
    if (selectedExecutor === null) return "所选机器上没有可用的启用舰队，请先在团队配置中添加或切换机器。";
    if (machineId !== "" && selectedExecutor.machine_id !== undefined && selectedExecutor.machine_id !== machineId) {
      return `舰队成员「${selectedExecutor.name}」的机器 ID（${selectedExecutor.machine_id}）与所选机器 ID（${machineId}）不匹配。`;
    }
    if (selectedExecutor.machine !== machineName) {
      return `舰队成员「${selectedExecutor.name}」位于机器 ${selectedExecutor.machine}，与所选机器 ${machineName} 不匹配。`;
    }
    if (workspace.trim() === "") return "请选择有效的目标工作区。";
    if (selectedExecutor.workspaces.length > 0 && !selectedExecutor.workspaces.includes(workspace)) {
      return `工作区「${workspace}」不在舰队成员「${selectedExecutor.name}」允许范围内（${selectedExecutor.workspaces.join(", ")}）。`;
    }
    if (model.trim() !== "" && /\s/.test(model.trim())) return "模型名称不能包含空白字符。";
    if (envRef.trim() !== "" && !isSafeEnvRef(envRef.trim())) {
      return "环境配置引用只能是安全标识符（字母开头，仅含字母/数字/_.-），且不能为危险环境变量名或明文密钥。";
    }
    if (/[\r\n\0]/.test(startCommand)) return "启动命令必须为单行且不含控制字符。";
    if (startCommand.length > 2000) return "启动命令不能超过 2000 字符。";
    if (!parsedLaunchArgs.ok) return parsedLaunchArgs.error;
    if (parsedLaunchArgs.args.length > 0 && startCommand.trim() === "" && (selectedExecutor.start_command ?? "").trim() === "") {
      return "填写启动参数时必须同时指定启动命令，否则参数无法生效。";
    }
    if (prompt.trim() === "") return "任务执行提示词不能为空。";
    return null;
  }, [machineId, selectedMachine, selectedExecutor, machineName, workspace, model, envRef, startCommand, parsedLaunchArgs, prompt]);

  const effectiveLaunchArgs = parsedLaunchArgs.ok ? parsedLaunchArgs.args : [];

  const previewPlan: TeamTaskPlan = useMemo(() => ({
    ...plan,
    machine: machineName,
    ...(machineId ? { machine_id: machineId } : {}),
    executor_id: executorId,
    workspace,
    ...(paneId ? { pane_id: paneId } : {}),
    ...(agentId ? { agent_id: agentId } : {}),
    ...(model.trim() ? { model: model.trim() } : {}),
    session_policy: sessionPolicy,
    ...(startCommand.trim() ? { start_command: startCommand.trim() } : {}),
    ...(effectiveLaunchArgs.length > 0 ? { launch_args: effectiveLaunchArgs } : {}),
    ...(envRef.trim() ? { env_ref: envRef.trim() } : {}),
    prompt,
  }), [plan, machineName, machineId, executorId, workspace, paneId, agentId, model, sessionPolicy, startCommand, effectiveLaunchArgs, envRef, prompt]);

  const diffFromRecommended = useMemo(() => computePlanDiff(recommended, previewPlan), [recommended, previewPlan]);

  // Send explicit "" / [] when optional fields are cleared so confirm() removes old values instead of keeping them.
  const buildOverrides = (): PlanDispatchOverrides => ({
    executor_id: executorId,
    machine: machineName,
    ...(machineId ? { machine_id: machineId } : {}),
    workspace,
    pane_id: paneId,
    ...(agentId ? { agent_id: agentId } : {}),
    model: model.trim(),
    session_policy: sessionPolicy,
    start_command: startCommand.trim(),
    launch_args: effectiveLaunchArgs,
    env_ref: envRef.trim(),
    prompt,
  });

  const modelMatchesList = model === "" || (modelState?.models.some((m) => m.id === model) ?? false);
  const allSameAsRec = diffFromRecommended.length === 0;
  const planBlocked = !authorizeTeamTarget(team, plan).ok;

  return (
    <section className="team-dispatch-box" data-testid="team-dispatch-editor">
      <div className="team-dispatch-head">
        <span className="team-section-label">派发配置预览</span>
        <span className={"team-source-pill" + (allSameAsRec ? "" : " is-custom")}>
          {allSameAsRec ? "协调员推荐" : `已自定义 ${diffFromRecommended.length} 项`}
        </span>
      </div>

      <div className="team-dispatch-grid">
        <label className={LABEL}>目标机器
          <select className={INPUT} value={currentMachineValue} onChange={(e) => handleMachineChange(e.target.value)}>
            {machineEntries.map((entry) => {
              const info = entry.info;
              const reason = info === null
                ? (entry.id ? `（离线/未发现: ${entry.id}）` : "")
                : !info.enabled ? "（已禁用）" : info.state !== "connected" ? `（离线: ${info.state}）` : "（在线）";
              return <option key={entry.key} value={entry.key}>{entry.name}{reason}</option>;
            })}
          </select>
        </label>

        <label className={LABEL}>舰队
          <select className={INPUT} value={executorId} onChange={(e) => handleExecutorChange(e.target.value)}>
            {executorsOnMachine.length === 0 && <option value="">（当前机器无启用舰队）</option>}
            {executorsOnMachine.map((m) => (
              <option key={m.id} value={m.id}>{m.name} ({m.agent_id})</option>
            ))}
            {enabledExecutors.filter((m) => !executorsOnMachine.some((item) => item.id === m.id)).map((m) => (
              <option key={m.id} value={m.id}>{m.name} ({m.agent_id} · {m.machine})</option>
            ))}
          </select>
        </label>

        <label className={LABEL}>目标工作区
          <select className={INPUT} value={workspace} onChange={(e) => { setWorkspace(e.target.value); setPaneId(""); }}>
            {workspaceOptions.length === 0 && <option value="">（无可用工作区）</option>}
            {workspaceOptions.map((name) => <option key={name} value={name}>{name}</option>)}
            {workspace !== "" && !workspaceOptions.includes(workspace) && (
              <option value={workspace}>{workspace}（超出允许范围）</option>
            )}
          </select>
        </label>

        <label className={LABEL}>Agent 类型
          <select className={INPUT} value={agentId} onChange={(e) => { setAgentId(e.target.value); setPaneId(""); }}>
            {agentOptions.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
          </select>
        </label>

        <label className={LABEL}>目标会话（可选）
          <select className={INPUT} data-testid="team-dispatch-session" value={sessionSelectValue} onChange={(e) => {
            const next = e.target.value;
            if (next === "__create__") { setPaneId(""); setSessionPolicy("create"); }
            else if (next === "__auto__") { setPaneId(""); setSessionPolicy("reuse_idle"); }
            else { setPaneId(next); setSessionPolicy("reuse_idle"); }
          }}>
            <option value="__auto__">自动选择空闲会话（无空闲按策略新建）</option>
            <option value="__create__">新建会话</option>
            {idlePaneOptions.map((p) => (
              <option key={p.pane_id} value={p.pane_id}>{p.pane_id} · {p.agent} ({p.status})</option>
            ))}
            {busyPaneOptions.map((p) => (
              <option key={p.pane_id} value={p.pane_id} disabled>{p.pane_id} · {p.agent} ({p.status}，不可用)</option>
            ))}
            {paneId !== "" && !paneOptions.some((p) => p.pane_id === paneId) && (
              <option value={paneId}>{paneId}（当前不可见）</option>
            )}
          </select>
          {sessionNote && <span className="team-hint" data-testid="team-dispatch-session-note">{sessionNote}</span>}
        </label>

        <label className={LABEL}>模型{loadingModels ? "（加载中…）" : ""}
          {!customModel && modelMatchesList && modelState !== null && modelState.models.length > 0 ? (
            <select className={INPUT} value={model} onChange={(e) => {
              if (e.target.value === "__custom__") { setCustomModel(true); }
              else setModel(e.target.value);
            }}>
              <option value="">使用 Agent 默认模型{modelState.current.model ? `（当前：${modelState.current.model}）` : ""}</option>
              {modelState.models.map((m) => <option key={m.id} value={m.id}>{m.label} ({m.id})</option>)}
              <option value="__custom__">手动输入自定义模型…</option>
            </select>
          ) : (
            <input className={INPUT} value={model} placeholder="留空使用默认模型，或填模型 ID"
              onChange={(e) => setModel(e.target.value)} />
          )}
          {modelNote && <span className="team-hint">{modelNote}</span>}
        </label>
      </div>

      {planBlocked && selectedExecutor !== null && (
        <p className="team-hint" data-testid="team-dispatch-stale-note">
          原方案推荐的执行者「{plan.executor_id}」或其机器/工作区已不通过团队校验，已默认改为「{selectedExecutor.name}」；确认前可再调整。
        </p>
      )}

      <details className="team-member-advanced">
        <summary>高级配置（会话策略、启动命令、参数、环境引用、提示词）</summary>
        <div className="team-dispatch-grid" style={{ marginTop: 8 }}>
          <label className={LABEL}>会话策略
            <select className={INPUT} value={sessionPolicy} onChange={(e) => setSessionPolicy(e.target.value as "reuse_idle" | "create")}>
              <option value="reuse_idle">优先复用空闲会话</option>
              <option value="create">创建新会话</option>
            </select>
          </label>
          <label className={LABEL}>环境配置引用（仅标识符，严禁明文密钥）
            <input className={INPUT} value={envRef} placeholder="例如: prod_profile" onChange={(e) => setEnvRef(e.target.value)} />
            <span className="team-hint">仅作为引用名传递；宿主不会向已运行会话注入明文凭据。</span>
          </label>
          <label className={LABEL} style={{ gridColumn: "1 / -1" }}>启动命令（仅「创建新会话」时生效）
            <input className={INPUT} value={startCommand} placeholder="留空沿用舰队默认命令" onChange={(e) => setStartCommand(e.target.value)} />
          </label>
          <label className={LABEL} style={{ gridColumn: "1 / -1" }}>启动参数（支持引号包裹含空格参数）
            <input className={INPUT} value={launchArgsText} placeholder='例如: --verbose --label "my task"' onChange={(e) => setLaunchArgsText(e.target.value)} />
          </label>
        </div>
        <div className={LABEL} style={{ marginTop: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span>执行提示词（可编辑）</span>
            <button type="button" className="team-ghost" onClick={() => setPromptModal(true)}>
              <Maximize2 size={13} />展开放大编辑
            </button>
          </div>
          <textarea className={INPUT} rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </div>
      </details>

      {diffFromRecommended.length > 0 && (
        <div className="team-diff-box">
          <div className="team-section-label">相对协调员推荐的变更摘要</div>
          {diffFromRecommended.map((d) => (
            <div key={d.field} className="team-diff-row">
              <b>{d.label}</b>: <span className="team-diff-before">{d.before}</span> → <span className="team-diff-after">{d.after}</span>
            </div>
          ))}
        </div>
      )}

      {validationError && <p className="team-inline-err">{validationError}</p>}

      <div className="team-detail-actions">
        {(task.state === "awaiting_confirm" || task.state === "awaiting_dispatch" || task.state === "needs_action" || task.state === "dispatch_failed") && (
          <button type="button" className={BTN} disabled={busy || validationError !== null}
            data-testid="team-dispatch-save" onClick={() => void onSave(buildOverrides())}>
            <Save size={14} />保存配置
          </button>
        )}
        {(task.state === "awaiting_confirm" || task.state === "refining") && (
          <button type="button" className={BTN_PRIMARY} disabled={busy || validationError !== null || task.state !== "awaiting_confirm"}
            onClick={() => void onConfirmAndDispatch(buildOverrides())}>
            <Send size={14} />确认并派发
          </button>
        )}
        {task.state === "needs_action" && (
          <button type="button" className={BTN_PRIMARY} disabled={busy || validationError !== null}
            onClick={() => void onSaveAndRetry(buildOverrides())}>
            <RefreshCw size={14} />保存配置并重试派发
          </button>
        )}
        {allSameAsRec && task.recommended_plan && task.state === "awaiting_confirm" && (
          <span className="team-hint">将按协调员推荐配置直接派发；也可先修改任意项。</span>
        )}
      </div>

      {promptModal && (
        <div className="fixed inset-0 z-[95] flex items-center justify-center">
          <div className="team-modal-scrim" aria-hidden="true" onClick={() => setPromptModal(false)} />
          <div role="dialog" aria-modal="true" aria-label="编辑执行提示词" className="team-modal" style={{ width: "min(860px, 92vw)" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span className="team-modal-title">编辑执行提示词</span>
              <button type="button" className="team-ghost" onClick={() => setPromptModal(false)} aria-label="关闭"><X size={16} /></button>
            </div>
            <textarea className={INPUT} rows={18} value={prompt} onChange={(e) => setPrompt(e.target.value)}
              style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12.5 }} />
            <div className="team-modal-actions">
              <button type="button" className={BTN_PRIMARY} onClick={() => setPromptModal(false)}>完成</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
