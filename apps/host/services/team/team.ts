import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  authorizeTeamTarget, computePlanDiff, formatShellCommand, hasControlChars, isSafeEnvRef, redactSensitiveText, REWORK_TAGS,
  teamConfigFrom, teamMemberFrom, teamMemberFromFleetTemplate, teamPlanFrom, teamTaskRecoverBlocker,
  type CoordinatorProbeResult, type DeliveryStatus, type PlanDispatchOverrides, type ReturnFeedbackInput,
  type ReworkFeedback, type TeamAcpPendingPermission, type TeamAssistResult, type TeamAssistSuggestion,
  type TeamConfig, type TeamDispatchFailure, type TeamFleetTemplate,
  type TeamDispatchRecord, type TeamDispatchSession, type TeamDispatchSummary, type TeamDispatchTarget,
  type TeamMember, type TeamPlanTarget, type TeamPreflightCheck, type TeamPreflightContext,
  type TeamPreflightResult, type TeamPreflightTarget, type TeamProvisionStep, type TeamTask,
  type TeamTaskActivity, type TeamTaskPlan, type TeamTaskState,
} from "../../../../packages/protocol/team-desk.ts";
import { REPORT_NEEDS_ACTION_TYPES } from "../../../../packages/protocol/inbox.ts";
import type { InboxReport } from "../../../../packages/protocol/inbox.ts";
import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";
import { AcpCoordinatorClient, type AcpCoordinatorRunner, type AcpPermissionDecision } from "./acp-coordinator.ts";
import { paneReadiness, resolveMachineRoute, type MachinePeerLike } from "./targets.ts";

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

/** A card that truly needs a person's decision (e.g. uncertain delivery, no coordinator) is reported here. */
export interface TeamNeedsActionNotice {
  readonly task: TeamTask;
  readonly message: string;
  readonly failureCode: string;
}

export interface TeamSendResult {
  ok: boolean;
  reason?: string;
  code?: string;
  retryable?: boolean;
  pane_id?: string;
  duplicate?: boolean;
  session?: TeamDispatchSession;
  receipt?: string;
  reused?: boolean;
  progress?: readonly TeamProvisionStep[];
  failure?: TeamDispatchFailure;
  preflight?: TeamPreflightResult;
}

export interface TeamDispatchSender {
  /** Send the confirmed prompt to a pane on this PC. Returns false when the pane is busy/gone. */
  send(paneId: string, prompt: string): Promise<{ ok: boolean; reason?: string; code?: string; retryable?: boolean }>;
  /** Agent status of a pane on this PC ("working" | "blocked" | "idle" | "done" | null when unknown/gone). */
  paneStatus(paneId: string): string | null;
  idlePane(workspaceId: string | undefined, workspace: string, agentId: string): string | null;
  readonly localMachineNames: () => readonly string[];
  peers?: () => readonly { readonly id: string; readonly name: string; readonly url: string; readonly token: string }[];
  /**
   * Provision a fresh executor session in the target workspace, start the configured agent and
   * wait until it is ready to accept input. Legacy senders may still return a pane id string.
   */
  createSession?: (
    workspaceId: string | undefined,
    workspace: string,
    label: string,
    startCommand: string | undefined,
    spec?: TeamSessionProvisionSpec,
  ) => Promise<TeamSessionProvisioned | string | null>;
  /** Verify a pane/session still matches the dispatch target (machine, workspace, agent identity). */
  paneMatches?: (paneId: string, target: TeamDispatchTarget, action: "reused" | "created") => boolean;
  /** Live preflight probe for a dispatch target: machine, workspace, agent and session start conditions. */
  preflight?: (target: TeamPreflightTarget, context: TeamPreflightContext) => Promise<TeamPreflightResult> | TeamPreflightResult;
  /** Optional event/Wait hook for a host that can wait more efficiently than polling paneStatus. */
  readyWait?: (paneId: string, timeoutMs: number) => Promise<boolean>;
  /** Record the newly created pane so host-level idempotent checks can also see it. */
  setSessionCreated?: (paneId: string) => void;
  /** Re-check a pane's live machine/workspace/agent/readiness immediately before sending. */
  validatePane?: (paneId: string, target: { machine?: string; machine_id?: string; workspace?: string; workspace_id?: string; agent_id?: string }) => TeamPaneValidation;
  /** Existing /api/pane/model capabilities, reused for preflight and switching. */
  readModel?: (paneId: string) => Promise<TeamModelStateResult> | TeamModelStateResult;
  changeModel?: (paneId: string, model: string) => Promise<TeamModelChangeResult> | TeamModelChangeResult;
  machines?: () => readonly TeamMachineOption[];
}

export interface TeamSessionProvisionSpec {
  readonly machine: string;
  readonly machine_id?: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly agent_id: string;
  readonly model?: string;
  readonly target: TeamDispatchTarget;
  /** Remaining budget from the dispatch/remote request so launch and readiness stay inside it. */
  readonly timeout_ms?: number;
}

export interface TeamSessionProvisioned {
  readonly pane_id: string;
  readonly session_id?: string;
  readonly workspace_id?: string;
  readonly workspace?: string;
  readonly machine?: string;
  readonly agent_id?: string;
  readonly ready?: boolean;
  readonly error?: string;
  readonly code?: string;
}

export interface TeamPaneValidation {
  readonly ok: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly status?: string | null;
}

export interface TeamModelStateResult {
  readonly ok: boolean;
  readonly models?: readonly { readonly id: string; readonly label?: string }[];
  readonly currentModel?: string | null;
  readonly code?: string;
  readonly reason?: string;
  readonly message?: string;
}

export interface TeamModelChangeResult {
  readonly ok: boolean;
  readonly applied?: boolean;
  readonly currentModel?: string | null;
  readonly code?: string;
  readonly message?: string;
  readonly reason?: string;
}

type Fail = { readonly ok: false; readonly status: number; readonly error: { readonly code: string; readonly message: string } };
export type TeamOutcome<T> = { readonly ok: true; readonly value: T } | Fail;
const fail = (status: number, code: string, message: string): Fail => ({ ok: false, status, error: { code, message } });

export interface TeamTaskQuery {
  readonly include_archived?: boolean;
  readonly team_id?: string;
  readonly state?: string;
  readonly executor_id?: string;
  readonly machine?: string;
  readonly workspace?: string;
  readonly q?: string;
  readonly limit?: number;
  readonly offset?: number;
}
interface QueueItem { task_id: string; team_id: string; version: number; rework_note: string | null; feedback_id?: string; enqueued_at: string }
interface ActivePrepare { task_id: string; version: number; started_at: string; pane_id?: string; feedback_id?: string; mode?: "session" | "acp"; resent?: boolean }
interface DeliveryReceipt { state: "creating" | "provisioned" | "sending" | "sent" | "unknown"; pane_id?: string; session?: TeamDispatchSession; at: string }
interface RemoteDelivery { state: "creating" | "provisioned" | "sending" | "sent" | "unknown"; pane_id?: string; session?: TeamDispatchSession; at: string }
interface TeamDocument {
  version: 1; teams: TeamConfig[]; tasks: TeamTask[]; remote_keys?: string[];
  queue?: QueueItem[];
  active?: Record<string, ActivePrepare>;
  /** Idempotency receipts for local dispatch deliveries, keyed by stable delivery key. */
  delivery_receipts?: Record<string, DeliveryReceipt>;
  /** Idempotency receipts for remote-send calls handled by this PC, keyed by idempotency_key. */
  remote_deliveries?: Record<string, RemoteDelivery>;
}

interface FailureInfo { readonly retryable: boolean; readonly hints: readonly string[] }
/** Dispatch failures the coordinator can fix by picking another target; anything else stays with the person. */
const AUTO_RETURN_CODES: ReadonlySet<string> = new Set([
  "machine_not_found", "machine_disabled", "machine_conflict", "workspace_missing", "workspace_forbidden", "workspace_conflict",
  "agent_unknown", "agent_unavailable", "agent_mismatch", "model_unavailable", "session_missing", "session_create_failed",
  "session_mismatch", "session_busy", "unauthorized_target", "preflight_failed",
]);
const FAILURE_INFO: Record<string, FailureInfo> = {
  machine_not_found: { retryable: false, hints: ["检查团队配置中的目标机器是否存在", "改选在线机器上的舰队后重试"] },
  machine_offline: { retryable: true, hints: ["等待目标机器重新连接后重试", "或改选在线的机器/舰队后重试"] },
  machine_reconnecting: { retryable: true, hints: ["目标机器正在重连，稍后重试", "或改选其他在线机器"] },
  machine_disabled: { retryable: false, hints: ["在机器列表中启用目标机器后重试", "或改选其他机器"] },
  machine_conflict: { retryable: false, hints: ["目标机器 ID 与名称指向不同机器，请重新选择目标机器", "确认机器列表后更新舰队配置"] },
  workspace_missing: { retryable: false, hints: ["确认目标工作区未被删除或重命名", "或选择其他可用工作区后重试"] },
  workspace_forbidden: { retryable: false, hints: ["在团队配置中为舰队添加该工作区授权", "或改选已获授权的舰队/工作区后重试"] },
  workspace_conflict: { retryable: false, hints: ["工作区 ID 与名称指向不同工作区，请重新选择目标工作区", "确认工作区列表后更新舰队配置"] },
  agent_unknown: { retryable: false, hints: ["在团队配置中为舰队选择有效的 AI 客户端", "或改选其他舰队"] },
  agent_unavailable: { retryable: false, hints: ["在目标机器安装或启用该 Agent 后重试", "或改选其他可用舰队"] },
  agent_mismatch: { retryable: false, hints: ["指定 Pane 当前运行的不是目标 Agent", "请改选该 Agent 的空闲会话或修正目标配置"] },
  model_unavailable: { retryable: false, hints: ["通过 /api/pane/model 支持的会话选择可用模型", "或改选其他空闲会话/舰队后重试"] },
  session_busy: { retryable: false, hints: ["等待当前会话空闲后重试", "或改选其他空闲会话/舰队"] },
  session_missing: { retryable: false, hints: ["在目标工作区打开一个该 Agent 的空闲会话后重试", "或改选其他已有空闲会话的舰队/工作区"] },
  session_create_failed: { retryable: false, hints: ["检查启动命令是否正确、Agent 是否已安装", "确认工作区可访问后重试"] },
  session_not_ready: { retryable: true, hints: ["保留当前会话等待 Agent 就绪后重试，不会重复创建", "或改选其他空闲会话/舰队"] },
  session_mismatch: { retryable: false, hints: ["会话身份或工作区与目标不一致，已拒绝投递", "请改选匹配的空闲会话或修正目标配置"] },
  peer_unreachable: { retryable: true, hints: ["确认目标机器在线且 Ovis 已连接，稍后重试", "或改选其他机器"] },
  delivery_timeout: { retryable: true, hints: ["确认目标机器连接后重试（复用同一幂等键，不会重复执行）", "或改选其他机器/工作区"] },
  delivery_unknown: { retryable: true, hints: ["先用同一目标重试（复用幂等键）；如仍不确定，确认上一次未执行后再选择新目标重试"] },
  delivery_failed: { retryable: true, hints: ["检查目标会话状态后重试", "或改选其他目标"] },
  no_dispatch_channel: { retryable: false, hints: ["确认本机 Ovis 已连接并启用团队派发通道"] },
  unauthorized_target: { retryable: false, hints: ["选择该机器/工作区已授权的舰队后重试"] },
  preflight_failed: { retryable: false, hints: ["根据预检结果修复目标后重试"] },
};

const failureInfo = (code: string): FailureInfo => FAILURE_INFO[code] ?? FAILURE_INFO.preflight_failed!;

/** Extract a JSON object reply from a coordinator answer (fenced or inline). */
function extractCoordinatorJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenced.exec(trimmed)) !== null) { if (match[1]) candidates.push(match[1].trim()); }
  candidates.push(trimmed);
  const first = trimmed.indexOf("{"); const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* try next candidate */ }
  }
  return null;
}
const iso = (): string => new Date().toISOString();

const MAX_PLAN_HISTORY = 10;
const MAX_FEEDBACK_HISTORY = 30;
const MAX_ACTIVITY = 80;
const ACKABLE_STATUSES: ReadonlySet<DeliveryStatus> = new Set(["delivered", "acknowledged", "processing"]);
const RETRYABLE_STATUSES: ReadonlySet<DeliveryStatus> = new Set(["failed", "timeout"]);

type PeerInfo = { readonly id: string; readonly name: string; readonly url: string; readonly token: string };
type ResolvedMachine =
  | { readonly ok: true; readonly kind: "local" }
  | { readonly ok: true; readonly kind: "peer"; readonly peer: PeerInfo }
  | { readonly ok: false; readonly code: "machine_not_found" | "machine_conflict"; readonly message: string };

/**
 * Resolve a machine target with ID precedence (aligned with PR #18 targets.ts):
 * an explicit machine_id never falls back to a name match, and ID/name conflicts fail explicitly.
 */
export function resolveTeamMachineRoute(
  target: { readonly machine: string; readonly machine_id?: string | undefined },
  localNames: readonly string[],
  peers: readonly PeerInfo[],
): ResolvedMachine {
  const machineName = target.machine.trim();
  const machineId = target.machine_id?.trim() || undefined;
  const localNameMatches = localNames.includes(machineName);
  const localIdMatches = machineId === "local" || (machineId !== undefined && localNames.includes(machineId));
  const peerNameMatches = peers.filter((peer) => peer.name === machineName);
  if (machineId !== undefined) {
    const peerIdMatches = peers.filter((peer) => peer.id === machineId);
    if (localIdMatches && peerIdMatches.length > 0) {
      return { ok: false, code: "machine_conflict", message: `机器 ID ${machineId} 同时匹配本机与其他机器` };
    }
    if (peerIdMatches.length > 1) {
      return { ok: false, code: "machine_conflict", message: `机器 ID ${machineId} 匹配到多台机器` };
    }
    if (localIdMatches) {
      const nameConflict = peerNameMatches.length > 0 || (machineName !== "" && machineName !== "local" && !localNameMatches);
      if (nameConflict) {
        return { ok: false, code: "machine_conflict", message: `机器 ID ${machineId} 指向本机，但名称 ${target.machine} 指向其他机器` };
      }
      return { ok: true, kind: "local" };
    }
    if (peerIdMatches.length === 1) {
      const peer = peerIdMatches[0]!;
      const otherNameMatches = peerNameMatches.filter((item) => item.id !== peer.id).length > 0 || localNameMatches;
      if (otherNameMatches) {
        return { ok: false, code: "machine_conflict", message: `机器 ID ${machineId} 与名称 ${target.machine} 指向不同机器` };
      }
      return { ok: true, kind: "peer", peer };
    }
    return { ok: false, code: "machine_not_found", message: `未找到 ID 为 ${machineId} 的机器（不会改按名称 ${target.machine} 匹配）` };
  }
  if (localNameMatches && peerNameMatches.length > 0) {
    return { ok: false, code: "machine_conflict", message: `机器名称 ${target.machine} 同时匹配本机与其他机器` };
  }
  if (peerNameMatches.length > 1) {
    return { ok: false, code: "machine_conflict", message: `机器名称 ${target.machine} 匹配到多台机器` };
  }
  if (localNameMatches) return { ok: true, kind: "local" };
  if (peerNameMatches.length === 1) return { ok: true, kind: "peer", peer: peerNameMatches[0]! };
  return { ok: false, code: "machine_not_found", message: `目标机器 ${target.machine} 不存在或未连接` };
}

function isAllowedAgent(member: TeamMember): boolean {
  if (member.mode === "acp" && member.agent_id === "acp" && member.acp !== undefined) return true;
  return resolveReportAgent(member.agent_id) !== null;
}

function sameAcpConfig(a: TeamMember | null, b: TeamMember | null): boolean {
  if (a === null || b === null) return a === b;
  return (a.mode ?? "session") === (b.mode ?? "session")
    && a.enabled === b.enabled
    && a.machine === b.machine
    && (a.machine_id ?? "") === (b.machine_id ?? "")
    && JSON.stringify(a.acp ?? null) === JSON.stringify(b.acp ?? null);
}

/** Durable Team Desk store: teams + requirement cards in one JSON file under the state dir. */
export class TeamStore {
  private readonly path: string;
  private doc: TeamDocument;
  private readonly sender: TeamDispatchSender | null;
  private readonly acp: AcpCoordinatorRunner;
  private readonly prepareRetries = new Map<string, number>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly watchdogs = new Map<string, ReturnType<typeof setInterval>>();
  private readonly pumping = new Set<string>();
  private readonly inFlight = new Map<string, Promise<TeamOutcome<TeamTask>>>();
  private readonly reservedPanes = new Map<string, string>();
  private readonly remoteInFlight = new Set<string>();
  private readonly dispatchTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly notify: ((notice: TeamNeedsActionNotice) => void) | undefined;
  private closed = false;

  constructor(stateDir: string, sender: TeamDispatchSender | null = null, options: { readonly dispatchTimeoutMs?: number; readonly readyTimeoutMs?: number; readonly acpClient?: AcpCoordinatorRunner; readonly notify?: (notice: TeamNeedsActionNotice) => void } = {}) {
    this.path = join(stateDir, "team-desk.json");
    this.sender = sender;
    this.acp = options.acpClient ?? new AcpCoordinatorClient();
    this.dispatchTimeoutMs = options.dispatchTimeoutMs ?? 15_000;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 12_000;
    this.notify = options.notify;
    this.doc = this.read();
    this.doc.queue ??= [];
    // A plan submitted externally while a card was queued leaves a stale queue entry.
    // Drop entries for cards that are no longer refining so they cannot reappear as
    // "position N in queue" or be sent back to the coordinator on a later pump.
    this.doc.queue = this.doc.queue.filter((item, index, all) =>
      all.findIndex((other) => other.task_id === item.task_id) === index
      && this.task(item.task_id)?.state === "refining");
    this.doc.active ??= {};
    this.doc.delivery_receipts ??= {};
    this.doc.remote_deliveries ??= {};
    // A crash while a send was in flight leaves an uncertain outcome: never resend it automatically.
    for (const receipt of Object.values(this.doc.delivery_receipts)) {
      if (receipt.state === "sending") receipt.state = "unknown";
      else if (receipt.state === "creating") receipt.state = receipt.pane_id !== undefined || receipt.session !== undefined ? "provisioned" : "unknown";
    }
    for (const delivery of Object.values(this.doc.remote_deliveries)) {
      if (delivery.state === "sending") delivery.state = "unknown";
      else if (delivery.state === "creating") delivery.state = delivery.pane_id !== undefined || delivery.session !== undefined ? "provisioned" : "unknown";
    }
    for (const [teamId, active] of Object.entries(this.doc.active)) {
      const task = this.task(active.task_id);
      if (task !== undefined && task.state === "refining" && task.plan === null
        && !this.doc.queue.some((item) => item.task_id === task.id)) {
        this.doc.queue.unshift({
          task_id: task.id, team_id: teamId, version: active.version,
          rework_note: task.rework_note ?? null,
          ...(active.feedback_id === undefined ? {} : { feedback_id: active.feedback_id }),
          enqueued_at: new Date().toISOString(),
        });
      }
    }
    this.doc.active = {};
    for (const task of this.doc.tasks) {
      if (task.pending_permission !== undefined && task.pending_permission !== null) {
        const { pending_permission: _drop, coordinator_waiting_permission: _dropWait, ...rest } = task;
        this.replace({ ...rest, pending_permission: null, coordinator_waiting_permission: null });
      }
      if (task.state === "refining" && task.plan === null && task.archived_at === null
        && !this.doc.queue.some((q) => q.task_id === task.id)
        && this.doc.teams.some((t) => t.id === task.team_id && t.coordinator?.enabled)) {
        this.doc.queue.push({ task_id: task.id, team_id: task.team_id, version: task.version ?? 1, rework_note: task.rework_note ?? null, enqueued_at: task.created_at });
      }
    }
    this.recoverDispatches();
    if (this.doc.queue.length > 0) {
      const timer = setTimeout(() => { for (const team of this.doc.teams) void this.pump(team.id).catch(() => {}); }, 5_000);
      (timer as { unref?: () => void }).unref?.();
    }
  }

  close(): void {
    this.closed = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const wd of this.watchdogs.values()) clearInterval(wd);
    this.watchdogs.clear();
    this.acp.close();
  }

  private clearWatchdog(teamId: string): void {
    const existing = this.watchdogs.get(teamId);
    if (existing !== undefined) {
      clearInterval(existing);
      this.watchdogs.delete(teamId);
    }
  }

  private isActiveTurn(teamId: string, taskId: string, version: number, feedbackId: string | undefined): boolean {
    if (this.closed) return false;
    const active = this.doc.active?.[teamId];
    if (active === undefined) return false;
    if (active.task_id !== taskId || active.version !== version) return false;
    if (active.feedback_id !== feedbackId) return false;
    const task = this.task(taskId);
    return task !== undefined && task.state === "refining" && (task.version ?? 1) === version && task.archived_at === null;
  }

  private read(): TeamDocument {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<TeamDocument>;
      if (parsed.version === 1 && Array.isArray(parsed.teams) && Array.isArray(parsed.tasks)) {
        const legacyKeys = Array.isArray(parsed.remote_keys) ? parsed.remote_keys as string[] : [];
        const remoteDeliveries: Record<string, RemoteDelivery> = {};
        for (const key of legacyKeys) remoteDeliveries[key] = { state: "sent", at: iso() };
        if (parsed.remote_deliveries !== undefined && typeof parsed.remote_deliveries === "object" && parsed.remote_deliveries !== null) {
          for (const [key, value] of Object.entries(parsed.remote_deliveries as Record<string, RemoteDelivery>)) {
            if (value !== null && typeof value === "object" && typeof value.state === "string") remoteDeliveries[key] = value;
          }
        }
        return {
          version: 1,
          teams: parsed.teams.map(teamConfigFrom).filter((item): item is TeamConfig => item !== null),
          tasks: parsed.tasks as TeamTask[],
          ...(legacyKeys.length > 0 ? { remote_keys: legacyKeys } : {}),
          queue: Array.isArray(parsed.queue) ? parsed.queue as QueueItem[] : [],
          active: typeof parsed.active === "object" && parsed.active !== null ? parsed.active as Record<string, ActivePrepare> : {},
          delivery_receipts: typeof parsed.delivery_receipts === "object" && parsed.delivery_receipts !== null
            ? parsed.delivery_receipts as Record<string, DeliveryReceipt> : {},
          remote_deliveries: remoteDeliveries,
        };
      }
    } catch { /* first run */ }
    return { version: 1, teams: [], tasks: [], queue: [], active: {}, delivery_receipts: {}, remote_deliveries: {} };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.doc, null, 2), "utf8");
    renameSync(tmp, this.path);
  }

  /** Convert persisted in-progress dispatch states from a previous process into visible retryable failures. */
  private recoverDispatches(): void {
    const now = iso();
    let changed = false;
    this.doc.tasks = this.doc.tasks.map((task) => {
      const records = task.dispatch_records;
      if (records !== undefined && records.length > 0) {
        let recordChanged = false;
        const recovered = records.map((record) => {
          if (record.state !== "dispatching" && record.state !== "pending") return record;
          recordChanged = true;
          return {
            ...record,
            state: "retryable_failed" as const,
            updated_at: now,
            finished_at: now,
            failure: this.makeFailure("delivery_unknown", "服务重启前派发尚未确认结果；已保留派发标识，可重试同一目标（幂等去重）或改选目标。", record.target, true),
            progress: [...(record.progress ?? []), { at: now, stage: "failed" as const, state: "failed" as const, code: "delivery_unknown", message: "服务重启：派发/会话准备流程中断" }].slice(-30),
          };
        });
        if (recordChanged) {
          changed = true;
          const next = this.deriveTask({ ...task, dispatch_records: recovered, updated_at: now }, now);
          return next;
        }
        return task;
      }
      if (task.state === "dispatching") {
        changed = true;
        const taskNote = "服务重启前派发状态未完成，已恢复为可重试失败；原始需求和确认版本保持不变。";
        return {
          ...task,
          state: "dispatch_failed",
          note: taskNote,
          updated_at: now,
          activity: [...(task.activity ?? []), { at: now, kind: "recovered", text: "服务重启恢复：派发状态未完成，转为可重试失败" }].slice(-60),
        } satisfies TeamTask;
      }
      return task;
    });
    if (changed) this.save();
  }

  private logActivity(id: string, kind: string, text: string, extra: Partial<Pick<TeamTaskActivity, "version" | "delivery_id" | "detail" | "report_id" | "report_type">> = {}): void {
    const task = this.task(id); if (task === undefined) return;
    const entry: TeamTaskActivity = {
      at: new Date().toISOString(), kind, text: redactSensitiveText(text),
      ...(extra.version === undefined ? {} : { version: extra.version }),
      ...(extra.delivery_id === undefined ? {} : { delivery_id: extra.delivery_id }),
      ...(extra.detail === undefined ? {} : { detail: redactSensitiveText(extra.detail) }),
      ...(extra.report_id === undefined ? {} : { report_id: extra.report_id }),
      ...(extra.report_type === undefined ? {} : { report_type: extra.report_type }),
    };
    this.replace({ ...task, activity: [...(task.activity ?? []), entry].slice(-MAX_ACTIVITY) });
  }

  private updateFeedback(taskId: string, feedbackId: string | undefined, patch: Partial<Omit<ReworkFeedback, "failure_reason">> & { failure_reason?: string | undefined }): void {
    const task = this.task(taskId);
    if (task === undefined || feedbackId === undefined) return;
    const list = task.feedback_history ?? [];
    const at = list.findIndex((item) => item.id === feedbackId);
    if (at < 0) return;
    const updated = [...list];
    const current = updated[at]!;
    const merged: Record<string, unknown> = { ...current, ...patch };
    if ("failure_reason" in patch) {
      if (patch.failure_reason === undefined) delete merged["failure_reason"];
      else merged["failure_reason"] = redactSensitiveText(patch.failure_reason);
    }
    if (patch.coordinator_response !== undefined) merged["coordinator_response"] = redactSensitiveText(patch.coordinator_response);
    updated[at] = merged as unknown as ReworkFeedback;
    this.replace({
      ...task,
      feedback_history: updated,
      ...(patch.delivery_status === undefined ? {} : { coordinator_delivery: patch.delivery_status }),
      updated_at: new Date().toISOString(),
    });
  }

  private pushPlanHistory(existing: readonly TeamTaskPlan[] | undefined, plan: TeamTaskPlan | null): TeamTaskPlan[] {
    if (plan === null) return [...(existing ?? [])];
    return [...(existing ?? []), plan].slice(-MAX_PLAN_HISTORY);
  }

  /** Append or update a linked inbox report on a card's timeline without changing its state, plan or version. */
  recordReport(report: { readonly id: string; readonly type: string; readonly body: string; readonly requirement_id?: string }): void {
    if (report.requirement_id === undefined) return;
    const task = this.task(report.requirement_id);
    if (task === undefined) return;
    const activity = task.activity ?? [];
    const at = activity.findIndex((item) => item.kind === "report" && item.report_id === report.id);
    if (at >= 0) {
      const next = [...activity];
      next[at] = { ...next[at]!, at: new Date().toISOString(), text: redactSensitiveText(`[${report.type}] ${report.body}`), report_type: report.type };
      this.replace({ ...task, activity: next });
      return;
    }
    this.logActivity(task.id, "report", `[${report.type}] ${report.body}`, { report_id: report.id, report_type: report.type });
  }

  deleteTask(id: string): TeamOutcome<{ deleted: string }> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    this.doc.queue = (this.doc.queue ?? []).filter((item) => item.task_id !== id);
    const active = this.doc.active?.[task.team_id];
    if (active !== undefined && active.task_id === id) {
      delete this.doc.active![task.team_id];
      this.clearWatchdog(task.team_id);
      if (active.mode === "acp") this.acp.cancelTeam?.(task.team_id, task.acp_session_id ?? undefined);
    }
    const retryTimer = this.retryTimers.get(id);
    if (retryTimer !== undefined) { clearTimeout(retryTimer); this.retryTimers.delete(id); }
    this.doc.tasks = this.doc.tasks.filter((item) => item.id !== id);
    this.save();
    void this.pump(task.team_id).catch(() => {});
    return { ok: true, value: { deleted: id } };
  }

  private summaryOf(task: TeamTask): TeamDispatchSummary | null {
    const records = task.dispatch_records ?? [];
    if (records.length === 0) return null;
    return {
      total: records.length,
      pending: records.filter((r) => r.state === "pending").length,
      dispatching: records.filter((r) => r.state === "dispatching").length,
      succeeded: records.filter((r) => r.state === "succeeded").length,
      retryable_failed: records.filter((r) => r.state === "retryable_failed").length,
      needs_action: records.filter((r) => r.state === "needs_action").length,
    };
  }

  state(includeArchived = false): { teams: TeamConfig[]; tasks: TeamTask[]; queue: QueueItem[] } {
    const queue = (this.doc.queue ?? []).filter((item) => this.task(item.task_id)?.state === "refining");
    const positions = new Map<string, number>();
    queue.forEach((item, index) => positions.set(item.task_id, index + 1));
    return {
      teams: this.doc.teams,
      tasks: this.doc.tasks
        .filter((task) => includeArchived || task.archived_at === null)
        .map((task) => {
          const active = this.doc.active?.[task.team_id];
          const isActive = active?.task_id === task.id;
          const team = this.doc.teams.find((t) => t.id === task.team_id);
          const coordMode = team?.coordinator?.mode ?? "session";
          const paneId = isActive && coordMode === "session" ? (active.pane_id ?? team?.coordinator?.pane_id ?? null) : null;
          const livePaneStatus = isActive && paneId !== null && this.sender !== null ? this.sender.paneStatus(paneId) : null;
          const latestFeedback = task.feedback_history?.[task.feedback_history.length - 1];
          let delivery: DeliveryStatus | null = task.coordinator_delivery ?? latestFeedback?.delivery_status ?? null;
          if (isActive && coordMode === "session" && livePaneStatus === "working" && (delivery === "delivered" || delivery === "acknowledged")) {
            delivery = "processing";
          }
          const coordinatorStatus = isActive
            ? (coordMode === "acp"
                ? (task.pending_permission ? "blocked" : (delivery === "processing" || delivery === "acknowledged" ? "working" : (task.coordinator_status ?? "starting")))
                : livePaneStatus)
            : (task.coordinator_status ?? null);
          return {
            ...task,
            version: task.version ?? 1,
            queue_position: positions.get(task.id) ?? null,
            dispatch_summary: this.summaryOf(task),
            coordinator_status: coordinatorStatus,
            coordinator_pane_id: paneId,
            coordinator_mode: coordMode,
            coordinator_delivery: delivery,
            refine_sent_at: isActive ? active.started_at : (task.refine_sent_at ?? null),
          };
        }),
      queue,
    };
  }

  /** Filtered, paginated requirement cards for AI interfaces; card shape matches state(). */
  listTasks(query: TeamTaskQuery = {}): { teams: TeamConfig[]; tasks: TeamTask[]; queue: QueueItem[]; total: number } {
    const full = this.state(query.include_archived === true);
    const keyword = query.q?.trim().toLowerCase();
    const matched = full.tasks.filter((task) => {
      if (query.team_id !== undefined && task.team_id !== query.team_id) return false;
      if (query.state !== undefined && task.state !== query.state) return false;
      if (query.executor_id !== undefined && task.plan?.executor_id !== query.executor_id) return false;
      if (query.machine !== undefined && task.plan?.machine !== query.machine && task.plan?.machine_id !== query.machine && task.dispatch_target?.machine !== query.machine) return false;
      if (query.workspace !== undefined && task.plan?.workspace !== query.workspace && task.plan?.workspace_id !== query.workspace && task.dispatch_target?.workspace !== query.workspace) return false;
      if (keyword !== undefined && keyword !== "" && !JSON.stringify(task).toLowerCase().includes(keyword)) return false;
      return true;
    });
    const offset = query.offset !== undefined && Number.isSafeInteger(query.offset) && query.offset > 0 ? query.offset : 0;
    const limit = query.limit !== undefined && Number.isSafeInteger(query.limit) && query.limit > 0 ? query.limit : undefined;
    const tasks = limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + limit);
    return { teams: full.teams, tasks, queue: full.queue, total: matched.length };
  }

  options(machineFilter?: string): { machines: TeamMachineOption[]; agents: string[]; local_machines: readonly string[] } {
    const rawMachines = this.sender?.machines?.() ?? [];
    const filtered = machineFilter ? rawMachines.filter((m) => m.id === machineFilter || m.name === machineFilter) : rawMachines;
    const agents = [...new Set([
      ...rawMachines.flatMap((m) => m.panes.map((p) => p.agent)),
      ...this.doc.teams.flatMap((t) => [t.coordinator, ...t.executors].flatMap((m) => m === null ? [] : [m.agent_id])),
    ].filter((id) => id !== ""))].sort();
    return { machines: [...filtered], agents, local_machines: this.sender?.localMachineNames() ?? [] };
  }

  async testCoordinator(input: { team_id?: string | undefined; coordinator?: unknown }): Promise<CoordinatorProbeResult> {
    let coordinator: TeamMember | null = null;
    if (input.coordinator !== undefined) {
      const raw = input.coordinator !== null && typeof input.coordinator === "object" && !Array.isArray(input.coordinator)
        ? input.coordinator as Record<string, unknown> : null;
      if (raw !== null && raw["mode"] === "acp") {
        const acpRaw = raw["acp"];
        const acpObj = acpRaw !== null && typeof acpRaw === "object" && !Array.isArray(acpRaw) ? acpRaw as Record<string, unknown> : null;
        const command = acpObj?.["command"];
        if (acpObj === null || typeof command !== "string" || command.trim() === "") {
          return { ok: false, mode: "acp", code: "missing_acp_config", warnings: [], error: "ACP coordinator requires acp.command." };
        }
      }
      coordinator = teamMemberFrom(input.coordinator);
      if (coordinator === null) {
        return { ok: false, mode: "session", code: "invalid_coordinator", warnings: [], error: "Coordinator config is invalid (check id, name, agent_id, machine, and acp.command/env_refs when mode=acp)." };
      }
    } else if (input.team_id !== undefined) {
      const team = this.doc.teams.find((t) => t.id === input.team_id);
      coordinator = team?.coordinator ?? null;
      if (coordinator === null) return { ok: false, mode: "session", code: "no_coordinator", warnings: [], error: `Team ${input.team_id} has no coordinator configured.` };
    } else {
      return { ok: false, mode: "session", code: "missing_input", warnings: [], error: "Provide team_id or coordinator config." };
    }
    if (!isAllowedAgent(coordinator)) return { ok: false, mode: coordinator.mode ?? "session", code: "unknown_agent", warnings: [], error: `未知 Agent「${coordinator.agent_id || "（未填写）"}」：请选择已支持的 Agent（pi / claude / codex / hermes 等），或使用 ACP 模式。` };
    if (coordinator.mode === "acp") {
      if (coordinator.acp === undefined) return { ok: false, mode: "acp", code: "missing_acp_config", warnings: [], error: "ACP coordinator requires acp.command." };
      if (this.sender !== null) {
        const route = resolveTeamMachineRoute(coordinator, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
        if (!route.ok) return { ok: false, mode: "acp", code: route.code, warnings: [], error: route.message };
        if (route.kind !== "local") {
          return { ok: false, mode: "acp", code: "acp_remote_unsupported", warnings: [], error: `ACP coordinator currently runs on the local host only; target machine "${coordinator.machine}" resolves to remote peer "${route.peer.name}".` };
        }
      }
      return this.acp.probe(coordinator.acp);
    }
    if (this.sender === null) return { ok: false, mode: "session", code: "no_channel", warnings: [], error: "No dispatch channel on this PC." };
    const route = resolveTeamMachineRoute(coordinator, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
    if (!route.ok) return { ok: false, mode: "session", code: route.code, warnings: [], error: route.message };
    if (route.kind === "peer") {
      return { ok: true, mode: "session", status: "peer_connected", warnings: ["Session status on remote peer will be verified on send."] };
    }
    const paneId = coordinator.pane_id ?? this.sender.idlePane(coordinator.workspace_id, coordinator.workspace ?? coordinator.workspaces[0] ?? "", coordinator.agent_id);
    if (paneId === null) return { ok: false, mode: "session", code: "no_session", warnings: [], error: `No active/idle ${coordinator.agent_id} session found for ${coordinator.name}.` };
    const status = this.sender.paneStatus(paneId);
    if (status === null) return { ok: false, mode: "session", code: "session_gone", warnings: [], error: `Bound session ${paneId} no longer exists.` };
    return {
      ok: true, mode: "session", status,
      warnings: status === "working" || status === "blocked" ? [`Session ${paneId} is currently ${status}; requests will queue until idle.`] : [],
    };
  }

  /** Build coordinator/executor/ACP suggestions from discovered sessions without saving anything. */
  suggestTeamConfig(input: { readonly draft?: unknown } = {}): TeamAssistResult {
    const draft = input.draft === undefined ? null : teamConfigFrom(input.draft);
    const machines = this.sender?.machines?.() ?? [];
    type DiscoveredPane = {
      readonly key: string; readonly machine: string; readonly machineId: string;
      readonly workspace: string; readonly workspaceId: string; readonly agent: string; readonly pane: string; readonly status: string;
    };
    const discovered: DiscoveredPane[] = machines.flatMap((machine) => machine.enabled ? machine.panes.filter((pane) => pane.agent !== "").map((pane) => ({
      key: `${machine.id}:${pane.pane_id}`, machine: machine.name, machineId: machine.id,
      workspace: pane.workspace, workspaceId: pane.workspace_id, agent: pane.agent, pane: pane.pane_id, status: pane.status,
    })) : []);
    const available = (status: string): boolean => status !== "working" && status !== "blocked";
    const sorted = [...discovered].sort((a, b) => Number(!available(a.status)) - Number(!available(b.status)) || a.key.localeCompare(b.key));
    const inferCaps = (agent: string): string[] =>
      agent.includes("pi") || agent.includes("codex") || agent.includes("claude") ? ["代码开发", "软件维护"]
        : agent.includes("hermes") ? ["科研计算", "数值模拟"] : ["通用任务"];
    const memberOf = (d: DiscoveredPane, id: string): TeamMember => ({
      id, name: `${d.agent} · ${d.workspace}`, agent_id: d.agent, machine: d.machine, machine_id: d.machineId,
      pane_id: d.pane, workspace_id: d.workspaceId, workspace: d.workspace,
      capabilities: inferCaps(d.agent), workspaces: [d.workspace], session_policy: "create", enabled: true,
    });
    const coordinatorPane = sorted[0];
    const executorPanes = sorted.filter((item) => item.key !== coordinatorPane?.key).slice(0, 8);
    const busyExecutors = executorPanes.filter((item) => !available(item.status)).length;
    const templates: TeamFleetTemplate[] = executorPanes.map((item, index) => ({
      id: `tpl-${index + 1}`, machine: item.machine, machine_id: item.machineId, workspace: item.workspace, workspace_id: item.workspaceId,
      agent_id: item.agent, thinking_level: "medium", purpose: inferCaps(item.agent).join(" / "),
      capabilities: inferCaps(item.agent), session_policy: "create", enabled: true,
    }));
    const suggestedExecutors = templates.map((entry) => teamMemberFromFleetTemplate(entry));
    const warnings: string[] = [];
    if (discovered.length === 0) warnings.push("暂未发现会话；将给出 ACP 协调员建议，舰队可在保存前手动补充或先打开会话。");
    if (busyExecutors > 0) warnings.push(`${busyExecutors} 个建议舰队会话当前忙碌，派发时可能需等待空闲或改选其他会话。`);
    const suggestions: TeamAssistSuggestion[] = [];
    const draftCoordinator = draft?.coordinator ?? null;
    const sessionCoordinator = coordinatorPane !== undefined ? memberOf(coordinatorPane, "coordinator")
      : (draftCoordinator !== null && draftCoordinator.enabled && (draftCoordinator.mode ?? "session") === "session" ? draftCoordinator : null);
    if (sessionCoordinator !== null) {
      const rationale = [
        coordinatorPane !== undefined
          ? `协调员建议：${coordinatorPane.agent} @ ${coordinatorPane.machine} / ${coordinatorPane.workspace}（状态 ${coordinatorPane.status}，优先选择空闲会话）`
          : `沿用当前表单中的会话协调员：${sessionCoordinator.name}`,
        `舰队建议：基于发现的 ${discovered.length} 个会话生成 ${suggestedExecutors.length} 个候选（含机器/工作区/Agent）`,
        "已同步生成舰队模板清单，协调员完善方案时会从清单挑选舰队。",
      ];
      suggestions.push({
        id: "session", mode: "session", title: "会话协调员方案",
        summary: `协调员 ${sessionCoordinator.agent_id} @ ${sessionCoordinator.machine}/${sessionCoordinator.workspace ?? "默认工作区"}，舰队 ${suggestedExecutors.length} 个`,
        rationale, warnings: [...warnings], coordinator: sessionCoordinator, executors: suggestedExecutors, fleet_templates: templates,
      });
    }
    const localNames = this.sender?.localMachineNames() ?? [];
    const localName = localNames[0] ?? (machines[0]?.name ?? "local");
    const draftAcp = draftCoordinator !== null && (draftCoordinator.mode ?? "session") === "acp" && draftCoordinator.acp !== undefined ? draftCoordinator : null;
    const acpCoordinator: TeamMember = draftAcp ?? {
      id: "coordinator-acp", name: "Hermes ACP", agent_id: "acp", machine: localName, capabilities: [], workspaces: [],
      session_policy: "create", enabled: true, mode: "acp",
      acp: { command: "hermes", args: ["acp"], lifecycle: "on_demand", permission_mode: "read_only" },
    };
    const acpRationale = [
      `协调员使用 ACP 模式（agent_id=${acpCoordinator.agent_id}，命令 ${acpCoordinator.acp?.command ?? "hermes"} ${(acpCoordinator.acp?.args ?? ["acp"]).join(" ")}，生命周期 ${acpCoordinator.acp?.lifecycle ?? "on_demand"}，权限 ${acpCoordinator.acp?.permission_mode ?? "read_only"}）`,
      discovered.length > 0 ? `舰队复用发现的 ${suggestedExecutors.length} 个会话（含机器/工作区/Agent）` : "尚未发现终端会话，可先用 ACP 协调员，再补充舰队/舰队清单",
      "应用后仅填充表单，不会自动保存；可先点「测试协调员连接」验证 ACP 命令。",
    ];
    suggestions.push({
      id: "acp", mode: "acp", title: "ACP 协调员方案",
      summary: `ACP 协调员 ${acpCoordinator.name} @ ${acpCoordinator.machine}，舰队 ${suggestedExecutors.length} 个`,
      rationale: acpRationale, warnings: [...warnings, "ACP 协调员目前仅支持本机；请确认命令/参数可用或在应用后调整。"],
      coordinator: acpCoordinator, executors: suggestedExecutors, fleet_templates: templates,
    });
    return {
      generated_at: new Date().toISOString(), discovered_sessions: discovered.length, suggestions,
      ...(discovered.length === 0 ? { note: "未发现会话，可先应用 ACP 协调员建议并手动补充舰队/舰队清单。" } : {}),
    };
  }

  /**
   * Ask the enabled coordinator agent to turn a user-written configuration prompt into a team
   * configuration, grounded in the fleet list and discovered sessions. Never saves the result.
   */
  async generateTeamConfig(input: { readonly draft?: unknown; readonly prompt?: unknown } = {}): Promise<TeamOutcome<TeamAssistResult>> {
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (prompt === "") return fail(400, "prompt_required", "请输入提示词：说明希望如何配置团队与舰队，再点生成。");
    if (prompt.length > 8000) return fail(400, "prompt_too_long", "提示词过长（最多 8000 字符），请精简后重试。");
    const base = input.draft === undefined ? null : teamConfigFrom(input.draft);
    if (base === null) return fail(400, "invalid_draft", "当前团队草稿无效，先修正表单后再让协调员生成配置。");
    const coordinator = base.coordinator;
    if (coordinator === null || !coordinator.enabled) {
      return fail(409, "coordinator_required", "还没有启用的协调员：请先在下方配置协调员（推荐 ACP 模式，如 Hermes ACP），再生成配置。");
    }
    if ((coordinator.mode ?? "session") !== "acp" || coordinator.acp === undefined) {
      return fail(409, "coordinator_session_unsupported", "会话协调员不会直接回传配置；请把协调员切换到 ACP 模式（例如 Hermes ACP）后再让协调员生成配置。");
    }
    if (this.sender !== null) {
      const route = resolveTeamMachineRoute(coordinator, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
      if (!route.ok) return fail(502, "coordinator_failed", `协调员生成失败：${route.message}`);
      if (route.kind !== "local") return fail(502, "coordinator_failed", `协调员生成失败：ACP 协调员目前只能在本机运行，目标机器 ${coordinator.machine} 是远端机器。`);
    }

    const machines = this.sender?.machines?.() ?? [];
    const localNames = this.sender?.localMachineNames() ?? [];
    type DiscoveredPane = {
      readonly key: string; readonly machine: string; readonly machineId: string;
      readonly workspace: string; readonly workspaceId: string; readonly agent: string; readonly pane: string; readonly status: string;
    };
    const discovered: DiscoveredPane[] = machines.flatMap((machine) => machine.enabled ? machine.panes.filter((pane) => pane.agent !== "").map((pane) => ({
      key: `${machine.id}:${pane.pane_id}`, machine: machine.name, machineId: machine.id,
      workspace: pane.workspace, workspaceId: pane.workspace_id, agent: pane.agent, pane: pane.pane_id, status: pane.status,
    })) : []);
    const machineFacts = machines.map((machine) => ({
      id: machine.id, name: machine.name, enabled: machine.enabled, state: machine.state,
      workspaces: machine.workspaces.map((workspace) => workspace.label),
    }));
    const existingTemplates = (base.fleet_templates ?? []).map((entry) => ({
      id: entry.id, machine: entry.machine, workspace: entry.workspace, agent_id: entry.agent_id,
      model: entry.model ?? "", thinking_level: entry.thinking_level, purpose: entry.purpose,
      capabilities: entry.capabilities, session_policy: entry.session_policy, enabled: entry.enabled,
    }));
    const discoveredAgents = [...new Set(discovered.map((pane) => pane.agent))];
    const coordinatorPrompt = [
      "[Ovis 团队配置生成] 你是团队协调员。用户提供了一段提示词，请据此生成或调整团队与会话（舰队）配置。",
      "请直接回复一个 JSON 配置对象，不要调用任何工具、不要运行命令、不要写文件。",
      `用户提示词（必须遵循）：${prompt}`,
      `可用机器（严格只能使用这里的机器）：${JSON.stringify(machineFacts)}`,
      `已发现会话（只能使用这里真实存在的机器/工作区/Agent；可为空）：${JSON.stringify(discovered.map((pane) => ({
        machine: pane.machine, workspace: pane.workspace, agent: pane.agent, status: pane.status, pane_id: pane.pane,
      })))}`,
      `本机名称：${JSON.stringify(localNames)}`,
      `已发现的 Agent：${JSON.stringify(discoveredAgents)}`,
      `现有舰队模板清单（可保留/修改/复用）：${JSON.stringify(existingTemplates)}`,
      `现有协调员（保持不变，不需要你生成）：${JSON.stringify({ id: coordinator.id, name: coordinator.name, agent_id: coordinator.agent_id, machine: coordinator.machine, mode: coordinator.mode })}`,
      "输出 JSON 字段：name（团队名，可沿用现名）、summary（一句话说明）、rationale（字符串数组，说明为什么这样配置）、fleet_templates（数组：id, machine, workspace, agent_id, model 可选, thinking_level, purpose, capabilities, session_policy, enabled）、executors（数组：id 可选, name 可选, agent_id, machine, workspace, capabilities, workspaces, session_policy, enabled, model 可选, thinking_level 可选, purpose 可选）、preferences（reuse_idle_session, allow_new_session, allow_new_workspace）。",
      "硬性约束：machine 必须来自可用机器列表；workspace 必须来自该机器已发现的工作区/模板；agent_id 必须来自已发现会话、现有模板或 Ovis 已支持的 Agent（pi / claude / codex / hermes 等）；严禁编造不存在的机器、工作区、Agent 或会话。若提示词要求无法满足，仍返回 JSON，并在 summary/rationale 中说明缺少什么。至少给出一个可用的舰队模板或舰队成员。",
    ].join("\n");
    let outcome;
    try {
      outcome = await this.acp.runPrompt({
        teamId: `config-assist:${base.id}`,
        config: coordinator.acp,
        prompt: coordinatorPrompt,
      });
    } catch (error) {
      return fail(502, "coordinator_failed", `协调员生成失败：${redactSensitiveText(error instanceof Error ? error.message : String(error))}`);
    }
    if (!outcome.ok) {
      const reason = redactSensitiveText(outcome.reason ?? "coordinator unavailable");
      return fail(502, outcome.code ?? "coordinator_failed", `协调员${outcome.timed_out ? "生成超时" : "生成失败"}：${reason}`);
    }
    const raw = extractCoordinatorJson(outcome.text ?? "");
    if (raw === null) {
      const preview = redactSensitiveText((outcome.text ?? "").slice(0, 200));
      return fail(422, "invalid_config_json", `协调员没有返回可解析的配置 JSON${preview === "" ? "（回复为空）" : `：${preview}`}`);
    }

    const machineByName = new Map(machines.map((machine) => [machine.name, machine]));
    const allowedMachineNames = new Set<string>([...machines.map((machine) => machine.name), ...localNames]);
    const workspacesOf = (machineName: string): string[] => {
      const machine = machineByName.get(machineName);
      if (machine === undefined) return [];
      return [...new Set([...machine.workspaces.map((workspace) => workspace.label), ...machine.panes.map((pane) => pane.workspace)])].filter((name) => name !== "");
    };
    const problems: string[] = [];
    const rawExecutors = Array.isArray(raw["executors"]) ? raw["executors"] as unknown[] : [];
    const rawTemplates = Array.isArray(raw["fleet_templates"]) ? raw["fleet_templates"] as unknown[] : (Array.isArray(raw["templates"]) ? raw["templates"] as unknown[] : []);
    const checkTarget = (kind: string, index: number, value: unknown): Record<string, unknown> | null => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) { problems.push(`${kind} 第 ${index + 1} 项不是对象`); return null; }
      const obj = value as Record<string, unknown>;
      const machine = typeof obj["machine"] === "string" ? obj["machine"].trim() : "";
      const workspace = typeof obj["workspace"] === "string" ? obj["workspace"].trim() : "";
      const agent = typeof obj["agent_id"] === "string" ? obj["agent_id"].trim() : "";
      if (machine === "" || !allowedMachineNames.has(machine)) problems.push(`${kind} 第 ${index + 1} 项引用了不存在的机器「${machine || "（空）"}」`);
      else {
        const allowedWorkspaces = workspacesOf(machine);
        if (workspace === "") problems.push(`${kind} 第 ${index + 1} 项缺少工作区`);
        else if (allowedWorkspaces.length > 0 && !allowedWorkspaces.includes(workspace)) problems.push(`${kind} 第 ${index + 1} 项的工作区「${workspace}」不在机器「${machine}」的已发现工作区中`);
      }
      if (agent === "") problems.push(`${kind} 第 ${index + 1} 项缺少 Agent`);
      else if (resolveReportAgent(agent) === null) problems.push(`${kind} 第 ${index + 1} 项使用了系统不支持的 Agent「${agent}」`);
      const paneId = typeof obj["pane_id"] === "string" ? obj["pane_id"].trim() : "";
      if (paneId !== "" && !discovered.some((pane) => pane.pane === paneId && pane.machine === machine)) {
        problems.push(`${kind} 第 ${index + 1} 项绑定了不存在的会话「${paneId}」`);
      }
      return obj;
    };
    const executors: Record<string, unknown>[] = [];
    rawExecutors.forEach((value, index) => {
      const obj = checkTarget("舰队成员", index, value);
      if (obj === null) return;
      const machine = typeof obj["machine"] === "string" ? obj["machine"].trim() : "";
      const workspace = typeof obj["workspace"] === "string" ? obj["workspace"].trim() : "";
      const agent = typeof obj["agent_id"] === "string" ? obj["agent_id"].trim() : "";
      const machineRow = machineByName.get(machine);
      const workspaces = Array.isArray(obj["workspaces"])
        ? (obj["workspaces"] as unknown[]).filter((item): item is string => typeof item === "string" && item !== "" && workspacesOf(machine).includes(item))
        : [];
      const capabilities = Array.isArray(obj["capabilities"])
        ? (obj["capabilities"] as unknown[]).filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
      executors.push({
        ...obj,
        id: typeof obj["id"] === "string" && obj["id"].trim() !== "" ? obj["id"].trim() : `exec-${index + 1}`,
        name: typeof obj["name"] === "string" && obj["name"].trim() !== "" ? obj["name"].trim() : `${agent} · ${workspace}`,
        agent_id: agent, machine, workspace, capabilities,
        workspaces: workspaces.length > 0 && workspaces.includes(workspace) ? workspaces : [workspace],
        ...(machineRow === undefined ? {} : { machine_id: machineRow.id }),
        session_policy: obj["session_policy"] === "reuse_idle" ? "reuse_idle" : "create",
        enabled: obj["enabled"] !== false,
      });
    });
    const fleetTemplates: Record<string, unknown>[] = [];
    rawTemplates.forEach((value, index) => {
      const obj = checkTarget("舰队模板", index, value);
      if (obj === null) return;
      const machine = typeof obj["machine"] === "string" ? obj["machine"].trim() : "";
      const workspace = typeof obj["workspace"] === "string" ? obj["workspace"].trim() : "";
      const agent = typeof obj["agent_id"] === "string" ? obj["agent_id"].trim() : "";
      const machineRow = machineByName.get(machine);
      const capabilities = Array.isArray(obj["capabilities"])
        ? (obj["capabilities"] as unknown[]).filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
      fleetTemplates.push({
        ...obj,
        id: typeof obj["id"] === "string" && obj["id"].trim() !== "" ? obj["id"].trim() : `tpl-${index + 1}`,
        machine, workspace, agent_id: agent,
        ...(machineRow === undefined ? {} : { machine_id: machineRow.id }),
        thinking_level: typeof obj["thinking_level"] === "string" ? obj["thinking_level"].trim() : "medium",
        purpose: typeof obj["purpose"] === "string" ? obj["purpose"].trim() : "",
        capabilities,
        session_policy: obj["session_policy"] === "reuse_idle" ? "reuse_idle" : "create",
        enabled: obj["enabled"] !== false,
      });
    });
    if (problems.length > 0) {
      return fail(422, "invalid_generated_config", `协调员返回的配置不可用：${[...new Set(problems)].slice(0, 4).join("；")}。请调整提示词或切换协调员后重试。`);
    }
    if (executors.length === 0 && fleetTemplates.length === 0) {
      return fail(422, "empty_generated_config", "协调员没有生成任何舰队成员或舰队模板：请在提示词里写清要使用的会话/机器/工作区后重试。");
    }
    const rawPreferences = raw["preferences"] !== null && typeof raw["preferences"] === "object" && !Array.isArray(raw["preferences"])
      ? raw["preferences"] as Record<string, unknown> : {};
    const candidate = {
      id: base.id,
      name: typeof raw["name"] === "string" && raw["name"].trim() !== "" ? raw["name"].trim() : base.name,
      coordinator,
      executors,
      fleet_templates: fleetTemplates,
      preferences: {
        reuse_idle_session: base.preferences.reuse_idle_session,
        allow_new_session: typeof rawPreferences["allow_new_session"] === "boolean" ? rawPreferences["allow_new_session"] : base.preferences.allow_new_session,
        allow_new_workspace: typeof rawPreferences["allow_new_workspace"] === "boolean" ? rawPreferences["allow_new_workspace"] : base.preferences.allow_new_workspace,
      },
    };
    const config = teamConfigFrom(candidate);
    if (config === null) return fail(422, "invalid_generated_config", "协调员返回的配置未通过团队配置校验，请调整提示词后重试。");
    const rationale = Array.isArray(raw["rationale"])
      ? (raw["rationale"] as unknown[]).filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => redactSensitiveText(item.trim())) : [];
    const summary = typeof raw["summary"] === "string" ? redactSensitiveText(raw["summary"].trim()) : "";
    return {
      ok: true,
      value: {
        generated_at: new Date().toISOString(),
        discovered_sessions: discovered.length,
        suggestions: [],
        prompt,
        config,
        summary,
        rationale,
        warnings: outcome.warnings,
        coordinator_name: coordinator.name,
        coordinator_mode: coordinator.mode ?? "acp",
      },
    };
  }

  /** Error-card action: hand a failed dispatch back to the enabled coordinator with failure evidence. */
  recoverWithCoordinator(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const coordinator = team?.coordinator ?? null;
    const records = task.dispatch_records ?? [];
    const blocker = teamTaskRecoverBlocker(task, coordinator?.enabled === true);
    if (blocker === "invalid_state") {
      return fail(409, "invalid_state", `任务当前状态为 ${task.state}，只有派发失败/需人工处理卡片可以请求协调员自动处理。`);
    }
    if (blocker === "no_plan") return fail(409, "no_plan", "当前卡片没有可返工的方案，无法自动处理。");
    if (blocker === "no_failed_dispatch") {
      return fail(409, "no_failed_dispatch", records.length > 0 ? "当前没有失败的派发目标；已完成的派发不会被自动返工。" : "当前卡片没有派发失败记录；如需修改方案请使用「返回协调员」。");
    }
    if (blocker === "use_retry") {
      return fail(409, "use_retry", "已有成功派发的目标，请使用「重试失败目标」保留成功结果，避免重复执行。");
    }
    if (blocker === "coordinator_unavailable" || team === undefined || coordinator === null || !coordinator.enabled) {
      return fail(409, "coordinator_unavailable", "团队未配置启用的协调员，无法自动处理。请在团队配置中启用协调员，或手动更换舰队/工作区后重试派发。");
    }
    const failed = records.filter((record) => record.state !== "succeeded" && record.state !== "pending" && record.state !== "dispatching");
    const lines = failed.map((record) => {
      const code = record.failure?.code ?? record.preflight?.code ?? "dispatch_failed";
      const message = record.failure?.message ?? record.preflight?.message ?? "派发失败";
      const target = record.target;
      return `- 目标 ${record.target_id}（舰队 ${target.executor_id} / ${target.machine} / ${target.workspace}${target.model === undefined ? "" : ` / 模型 ${target.model}`}${target.agent_id === undefined ? "" : ` / Agent ${target.agent_id}`}）：${code} ${message}`;
    });
    const fleetLine = (team.fleet_templates ?? []).length > 0
      ? `可用舰队模板清单：${JSON.stringify(team.fleet_templates!.filter((entry) => entry.enabled).map((entry) => ({ id: entry.id, machine: entry.machine, workspace: entry.workspace, agent_id: entry.agent_id, model: entry.model ?? "", thinking_level: entry.thinking_level, purpose: entry.purpose })))}`
      : "团队暂无舰队模板清单，请从已启用舰队中选择其他可行目标，或在方案中明确无法自动恢复的原因。";
    const note = [
      "派发失败，请协调员自动处理并重新提交可执行方案：优先从舰队模板清单/已启用舰队中选择其他可用机器、工作区或会话策略；如无法恢复，请在 summary 中明确失败原因与需要人工补充的条件。",
      fleetLine,
      `失败原因：\n${lines.join("\n")}`,
    ].join("\n");
    const returned = this.returnToCoordinator(id, { note, tags: ["executor", "workspace"] });
    if (!returned.ok) return returned;
    this.logActivity(id, "auto_recover", `已请求协调员自动处理派发失败（${failed.length} 个失败目标）`, { version: returned.value.version ?? 1 });
    return returned;
  }

  queueList(): QueueItem[] { return this.doc.queue ?? []; }

  cancelQueue(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    this.doc.queue = (this.doc.queue ?? []).filter((item) => item.task_id !== id);
    const next: TeamTask = { ...task, note: "已取消排队，可随时再次请协调员完善。", updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
  }

  moveQueue(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const queue = this.doc.queue ?? [];
    const at = queue.findIndex((item) => item.task_id === id);
    if (at > 0) { const [item] = queue.splice(at, 1); queue.splice(at - 1, 0, item!); this.doc.queue = queue; this.save(); }
    return { ok: true, value: task };
  }

  deleteTeam(id: string): TeamOutcome<{ deleted: string }> {
    if (!this.doc.teams.some((team) => team.id === id)) return fail(404, "team_unknown", `Unknown team ${id}`);
    this.clearWatchdog(id);
    this.acp.closeTeam?.(id);
    this.doc.teams = this.doc.teams.filter((team) => team.id !== id);
    this.save();
    return { ok: true, value: { deleted: id } };
  }

  saveTeam(value: unknown): TeamOutcome<TeamConfig> {
    const team = teamConfigFrom(value);
    if (team === null) return fail(400, "invalid_team", "团队配置无效：请检查团队名称、每位成员的 Agent 类型 / 目标机器 / 名称，以及 ACP 模式的启动命令与环境变量引用。");
    for (const member of [...(team.coordinator ? [team.coordinator] : []), ...team.executors]) {
      if (!isAllowedAgent(member)) {
        return fail(400, "unknown_agent", `未知 Agent「${member.agent_id || "（未填写）"}」（成员 ${member.name}）：请选择 Ovis 已支持的 Agent（pi / claude / codex / hermes 等），或使用 ACP 模式（agent_id 固定为 acp）。`);
      }
    }
    for (const entry of team.fleet_templates ?? []) {
      if (resolveReportAgent(entry.agent_id) === null) {
        return fail(400, "unknown_agent", `舰队模板 ${entry.id} 中的 Agent「${entry.agent_id || "（未填写）"}」不受支持，请选择已支持的 Agent。`);
      }
    }
    const normalize = (member: TeamMember): TeamMember => member.mode === "acp" ? { ...member, agent_id: "acp" } : member;
    const normalized: TeamConfig = {
      ...team,
      coordinator: team.coordinator === null ? null : normalize(team.coordinator),
      executors: team.executors.map(normalize),
    };
    const at = this.doc.teams.findIndex((item) => item.id === normalized.id);
    const prev = at >= 0 ? this.doc.teams[at]! : null;
    if (prev !== null && !sameAcpConfig(prev.coordinator, normalized.coordinator)) {
      this.acp.closeTeam?.(normalized.id);
    }
    if (at >= 0) this.doc.teams[at] = normalized; else this.doc.teams.push(normalized);
    this.save();
    return { ok: true, value: normalized };
  }

  createTask(teamId: string, requirement: string, references: readonly string[]): TeamOutcome<TeamTask> {
    if (!this.doc.teams.some((team) => team.id === teamId)) return fail(404, "team_unknown", `Unknown team ${teamId}`);
    if (requirement.trim() === "" || requirement.length > 20000) return fail(400, "invalid_requirement", "Requirement must be 1..20000 characters");
    const now = new Date().toISOString();
    const task: TeamTask = {
      id: `REQ-${randomUUID().slice(0, 8)}`, team_id: teamId, requirement, references,
      state: "refining", plan: null, recommended_plan: null, plan_history: [], feedback_history: [],
      confirmed_version: null, dispatched_at: null, dispatch_target: null, note: null, archived_at: null,
      version: 1, rework_note: null, coordinator_delivery: "queued", coordinator_waiting_permission: null,
      pending_permission: null,
      created_at: now, updated_at: now,
    };
    this.doc.tasks.push(task);
    this.save();
    this.logActivity(task.id, "created", "需求已创建并入队", { version: 1 });
    void this.prepare(task.id).catch(() => { /* note is recorded by prepare itself */ });
    return { ok: true, value: task };
  }

  private task(id: string): TeamTask | undefined { return this.doc.tasks.find((item) => item.id === id); }
  getTask(id: string): TeamTask | null { return this.task(id) ?? null; }


  /**
   * A linked report that needs user action (blocked/error/decision or explicit action) returns a
   * dispatched card to needs_action so it re-enters the default pending view. Display reports
   * never move a card otherwise, and this only ever affects the linked requirement.
   */
  applyReport(report: Pick<InboxReport, "requirement_id" | "action" | "type" | "body">): void {
    if (report.requirement_id === undefined) return;
    const task = this.task(report.requirement_id);
    if (task === undefined || task.archived_at !== null || task.state !== "dispatched") return;
    const urgent = report.action === true || REPORT_NEEDS_ACTION_TYPES.has(report.type);
    if (!urgent) return;
    const next: TeamTask = {
      ...task, state: "needs_action", note: report.body, updated_at: new Date().toISOString(),
    };
    this.replace(next);
    this.logActivity(task.id, "report", `关联汇报需要处理：${report.body}`);
  }

  private validateTargetAuthorization(team: TeamConfig | undefined, target: { executor_id: string; machine: string; machine_id?: string; workspace: string; workspace_id?: string }): TeamOutcome<TeamMember> {
    const check = authorizeTeamTarget(team, target);
    return check.ok ? { ok: true, value: check.executor } : fail(400, check.code, check.message);
  }

  /** Allow coordinators to pick a fleet template directly; materialize it safely from saved config. */
  private materializeFleetExecutor(team: TeamConfig, executorId: string): { readonly team: TeamConfig; readonly executor: TeamMember; readonly canonicalId: string } | null {
    const entry = (team.fleet_templates ?? []).find((item) => item.enabled
      && (item.id === executorId || `fleet-${item.id}` === executorId || item.id === `fleet-${executorId}`));
    if (entry === undefined) return null;
    const canonicalId = entry.id.startsWith("fleet-") ? entry.id : `fleet-${entry.id}`;
    const existing = team.executors.find((member) => member.id === canonicalId);
    if (existing !== undefined && !existing.enabled) return null;
    const member = teamMemberFromFleetTemplate(entry, canonicalId);
    if (!isAllowedAgent(member)) return null;
    // Regenerate from the saved template so a coordinator picking its id follows the
    // current machine/model/agent/thinking level/purpose, not a stale generated member.
    const executors = existing === undefined
      ? [...team.executors, member]
      : team.executors.map((item) => item.id === canonicalId ? member : item);
    return { team: { ...team, executors }, executor: member, canonicalId };
  }

  /** Coordinator submits the completed plan. Validated against the team's enabled executors/workspaces/machines. */
  submitPlan(id: string, value: unknown): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return fail(409, "already_dispatched", "A dispatched card cannot take a new plan; return it for rework first");
    if (task.state === "dispatching") return fail(409, "dispatching", `Task ${id} is dispatching; wait for it to finish before replacing the plan`);
    const echo = value as Record<string, unknown>;
    if (typeof echo.requirement_id !== "string" || echo.requirement_id !== id) {
      return fail(409, "requirement_mismatch", `Plan must echo requirement_id="${id}" exactly; refusing to accept ${JSON.stringify(echo.requirement_id)}`);
    }
    const expectedVersion = task.version ?? 1;
    if (typeof echo.requirement_version !== "number" || !Number.isSafeInteger(echo.requirement_version)) {
      return fail(409, "version_required", `Coordinator plan for ${id} must echo requirement_version=${expectedVersion} as an integer`);
    }
    if (echo.requirement_version !== expectedVersion) {
      return fail(409, "version_mismatch", `Plan is for ${id} v${echo.requirement_version} but the card is at v${expectedVersion}; stale round refused`);
    }
    const version = (task.plan?.version ?? 0) + 1;
    const parsedPlan = teamPlanFrom(value, version);
    if (parsedPlan === null) return fail(400, "invalid_plan", "Plan must include title, summary, refined_requirement, prompt, executor_id, machine, workspace");
    const baseTeam = this.doc.teams.find((item) => item.id === task.team_id);
    let team = baseTeam;
    const resolveExecutorId = (executorId: string): string => {
      if (team === undefined) return executorId;
      const generated = this.materializeFleetExecutor(team, executorId);
      if (generated === null) return executorId;
      team = generated.team;
      return generated.canonicalId;
    };
    const primaryExecutorId = resolveExecutorId(parsedPlan.executor_id);
    const normalizedTargets = parsedPlan.targets?.map((target) => {
      const executorId = resolveExecutorId(target.executor_id);
      return executorId === target.executor_id ? target : { ...target, executor_id: executorId };
    });
    const plan: TeamTaskPlan = primaryExecutorId === parsedPlan.executor_id && normalizedTargets === parsedPlan.targets
      ? parsedPlan
      : { ...parsedPlan, executor_id: primaryExecutorId, ...(normalizedTargets === undefined ? {} : { targets: normalizedTargets }) };
    const primary = this.validateTargetAuthorization(team, plan);
    if (!primary.ok) return primary;
    // Coordinator-supplied IDs must exactly match executor config; an invented
    // machine/workspace ID must never redirect dispatch (name match is not enough).
    if (plan.machine_id !== undefined && plan.machine_id !== primary.value.machine_id) {
      return fail(400, "machine_not_allowed", `Plan machine_id ${plan.machine_id} does not match executor ${primary.value.name}'s configured machine_id`);
    }
    if (plan.workspace_id !== undefined && plan.workspace_id !== primary.value.workspace_id) {
      return fail(400, "workspace_not_allowed", `Plan workspace_id ${plan.workspace_id} does not match executor ${primary.value.name}'s configured workspace_id`);
    }
    if (plan.targets !== undefined) {
      const seen = new Set<string>();
      for (let index = 0; index < plan.targets.length; index++) {
        const target = plan.targets[index]!;
        const targetId = target.target_id ?? `t${index + 1}`;
        if (seen.has(targetId)) return fail(400, "duplicate_target", `Duplicate dispatch target id ${targetId}`);
        seen.add(targetId);
        const checked = this.validateTargetAuthorization(team, target);
        if (!checked.ok) return checked;
        if (target.machine_id !== undefined && target.machine_id !== checked.value.machine_id) {
          return fail(400, "machine_not_allowed", `Target machine_id ${target.machine_id} does not match executor ${checked.value.name}'s configured machine_id`);
        }
        if (target.workspace_id !== undefined && target.workspace_id !== checked.value.workspace_id) {
          return fail(400, "workspace_not_allowed", `Target workspace_id ${target.workspace_id} does not match executor ${checked.value.name}'s configured workspace_id`);
        }
      }
    }
    const executor = primary.value;
    // Coordinator (possibly prompt-injected via requirement text) may only propose
    // content + executor/machine/workspace within authorization. Launch identity
    // fields are stripped and taken from executor config; the user may override
    // them later at confirm time.
    const linked: TeamTaskPlan = {
      title: redactSensitiveText(plan.title),
      summary: redactSensitiveText(plan.summary),
      refined_requirement: redactSensitiveText(plan.refined_requirement),
      prompt: redactSensitiveText(plan.prompt),
      constraints: plan.constraints.map((item) => redactSensitiveText(item)),
      acceptance: plan.acceptance.map((item) => redactSensitiveText(item)),
      executor_id: executor.id, machine: executor.machine, workspace: plan.workspace,
      ...(plan.machine_id === undefined ? {} : { machine_id: plan.machine_id }),
      ...(plan.workspace_id === undefined ? {} : { workspace_id: plan.workspace_id }),
      ...(plan.targets === undefined ? {} : { targets: plan.targets.map((target) => ({
        ...(target.target_id === undefined ? {} : { target_id: target.target_id }),
        executor_id: target.executor_id, machine: target.machine, workspace: target.workspace,
        ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
        ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
      })) }),
      agent_id: executor.agent_id,
      ...(executor.model === undefined ? {} : { model: executor.model }),
      ...(executor.thinking_level === undefined ? {} : { thinking_level: executor.thinking_level }),
      ...(executor.purpose === undefined ? {} : { purpose: executor.purpose }),
      session_policy: executor.session_policy,
      source: "coordinator",
      ...(plan.coordinator_response === undefined ? {} : { coordinator_response: redactSensitiveText(plan.coordinator_response).slice(0, 4000) }),
      version: plan.version,
      requirement_id: id,
      requirement_version: expectedVersion,
    };
    const now = new Date().toISOString();
    const feedbackHistory = [...(task.feedback_history ?? [])];
    for (let i = feedbackHistory.length - 1; i >= 0; i--) {
      if (feedbackHistory[i]!.version === expectedVersion && feedbackHistory[i]!.delivery_status !== "plan_submitted") {
        feedbackHistory[i] = {
          ...feedbackHistory[i]!,
          delivery_status: "plan_submitted",
          completed_at: now,
          ...(linked.coordinator_response === undefined ? {} : { coordinator_response: linked.coordinator_response }),
        };
        break;
      }
    }
    if (team !== undefined && baseTeam !== undefined && team !== baseTeam) {
      const at = this.doc.teams.findIndex((item) => item.id === team!.id);
      if (at >= 0) this.doc.teams[at] = team;
    }
    const next: TeamTask = {
      ...task, plan: linked, recommended_plan: linked,
      plan_history: this.pushPlanHistory(task.plan_history, task.plan),
      feedback_history: feedbackHistory, state: "awaiting_confirm", confirmed_version: null, note: null,
      dispatch_target: null, dispatch_records: [], dispatched_at: null,
      coordinator_delivery: feedbackHistory.length > 0 ? "plan_submitted" : task.coordinator_delivery ?? null,
      coordinator_waiting_permission: null, pending_permission: null, updated_at: now,
    };
    // External coordinators call submit-plan directly while the requirement can still be
    // queued. Dequeue it on success so state().queue_position and the Team Desk panel
    // agree with the new awaiting_confirm state.
    const queue = this.doc.queue ?? [];
    if (queue.some((item) => item.task_id === id)) {
      this.doc.queue = queue.filter((item) => item.task_id !== id);
    }
    this.replace(next);
    this.logActivity(id, "plan", `协调员已回交方案 v${linked.version}（需求第 ${expectedVersion} 版），待确认`, {
      version: expectedVersion, ...(linked.coordinator_response ? { detail: linked.coordinator_response } : {}),
    });
    this.finishActive(task.team_id, id);
    return { ok: true, value: next };
  }

  private finishActive(teamId: string, taskId: string, version?: number): void {
    const active = this.doc.active?.[teamId];
    let cleared = false;
    if (active !== undefined && active.task_id === taskId && (version === undefined || active.version === version)) {
      this.clearWatchdog(teamId);
      delete this.doc.active![teamId];
      this.save();
      cleared = true;
    }
    if (!this.closed && (cleared || (this.doc.queue ?? []).some((item) => item.team_id === teamId))) {
      void this.pump(teamId).catch(() => {});
    }
  }

  /** Person confirms (or saves edited dispatch config in needs_action) without losing recommended_plan. */
  confirm(id: string, override: PlanDispatchOverrides): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.plan === null) return fail(409, "no_plan", "No completed plan to confirm yet");
    if (task.plan.requirement_id !== task.id || task.plan.requirement_version !== (task.version ?? 1)) {
      return fail(409, "version_mismatch", `Plan version does not match requirement ${task.id} v${task.version ?? 1}; ask the coordinator to resubmit`);
    }
    if (task.state === "dispatched") return { ok: true, value: task };
    if (task.state === "dispatching") return fail(409, "dispatching", "This card is dispatching; wait for the result instead of confirming again");
    if (override.save_only !== true && (task.state === "dispatch_failed" || task.state === "needs_action")
      && task.dispatch_records !== undefined && task.dispatch_records.length > 0) {
      // Confirm+dispatch clears records: never lose a succeeded target, and never
      // rotate away an uncertain delivery without explicit new_attempt via retry.
      if (task.dispatch_records.some((record) => record.state === "succeeded")) {
        return fail(409, "use_retry", "Use retry to recover failed dispatch targets without losing already succeeded targets");
      }
      if (task.dispatch_records.some((record) => record.failure?.code === "delivery_unknown"
        || this.doc.delivery_receipts?.[record.idempotency_key]?.state === "unknown")) {
        return fail(409, "new_attempt_required", "上一次投递结果不确定；须通过 retry 显式 new_attempt 确认后重发，不能用重新确认绕过");
      }
    }
    const hasOverride = override.executor_id !== undefined || override.machine !== undefined || override.machine_id !== undefined
      || override.workspace !== undefined || override.workspace_id !== undefined || override.pane_id !== undefined
      || override.agent_id !== undefined || override.model !== undefined || override.thinking_level !== undefined || override.session_policy !== undefined
      || override.start_command !== undefined || override.launch_args !== undefined || override.env_ref !== undefined
      || override.prompt !== undefined || override.refined_requirement !== undefined
      || override.constraints !== undefined || override.acceptance !== undefined;
    let plan: TeamTaskPlan = task.plan;
    const prevPlan = task.plan;
    if (hasOverride) {
      const team = this.doc.teams.find((item) => item.id === task.team_id);
      const targetExecutorId = override.executor_id ?? plan.executor_id;
      const executor = team?.executors.find((member) => member.id === targetExecutorId && member.enabled);
      if (executor === undefined) return fail(400, "executor_unknown", "所选舰队不是该团队已启用的成员。");

      // Strict machine + machine_id validation against executor (never let conflicting ID/name slip through).
      const reqMachineId = override.machine_id?.trim() || undefined;
      const reqMachine = override.machine?.trim() || undefined;
      if (reqMachineId !== undefined && executor.machine_id !== undefined && reqMachineId !== executor.machine_id) {
        return fail(400, "machine_mismatch", `所选机器 ID ${reqMachineId} 与舰队成员「${executor.name}」的机器 ID ${executor.machine_id} 不匹配，请先切换舰队。`);
      }
      if (reqMachine !== undefined && reqMachine !== executor.machine) {
        return fail(400, "machine_mismatch", `舰队成员「${executor.name}」位于机器 ${executor.machine}，与所选机器 ${reqMachine} 不匹配，请先切换该机器上的舰队成员。`);
      }
      const targetMachine = reqMachine ?? executor.machine;
      const nextMachineId = reqMachineId ?? executor.machine_id;

      const targetWorkspace = override.workspace !== undefined && override.workspace.trim() !== "" ? override.workspace.trim() : plan.workspace;
      const targetWorkspaceId = override.workspace_id !== undefined
        ? (override.workspace_id.trim() || undefined)
        : (override.workspace !== undefined && targetWorkspace !== plan.workspace ? undefined : plan.workspace_id);
      if (executor.workspaces.length > 0 && !executor.workspaces.includes(targetWorkspace)
        && !(targetWorkspaceId !== undefined && executor.workspaces.includes(targetWorkspaceId))) {
        return fail(400, "workspace_not_allowed", `工作区「${targetWorkspace}」不在舰队成员「${executor.name}」允许范围内（${executor.workspaces.join(", ")}）。`);
      }
      if (override.agent_id !== undefined && override.agent_id !== "" && override.agent_id !== executor.agent_id && resolveReportAgent(override.agent_id) === null) {
        return fail(400, "unknown_agent", `不支持的 Agent 类型：${override.agent_id}`);
      }

      const nextModel = override.model === undefined ? plan.model : (override.model.trim() === "" ? undefined : override.model.trim());
      if (nextModel !== undefined && (nextModel.length > 256 || hasControlChars(nextModel) || /\s/.test(nextModel))) {
        return fail(400, "invalid_model", "模型名称不能为空白、包含控制字符或超过 256 字符。");
      }
      const nextThinking = override.thinking_level === undefined ? plan.thinking_level
        : (override.thinking_level.trim() === "" ? undefined : override.thinking_level.trim());
      if (nextThinking !== undefined && (nextThinking.length > 64 || hasControlChars(nextThinking))) {
        return fail(400, "invalid_thinking_level", "思考等级不能包含控制字符或超过 64 字符。");
      }
      const nextEnvRef = override.env_ref === undefined ? plan.env_ref : (override.env_ref.trim() === "" ? undefined : override.env_ref.trim());
      if (nextEnvRef !== undefined && !isSafeEnvRef(nextEnvRef)) {
        return fail(400, "invalid_env_ref", "环境配置引用只能是安全标识符（字母开头，仅含字母/数字/_.-），且不能为危险环境变量名或明文密钥。");
      }
      const nextStartCommand = override.start_command === undefined
        ? plan.start_command
        : (override.start_command.trim() === "" ? undefined : override.start_command.trim());
      if (nextStartCommand !== undefined && (nextStartCommand.length > 2000 || hasControlChars(nextStartCommand))) {
        return fail(400, "invalid_start_command", "启动命令必须为单行、不含控制字符且不超过 2000 字符。");
      }
      const nextLaunchArgs = override.launch_args === undefined
        ? plan.launch_args
        : (override.launch_args.length === 0 ? undefined : override.launch_args);
      if (nextLaunchArgs !== undefined && (nextLaunchArgs.length > 20 || nextLaunchArgs.some((a) => a.length > 256 || hasControlChars(a)))) {
        return fail(400, "invalid_launch_args", "启动参数最多 20 项，每项不含控制字符且不超过 256 字符。");
      }
      const effectivePolicy = override.session_policy ?? plan.session_policy ?? executor.session_policy;
      const effectiveCmdCheck = formatShellCommand(nextStartCommand ?? executor.start_command, nextLaunchArgs, process.platform);
      if (!effectiveCmdCheck.ok) {
        return fail(400, "invalid_launch_args", effectiveCmdCheck.error);
      }

      const machineChanged = targetMachine !== plan.machine || (nextMachineId !== undefined && plan.machine_id !== undefined && nextMachineId !== plan.machine_id);
      const executorChanged = override.executor_id !== undefined && override.executor_id !== plan.executor_id;
      const nextPaneId = override.pane_id !== undefined
        ? (override.pane_id.trim() === "" ? undefined : override.pane_id.trim())
        : (machineChanged || executorChanged ? executor.pane_id : plan.pane_id);

      const base: Record<string, unknown> = {
        ...plan,
        executor_id: executor.id,
        machine: targetMachine,
        workspace: targetWorkspace,
        agent_id: override.agent_id && override.agent_id !== "" ? override.agent_id : (executorChanged ? executor.agent_id : (plan.agent_id ?? executor.agent_id)),
        session_policy: effectivePolicy,
        prompt: override.prompt ?? plan.prompt,
        refined_requirement: override.refined_requirement ?? plan.refined_requirement,
        constraints: override.constraints ?? plan.constraints,
        acceptance: override.acceptance ?? plan.acceptance,
        source: "user",
        version: plan.version + 1,
      };
      const setOpt = (key: string, val: unknown): void => {
        if (val === undefined) delete base[key];
        else base[key] = val;
      };
      setOpt("machine_id", nextMachineId);
      setOpt("workspace_id", targetWorkspaceId);
      setOpt("pane_id", nextPaneId);
      setOpt("model", nextModel);
      setOpt("thinking_level", nextThinking);
      setOpt("start_command", nextStartCommand);
      setOpt("launch_args", nextLaunchArgs);
      setOpt("env_ref", nextEnvRef);
      plan = base as unknown as TeamTaskPlan;
    }
    if (!hasOverride) {
      const team = this.doc.teams.find((item) => item.id === task.team_id);
      const authorized = this.validateTargetAuthorization(team, plan);
      if (!authorized.ok) return authorized;
    }
    if (hasOverride && plan.targets !== undefined && plan.targets.length > 0) {
      // The editor edits the primary target; sync it (including cleared fields)
      // into targets[0] so dispatch, which reads targets, sees the user edit.
      const only = plan.targets[0]!;
      const synced = {
        ...(only.target_id === undefined ? {} : { target_id: only.target_id }),
        executor_id: plan.executor_id, machine: plan.machine, workspace: plan.workspace,
        ...(plan.machine_id === undefined ? {} : { machine_id: plan.machine_id }),
        ...(plan.workspace_id === undefined ? {} : { workspace_id: plan.workspace_id }),
        ...(plan.pane_id === undefined ? {} : { pane_id: plan.pane_id }),
        ...(plan.model === undefined ? {} : { model: plan.model }),
      };
      plan = { ...plan, targets: [synced, ...plan.targets.slice(1)] };
    }
    const diff = computePlanDiff(prevPlan, plan);
    const nextState = override.save_only === true ? task.state : "awaiting_dispatch";
    const next: TeamTask = {
      ...task,
      plan,
      recommended_plan: task.recommended_plan ?? prevPlan,
      plan_history: diff.length > 0 ? this.pushPlanHistory(task.plan_history, prevPlan) : (task.plan_history ?? []),
      state: nextState,
      // Saving edits on an already confirmed card keeps it dispatchable at the saved plan version;
      // a card still waiting for confirmation stays unconfirmed until the user confirms it.
      confirmed_version: override.save_only === true ? (task.confirmed_version === null ? null : plan.version) : plan.version,
      note: override.save_only === true ? task.note : null,
      ...(override.save_only === true ? {} : { dispatch_records: [] }),
      updated_at: new Date().toISOString(),
    };
    this.replace(next);
    if (diff.length > 0) {
      const summary = diff.map((d) => `${d.label}: ${d.before} -> ${d.after}`).join("；");
      this.logActivity(id, "config_updated", override.save_only ? "已保存修改后的派发配置" : "用户已修改派发配置并确认", {
        version: task.version ?? 1, detail: summary.slice(0, 600),
      });
    } else if (!override.save_only) {
      this.logActivity(id, "confirmed", `已确认方案 v${plan.version}，等待派发`, { version: task.version ?? 1 });
    }
    return { ok: true, value: next };
  }

  returnToCoordinator(id: string, input?: string | ReturnFeedbackInput): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatching") return fail(409, "dispatching", "Task is dispatching; wait for the result before returning it");
    const parsed: ReturnFeedbackInput = typeof input === "string" ? { note: input } : (input ?? {});
    const noteText = (parsed.note ?? "").trim().slice(0, 4000);
    const allowedTags = new Set<string>(REWORK_TAGS);
    const tags = (parsed.tags ?? []).map((t) => t.trim()).filter((t) => t !== "" && (allowedTags.has(t) || t.length <= 24)).slice(0, 8);
    const noNoteExplicit = parsed.no_note_explicit === true;
    if (noteText === "" && tags.length === 0 && !noNoteExplicit) {
      return fail(400, "feedback_required", "退回协调员必须填写修改意见、勾选问题类型，或明确选择「不附加意见，要求重新完善」。");
    }
    const combinedNote = noteText !== "" ? noteText : (tags.length > 0 ? `[${tags.join(" / ")}]` : "");
    const queue = this.doc.queue ?? [];
    const queued = queue.find((item) => item.task_id === id);
    const version = (task.version ?? 1) + 1;
    const now = new Date().toISOString();
    const feedbackId = `fb-${randomUUID().slice(0, 8)}`;
    const team = this.doc.teams.find((t) => t.id === task.team_id);
    const coord = team?.coordinator ?? null;
    const active = this.doc.active?.[task.team_id];
    const initialStatus: DeliveryStatus = (queued !== undefined || active !== undefined) ? "queued" : "submitted";
    const feedback: ReworkFeedback = {
      id: feedbackId, version, note: combinedNote,
      no_note_explicit: noteText === "" && tags.length === 0 && noNoteExplicit,
      tags, created_at: now, delivery_status: initialStatus, attempts: 0,
      ...(coord ? { target_mode: coord.mode ?? "session", target_ref: coord.name } : {}),
    };
    const next: TeamTask = {
      ...task, state: "refining", version, rework_note: combinedNote || null,
      dispatch_target: null, dispatch_records: [],
      feedback_history: [...(task.feedback_history ?? []), feedback].slice(-MAX_FEEDBACK_HISTORY),
      plan_history: this.pushPlanHistory(task.plan_history, task.plan),
      confirmed_version: null, dispatched_at: null, coordinator_delivery: initialStatus,
      coordinator_waiting_permission: null, pending_permission: null, note: null, updated_at: now,
    };
    this.replace(next);
    this.logActivity(
      id, "returned",
      feedback.no_note_explicit ? `退回协调员重新完善（需求第 ${version} 版，用户明确未附加意见）` : `退回协调员（需求第 ${version} 版）`,
      { version, delivery_id: feedbackId, ...(combinedNote ? { detail: combinedNote } : {}) },
    );
    if (queued !== undefined) {
      queued.rework_note = combinedNote || null; queued.version = version; queued.feedback_id = feedbackId; this.save();
      if (active === undefined) void this.pump(task.team_id).catch(() => {});
      return { ok: true, value: next };
    }
    if (active !== undefined && active.task_id === id) {
      queue.push({ task_id: id, team_id: task.team_id, version, rework_note: combinedNote || null, feedback_id: feedbackId, enqueued_at: now });
      this.doc.queue = queue; this.save();
      if (active.mode === "acp") {
        // Cancel superseded ACP turn so the new rework round can start promptly.
        this.acp.cancelTeam?.(task.team_id, task.acp_session_id ?? undefined);
      }
      return { ok: true, value: next };
    }
    void this.prepare(id, feedbackId).catch(() => { /* recorded */ });
    return { ok: true, value: next };
  }

  resolvePermission(
    id: string,
    input: { permission_id: string; option_id?: string | undefined; action?: "allow" | "deny" | "cancel" | undefined },
  ): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state !== "refining") return fail(409, "invalid_state", "Only a refining task can answer a coordinator permission request.");
    const pending = task.pending_permission;
    if (pending === undefined || pending === null || pending.id !== input.permission_id) {
      return fail(409, "permission_stale", `Permission request ${input.permission_id} is not active on task ${id}.`);
    }
    if (!this.acp.resolvePermission) {
      return fail(501, "permission_unsupported", "Active ACP runner does not support interactive permission responses.");
    }
    const decision: AcpPermissionDecision = {
      ...(input.option_id !== undefined ? { option_id: input.option_id } : {}),
      ...(input.action !== undefined ? { action: input.action } : {}),
    };
    const res = this.acp.resolvePermission(task.team_id, input.permission_id, decision);
    if (!res.ok) {
      const status = res.code === "invalid_permission_option" ? 400 : 409;
      return fail(status, res.code, res.message);
    }
    return { ok: true, value: this.task(id) ?? task };
  }

  ackTask(
    id: string,
    input: { delivery_id?: string | undefined; version?: number | undefined; message?: string | undefined },
  ): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.archived_at !== null || task.state !== "refining") {
      return fail(409, "invalid_state", `Cannot acknowledge task ${id} while state is ${task.state}.`);
    }
    const expectedVersion = task.version ?? 1;
    if (input.version !== undefined && (!Number.isInteger(input.version) || input.version !== expectedVersion)) {
      return fail(409, "version_mismatch", `Ack is for ${id} v${String(input.version)} but card is at v${expectedVersion}.`);
    }
    const list = task.feedback_history ?? [];
    let target: ReworkFeedback | undefined;
    if (input.delivery_id !== undefined) {
      target = list.find((f) => f.id === input.delivery_id);
      if (target === undefined) {
        return fail(404, "feedback_unknown", `Unknown feedback delivery_id ${input.delivery_id} on task ${id}.`);
      }
      if (target.version !== expectedVersion) {
        return fail(409, "version_mismatch", `Feedback ${target.id} belongs to v${target.version}, but card is at v${expectedVersion}.`);
      }
      if (!ACKABLE_STATUSES.has(target.delivery_status)) {
        return fail(409, "invalid_delivery_state", `Cannot acknowledge feedback ${target.id} in state "${target.delivery_status}"; it must be delivered first.`);
      }
    } else {
      const currentVersionFeedbacks = list.filter((f) => f.version === expectedVersion);
      if (currentVersionFeedbacks.length > 0) {
        target = currentVersionFeedbacks[currentVersionFeedbacks.length - 1]!;
        if (!ACKABLE_STATUSES.has(target.delivery_status)) {
          return fail(409, "invalid_delivery_state", `Cannot acknowledge feedback ${target.id} in state "${target.delivery_status}"; it must be delivered first.`);
        }
      } else {
        const curDelivery = task.coordinator_delivery;
        if (curDelivery === undefined || curDelivery === null || !ACKABLE_STATUSES.has(curDelivery)) {
          return fail(409, "invalid_delivery_state", `Cannot acknowledge task ${id} while delivery state is "${String(curDelivery ?? "none")}".`);
        }
      }
    }
    const now = new Date().toISOString();
    const safeMessage = input.message ? redactSensitiveText(input.message).slice(0, 4000) : undefined;
    if (target !== undefined) {
      this.updateFeedback(id, target.id, {
        delivery_status: "acknowledged",
        acknowledged_at: target.acknowledged_at ?? now,
        ...(safeMessage ? { coordinator_response: safeMessage } : {}),
      });
    } else {
      this.replace({ ...task, coordinator_delivery: "acknowledged", updated_at: now });
    }
    this.logActivity(id, "acknowledged", safeMessage ? `协调员已确认收到：${safeMessage}` : "协调员已确认收到反馈", {
      version: expectedVersion, ...(target ? { delivery_id: target.id } : {}),
    });
    return { ok: true, value: this.task(id)! };
  }

  async retryFeedback(id: string, input: { delivery_id?: string | undefined } = {}): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.archived_at !== null || task.state !== "refining") {
      return fail(409, "invalid_state", `Cannot retry feedback while task ${id} is in state ${task.state}.`);
    }
    const active = this.doc.active?.[task.team_id];
    if (active !== undefined && active.task_id === id) {
      return fail(409, "already_active", `Task ${id} is already actively refining with the coordinator.`);
    }
    const expectedVersion = task.version ?? 1;
    const list = task.feedback_history ?? [];
    let target: ReworkFeedback | undefined;
    if (input.delivery_id !== undefined) {
      target = list.find((f) => f.id === input.delivery_id);
      if (target === undefined) return fail(404, "feedback_unknown", `Unknown feedback delivery_id ${input.delivery_id} on task ${id}.`);
      if (target.version !== expectedVersion) {
        return fail(409, "version_mismatch", `Feedback ${target.id} belongs to v${target.version}, but card is at v${expectedVersion}.`);
      }
      if (!RETRYABLE_STATUSES.has(target.delivery_status)) {
        return fail(409, "retry_not_allowed", `Feedback ${target.id} is in state "${target.delivery_status}" and cannot be retried.`);
      }
    } else {
      target = list[list.length - 1];
      if (target !== undefined) {
        if (target.version !== expectedVersion) {
          return fail(409, "version_mismatch", `Latest feedback ${target.id} belongs to v${target.version}, but card is at v${expectedVersion}.`);
        }
        if (!RETRYABLE_STATUSES.has(target.delivery_status)) {
          return fail(409, "retry_not_allowed", `Feedback ${target.id} is in state "${target.delivery_status}" and cannot be retried.`);
        }
      } else if (task.coordinator_delivery === undefined || task.coordinator_delivery === null || !RETRYABLE_STATUSES.has(task.coordinator_delivery)) {
        return fail(409, "retry_not_allowed", `Task ${id} delivery state "${String(task.coordinator_delivery ?? "none")}" is not retryable.`);
      }
    }
    if (target !== undefined) {
      this.updateFeedback(id, target.id, { delivery_status: "queued", failure_reason: undefined });
      this.logActivity(id, "retry_feedback", "正在重发退回意见给协调员", { version: expectedVersion, delivery_id: target.id });
    }
    const queue = this.doc.queue ?? [];
    if (!queue.some((q) => q.task_id === id)) {
      queue.push({
        task_id: id, team_id: task.team_id, version: expectedVersion,
        rework_note: target?.note || task.rework_note || null,
        ...(target ? { feedback_id: target.id } : {}),
        enqueued_at: new Date().toISOString(),
      });
      this.doc.queue = queue; this.save();
    }
    await this.pump(task.team_id);
    return { ok: true, value: this.task(id) ?? task };
  }

  archive(id: string): TeamOutcome<TeamTask> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    const next: TeamTask = { ...task, archived_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    this.replace(next);
    return { ok: true, value: next };
  }

  async prepare(id: string, feedbackId?: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched" && task.confirmed_version !== null) return fail(409, "already_dispatched", "A dispatched card needs no coordinator; return it for rework first");
    const queue = this.doc.queue ?? [];
    const existing = queue.find((item) => item.task_id === id);
    if (existing === undefined) {
      queue.push({
        task_id: id, team_id: task.team_id, version: task.version ?? 1, rework_note: task.rework_note ?? null,
        ...(feedbackId === undefined ? {} : { feedback_id: feedbackId }),
        enqueued_at: new Date().toISOString(),
      });
      this.doc.queue = queue; this.save();
    } else if (feedbackId !== undefined && existing.feedback_id === undefined) {
      existing.feedback_id = feedbackId; this.save();
    }
    void this.pump(task.team_id).catch(() => {});
    const current = this.task(id) ?? task;
    const position = (this.doc.queue ?? []).findIndex((item) => item.task_id === id);
    return { ok: true, value: { ...current, queue_position: position >= 0 ? position + 1 : null } };
  }

  async pump(teamId: string): Promise<void> {
    if (this.closed || this.pumping.has(teamId)) return;
    this.pumping.add(teamId);
    try { await this.pumpInner(teamId); } finally { this.pumping.delete(teamId); }
  }

  private buildCoordinatorPrompt(team: TeamConfig, task: TeamTask, head: QueueItem): string {
    const version = head.version;
    const feedback = head.feedback_id ? task.feedback_history?.find((f) => f.id === head.feedback_id) : undefined;
    const reworkLine = head.rework_note
      ? `返工意见（本轮必须解决）：${head.rework_note}`
      : (feedback?.no_note_explicit ? "返工说明：用户明确未附加具体意见，请重新审视并完善方案。" : null);
    return [
      `[Ovis 协调员注入包] 你是团队「${team.name}」的协调员。职责：完善需求、推荐舰队与工作区；边界：只完善不派发、确认前不改目标项目、不用聊天文本交方案。`,
      `这是独立需求 ${task.id}（第 ${version} 版），与你之前处理过的任何需求无关，不要引用、合并或串用其他需求的内容。`,
      `原始需求：${task.requirement}`,
      ...(task.references.length > 0 ? [`参考资料：${task.references.join(" | ")}`] : []),
      ...(reworkLine ? [reworkLine] : []),
      ...(task.plan !== null ? [`上一版方案（供返工对照，不要照抄）：${JSON.stringify({ title: task.plan.title, summary: task.plan.summary, executor_id: task.plan.executor_id, machine: task.plan.machine, workspace: task.plan.workspace })}`] : []),
      `团队可用舰队（只能推荐启用的，工作区须在其允许范围）：${JSON.stringify(team.executors.filter((m) => m.enabled).map((m) => ({ id: m.id, name: m.name, agent_id: m.agent_id, machine: m.machine, model: m.model ?? "", thinking_level: m.thinking_level ?? "", purpose: m.purpose ?? "", capabilities: m.capabilities, workspaces: m.workspaces })))}`,
      ...((team.fleet_templates ?? []).length > 0 ? [`舰队模板清单（协调员必须从清单中选择舰队配置，不要凭空发明机器/模型/Agent/思考等级/用途；executor_id 可填清单条目的 id 或 fleet-<id>，系统会按清单生成舰队配置，仍需用户确认后派发）：${JSON.stringify(team.fleet_templates!.filter((entry) => entry.enabled).map((entry) => ({ id: entry.id, executor_id: entry.id.startsWith("fleet-") ? entry.id : `fleet-${entry.id}`, machine: entry.machine, workspace: entry.workspace, agent_id: entry.agent_id, model: entry.model ?? "", thinking_level: entry.thinking_level, purpose: entry.purpose })))}`] : []),
      ...(team.coordinator?.mode === "acp"
        ? [`请直接回复一个结构化 JSON 方案（可用 \`\`\`json 代码块），不要调用任何工具、不要运行命令、不要写文件、也不要调用 ovis task submit-plan；本注入包已包含完善所需的全部信息，无法确定的事项写进 summary。`]
        : [`收到后可先回执：ovis task ack ${task.id}${head.feedback_id ? ` --delivery ${head.feedback_id}` : ""} --version ${version}；只读调查后回交：ovis task submit-plan ${task.id} --file <plan.json>`]),
      `plan.json 字段：title, summary, refined_requirement, prompt（完整执行提示词）, constraints[], acceptance[], executor_id, machine, workspace, coordinator_response（可选，说明如何回应返工意见）, 以及必须原样回显的 requirement_id: "${task.id}", requirement_version: ${version}（版本对不上会被拒绝，防串需求）。`,
      `无法确定的关键事项写进 summary 说明，不要猜。回交后停下等用户确认。`,
    ].join("\n");
  }

  private async pumpInner(teamId: string): Promise<void> {
    if (this.closed) return;
    this.doc.queue ??= [];
    this.doc.active ??= {};
    if (this.doc.active[teamId] !== undefined) return;
    const head = this.doc.queue.find((item) => item.team_id === teamId);
    if (head === undefined) return;
    const task = this.task(head.task_id);
    if (task === undefined || task.archived_at !== null || task.state !== "refining") {
      this.doc.queue = this.doc.queue.filter((item) => item !== head);
      this.save();
      return this.pumpInner(teamId);
    }
    const team = this.doc.teams.find((item) => item.id === teamId);
    const coordinator = team?.coordinator ?? null;
    const setNote = (text: string): void => {
      const current = this.task(head.task_id);
      if (current !== undefined && current.state === "refining") {
        this.replace({ ...current, note: redactSensitiveText(text), updated_at: new Date().toISOString() });
      }
    };
    if (team === undefined || coordinator === null || !coordinator.enabled) {
      setNote("团队还没有启用的协调员——在团队配置里选一个，需求会排队等待。");
      this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: "团队还没有启用的协调员" });
      return;
    }
    const version = head.version;
    const prompt = this.buildCoordinatorPrompt(team, task, head);
    const now = new Date().toISOString();
    const curFb = head.feedback_id ? task.feedback_history?.find((f) => f.id === head.feedback_id) : undefined;
    this.updateFeedback(task.id, head.feedback_id, { delivery_status: "sending", attempts: (curFb?.attempts ?? 0) + 1, failure_reason: undefined });

    if (coordinator.mode === "acp" && coordinator.acp !== undefined) {
      if (this.sender !== null) {
        const route = resolveTeamMachineRoute(coordinator, this.sender.localMachineNames(), this.sender.peers?.() ?? []);
        if (!route.ok || route.kind !== "local") {
          const reason = !route.ok ? route.message : `ACP 协调员目前仅支持在本机运行，不能定位到远端机器 ${route.peer.name}`;
          this.doc.queue = this.doc.queue.filter((item) => item !== head);
          this.save();
          this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: reason });
          const cur = this.task(task.id);
          if (cur !== undefined && cur.state === "refining") {
            this.replace({ ...cur, coordinator_delivery: "failed", coordinator_status: "error", note: redactSensitiveText(reason), updated_at: new Date().toISOString() });
          }
          this.logActivity(task.id, "delivery_failed", reason, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
          return;
        }
      }
      this.doc.queue = this.doc.queue.filter((item) => item !== head);
      this.doc.active[teamId] = { task_id: task.id, version, started_at: now, mode: "acp", ...(head.feedback_id ? { feedback_id: head.feedback_id } : {}) };
      const curStart = this.task(task.id);
      if (curStart !== undefined && curStart.state === "refining") {
        this.replace({ ...curStart, coordinator_delivery: "sending", coordinator_status: "starting", coordinator_waiting_permission: null, pending_permission: null, updated_at: now });
      }
      this.save();
      this.logActivity(task.id, "sending", `正在通过 ACP 协调员 ${coordinator.name} 发送完善请求`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
      let sawReceipt = false;
      const outcome = await this.acp.runPrompt({
        teamId, config: coordinator.acp, prompt, existingSessionId: task.acp_session_id ?? null,
        callbacks: {
          onSessionReady: ({ sessionId, reused, warnings }) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            const cur = this.task(task.id); if (cur === undefined) return;
            // Session ready does NOT mean the prompt was delivered; keep delivery status at "sending".
            this.replace({ ...cur, acp_session_id: sessionId, coordinator_status: "starting", updated_at: new Date().toISOString() });
            this.logActivity(task.id, "session_ready", `ACP 会话已就绪：${sessionId}${reused ? "（复用）" : "（新建）"}，等待投递回执`, {
              version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}), ...(warnings.length > 0 ? { detail: warnings.join(" | ") } : {}),
            });
          },
          onPromptSent: ({ sessionId, requestId }) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            this.logActivity(task.id, "prompt_sent", `已向 ACP 会话 ${sessionId} 发送请求 #${requestId}，等待响应回执`, {
              version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}),
            });
          },
          onUpdate: ({ phase, sessionId, requestId }) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            const at = new Date().toISOString();
            const receipt = `acp:${sessionId}:req:${requestId}`;
            if (!sawReceipt) {
              sawReceipt = true;
              this.updateFeedback(task.id, head.feedback_id, {
                delivery_status: phase,
                delivered_at: at,
                delivery_receipt: receipt,
                target_mode: "acp",
                target_ref: coordinator.name,
                ...(phase === "acknowledged" ? { acknowledged_at: at } : { processing_at: at }),
              });
              const cur = this.task(task.id);
              if (cur !== undefined) this.replace({ ...cur, coordinator_delivery: phase, coordinator_status: "working", updated_at: at });
              this.logActivity(task.id, "delivered", `已收到 ACP 响应回执（${receipt}）`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
            } else {
              this.updateFeedback(task.id, head.feedback_id, {
                delivery_status: phase,
                ...(phase === "acknowledged" ? { acknowledged_at: at } : { processing_at: at }),
              });
            }
          },
          onPermissionRequest: (req: TeamAcpPendingPermission) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            const cur = this.task(task.id); if (cur === undefined) return;
            this.replace({ ...cur, pending_permission: req, coordinator_waiting_permission: req.description, coordinator_status: "blocked", updated_at: new Date().toISOString() });
            this.logActivity(task.id, "permission_wait", `ACP 协调员请求人工批准：${req.description}`, { version });
          },
          onPermissionResolved: ({ outcome: permOutcome, description }) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            const cur = this.task(task.id); if (cur === undefined) return;
            this.replace({ ...cur, pending_permission: null, coordinator_waiting_permission: null, coordinator_status: "working", updated_at: new Date().toISOString() });
            this.logActivity(task.id, "permission_resolved", `ACP 权限请求已${permOutcome === "allowed" ? "批准" : permOutcome === "denied" ? "拒绝" : "取消"}：${description}`, { version });
          },
          onPermissionDenied: (desc) => {
            if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) return;
            this.logActivity(task.id, "permission_denied", `最小权限策略已自动拒绝：${desc}`, { version });
          },
        },
      });
      if (!this.isActiveTurn(teamId, task.id, version, head.feedback_id)) {
        this.finishActive(teamId, task.id, version);
        return;
      }
      if (!outcome.ok) {
        const status: DeliveryStatus = outcome.timed_out ? "timeout" : "failed";
        const reason = outcome.reason ?? "ACP coordinator unavailable";
        this.updateFeedback(task.id, head.feedback_id, { delivery_status: status, failure_reason: reason });
        const cur = this.task(task.id);
        if (cur !== undefined && cur.state === "refining") {
          this.replace({
            ...cur, coordinator_delivery: status, coordinator_status: "error",
            coordinator_waiting_permission: null, pending_permission: null,
            note: `ACP 协调员${outcome.timed_out ? "超时" : "调用失败"}：${redactSensitiveText(reason)}。反馈已保留，可重试或恢复协调员。`,
            updated_at: new Date().toISOString(),
          });
        }
        this.logActivity(task.id, status === "timeout" ? "timeout" : "delivery_failed", `ACP 协调员${outcome.timed_out ? "超时" : "失败"}：${reason}`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
        this.finishActive(teamId, task.id, version);
        return;
      }
      if (!sawReceipt && outcome.session_id) {
        const at = new Date().toISOString();
        const receipt = `acp:${outcome.session_id}:req:${outcome.request_id ?? 0}`;
        this.updateFeedback(task.id, head.feedback_id, {
          delivery_status: "delivered", delivered_at: at, delivery_receipt: receipt,
          target_mode: "acp", target_ref: coordinator.name,
        });
      }
      const after = this.task(task.id);
      if (after !== undefined && after.state === "refining") {
        if (outcome.plan !== undefined) {
          // Preserve agent-echoed requirement_id / requirement_version so mismatched echoes are refused by submitPlan.
          const planPayload = {
            ...outcome.plan,
            requirement_id: outcome.plan["requirement_id"] !== undefined ? outcome.plan["requirement_id"] : task.id,
            requirement_version: outcome.plan["requirement_version"] !== undefined ? outcome.plan["requirement_version"] : version,
          };
          const submitted = this.submitPlan(task.id, planPayload);
          if (!submitted.ok) {
            this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: submitted.error.message });
            const cur = this.task(task.id);
            if (cur !== undefined && cur.state === "refining") {
              this.replace({ ...cur, pending_permission: null, coordinator_waiting_permission: null, coordinator_delivery: "failed", note: `ACP 协调员返回的方案未通过校验：${submitted.error.message}。请重试或退回修改。`, updated_at: new Date().toISOString() });
            }
            this.logActivity(task.id, "delivery_failed", `ACP 方案校验失败：${submitted.error.message}`, { version });
            this.finishActive(teamId, task.id, version);
          }
        } else {
          this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: "ACP coordinator did not return a structured JSON plan" });
          const cur = this.task(task.id);
          if (cur !== undefined && cur.state === "refining") {
            this.replace({ ...cur, pending_permission: null, coordinator_waiting_permission: null, coordinator_delivery: "failed", note: "ACP 协调员已回应但未返回结构化 JSON 方案，可重试或切换回会话模式。", updated_at: new Date().toISOString() });
          }
          this.logActivity(task.id, "delivery_failed", "ACP 协调员未返回结构化 JSON 方案", { version });
          this.finishActive(teamId, task.id, version);
        }
      }
      return;
    }

    const sent = await this.sendToMember(coordinator, prompt, `prepare:${task.id}:v${version}${head.feedback_id ? `:${head.feedback_id}` : ""}`);
    if (this.closed) return;
    if (!sent.ok || sent.receipt === undefined) {
      const attempts = (this.prepareRetries.get(task.id) ?? 0) + 1;
      this.prepareRetries.set(task.id, attempts);
      const reason = sent.reason ?? (sent.ok ? "coordinator send returned no verifiable receipt" : "unavailable");
      this.updateFeedback(task.id, head.feedback_id, { delivery_status: "failed", failure_reason: reason });
      const cur = this.task(task.id);
      if (cur !== undefined && cur.state === "refining") {
        this.replace({ ...cur, coordinator_delivery: "failed", note: `协调员 ${coordinator.name} 暂时联系不上（${redactSensitiveText(reason)}），反馈与需求已保留，恢复后自动继续或点击重发。`, updated_at: new Date().toISOString() });
      }
      this.logActivity(task.id, "delivery_failed", `投递失败（将自动重试）：${reason}`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
      if (attempts <= 120 && !this.closed) {
        const prevTimer = this.retryTimers.get(task.id);
        if (prevTimer !== undefined) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          this.retryTimers.delete(task.id);
          if (!this.closed) void this.pump(teamId).catch(() => {});
        }, 30_000);
        (timer as { unref?: () => void }).unref?.();
        this.retryTimers.set(task.id, timer);
      }
      return;
    }
    this.prepareRetries.delete(task.id);
    const prevTimer = this.retryTimers.get(task.id);
    if (prevTimer !== undefined) { clearTimeout(prevTimer); this.retryTimers.delete(task.id); }
    this.doc.queue = this.doc.queue.filter((item) => item !== head);
    const chosenPane = sent.pane_id ?? coordinator.pane_id;
    const receipt = sent.receipt;
    this.doc.active[teamId] = { task_id: task.id, version, started_at: new Date().toISOString(), mode: "session", ...(chosenPane ? { pane_id: chosenPane } : {}), ...(head.feedback_id ? { feedback_id: head.feedback_id } : {}) };
    this.updateFeedback(task.id, head.feedback_id, { delivery_status: "delivered", delivered_at: new Date().toISOString(), delivery_receipt: receipt, target_mode: "session", target_ref: chosenPane ?? coordinator.name });
    this.logActivity(task.id, "delivered", `已送达协调员 ${coordinator.name}（回执：${receipt}）`, { version, ...(head.feedback_id ? { delivery_id: head.feedback_id } : {}) });
    this.save();
    const current = this.task(task.id);
    if (current !== undefined) this.replace({ ...current, note: null, coordinator_delivery: "delivered", updated_at: new Date().toISOString() });
    this.clearWatchdog(teamId);
    const watchdog = setInterval(() => {
      if (this.closed) { this.clearWatchdog(teamId); return; }
      const active = this.doc.active?.[teamId];
      if (active === undefined || active.task_id !== task.id || active.version !== version || active.feedback_id !== head.feedback_id) {
        this.clearWatchdog(teamId);
        return;
      }
      const started = Date.parse(active.started_at);
      const paneId = active.pane_id ?? coordinator.pane_id;
      const status = paneId !== undefined && this.sender !== null ? this.sender.paneStatus(paneId) : null;
      const idleMs = Date.now() - started;
      if (status !== null && status !== "working" && status !== "blocked" && idleMs > 2 * 60_000 && !active.resent) {
        active.resent = true; this.save();
        const stuck = this.task(task.id);
        if (stuck !== undefined && stuck.state === "refining") {
          this.replace({ ...stuck, note: "协调员会话空闲超过 2 分钟未处理，已自动重发完善请求；仍无响应可点「再次请协调员完善」或重发反馈。", updated_at: new Date().toISOString() });
          this.logActivity(task.id, "resent", "协调员空闲未响应，自动重发完善请求", { version, ...(active.feedback_id ? { delivery_id: active.feedback_id } : {}) });
        }
        void this.sendToMember(coordinator, prompt, `prepare:${task.id}:v${version}:resend`).catch(() => {});
      }
      if (status === "working" && idleMs > 15 * 60_000) {
        const cur = this.task(task.id);
        if (cur !== undefined && cur.state === "refining" && !(cur.note ?? "").includes("处理较久")) {
          this.replace({ ...cur, note: "协调员工作中，处理较久（超过 15 分钟），可继续等待或退回重排。", updated_at: new Date().toISOString() });
        }
      }
      const idleLong = status !== null && status !== "working" && status !== "blocked" && Date.now() - started > 10 * 60_000;
      if (idleLong || Date.now() - started > 60 * 60_000) {
        this.clearWatchdog(teamId);
        const stuck = this.task(task.id);
        if (stuck !== undefined && stuck.state === "refining") {
          this.updateFeedback(task.id, active.feedback_id, { delivery_status: "timeout", failure_reason: "等待协调员回交超时" });
          this.replace({ ...stuck, coordinator_delivery: "timeout", note: "协调员这一轮超时未回交方案，已释放队列；反馈已保留，可点击重发。", updated_at: new Date().toISOString() });
          this.logActivity(task.id, "timeout", "等待协调员回交超时，已释放队列", { version, ...(active.feedback_id ? { delivery_id: active.feedback_id } : {}) });
        }
        this.finishActive(teamId, task.id, version);
      }
    }, 30_000);
    (watchdog as { unref?: () => void }).unref?.();
    this.watchdogs.set(teamId, watchdog);
  }

  private senderPeers(): readonly { readonly id: string; readonly name: string; readonly url: string; readonly token: string }[] {
    return this.sender?.peers?.() ?? [];
  }

  private routeFor(target: { readonly machine: string; readonly machine_id?: string | undefined }) {
    return resolveMachineRoute(target, this.sender?.localMachineNames() ?? [], this.senderPeers());
  }

  private peerOf(route: { readonly ok: true; readonly kind: "peer"; readonly peer: MachinePeerLike }) {
    return this.senderPeers().find((peer) => peer.id === route.peer.id);
  }

  private reservationKey(target: { readonly machine: string; readonly machine_id?: string | undefined }, paneId: string): string {
    const route = this.sender === null ? null : this.routeFor(target);
    const machine = route?.ok ? (route.kind === "local" ? "local" : `peer:${route.peer.id}`) : (target.machine_id ?? target.machine);
    return `${machine}\0${paneId}`;
  }

  private reservePane(key: string, owner: string): boolean {
    const existing = this.reservedPanes.get(key);
    if (existing !== undefined && existing !== owner) return false;
    this.reservedPanes.set(key, owner);
    return true;
  }

  private releasePane(key: string, owner: string): void {
    if (this.reservedPanes.get(key) === owner) this.reservedPanes.delete(key);
  }

  /** Validate a pane on this PC against the expected workspace/agent and strict idle/done readiness. */
  private validatePaneLocal(
    paneId: string,
    target: { machine?: string; machine_id?: string; workspace?: string; workspace_id?: string; agent_id?: string },
    action: "reused" | "created" = "reused",
  ): { ok: true } | { ok: false; code: string; message: string } {
    if (this.sender === null) return { ok: false, code: "no_dispatch_channel", message: "no dispatch channel on this PC" };
    if (this.sender.validatePane !== undefined) {
      const result = this.sender.validatePane(paneId, target);
      if (!result.ok) return { ok: false, code: result.code ?? "preflight_failed", message: result.reason ?? "目标会话校验失败" };
      if (this.sender.paneMatches !== undefined) {
        const fullTarget: TeamDispatchTarget = {
          target_id: "validation",
          executor_id: "",
          agent_id: target.agent_id ?? "",
          machine: target.machine ?? "",
          ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
          workspace: target.workspace ?? "",
          ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
          pane_id: paneId,
        };
        if (!this.sender.paneMatches(paneId, fullTarget, action)) {
          return { ok: false, code: "session_mismatch", message: `会话 ${paneId} 的身份或工作区与目标不一致` };
        }
      }
      const readiness = paneReadiness(result.status ?? this.sender.paneStatus(paneId), paneId);
      if (!readiness.ok) return { ok: false, code: readiness.code, message: readiness.message };
      return { ok: true };
    }
    if (this.sender.paneMatches !== undefined) {
      const fullTarget: TeamDispatchTarget = {
        target_id: "validation",
        executor_id: "",
        agent_id: target.agent_id ?? "",
        machine: target.machine ?? "",
        ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
        workspace: target.workspace ?? "",
        ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
        pane_id: paneId,
      };
      if (!this.sender.paneMatches(paneId, fullTarget, action)) {
        return { ok: false, code: "session_mismatch", message: `会话 ${paneId} 的身份或工作区与目标不一致` };
      }
    }
    const readiness = paneReadiness(this.sender.paneStatus(paneId), paneId);
    if (!readiness.ok) return { ok: false, code: readiness.code, message: readiness.message };
    return { ok: true };
  }

  /** Strictly wait for a pane to become idle/done with matching workspace and agent identity. */
  private async waitForPaneReady(
    paneId: string,
    target: { machine?: string; machine_id?: string; workspace?: string; workspace_id?: string; agent_id?: string },
    action: "reused" | "created" = "created",
    timeoutMs = this.readyTimeoutMs,
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let delay = 10;
    do {
      if (this.validatePaneLocal(paneId, target, action).ok) return true;
      if (Date.now() >= deadline) return false;
      if (this.sender?.readyWait !== undefined) {
        try {
          const waited = await this.sender.readyWait(paneId, Math.max(1, deadline - Date.now()));
          if (waited) {
            if (this.validatePaneLocal(paneId, target, action).ok) return true;
            await new Promise((resolve) => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
            delay = Math.min(50, delay * 2);
            continue;
          }
        } catch { /* fall through to bounded poll */ }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
      delay = Math.min(50, delay * 2);
    } while (Date.now() < deadline);
    return this.validatePaneLocal(paneId, target, action).ok;
  }

  private sessionFromProvisioned(
    raw: TeamSessionProvisioned | string | null,
    target: TeamDispatchTarget,
    executor: TeamMember | undefined,
    action: "reused" | "created",
  ): { session: TeamDispatchSession; created?: TeamSessionProvisioned } | null {
    const created = typeof raw === "string" ? { pane_id: raw } : raw;
    if (created === null || created.pane_id === undefined || created.pane_id.trim() === "") return null;
    return {
      created: created ?? undefined,
      session: {
        pane_id: created.pane_id,
        session_id: created.session_id ?? created.pane_id,
        machine: created.machine ?? target.machine,
        workspace: created.workspace ?? target.workspace,
        ...(created.workspace_id ?? target.workspace_id ?? executor?.workspace_id ? { workspace_id: created.workspace_id ?? target.workspace_id ?? executor!.workspace_id! } : {}),
        agent_id: created.agent_id ?? target.agent_id ?? executor?.agent_id ?? "",
        action,
      },
    };
  }

  /** Keep the latest state per stage so the card shows one concise preparation timeline. */
  private addProgress(taskId: string, dispatchId: string, step: Omit<TeamProvisionStep, "at"> & { readonly at?: string }): TeamDispatchRecord | undefined {
    let result: TeamDispatchRecord | undefined;
    const now = step.at ?? iso();
    this.updateRecord(taskId, dispatchId, (record) => {
      const existing = [...(record.progress ?? [])];
      const nextStep: TeamProvisionStep = { at: now, stage: step.stage, state: step.state, message: step.message, ...(step.code === undefined ? {} : { code: step.code }) };
      if (step.stage === "failed") {
        let lastIndex = -1;
        for (let i = existing.length - 1; i >= 0; i -= 1) {
          const item = existing[i];
          if (item !== undefined && item.state !== "done" && item.state !== "failed") { lastIndex = i; break; }
        }
        if (lastIndex >= 0) existing.splice(lastIndex, 1);
        existing.push(nextStep);
      } else {
        const existingIndex = existing.findIndex((item) => item.stage === step.stage);
        if (existingIndex >= 0) existing[existingIndex] = nextStep;
        else existing.push(nextStep);
      }
      const ordered = ["prepare", "create", "ready", "deliver", "started"].flatMap((stage) => existing.filter((item) => item.stage === stage)).concat(existing.filter((item) => item.stage === "failed"));
      result = this.applyRecordPatch(record, { progress: ordered.slice(-30), updated_at: now });
      return result;
    });
    return result;
  }

  private setRecordSession(taskId: string, dispatchId: string, session: TeamDispatchSession): void {
    this.updateRecord(taskId, dispatchId, (record) => this.applyRecordPatch(record, {
      pane_id: session.pane_id,
      session: { ...session, ...(session.ready_at === undefined ? { ready_at: iso() } : {}) },
    }));
  }

  private async readModelForTarget(target: TeamDispatchTarget, paneId: string): Promise<TeamModelStateResult> {
    const route = this.routeFor(target);
    if (!route.ok) return { ok: false, code: route.code, message: route.message };
    if (route.kind === "local") {
      if (this.sender?.readModel === undefined) {
        return { ok: false, code: "model_unavailable", message: "当前派发通道不支持模型预检，无法确认模型可用性" };
      }
      try {
        return await this.sender.readModel(paneId);
      } catch (error) {
        return { ok: false, code: "model_unavailable", message: `模型预检失败：${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const peer = this.peerOf(route);
    if (peer === undefined) return { ok: false, code: "machine_offline", message: "目标机器未连接，无法校验模型" };
    try {
      const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/pane/model?pane_id=${encodeURIComponent(paneId)}`, {
        headers: { authorization: `Bearer ${peer.token}` },
        signal: AbortSignal.timeout(this.dispatchTimeoutMs),
      });
      const body = await response.json().catch(() => null) as {
        models?: { id?: unknown }[]; current?: { model?: unknown }; error?: { code?: unknown; message?: unknown };
      } | null;
      if (!response.ok) {
        const message = typeof body?.error?.message === "string" && body.error.message !== "" ? body.error.message : `peer model probe answered ${response.status}`;
        return { ok: false, code: "model_unavailable", message };
      }
      const models = Array.isArray(body?.models)
        ? body.models.filter((item): item is { id: string } => item !== null && typeof item === "object" && typeof item.id === "string").map((item) => ({ id: item.id }))
        : [];
      const currentModel = typeof body?.current?.model === "string" ? body.current.model : null;
      return { ok: true, models, currentModel };
    } catch (error) {
      return { ok: false, code: "model_unavailable", message: `远端模型预检失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async checkModelForTarget(target: TeamDispatchTarget, paneId: string | undefined): Promise<{ ok: boolean; code?: string; message?: string; check: TeamPreflightCheck; state?: TeamModelStateResult }> {
    const model = target.model?.trim() ?? "";
    if (model === "") return { ok: true, check: { name: "model", ok: true, message: "未指定模型" } };
    if (paneId === undefined) {
      const message = `未选定会话，无法校验目标模型 ${model}`;
      return { ok: false, code: "model_unavailable", message, check: { name: "model", ok: false, code: "model_unavailable", message } };
    }
    const state = await this.readModelForTarget(target, paneId);
    if (!state.ok) {
      const code = state.code ?? "model_unavailable";
      const message = state.message ?? `无法校验目标模型 ${model}`;
      return { ok: false, code, message, check: { name: "model", ok: false, code, message } };
    }
    const offered = state.currentModel?.trim() === model || (state.models ?? []).some((item) => item.id === model);
    if (!offered) {
      const list = (state.models ?? []).map((item) => item.id).join(", ");
      const message = `会话不提供模型 ${model}${list === "" ? "" : `（可选：${list}）`}`;
      return { ok: false, code: "model_unavailable", message, check: { name: "model", ok: false, code: "model_unavailable", message } };
    }
    return { ok: true, state, check: { name: "model", ok: true, message: `模型 ${model} 已由会话确认` } };
  }

  /** Apply the model through the existing /api/pane/model path before sending any prompt. */
  private async ensureModelForTarget(target: TeamDispatchTarget, paneId: string): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    const model = target.model?.trim() ?? "";
    if (model === "") return { ok: true };
    const checked = await this.checkModelForTarget(target, paneId);
    if (!checked.ok) return { ok: false, code: checked.code ?? "model_unavailable", message: checked.message ?? "模型校验失败" };
    if (checked.state?.currentModel?.trim() === model) return { ok: true };
    const route = this.routeFor(target);
    if (!route.ok) return { ok: false, code: route.code, message: route.message };
    if (route.kind === "local") {
      if (this.sender?.changeModel === undefined) return { ok: false, code: "model_unavailable", message: "当前派发通道不支持模型切换" };
      try {
        const changed = await this.sender.changeModel(paneId, model);
        if (changed.ok && changed.applied !== false && (changed.currentModel === undefined || changed.currentModel?.trim() === model)) return { ok: true };
        return { ok: false, code: "model_unavailable", message: changed.message ?? `模型切换未确认（当前 ${changed.currentModel ?? "未知"}）` };
      } catch (error) {
        return { ok: false, code: "model_unavailable", message: `模型切换失败：${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const peer = this.peerOf(route);
    if (peer === undefined) return { ok: false, code: "machine_offline", message: "目标机器未连接，无法切换模型" };
    try {
      const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/pane/model`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${peer.token}` },
        body: JSON.stringify({ pane_id: paneId, model }),
        signal: AbortSignal.timeout(this.dispatchTimeoutMs),
      });
      const body = await response.json().catch(() => null) as { applied?: unknown; current?: { model?: unknown }; error?: { code?: unknown; message?: unknown } } | null;
      if (response.ok && body?.applied === true && body?.current?.model === model) return { ok: true };
      const message = typeof body?.error?.message === "string" && body.error.message !== "" ? body.error.message : `peer model change answered ${response.status}`;
      return { ok: false, code: "model_unavailable", message };
    } catch (error) {
      return { ok: false, code: "model_unavailable", message: `远端模型切换失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** Send text to a member's session: local pane, idle pane in its workspace, or the peer PC that owns it. */
  private async sendToMember(
    member: {
      machine: string; machine_id?: string | undefined; pane_id?: string | undefined; workspace_id?: string | undefined; workspace?: string | undefined;
      workspaces?: readonly string[] | undefined; agent_id: string; model?: string | undefined; name?: string | undefined;
      start_command?: string | undefined; session_policy?: "reuse_idle" | "create" | undefined;
      allow_reuse_idle?: boolean | undefined; allow_new_session?: boolean | undefined;
    },
    text: string,
    idempotencyKey: string,
  ): Promise<TeamSendResult> {
    if (this.sender === null) return { ok: false, code: "no_dispatch_channel", retryable: false, reason: "no dispatch channel on this PC" };
    const route = this.routeFor({ machine: member.machine, ...(member.machine_id === undefined ? {} : { machine_id: member.machine_id }) });
    if (!route.ok) return { ok: false, code: route.code, retryable: false, reason: route.message };
    const workspace = member.workspace ?? member.workspaces?.[0] ?? "";
    if (route.kind === "peer") {
      const peer = this.peerOf(route);
      if (peer === undefined) return { ok: false, code: "machine_offline", retryable: true, reason: `${member.machine} is not a connected peer PC` };
      const timeoutMs = Math.max(1, this.dispatchTimeoutMs - Math.min(500, Math.floor(this.dispatchTimeoutMs / 10)));
      try {
        const response = await fetch(`${peer.url.replace(/\/$/, "")}/api/team/remote-send`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${peer.token}` },
          body: JSON.stringify({
            pane_id: member.pane_id,
            machine: member.machine,
            workspace_id: member.workspace_id,
            workspace,
            agent_id: member.agent_id,
            label: member.name,
            start_command: member.start_command,
            model: member.model,
            session_policy: member.session_policy,
            allow_reuse_idle: member.allow_reuse_idle,
            allow_new_session: member.allow_new_session,
            timeout_ms: timeoutMs,
            text, idempotency_key: idempotencyKey,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = await response.json().catch(() => null) as {
          ok?: boolean; reason?: string; code?: string; retryable?: boolean; pane_id?: string; duplicate?: boolean;
          session?: TeamDispatchSession; reused?: boolean;
          error?: { code?: string; message?: string };
        } | null;
        if (response.ok && body?.ok) {
          return {
            ok: true,
            ...(body.pane_id === undefined ? {} : { pane_id: body.pane_id }),
            ...(body.duplicate === true ? { duplicate: true } : {}),
            ...(body.session === undefined ? {} : { session: body.session }),
            receipt: body.duplicate === true ? `remote:${peer.name}:dup` : (body.pane_id === undefined ? `remote:${peer.name}` : `remote:${peer.name}:${body.pane_id}`),
            ...(body.reused === undefined ? {} : { reused: body.reused }),
          };
        }
        const reason = body?.reason ?? body?.error?.message ?? `peer answered ${response.status}`;
        const bodyCode = body?.code ?? body?.error?.code;
        const isTimeout = response.status === 504 || /timeout|timed out|超时/i.test(reason);
        return {
          ok: false,
          reason,
          code: bodyCode ?? (isTimeout ? "delivery_timeout" : "delivery_failed"),
          ...(body?.retryable === undefined ? {} : { retryable: body.retryable }),
          ...(body?.pane_id === undefined ? {} : { pane_id: body.pane_id }),
          ...(body?.session === undefined ? {} : { session: body.session }),
          ...(body?.reused === undefined ? {} : { reused: body.reused }),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError" || /timed?\s*out|timeout|aborted/i.test(error.message));
        return {
          ok: false,
          code: isTimeout ? "delivery_timeout" : "peer_unreachable",
          retryable: true,
          reason: isTimeout ? `peer delivery timed out (outcome unknown): ${message}` : `peer unreachable: ${message}`,
        };
      }
    }
    const target = {
      machine: member.machine,
      ...(member.machine_id === undefined ? {} : { machine_id: member.machine_id }),
      ...(workspace === "" ? {} : { workspace }),
      ...(member.workspace_id === undefined ? {} : { workspace_id: member.workspace_id }),
      agent_id: member.agent_id,
    };
    let paneId = member.pane_id ?? null;
    if (paneId !== null) {
      const validation = this.validatePaneLocal(paneId, target);
      if (!validation.ok) return { ok: false, code: validation.code, retryable: false, reason: validation.message };
    } else {
      paneId = this.sender.idlePane(member.workspace_id, workspace, member.agent_id);
      if (paneId === null) return { ok: false, code: "session_missing", retryable: false, reason: `no idle ${member.agent_id} session found` };
      const validation = this.validatePaneLocal(paneId, target);
      if (!validation.ok) return { ok: false, code: validation.code, retryable: false, reason: validation.message };
    }
    const sent = await this.sender.send(paneId, text);
    return sent.ok
      ? { ok: true, pane_id: paneId, receipt: `pane:${paneId}` }
      : { ok: false, reason: sent.reason ?? "send failed", ...(sent.code === undefined ? {} : { code: sent.code }), ...(sent.retryable === undefined ? {} : { retryable: sent.retryable }) };
  }

  private async readModelLocal(paneId: string): Promise<TeamModelStateResult> {
    if (this.sender?.readModel === undefined) {
      return { ok: false, code: "model_unavailable", message: "当前派发通道不支持模型预检，无法确认模型可用性" };
    }
    try {
      return await this.sender.readModel(paneId);
    } catch (error) {
      return { ok: false, code: "model_unavailable", message: `模型预检失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async ensureModelLocal(target: TeamDispatchTarget, paneId: string): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    const model = target.model?.trim() ?? "";
    if (model === "") return { ok: true };
    const state = await this.readModelLocal(paneId);
    if (!state.ok) return { ok: false, code: state.code ?? "model_unavailable", message: state.message ?? "模型预检失败" };
    const offered = state.currentModel?.trim() === model || (state.models ?? []).some((item) => item.id === model);
    if (!offered) {
      const list = (state.models ?? []).map((item) => item.id).join(", ");
      return { ok: false, code: "model_unavailable", message: `会话不提供模型 ${model}${list === "" ? "" : `（可选：${list}）`}` };
    }
    if (state.currentModel?.trim() === model) return { ok: true };
    if (this.sender?.changeModel === undefined) return { ok: false, code: "model_unavailable", message: "当前机器不支持模型切换" };
    try {
      const changed = await this.sender.changeModel(paneId, model);
      if (changed.ok && changed.applied !== false && (changed.currentModel === undefined || changed.currentModel?.trim() === model)) return { ok: true };
      return { ok: false, code: "model_unavailable", message: changed.message ?? `模型切换未确认（当前 ${changed.currentModel ?? "未知"}）` };
    } catch (error) {
      return { ok: false, code: "model_unavailable", message: `模型切换失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /**
   * A peer PC asks this PC to deliver text to a local session (cross-PC dispatch /
   * coordinator prepare). Idempotency keys are remembered so retries never re-send;
   * a crash mid-send records an uncertain outcome instead of risking a duplicate.
   */
  async remoteSend(value: {
    pane_id?: string | undefined; workspace_id?: string | undefined; workspace?: string | undefined;
    agent_id?: string | undefined; machine?: string | undefined; label?: string | undefined;
    start_command?: string | undefined; session_policy?: "reuse_idle" | "create" | undefined;
    allow_reuse_idle?: boolean | undefined; allow_new_session?: boolean | undefined;
    model?: string | undefined; timeout_ms?: number | undefined;
    text?: string | undefined; idempotency_key?: string | undefined;
  }): Promise<{ ok: boolean; reason?: string; code?: string; retryable?: boolean; pane_id?: string; duplicate?: boolean; session?: TeamDispatchSession; reused?: boolean }> {
    if (typeof value.text !== "string" || value.text === "" || value.text.length > 60000) return { ok: false, reason: "text required (1..60000)", code: "invalid_text", retryable: false };
    const key = value.idempotency_key;
    const deliveries = this.doc.remote_deliveries ??= {};
    if (key !== undefined && this.remoteInFlight.has(key)) {
      return { ok: false, code: "delivery_unknown", retryable: true, reason: "previous delivery is still in progress; refusing duplicate work" };
    }
    const existing = key === undefined ? undefined : deliveries[key];
    if (existing !== undefined) {
      if (existing.state === "sent") return { ok: true, duplicate: true };
      if (existing.state === "unknown" || existing.state === "sending") {
        return { ok: false, code: "delivery_unknown", retryable: true, reason: "previous delivery outcome unknown; refusing duplicate send" };
      }
      if (existing.state === "creating" && existing.pane_id === undefined && existing.session === undefined) {
        return { ok: false, code: "delivery_unknown", retryable: true, reason: "previous session creation outcome unknown; refusing duplicate creation" };
      }
    }
    if (this.sender === null) return { ok: false, reason: "no dispatch channel on this PC", code: "no_dispatch_channel", retryable: false };
    const timeoutMs = Math.max(1, Math.min(this.dispatchTimeoutMs, typeof value.timeout_ms === "number" && Number.isFinite(value.timeout_ms) ? Math.floor(value.timeout_ms) : this.dispatchTimeoutMs));
    const deadline = Date.now() + timeoutMs;
    const agentId = value.agent_id ?? "";
    const workspace = value.workspace ?? "";
    const workspaceId = value.workspace_id;
    const machineName = (value.machine?.trim() ?? "") || (this.sender.localMachineNames?.()[0] ?? "");
    const model = value.model?.trim() ?? "";
    const allowReuse = value.allow_reuse_idle !== undefined ? value.allow_reuse_idle : value.session_policy !== "create";
    const allowNew = value.allow_new_session !== undefined ? value.allow_new_session : value.session_policy !== "reuse_idle";
    const label = value.label?.trim() || (agentId === "" ? "Team task" : `${agentId} · ${workspace || workspaceId || "workspace"}`);
    const validationTarget = {
      ...(machineName === "" ? {} : { machine: machineName }),
      ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
      ...(workspace === "" ? {} : { workspace }),
      ...(agentId === "" ? {} : { agent_id: agentId }),
    };
    const makeTarget = (paneId?: string): TeamDispatchTarget => ({
      target_id: "remote", executor_id: "remote", agent_id: agentId, machine: machineName,
      workspace, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
      ...(paneId === undefined || paneId === "" ? {} : { pane_id: paneId }),
      ...(model === "" ? {} : { model }),
    });
    const owner = `remote:${key ?? randomUUID()}`;
    const held: { key: string; owner: string }[] = [];
    const heldSet = new Set<string>();
    const hold = (reservation: string): boolean => {
      if (heldSet.has(reservation)) return true;
      if (!this.reservePane(reservation, owner)) return false;
      heldSet.add(reservation);
      held.push({ key: reservation, owner });
      return true;
    };
    let tracked = false;
    try {
      if (key !== undefined) {
        this.remoteInFlight.add(key);
        tracked = true;
      }
      let paneId: string | null = null;
      let action: "reused" | "created" = "reused";
      let session: TeamDispatchSession | undefined;
      const explicitPane = value.pane_id !== undefined && value.pane_id.trim() !== "" ? value.pane_id.trim() : undefined;

      if (existing !== undefined) {
        const existingSession = existing.session;
        paneId = existingSession?.pane_id ?? existing.pane_id ?? null;
        if (paneId === null) {
          return { ok: false, code: "delivery_unknown", retryable: true, reason: "previous session receipt has no pane; refusing duplicate creation" };
        }
        action = existingSession?.action ?? "reused";
        session = existingSession;
        if (explicitPane !== undefined && explicitPane !== paneId) {
          return { ok: false, code: "session_mismatch", retryable: false, reason: `idempotency key is bound to session ${paneId}, not ${explicitPane}`, pane_id: paneId, ...(session === undefined ? {} : { session }) };
        }
        if (session !== undefined) {
          if (agentId !== "" && session.agent_id !== "" && session.agent_id !== agentId) {
            return { ok: false, code: "session_mismatch", retryable: false, reason: `idempotency key is bound to agent ${session.agent_id}, not ${agentId}`, pane_id: paneId, session };
          }
          if (workspaceId !== undefined && session.workspace_id !== undefined && session.workspace_id !== workspaceId) {
            return { ok: false, code: "session_mismatch", retryable: false, reason: `idempotency key is bound to workspace ${session.workspace}, not ${workspace}`, pane_id: paneId, session };
          }
        }
        if (!hold(`local\0${paneId}`)) {
          if (session === undefined) session = { pane_id: paneId, session_id: paneId, machine: machineName, workspace, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }), agent_id: agentId, action };
          if (key !== undefined) { deliveries[key] = { state: "provisioned", pane_id: paneId, session, at: iso() }; this.save(); }
          return { ok: false, code: "session_busy", retryable: true, reason: `target session ${paneId} is receiving another delivery`, pane_id: paneId, session };
        }
        if (session === undefined) {
          session = { pane_id: paneId, session_id: paneId, machine: machineName, workspace, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }), agent_id: agentId, action };
        }
        if (key !== undefined) { deliveries[key] = { state: "provisioned", pane_id: paneId, session, at: iso() }; this.save(); }
      } else if (explicitPane !== undefined) {
        // An explicit pane is authoritative: never fall back to another session or create a new one.
        paneId = explicitPane;
        action = "reused";
        session = { pane_id: paneId, session_id: paneId, machine: machineName, workspace, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }), agent_id: agentId, action };
        if (key !== undefined) { deliveries[key] = { state: "provisioned", pane_id: paneId, session, at: iso() }; this.save(); }
        const validation = this.validatePaneLocal(paneId, validationTarget, "reused");
        if (!validation.ok) {
          const code = validation.code === "session_busy" ? "session_busy" : validation.code;
          return { ok: false, code, retryable: failureInfo(code).retryable, reason: validation.message, pane_id: paneId, session };
        }
        if (!hold(`local\0${paneId}`)) {
          return { ok: false, code: "session_busy", retryable: true, reason: `target session ${paneId} is receiving another delivery`, pane_id: paneId, session };
        }
      } else if (allowReuse && agentId !== "") {
        const idle = this.sender.idlePane(workspaceId, workspace, agentId);
        if (idle !== null) {
          const validation = this.validatePaneLocal(idle, validationTarget, "reused");
          if (validation.ok) {
            paneId = idle;
            action = "reused";
            session = { pane_id: idle, session_id: idle, machine: machineName, workspace, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }), agent_id: agentId, action };
            if (key !== undefined) { deliveries[key] = { state: "provisioned", pane_id: idle, session, at: iso() }; this.save(); }
            if (!hold(`local\0${idle}`)) {
              return { ok: false, code: "session_busy", retryable: true, reason: `target session ${idle} is receiving another delivery`, pane_id: idle, session };
            }
          } else if (validation.code === "session_busy" || validation.code === "session_missing" || validation.code === "session_not_ready") {
            // The idle pane went away; allow creation policy to handle it below.
            paneId = null;
          } else {
            return { ok: false, code: validation.code, retryable: failureInfo(validation.code).retryable, reason: validation.message };
          }
        }
      }
      if (paneId === null) {
        if (!(allowNew && agentId !== "" && this.sender.createSession !== undefined)) {
          return { ok: false, reason: "no idle target session on this PC", code: "session_missing", retryable: false };
        }
        const createKey = `create\0${machineName}\0${workspaceId ?? workspace}\0${agentId}`;
        if (!hold(createKey)) {
          return { ok: false, reason: `another task is creating a ${agentId} session in ${workspace || workspaceId || "workspace"}`, code: "session_busy", retryable: true };
        }
        if (key !== undefined) {
          deliveries[key] = { state: "creating", at: iso() };
          this.save();
        }
        let createdRaw: TeamSessionProvisioned | string | null = null;
        try {
          createdRaw = await this.sender.createSession(workspaceId, workspace, label, value.start_command, {
            machine: machineName, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
            workspace, agent_id: agentId, ...(model === "" ? {} : { model }), target: makeTarget(), timeout_ms: Math.max(100, deadline - Date.now()),
          });
        } catch (error) {
          createdRaw = { pane_id: "", error: error instanceof Error ? error.message : String(error), code: "session_create_failed" };
        }
        const provisioned = this.sessionFromProvisioned(createdRaw, makeTarget(), undefined, "created");
        if (provisioned === null) {
          if (key !== undefined) { delete deliveries[key]; this.save(); }
          const createdObject = typeof createdRaw === "object" && createdRaw !== null ? createdRaw : null;
          const code = createdObject?.code ?? "session_create_failed";
          return { ok: false, reason: createdObject?.error ?? "session creation failed", code, retryable: failureInfo(code).retryable };
        }
        paneId = provisioned.session.pane_id;
        action = "created";
        session = provisioned.session;
        this.sender.setSessionCreated?.(paneId);
        if (key !== undefined) { deliveries[key] = { state: "provisioned", pane_id: paneId, session, at: iso() }; this.save(); }
        if (!hold(`local\0${paneId}`)) {
          return { ok: false, code: "session_busy", retryable: true, reason: `target session ${paneId} is receiving another delivery`, pane_id: paneId, session };
        }
        const createdObject = provisioned.created;
        if (createdObject?.error !== undefined && createdObject.code !== "session_not_ready") {
          const code = createdObject.code ?? "session_create_failed";
          return { ok: false, code, retryable: failureInfo(code).retryable, reason: createdObject.error, pane_id: paneId, session };
        }
      }
      if (paneId === null) return { ok: false, reason: "no idle target session on this PC", code: "session_missing", retryable: false };
      if (session === undefined) {
        session = { pane_id: paneId, session_id: paneId, machine: machineName, workspace, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }), agent_id: agentId, action };
      }
      if (key !== undefined && deliveries[key]?.state !== "provisioned") {
        deliveries[key] = { state: "provisioned", pane_id: paneId, session, at: iso() };
        this.save();
      }
      if (action === "created") {
        const ready = await this.waitForPaneReady(paneId, validationTarget, "created", Math.max(0, deadline - Date.now()));
        if (!ready) {
          const check = this.validatePaneLocal(paneId, validationTarget, "created");
          const code = !check.ok && check.code === "session_mismatch" ? "session_mismatch" : "session_not_ready";
          return { ok: false, code, retryable: code === "session_not_ready", reason: !check.ok ? check.message : `session ${paneId} was not ready in time`, pane_id: paneId, session };
        }
      } else {
        const validation = this.validatePaneLocal(paneId, validationTarget, "reused");
        if (!validation.ok) {
          return { ok: false, code: validation.code, retryable: failureInfo(validation.code).retryable, reason: validation.message, pane_id: paneId, session };
        }
      }
      if (model !== "") {
        const modelResult = await this.ensureModelLocal(makeTarget(paneId), paneId);
        if (!modelResult.ok) {
          return { ok: false, code: modelResult.code, retryable: failureInfo(modelResult.code).retryable, reason: modelResult.message, pane_id: paneId, session };
        }
      }
      if (Date.now() >= deadline) {
        return { ok: false, code: "session_not_ready", retryable: true, reason: "remote request budget exhausted before sending", pane_id: paneId, session };
      }
      const finalCheck = this.validatePaneLocal(paneId, validationTarget, action);
      if (!finalCheck.ok) {
        return { ok: false, code: finalCheck.code, retryable: failureInfo(finalCheck.code).retryable, reason: finalCheck.message, pane_id: paneId, session };
      }
      if (key !== undefined) {
        deliveries[key] = { state: "sending", pane_id: paneId, session, at: iso() };
        this.save();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let sent: { ok: boolean; reason?: string; code?: string; retryable?: boolean };
      try {
        const timeout = new Promise<{ ok: false; code: string; retryable: boolean; reason: string }>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve({ ok: false, code: "delivery_timeout", retryable: true, reason: `remote send timed out after ${timeoutMs}ms (outcome unknown)` });
          }, Math.max(1, deadline - Date.now()));
          (timer as { unref?: () => void }).unref?.();
        });
        const sending = Promise.resolve()
          .then(() => this.sender!.send(paneId!, value.text!))
          .catch((error) => ({ ok: false as const, code: "delivery_unknown", retryable: true, reason: error instanceof Error ? error.message : String(error) }));
        sent = await Promise.race([sending, timeout]);
        if (timer !== undefined) clearTimeout(timer);
      } catch (error) {
        if (timer !== undefined) clearTimeout(timer);
        sent = { ok: false, code: "delivery_unknown", retryable: true, reason: error instanceof Error ? error.message : String(error) };
      }
      if (!sent.ok) {
        const code = sent.code ?? "delivery_failed";
        const ambiguous = timedOut || code === "delivery_timeout" || code === "delivery_unknown";
        if (key !== undefined) {
          deliveries[key] = ambiguous
            ? { state: "unknown", pane_id: paneId, session, at: iso() }
            : { state: "provisioned", pane_id: paneId, session, at: iso() };
          this.save();
        }
        return {
          ...sent, code,
          retryable: sent.retryable ?? failureInfo(code).retryable,
          pane_id: paneId, session, reused: action === "reused",
        };
      }
      if (key !== undefined) {
        deliveries[key] = { state: "sent", pane_id: paneId, session, at: iso() };
        this.doc.remote_keys = [...(this.doc.remote_keys ?? []).filter((item) => item !== key), key].slice(-500);
        this.save();
      }
      return { ok: true, pane_id: paneId, session, reused: action === "reused" };
    } finally {
      for (const item of held.reverse()) this.releasePane(item.key, item.owner);
      if (tracked && key !== undefined) this.remoteInFlight.delete(key);
    }
  }

  private makeFailure(code: string, message: string, target: TeamDispatchTarget, retryable?: boolean, at = iso()): TeamDispatchFailure {
    const info = failureInfo(code);
    return {
      code, message, at, target,
      retryable: retryable ?? info.retryable,
      hints: info.hints,
    };
  }

  private planTargets(task: TeamTask, plan: TeamTaskPlan): TeamDispatchTarget[] {
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const targetOf = (value: { target_id?: string; executor_id: string; machine: string; machine_id?: string; workspace: string; workspace_id?: string; pane_id?: string; model?: string; agent_id?: string }, index: number): TeamDispatchTarget => {
      const executor = team?.executors.find((member) => member.id === value.executor_id);
      const sameExecutor = executor !== undefined && executor.id === value.executor_id;
      const sameMachine = sameExecutor && (value.machine_id !== undefined && executor.machine_id !== undefined
        ? value.machine_id === executor.machine_id
        : value.machine === executor.machine);
      const sameWorkspace = sameExecutor && (value.workspace_id !== undefined && executor.workspace_id !== undefined
        ? value.workspace_id === executor.workspace_id && (executor.workspace === undefined || value.workspace === executor.workspace)
        : value.workspace === executor.workspace);
      const paneId = value.pane_id ?? (sameExecutor && sameWorkspace ? executor.pane_id : undefined);
      const workspaceId = value.workspace_id ?? (sameWorkspace ? executor.workspace_id : undefined);
      const machineId = value.machine_id ?? (sameExecutor && sameMachine ? executor.machine_id : undefined);
      const model = value.model ?? (sameExecutor ? executor.model : undefined);
      return {
        target_id: value.target_id ?? `t${index + 1}`,
        executor_id: value.executor_id,
        ...((value.agent_id ?? executor?.agent_id) === undefined ? {} : { agent_id: value.agent_id ?? executor!.agent_id }),
        machine: value.machine,
        ...(machineId === undefined ? {} : { machine_id: machineId }),
        workspace: value.workspace,
        ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
        ...(paneId === undefined ? {} : { pane_id: paneId }),
        ...(model === undefined ? {} : { model }),
      };
    };
    if (plan.targets !== undefined && plan.targets.length > 0) {
      return plan.targets.map((target, index) => targetOf(index === 0
        ? { ...target, ...(plan.agent_id === undefined ? {} : { agent_id: plan.agent_id }),
            ...(target.model === undefined && plan.model !== undefined ? { model: plan.model } : {}) }
        : target, index));
    }
    return [targetOf(plan, 0)];
  }

  private newRecord(task: TeamTask, plan: TeamTaskPlan, target: TeamDispatchTarget): TeamDispatchRecord {
    const now = iso();
    const dispatchId = `${task.id}:v${plan.version}:${target.target_id}`;
    return {
      dispatch_id: dispatchId,
      target_id: target.target_id,
      idempotency_key: `dispatch:${dispatchId}:a1:${randomUUID().slice(0, 8)}`,
      target,
      state: "pending",
      attempt: 1,
      started_at: now,
      updated_at: now,
    };
  }

  private applyRecordPatch(record: TeamDispatchRecord, patch: {
    target?: TeamDispatchTarget; idempotency_key?: string; state?: TeamDispatchRecord["state"]; attempt?: number;
    started_at?: string; updated_at?: string; finished_at?: string | null; pane_id?: string | null;
    failure?: TeamDispatchFailure | null; preflight?: TeamPreflightResult;
    session?: TeamDispatchSession | null; progress?: readonly TeamProvisionStep[] | null;
  }): TeamDispatchRecord {
    const finished_at = patch.finished_at === null ? undefined : (patch.finished_at ?? record.finished_at);
    const pane_id = patch.pane_id === null ? undefined : (patch.pane_id ?? record.pane_id);
    const failure = patch.failure === null ? undefined : (patch.failure ?? record.failure);
    const preflight = patch.preflight ?? record.preflight;
    const session = patch.session === null ? undefined : (patch.session ?? record.session);
    const progress = patch.progress === null ? undefined : (patch.progress ?? record.progress);
    return {
      dispatch_id: record.dispatch_id,
      target_id: record.target_id,
      idempotency_key: patch.idempotency_key ?? record.idempotency_key,
      target: patch.target ?? record.target,
      state: patch.state ?? record.state,
      attempt: patch.attempt ?? record.attempt,
      started_at: patch.started_at ?? record.started_at,
      updated_at: patch.updated_at ?? iso(),
      ...(finished_at === undefined ? {} : { finished_at }),
      ...(pane_id === undefined ? {} : { pane_id }),
      ...(failure === undefined ? {} : { failure }),
      ...(preflight === undefined ? {} : { preflight }),
      ...(session === undefined ? {} : { session }),
      ...(progress === undefined ? {} : { progress }),
    };
  }

  private updateRecord(taskId: string, dispatchId: string, updater: (record: TeamDispatchRecord) => TeamDispatchRecord): TeamTask | undefined {
    const task = this.task(taskId);
    if (task === undefined) return undefined;
    const records = (task.dispatch_records ?? []).map((record) => record.dispatch_id === dispatchId ? updater(record) : record);
    const next: TeamTask = { ...task, dispatch_records: records, updated_at: iso() };
    this.replace(next);
    return next;
  }

  private finishRecord(taskId: string, dispatchId: string, patch: Parameters<TeamStore["applyRecordPatch"]>[1]): TeamTask | undefined {
    const task = this.task(taskId);
    if (task === undefined) return undefined;
    const now = iso();
    const records = (task.dispatch_records ?? []).map((record) => record.dispatch_id === dispatchId
      ? this.applyRecordPatch(record, { updated_at: now, ...patch }) : record);
    const next = this.deriveTask({ ...task, dispatch_records: records }, now);
    this.replace(next);
    return next;
  }

  private deriveTask(task: TeamTask, now = iso()): TeamTask {
    const records = task.dispatch_records ?? [];
    if (records.length === 0) return { ...task, updated_at: now };
    let state: TeamTaskState;
    if (records.every((record) => record.state === "succeeded")) state = "dispatched";
    else if (records.some((record) => record.state === "dispatching" || record.state === "pending")) state = "dispatching";
    else if (records.some((record) => record.state === "needs_action")) state = "needs_action";
    else if (records.some((record) => record.state === "retryable_failed")) state = "dispatch_failed";
    else state = "awaiting_dispatch";
    const succeeded = records.filter((record) => record.state === "succeeded");
    const failed = records.find((record) => record.state === "needs_action")
      ?? records.find((record) => record.state === "retryable_failed");
    const primary = succeeded.find((record) => record.target_id === "t1") ?? succeeded[0];
    const note = failed?.failure !== undefined
      ? `${failed.target.machine} / ${failed.target.workspace}: ${failed.failure.message}` : null;
    const allDone = state === "dispatched";
    return {
      ...task,
      state,
      note,
      dispatch_summary: this.summaryOf(task),
      dispatched_at: allDone ? (task.dispatched_at ?? now) : null,
      dispatch_target: primary === undefined ? task.dispatch_target : {
        machine: primary.target.machine, workspace: primary.target.workspace,
        ...(primary.pane_id === undefined ? {} : { pane_id: primary.pane_id }),
      },
      updated_at: now,
    };
  }

  /** Live preflight for one target. Uses the host probe when provided, otherwise the generic sender capabilities. */
  async preflightTarget(target: TeamDispatchTarget, executor: TeamMember | undefined, team: TeamConfig | undefined, plan?: TeamTaskPlan): Promise<TeamPreflightResult> {
    const checkedAt = iso();
    const isPrimary = plan !== undefined && target.executor_id === plan.executor_id
      && target.machine === plan.machine && target.workspace === plan.workspace;
    const policy = (isPrimary ? plan.session_policy : undefined) ?? executor?.session_policy ?? "create";
    const launch = formatShellCommand(
      (isPrimary ? plan.start_command : undefined) ?? executor?.start_command,
      isPrimary ? plan.launch_args : undefined, process.platform);
    if (!launch.ok) {
      return {
        ok: false, checked_at: checkedAt, code: "preflight_failed",
        message: `启动配置无效：${launch.error}`,
        checks: [{ name: "session", ok: false, code: "preflight_failed", message: launch.error }],
      };
    }
    const ctx: TeamPreflightContext = {
      agent_id: target.agent_id ?? executor?.agent_id ?? "",
      ...(executor?.name === undefined ? {} : { executor_name: executor.name }),
      ...(executor?.pane_id === undefined ? {} : { executor_pane_id: executor.pane_id }),
      ...(launch.command === undefined ? {} : { start_command: launch.command }),
      session_policy: policy,
      allow_reuse_idle: policy !== "create"
        && (executor?.session_policy === "reuse_idle" || team?.preferences.reuse_idle_session === true),
      allow_new_session: policy === "create" || executor?.session_policy === "create"
        || (team?.preferences.allow_new_session ?? true),
    };
    const probe: TeamPreflightTarget = {
      ...(target.executor_id === undefined ? {} : { executor_id: target.executor_id }),
      ...(ctx.agent_id === "" ? {} : { agent_id: ctx.agent_id }),
      machine: target.machine,
      ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
      workspace: target.workspace,
      ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
      ...(target.pane_id === undefined ? {} : { pane_id: target.pane_id }),
      ...(target.model === undefined ? {} : { model: target.model }),
      ...(ctx.start_command === undefined ? {} : { start_command: ctx.start_command }),
    };
    let result: TeamPreflightResult;
    if (this.sender?.preflight !== undefined) {
      try {
        const raw = await this.sender.preflight(probe, ctx);
        result = {
          ...raw,
          checks: Array.isArray(raw.checks) ? raw.checks : [],
          checked_at: raw.checked_at ?? checkedAt,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = {
          ok: false, checked_at: checkedAt, code: "preflight_failed",
          message: `预检探针异常：${message}`,
          checks: [{ name: "machine", ok: false, code: "preflight_failed", message }],
        };
      }
    } else {
      result = await this.fallbackPreflight(probe, ctx, checkedAt);
    }
    if (!result.ok) return result;
    const model = target.model?.trim() ?? "";
    if (model === "") return result;
    const probePane = result.pane_id ?? target.pane_id;
    if (probePane === undefined) {
      // A new session will be provisioned; its model is verified by the dispatch path right after creation and before sending.
      return { ...result, checks: [...result.checks, { name: "model", ok: true, message: `模型 ${model} 将在创建会话后校验` }] };
    }
    const modelCheck = await this.checkModelForTarget(target, probePane);
    const checks = [...result.checks, modelCheck.check];
    if (!modelCheck.ok) {
      return {
        ok: false,
        checked_at: result.checked_at ?? checkedAt,
        checks,
        code: modelCheck.code ?? "model_unavailable",
        message: modelCheck.message ?? "模型预检失败",
        retryable: false,
        ...(result.pane_id === undefined ? {} : { pane_id: result.pane_id }),
      };
    }
    return { ...result, checks };
  }

  private async fallbackPreflight(probe: TeamPreflightTarget, ctx: TeamPreflightContext, checkedAt: string): Promise<TeamPreflightResult> {
    const checks: TeamPreflightCheck[] = [];
    const result = (code: string, message: string, retryable?: boolean, paneId?: string): TeamPreflightResult => ({
      ok: false, checked_at: checkedAt, code, message, checks,
      ...(retryable === undefined ? {} : { retryable }),
      ...(paneId === undefined ? {} : { pane_id: paneId }),
    });
    if (this.sender === null) {
      checks.push({ name: "machine", ok: false, code: "no_dispatch_channel", message: "本机没有可用的派发通道" });
      return result("no_dispatch_channel", "No dispatch channel on this PC.");
    }
    const agentId = ctx.agent_id;
    if (agentId === "" || resolveReportAgent(agentId) === null) {
      checks.push({ name: "agent", ok: false, code: "agent_unknown", message: `未知 Agent: ${agentId || "（未配置）"}` });
      return result("agent_unknown", `Executor has no valid agent_id (${agentId || "empty"}).`);
    }
    checks.push({ name: "agent", ok: true, message: `Agent ${agentId} 已配置` });
    const route = this.routeFor(probe);
    if (!route.ok) {
      checks.push({ name: "machine", ok: false, code: route.code, message: route.message });
      return result(route.code, route.message, false);
    }
    checks.push({ name: "machine", ok: true, message: route.kind === "local" ? `本机 ${probe.machine}` : `目标机器 ${probe.machine} 已连接` });
    checks.push({ name: "workspace", ok: true, message: `工作区 ${probe.workspace}（发送前实时校验）` });
    const validationTarget = {
      machine: probe.machine,
      ...(probe.machine_id === undefined ? {} : { machine_id: probe.machine_id }),
      workspace: probe.workspace,
      ...(probe.workspace_id === undefined ? {} : { workspace_id: probe.workspace_id }),
      agent_id: agentId,
    };
    let chosen: string | undefined = probe.pane_id;
    if (chosen !== undefined) {
      const validation = this.validatePaneLocal(chosen, validationTarget);
      if (!validation.ok) {
        checks.push({ name: "session", ok: false, code: validation.code, message: validation.message });
        return result(validation.code, validation.message, false);
      }
      checks.push({ name: "session", ok: true, message: `将使用会话 ${chosen}` });
    } else if (ctx.allow_reuse_idle) {
      const idle = this.sender.idlePane(probe.workspace_id, probe.workspace, agentId);
      if (idle !== null) {
        const validation = this.validatePaneLocal(idle, validationTarget);
        if (validation.ok) {
          chosen = idle;
          checks.push({ name: "session", ok: true, message: `将使用会话 ${chosen}` });
        } else if (validation.code !== "session_busy" && validation.code !== "session_missing" && validation.code !== "session_not_ready") {
          checks.push({ name: "session", ok: false, code: validation.code, message: validation.message });
          return result(validation.code, validation.message, false);
        }
      }
    }
    if (chosen === undefined) {
      if (ctx.allow_new_session && this.sender.createSession !== undefined) {
        checks.push({ name: "session", ok: true, message: `将在派发时创建 ${agentId} 会话并等待就绪` });
        return { ok: true, checked_at: checkedAt, checks };
      }
      checks.push({ name: "session", ok: false, code: "session_missing", message: `工作区 ${probe.workspace} 没有可用的空闲 ${agentId} 会话，且未允许新建会话` });
      return result("session_missing", `No idle ${agentId} session in workspace ${probe.workspace}.`, false);
    }
    return { ok: true, checked_at: checkedAt, checks, pane_id: chosen };
  }

  private async preflightForTask(task: TeamTask, plan: TeamTaskPlan, target: TeamDispatchTarget): Promise<TeamPreflightResult> {
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === target.executor_id);
    return this.preflightTarget(target, executor, team, plan);
  }

  /** Run preflight for the task's plan/targets without changing dispatch state or sending anything. */
  async preflightTask(id: string): Promise<TeamOutcome<{ task_id: string; version: number; targets: { target_id: string; target: TeamDispatchTarget; preflight: TeamPreflightResult }[] }>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.plan === null) return fail(409, "no_plan", "No completed plan to preflight yet");
    const plan = task.plan;
    const records = task.dispatch_records !== undefined && task.dispatch_records.length > 0 ? task.dispatch_records : undefined;
    const targets = records !== undefined
      ? records.map((record) => record.target)
      : this.planTargets(task, plan);
    const results = [];
    for (const target of targets) {
      results.push({ target_id: target.target_id, target, preflight: await this.preflightForTask(task, plan, target) });
    }
    return { ok: true, value: { task_id: id, version: plan.version, targets: results } };
  }

  private withDispatchLock(id: string, run: () => Promise<TeamOutcome<TeamTask>>): Promise<TeamOutcome<TeamTask>> {
    const existing = this.inFlight.get(id);
    if (existing !== undefined) return existing;
    const promise = run().finally(() => { this.inFlight.delete(id); });
    this.inFlight.set(id, promise);
    return promise;
  }

  /**
   * Dispatch the confirmed plan version exactly once. Repeating a click while in flight joins
   * the same attempt; a succeeded card returns itself. Failures are recorded per target with a
   * stable dispatch id and idempotency key so retries never duplicate a delivered prompt.
   */
  dispatch(id: string): Promise<TeamOutcome<TeamTask>> {
    return this.withDispatchLock(id, () => this.dispatchInner(id));
  }

  private async dispatchInner(id: string): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatched") return { ok: true, value: task };
    if (task.state === "dispatching") return { ok: true, value: task };
    if (task.plan === null || task.confirmed_version === null || task.confirmed_version !== task.plan.version) {
      return fail(409, "not_confirmed", "Confirm the completed plan before dispatching");
    }
    const plan = task.plan;
    if (plan.requirement_id !== task.id || plan.requirement_version !== (task.version ?? 1)) {
      return fail(409, "version_mismatch", `Plan version does not match requirement ${task.id} v${task.version ?? 1}; ask the coordinator to resubmit`);
    }
    const targetList = this.planTargets(task, plan);
    // Revalidate at dispatch time: executor may have been disabled or moved
    // after confirm; never dispatch to a no-longer-authorized target.
    {
      const team = this.doc.teams.find((item) => item.id === task.team_id);
      const toCheck = task.dispatch_records !== undefined && task.dispatch_records.length > 0
        ? task.dispatch_records.filter((record) => record.state !== "succeeded").map((record) => record.target)
        : targetList;
      for (const target of toCheck) {
        const authorized = this.validateTargetAuthorization(team, target);
        if (!authorized.ok) return authorized;
      }
    }
    let records = task.dispatch_records !== undefined && task.dispatch_records.length > 0
      ? [...task.dispatch_records]
      : targetList.map((target) => this.newRecord(task, plan, target));
    if (task.dispatch_records === undefined || task.dispatch_records.length === 0) {
      const now = iso();
      const next: TeamTask = {
        ...task, dispatch_records: records, state: "dispatching", note: null,
        updated_at: now,
        activity: [...(task.activity ?? []), { at: now, kind: "dispatch_started", text: `派发开始：${records.length} 个目标` }].slice(-60),
      };
      this.replace(next);
    }
    const pending = records.filter((record) => record.state !== "succeeded").map((record) => record.dispatch_id);
    if (pending.length === 0) {
      const final = this.deriveTask(this.task(id)!);
      this.replace(final);
      return { ok: true, value: final };
    }
    const result = await this.runDispatchRecords(id, plan, pending);
    return { ok: true, value: result };
  }

  private async runDispatchRecords(id: string, plan: TeamTaskPlan, dispatchIds: readonly string[]): Promise<TeamTask> {
    for (const dispatchId of dispatchIds) {
      const before = this.task(id);
      const record = before?.dispatch_records?.find((item) => item.dispatch_id === dispatchId);
      if (before === undefined || record === undefined || record.state === "succeeded") continue;
      const now = iso();
      this.updateRecord(id, dispatchId, (current) => this.applyRecordPatch(current, {
        state: "dispatching", started_at: now, updated_at: now, finished_at: null, failure: null,
      }));
      const startedTask = this.task(id);
      if (startedTask !== undefined) this.replace(this.deriveTask(startedTask, now));
      await this.dispatchOne(id, plan, dispatchId);
    }
    const task = this.task(id);
    if (task === undefined) throw new Error(`Task ${id} disappeared during dispatch`);
    const final = this.deriveTask(task);
    this.replace(final);
    return this.task(id) ?? final;
  }

  private notifyNeedsAction(task: TeamTask): void {
    if (this.notify === undefined) return;
    const record = (task.dispatch_records ?? []).find((item) => item.failure !== undefined);
    const message = record?.failure?.message ?? task.note ?? "派发未能自动处理";
    try {
      this.notify({ task, message, failureCode: record?.failure?.code ?? "needs_action" });
    } catch { /* a notification must never block the card */ }
  }

  /** Config-class dispatch failures go straight back to the enabled coordinator; genuine person decisions notify instead. */
  private escalateNeedsAction(task: TeamTask): void {
    const records = task.dispatch_records ?? [];
    const codes = records.filter((record) => record.state !== "succeeded").map((record) => record.failure?.code ?? "").filter((code) => code !== "");
    const autoReturns = (task.activity ?? []).filter((item) => item.kind === "auto_recover").length;
    if (autoReturns < 3 && codes.length > 0 && codes.every((code) => AUTO_RETURN_CODES.has(code))) {
      const returned = this.recoverWithCoordinator(task.id);
      if (returned.ok) return;
    }
    this.notifyNeedsAction(task);
  }

  private async dispatchOne(taskId: string, plan: TeamTaskPlan, dispatchId: string): Promise<void> {
    const task = this.task(taskId);
    if (task === undefined) return;
    const record = task.dispatch_records?.find((item) => item.dispatch_id === dispatchId);
    if (record === undefined) return;
    const target = record.target;
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    const executor = team?.executors.find((member) => member.id === target.executor_id);
    this.addProgress(taskId, dispatchId, { stage: "prepare", state: "in_progress", message: `准备 ${target.machine}/${target.workspace} 上的执行环境` });
    const retainedPane = record.session?.pane_id ?? record.pane_id;
    const retainedCreated = record.session?.action === "created";
    const preflightTarget: TeamDispatchTarget = target.pane_id === undefined && retainedPane !== undefined && !retainedCreated
      ? { ...target, pane_id: retainedPane } : target;
    const preflight = await this.preflightForTask(task, plan, preflightTarget);
    if (!preflight.ok) {
      const code = preflight.code ?? "preflight_failed";
      const retryable = preflight.retryable ?? failureInfo(code).retryable;
      const failure = this.makeFailure(code, preflight.message ?? "派发前预检失败", target, retryable);
      this.addProgress(taskId, dispatchId, { stage: "prepare", state: "failed", code, message: failure.message });
      this.finishRecord(taskId, dispatchId, {
        state: retryable ? "retryable_failed" : "needs_action",
        finished_at: iso(), failure, preflight,
      });
      this.logActivity(taskId, "dispatch_failed", `目标 ${target.machine}/${target.workspace} 预检失败：${failure.message}`);
      const current = this.task(taskId);
      if (current !== undefined) this.replace(this.deriveTask(current));
      return;
    }
    this.addProgress(taskId, dispatchId, { stage: "prepare", state: "done", message: `目标 ${target.machine}/${target.workspace} 预检通过` });
    if (this.sender === null) {
      await this.failRecord(taskId, dispatchId, "no_dispatch_channel", "no dispatch channel on this PC", target, false, preflight);
      return;
    }
    const route = this.routeFor(target);
    if (!route.ok) {
      await this.failRecord(taskId, dispatchId, route.code, route.message, target, false, preflight);
      return;
    }
    const agentId = target.agent_id ?? executor?.agent_id;
    const validationTarget = {
      machine: target.machine,
      ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
      workspace: target.workspace,
      ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
      ...(agentId === undefined ? {} : { agent_id: agentId }),
    };
    const prompt = this.executorPrompt(task, plan);
    const receipts = this.doc.delivery_receipts ??= {};
    const key = record.idempotency_key;
    const held: { key: string; owner: string }[] = [];
    const heldSet = new Set<string>();
    const hold = (reservation: string, owner = dispatchId): boolean => {
      if (heldSet.has(reservation)) return true;
      if (!this.reservePane(reservation, owner)) return false;
      heldSet.add(reservation);
      held.push({ key: reservation, owner });
      return true;
    };
    try {
      if (route.kind === "local") {
        const existingReceipt = receipts[key];
        if (existingReceipt?.state === "sent") {
          this.addProgress(taskId, dispatchId, { stage: "deliver", state: "done", message: `已投递到会话 ${existingReceipt.pane_id ?? record.pane_id ?? ""}（幂等去重）` });
          this.addProgress(taskId, dispatchId, { stage: "started", state: "done", message: `执行已开始：${existingReceipt.pane_id ?? record.pane_id ?? ""}` });
          this.completeRecord(taskId, dispatchId, existingReceipt.pane_id ?? record.pane_id, preflight, true, existingReceipt.session ?? record.session);
          return;
        }
        if (existingReceipt?.state === "unknown") {
          const failure = this.makeFailure("delivery_unknown", "上一次投递结果不确定；为避免重复执行，请确认后可换目标或显式新尝试重发。", target, false);
          this.addProgress(taskId, dispatchId, { stage: "deliver", state: "failed", code: "delivery_unknown", message: failure.message });
          this.finishRecord(taskId, dispatchId, {
            state: "needs_action", finished_at: iso(), failure, preflight,
            ...(existingReceipt.session === undefined && record.session === undefined ? {} : { session: existingReceipt.session ?? record.session }),
          });
          this.logActivity(taskId, "dispatch_unknown", `目标 ${target.machine}/${target.workspace} 投递结果不确定，已阻止自动重复发送`);
          const current = this.task(taskId);
          if (current !== undefined) this.replace(this.deriveTask(current));
          return;
        }
        if (existingReceipt?.state === "creating" && existingReceipt.pane_id === undefined && existingReceipt.session === undefined) {
          const failure = this.makeFailure("delivery_unknown", "上一次会话创建结果不确定；为避免重复创建，请显式新尝试或人工确认。", target, false);
          this.addProgress(taskId, dispatchId, { stage: "create", state: "failed", code: "delivery_unknown", message: failure.message });
          this.finishRecord(taskId, dispatchId, { state: "needs_action", finished_at: iso(), failure, preflight });
          const current = this.task(taskId);
          if (current !== undefined) this.replace(this.deriveTask(current));
          return;
        }
        const isPrimaryTarget = target.executor_id === plan.executor_id && target.machine === plan.machine && target.workspace === plan.workspace;
        const effectivePolicy = (isPrimaryTarget ? plan.session_policy : undefined) ?? executor?.session_policy ?? "create";
        const contextAllowsReuse = effectivePolicy !== "create"
          && (executor?.session_policy === "reuse_idle" || team?.preferences.reuse_idle_session === true);
        const contextAllowsNew = effectivePolicy === "create" || executor?.session_policy === "create"
          || (team?.preferences.allow_new_session ?? true);
        const launch = formatShellCommand(
          (isPrimaryTarget ? plan.start_command : undefined) ?? executor?.start_command,
          isPrimaryTarget ? plan.launch_args : undefined, process.platform);
        const existingSession = record.session ?? existingReceipt?.session;
        const savedPane = existingSession?.pane_id ?? existingReceipt?.pane_id ?? record.pane_id;
        const explicitPane = target.pane_id !== undefined && target.pane_id.trim() !== "" ? target.pane_id : undefined;
        const fixedPane = savedPane ?? explicitPane;
        let paneId: string | null = fixedPane ?? preflight.pane_id ?? null;
        let session: TeamDispatchSession | undefined = existingSession;
        let action: "reused" | "created" = existingSession?.action ?? "reused";
        let createProgress = false;
        const branchDeadline = Date.now() + this.dispatchTimeoutMs;
        const ensureSession = (pane: string, act: "reused" | "created"): TeamDispatchSession =>
          this.sessionFromProvisioned(pane, target, executor, act)?.session ?? {
            pane_id: pane, session_id: pane, machine: target.machine, workspace: target.workspace,
            ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
            agent_id: target.agent_id ?? executor?.agent_id ?? "", action: act,
          };
        const persistProvisioned = (pane: string, sess: TeamDispatchSession): void => {
          if (key === undefined) return;
          receipts[key] = { state: "provisioned", pane_id: pane, session: sess, at: iso() };
          this.save();
        };
        const failProvision = async (code: string, message: string, retryable: boolean, currentSession?: TeamDispatchSession): Promise<void> => {
          this.addProgress(taskId, dispatchId, { stage: "failed", state: "failed", code, message });
          await this.failRecord(taskId, dispatchId, code, message, target, retryable, preflight, currentSession ?? session);
        };

        if (paneId !== null) {
          if (session === undefined) session = ensureSession(paneId, existingSession?.action ?? (savedPane !== undefined ? "reused" : "reused"));
          action = session.action;
          if (action === "created") {
            persistProvisioned(paneId, session);
            if (!hold(this.reservationKey(target, paneId))) {
              await failProvision("session_busy", `会话 ${paneId} 正被其他任务占用`, true, session);
              return;
            }
            this.addProgress(taskId, dispatchId, { stage: "create", state: "done", message: `继续使用已创建会话 ${paneId}` });
            createProgress = true;
          } else {
            const validation = this.validatePaneLocal(paneId, validationTarget, "reused");
            if (!validation.ok) {
              persistProvisioned(paneId, session);
              await failProvision(validation.code, validation.message, failureInfo(validation.code).retryable, session);
              return;
            }
            persistProvisioned(paneId, session);
            if (!hold(this.reservationKey(target, paneId))) {
              await failProvision("session_busy", `会话 ${paneId} 正被其他任务占用`, true, session);
              return;
            }
            this.addProgress(taskId, dispatchId, { stage: "create", state: "done", message: `使用会话 ${paneId}` });
            createProgress = true;
          }
        } else if (executor !== undefined && contextAllowsReuse) {
          const idle = this.sender.idlePane(target.workspace_id ?? executor.workspace_id, target.workspace, agentId ?? executor.agent_id);
          if (idle !== null) {
            const candidate = ensureSession(idle, "reused");
            const validation = this.validatePaneLocal(idle, validationTarget, "reused");
            if (!validation.ok) {
              persistProvisioned(idle, candidate);
              await failProvision(validation.code, validation.message, failureInfo(validation.code).retryable, candidate);
              return;
            }
            paneId = idle;
            action = "reused";
            session = candidate;
            persistProvisioned(idle, session);
            if (!hold(this.reservationKey(target, idle))) {
              await failProvision("session_busy", `会话 ${idle} 正被其他任务占用`, true, session);
              return;
            }
            this.addProgress(taskId, dispatchId, { stage: "create", state: "done", message: `复用空闲会话 ${idle}` });
            createProgress = true;
          }
        }
        if (paneId === null) {
          if (executor !== undefined && contextAllowsNew && this.sender.createSession !== undefined) {
            const createKey = `local:create\0${target.machine_id ?? target.machine}\0${target.workspace_id ?? executor.workspace_id ?? target.workspace}\0${agentId ?? executor.agent_id}`;
            if (!hold(createKey)) {
              await failProvision("session_busy", `目标 ${target.machine}/${target.workspace} 正在创建 ${agentId ?? executor.agent_id} 会话`, true);
              return;
            }
            this.addProgress(taskId, dispatchId, { stage: "create", state: "in_progress", message: `在 ${target.machine}/${target.workspace} 创建 ${agentId ?? executor.agent_id} 会话` });
            createProgress = true;
            if (key !== undefined) {
              receipts[key] = { state: "creating", at: iso() };
              this.save();
            }
            let created: TeamSessionProvisioned | string | null = null;
            try {
              const targetModel = target.model ?? executor.model;
              if (!launch.ok) {
                await failProvision("preflight_failed", `启动配置无效：${launch.error}`, false);
                return;
              }
              created = await this.sender.createSession(
                target.workspace_id ?? executor.workspace_id,
                target.workspace,
                executor.name,
                launch.command,
                {
                  machine: target.machine,
                  ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
                  workspace: target.workspace,
                  ...((target.workspace_id ?? executor.workspace_id) === undefined ? {} : { workspace_id: target.workspace_id ?? executor.workspace_id }),
                  agent_id: agentId ?? executor.agent_id,
                  ...(targetModel === undefined || targetModel === "" ? {} : { model: targetModel }),
                  target,
                  timeout_ms: Math.max(100, Math.min(this.readyTimeoutMs, branchDeadline - Date.now() - 500)),
                },
              );
            } catch (error) {
              created = { pane_id: "", error: error instanceof Error ? error.message : String(error), code: "session_create_failed" };
            }
            const provisioned = this.sessionFromProvisioned(created, target, executor, "created");
            if (provisioned === null) {
              if (key !== undefined) { delete receipts[key]; this.save(); }
              const createdObject = typeof created === "object" && created !== null ? created : null;
              const detail = createdObject?.error === undefined ? "" : `：${createdObject.error}`;
              const code = createdObject?.code ?? "session_create_failed";
              const message = `无法在 ${target.machine}/${target.workspace} 创建 ${agentId ?? executor.agent_id} 会话${detail}`;
              this.addProgress(taskId, dispatchId, { stage: "create", state: "failed", code, message });
              await this.failRecord(taskId, dispatchId, code, message, target, failureInfo(code).retryable, preflight);
              return;
            }
            paneId = provisioned.session.pane_id;
            session = provisioned.session;
            action = "created";
            this.setRecordSession(taskId, dispatchId, session);
            persistProvisioned(paneId, session);
            this.addProgress(taskId, dispatchId, { stage: "create", state: "done", message: `已创建会话 ${paneId}` });
            const createdObject = provisioned.created;
            if (createdObject?.error !== undefined && createdObject.code !== "session_not_ready") {
              const code = createdObject.code ?? "session_create_failed";
              const message = createdObject.error;
              this.addProgress(taskId, dispatchId, { stage: "create", state: "failed", code, message });
              await this.failRecord(taskId, dispatchId, code, message, target, failureInfo(code).retryable, preflight, session);
              return;
            }
            if (!hold(this.reservationKey(target, paneId))) {
              await failProvision("session_busy", `会话 ${paneId} 正被其他任务占用`, true, session);
              return;
            }
          } else {
            const message = `工作区 ${target.workspace} 没有可用的 ${executor?.agent_id ?? agentId ?? "Agent"} 会话`;
            await failProvision("session_missing", message, false);
            return;
          }
        }
        if (paneId === null) {
          await failProvision("session_missing", `工作区 ${target.workspace} 没有可用的 ${executor?.agent_id ?? agentId ?? "Agent"} 会话`, false);
          return;
        }
        if (session === undefined) session = ensureSession(paneId, action);
        persistProvisioned(paneId, session);
        this.setRecordSession(taskId, dispatchId, session);
        if (!createProgress) this.addProgress(taskId, dispatchId, { stage: "create", state: "done", message: `使用会话 ${paneId}` });
        this.addProgress(taskId, dispatchId, {
          stage: "ready", state: "in_progress",
          message: action === "created" ? `等待会话 ${paneId} 中的 Agent 就绪` : `检查会话 ${paneId} 是否就绪`,
        });
        const readyBudget = Math.max(0, Math.min(this.readyTimeoutMs, branchDeadline - Date.now()));
        const ready = await this.waitForPaneReady(paneId, validationTarget, action, readyBudget);
        if (!ready) {
          const check = this.validatePaneLocal(paneId, validationTarget, action);
          if (!check.ok && check.code === "session_mismatch") await failProvision("session_mismatch", check.message, false, session);
          else await failProvision("session_not_ready", `会话 ${paneId} 中的 Agent 未在超时内就绪`, true, session);
          return;
        }
        const identity = this.validatePaneLocal(paneId, validationTarget, action);
        if (!identity.ok) {
          const code = identity.code === "session_mismatch" ? "session_mismatch" : identity.code;
          await failProvision(code, identity.message, failureInfo(code).retryable, session);
          return;
        }
        this.addProgress(taskId, dispatchId, { stage: "ready", state: "done", message: `会话 ${paneId} 已就绪` });
        if ((target.model?.trim() ?? "") !== "") {
          const modelResult = await this.ensureModelForTarget(target, paneId);
          if (!modelResult.ok) {
            await failProvision(modelResult.code, modelResult.message, failureInfo(modelResult.code).retryable, session);
            return;
          }
        }
        const finalValidation = this.validatePaneLocal(paneId, validationTarget, action);
        if (!finalValidation.ok) {
          const code = finalValidation.code;
          await failProvision(code, finalValidation.message, failureInfo(code).retryable, session);
          return;
        }
        const remaining = branchDeadline - Date.now();
        if (remaining <= 0) {
          await failProvision("session_not_ready", "派发预算在发送前耗尽", true, session);
          return;
        }
        this.addProgress(taskId, dispatchId, { stage: "deliver", state: "in_progress", message: `投递任务到会话 ${paneId}` });
        receipts[key] = { state: "sending", pane_id: paneId, session, at: iso() };
        this.save();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        try {
          const timeout = new Promise<{ ok: false; code: string; retryable: boolean; reason: string }>((resolve) => {
            timer = setTimeout(() => { timedOut = true; resolve({ ok: false, code: "delivery_timeout", retryable: true, reason: `local send timed out after ${Math.max(1, remaining)}ms (outcome unknown)` }); }, Math.max(1, remaining));
            (timer as { unref?: () => void }).unref?.();
          });
          const sent = await Promise.race([
            this.sender.send(paneId, prompt).catch((error) => ({ ok: false as const, code: "delivery_unknown", retryable: true, reason: error instanceof Error ? error.message : String(error) })),
            timeout,
          ]);
          if (timer !== undefined) clearTimeout(timer);
          if (sent.ok) {
            receipts[key] = { state: "sent", pane_id: paneId, session, at: iso() };
            this.save();
            this.addProgress(taskId, dispatchId, { stage: "deliver", state: "done", message: `已投递到会话 ${paneId}` });
            this.addProgress(taskId, dispatchId, { stage: "started", state: "done", message: `执行已开始：${paneId}` });
            this.completeRecord(taskId, dispatchId, paneId, preflight, false, session);
            return;
          }
          const code = sent.code ?? "delivery_failed";
          const ambiguous = timedOut || code === "delivery_timeout" || code === "delivery_unknown";
          receipts[key] = ambiguous
            ? { state: "unknown", pane_id: paneId, session, at: iso() }
            : { state: "provisioned", pane_id: paneId, session, at: iso() };
          this.save();
          const retryable = sent.retryable ?? failureInfo(code).retryable;
          this.addProgress(taskId, dispatchId, { stage: "deliver", state: "failed", code, message: sent.reason ?? "发送失败" });
          await this.failRecord(taskId, dispatchId, code, sent.reason ?? "发送失败", target, retryable, preflight, session);
        } catch (error) {
          if (timer !== undefined) clearTimeout(timer);
          receipts[key] = { state: "unknown", pane_id: paneId, session, at: iso() };
          this.save();
          const message = error instanceof Error ? error.message : String(error);
          this.addProgress(taskId, dispatchId, { stage: "deliver", state: "failed", code: "delivery_unknown", message });
          await this.failRecord(taskId, dispatchId, "delivery_unknown", message, target, true, preflight, session);
        }
        return;
      }

      // Cross-PC dispatch: remote-send remembers the idempotency key on the peer as well and provisions there when allowed.
      const existingReceipt = receipts[key];
      if (existingReceipt?.state === "sent") {
        this.addProgress(taskId, dispatchId, { stage: "deliver", state: "done", message: `已投递到远端会话 ${existingReceipt.pane_id ?? record.pane_id ?? ""}（幂等去重）` });
        this.addProgress(taskId, dispatchId, { stage: "started", state: "done", message: `执行已开始：${existingReceipt.pane_id ?? record.pane_id ?? ""}` });
        this.completeRecord(taskId, dispatchId, existingReceipt.pane_id ?? record.pane_id, preflight, true, existingReceipt.session ?? record.session);
        return;
      }
      if (existingReceipt?.state === "unknown" || existingReceipt?.state === "sending") {
        const failure = this.makeFailure("delivery_unknown", "上一次远端投递结果不确定；为避免重复执行，请确认后可显式新尝试重发。", target, false);
        this.addProgress(taskId, dispatchId, { stage: "deliver", state: "failed", code: "delivery_unknown", message: failure.message });
        this.finishRecord(taskId, dispatchId, {
          state: "needs_action", finished_at: iso(), failure, preflight,
          ...(existingReceipt?.session === undefined && record.session === undefined ? {} : { session: existingReceipt?.session ?? record.session }),
        });
        this.logActivity(taskId, "dispatch_unknown", `目标 ${target.machine}/${target.workspace} 远端投递结果不确定，已阻止自动重复发送`);
        const current = this.task(taskId);
        if (current !== undefined) this.replace(this.deriveTask(current));
        return;
      }
      if (existingReceipt?.state === "creating" && existingReceipt.pane_id === undefined && existingReceipt.session === undefined) {
        const failure = this.makeFailure("delivery_unknown", "上一次远端会话准备结果不确定；为避免重复创建，请显式新尝试或人工确认。", target, false);
        this.addProgress(taskId, dispatchId, { stage: "create", state: "failed", code: "delivery_unknown", message: failure.message });
        this.finishRecord(taskId, dispatchId, { state: "needs_action", finished_at: iso(), failure, preflight });
        const current = this.task(taskId);
        if (current !== undefined) this.replace(this.deriveTask(current));
        return;
      }
      if (executor === undefined) {
        await this.failRecord(taskId, dispatchId, "agent_unknown", `舰队 ${target.executor_id} 已不在团队中`, target, false, preflight);
        return;
      }
      const isPrimaryTarget = target.executor_id === plan.executor_id && target.machine === plan.machine && target.workspace === plan.workspace;
      const effectivePolicy = (isPrimaryTarget ? plan.session_policy : undefined) ?? executor.session_policy ?? "create";
      const localAllowsReuse = effectivePolicy !== "create"
        && (executor.session_policy === "reuse_idle" || team?.preferences.reuse_idle_session === true);
      const localAllowsNew = effectivePolicy === "create" || executor.session_policy === "create"
        || (team?.preferences.allow_new_session ?? true);
      const launch = formatShellCommand(
        (isPrimaryTarget ? plan.start_command : undefined) ?? executor.start_command,
        isPrimaryTarget ? plan.launch_args : undefined, process.platform);
      if (!launch.ok) {
        await this.failRecord(taskId, dispatchId, "preflight_failed", `启动配置无效：${launch.error}`, target, false, preflight);
        return;
      }
      const existingSession = record.session ?? existingReceipt?.session;
      const savedPane = existingSession?.pane_id ?? existingReceipt?.pane_id ?? record.pane_id;
      const explicitPane = target.pane_id !== undefined && target.pane_id.trim() !== "" ? target.pane_id : undefined;
      const fixedPane = savedPane ?? explicitPane;
      let paneId: string | null = fixedPane ?? preflight.pane_id ?? null;
      let action: "reused" | "created" = existingSession?.action ?? "reused";
      let session: TeamDispatchSession | undefined = existingSession;
      const ensureSession = (pane: string, act: "reused" | "created"): TeamDispatchSession =>
        this.sessionFromProvisioned(pane, target, executor, act)?.session ?? {
          pane_id: pane, session_id: pane, machine: target.machine, workspace: target.workspace,
          ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
          agent_id: target.agent_id ?? executor.agent_id, action: act,
        };
      const persistProvisioned = (pane: string, sess: TeamDispatchSession): void => {
        if (key === undefined) return;
        receipts[key] = { state: "provisioned", pane_id: pane, session: sess, at: iso() };
        this.save();
      };
      const retainedCreatedSession = existingSession?.action === "created";
      if (paneId !== null) {
        if (session === undefined) session = ensureSession(paneId, existingSession?.action ?? "reused");
        action = session.action;
        persistProvisioned(paneId, session);
        this.setRecordSession(taskId, dispatchId, session);
        if (!hold(this.reservationKey(target, paneId))) {
          this.addProgress(taskId, dispatchId, { stage: "ready", state: "failed", code: "session_busy", message: `会话 ${paneId} 正被其他任务占用` });
          await this.failRecord(taskId, dispatchId, "session_busy", `会话 ${paneId} 正被其他任务占用`, target, true, preflight, session);
          return;
        }
        if (!retainedCreatedSession) {
          if ((target.model?.trim() ?? "") !== "") {
            const modelResult = await this.ensureModelForTarget(target, paneId);
            if (!modelResult.ok) {
              this.addProgress(taskId, dispatchId, { stage: "ready", state: "failed", code: modelResult.code, message: modelResult.message });
              await this.failRecord(taskId, dispatchId, modelResult.code, modelResult.message, target, failureInfo(modelResult.code).retryable, preflight, session);
              return;
            }
          }
          const recheck = await this.preflightForTask(task, plan, { ...target, pane_id: paneId });
          if (!recheck.ok) {
            const code = recheck.code ?? "preflight_failed";
            const retryable = recheck.retryable ?? failureInfo(code).retryable;
            this.addProgress(taskId, dispatchId, { stage: "ready", state: "failed", code, message: recheck.message ?? "发送前预检失败" });
            await this.failRecord(taskId, dispatchId, code, recheck.message ?? "发送前预检失败", target, retryable, recheck, session);
            return;
          }
        }
        this.addProgress(taskId, dispatchId, { stage: "create", state: "done", message: action === "created" ? `继续使用已准备会话 ${paneId}` : `使用远端会话 ${paneId}` });
      } else {
        this.addProgress(taskId, dispatchId, { stage: "create", state: "in_progress", message: `在 ${target.machine}/${target.workspace} 准备 ${agentId ?? executor.agent_id} 会话` });
      }
      receipts[key] = { state: "sending", ...(paneId === null ? {} : { pane_id: paneId }), ...(session === undefined ? {} : { session }), at: iso() };
      this.save();
      const sent = await this.sendToMember(
        {
          ...executor,
          machine: target.machine,
          ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
          ...(paneId === null ? {} : { pane_id: paneId }),
          ...((target.workspace_id ?? executor.workspace_id) === undefined ? {} : { workspace_id: target.workspace_id ?? executor.workspace_id }),
          workspace: target.workspace,
          model: target.model ?? executor.model,
          agent_id: agentId ?? executor.agent_id,
          ...(launch.command === undefined ? {} : { start_command: launch.command }),
          allow_reuse_idle: localAllowsReuse,
          allow_new_session: localAllowsNew,
          session_policy: effectivePolicy,
        },
        prompt,
        key,
      );
      if (!sent.ok) {
        const code = sent.code ?? "delivery_failed";
        const ambiguous = code === "delivery_unknown" || code === "delivery_timeout";
        const returnedPane = sent.pane_id ?? paneId ?? undefined;
        const returnedSession = sent.session ?? session ?? (returnedPane === undefined ? undefined : ensureSession(returnedPane, action));
        if (returnedSession !== undefined) this.setRecordSession(taskId, dispatchId, returnedSession);
        if (key !== undefined) {
          if (ambiguous) {
            receipts[key] = { state: "unknown", ...(returnedPane === undefined ? {} : { pane_id: returnedPane }), ...(returnedSession === undefined ? {} : { session: returnedSession }), at: iso() };
          } else if (returnedPane !== undefined || returnedSession !== undefined) {
            receipts[key] = { state: "provisioned", ...(returnedPane === undefined ? {} : { pane_id: returnedPane }), ...(returnedSession === undefined ? {} : { session: returnedSession }), at: iso() };
          } else {
            delete receipts[key];
          }
          this.save();
        }
        const message = sent.reason ?? "目标机器派发失败";
        if (returnedSession === undefined && returnedPane === undefined) {
          this.addProgress(taskId, dispatchId, { stage: "create", state: "failed", code, message });
        } else {
          this.addProgress(taskId, dispatchId, { stage: "create", state: "done", message: `远端会话 ${returnedPane ?? returnedSession?.pane_id ?? ""} 已准备` });
          this.addProgress(taskId, dispatchId, { stage: "ready", state: "failed", code, message });
        }
        const retryable = sent.retryable ?? failureInfo(code).retryable;
        await this.failRecord(taskId, dispatchId, code, message, target, retryable, preflight, returnedSession);
        return;
      }
      const successPane = sent.pane_id ?? paneId ?? sent.session?.pane_id ?? undefined;
      const successSession = sent.session ?? session ?? (successPane === undefined ? undefined : ensureSession(successPane, sent.reused === true ? "reused" : "created"));
      if (successSession !== undefined) this.setRecordSession(taskId, dispatchId, successSession);
      if (key !== undefined) {
        receipts[key] = {
          state: "sent",
          ...(successPane === undefined ? {} : { pane_id: successPane }),
          ...(successSession === undefined ? {} : { session: successSession }),
          at: iso(),
        };
        this.save();
      }
      this.addProgress(taskId, dispatchId, {
        stage: "create", state: "done",
        message: sent.reused === true ? `复用远端会话 ${successPane ?? ""}` : `已准备远端会话 ${successPane ?? ""}`,
      });
      this.addProgress(taskId, dispatchId, { stage: "ready", state: "done", message: `目标会话 ${successPane ?? ""} 已就绪` });
      this.addProgress(taskId, dispatchId, { stage: "deliver", state: "done", message: `已投递给 ${target.machine}` });
      this.addProgress(taskId, dispatchId, { stage: "started", state: "done", message: `执行已开始：${successPane ?? ""}` });
      this.completeRecord(taskId, dispatchId, successPane, preflight, sent.duplicate === true, successSession);
    } finally {
      for (const item of held.reverse()) this.releasePane(item.key, item.owner);
    }
  }

  private async failRecord(taskId: string, dispatchId: string, code: string, message: string, target: TeamDispatchTarget, retryable: boolean, preflight?: TeamPreflightResult, session?: TeamDispatchSession): Promise<void> {
    const failure = this.makeFailure(code, message, target, retryable);
    this.finishRecord(taskId, dispatchId, {
      state: retryable ? "retryable_failed" : "needs_action",
      finished_at: iso(), failure,
      ...(session === undefined ? {} : { session }),
      ...(preflight === undefined ? {} : { preflight }),
    });
    this.logActivity(taskId, "dispatch_failed", `目标 ${target.machine}/${target.workspace} 派发失败：${message}`);
    const current = this.task(taskId);
    if (current !== undefined) this.replace(this.deriveTask(current));
  }

  private completeRecord(taskId: string, dispatchId: string, paneId: string | undefined, preflight: TeamPreflightResult, duplicate: boolean, session?: TeamDispatchSession): void {
    const task = this.task(taskId);
    if (task === undefined) return;
    const record = task.dispatch_records?.find((item) => item.dispatch_id === dispatchId);
    if (record === undefined) return;
    const resolvedPane = paneId ?? session?.pane_id ?? record.pane_id;
    const existingSession: TeamDispatchSession | undefined = record.session;
    const resolvedSession: TeamDispatchSession | undefined = session ?? existingSession ?? (resolvedPane === undefined ? undefined : {
      pane_id: resolvedPane,
      session_id: resolvedPane,
      machine: record.target.machine,
      workspace: record.target.workspace,
      ...(record.target.workspace_id === undefined ? {} : { workspace_id: record.target.workspace_id }),
      agent_id: record.target.agent_id ?? "agent",
      action: "reused",
      ready_at: iso(),
    });
    this.finishRecord(taskId, dispatchId, {
      state: "succeeded",
      finished_at: iso(),
      ...(resolvedPane === undefined ? {} : { pane_id: resolvedPane }),
      ...(resolvedSession === undefined ? {} : { session: resolvedSession }),
      failure: null,
      preflight,
    });
    this.logActivity(taskId, "dispatched", `目标 ${record.target.machine}/${record.target.workspace} 派发成功${duplicate ? "（幂等去重命中，未重复执行）" : ""}${resolvedPane === undefined ? "" : `，会话 ${resolvedPane}`}`);
    const current = this.task(taskId);
    if (current !== undefined) this.replace(this.deriveTask(current));
  }

  /** Retry only failed/pending targets, optionally changing executor/machine/workspace/model for user-chosen targets. */
  retryDispatch(id: string, override: {
    target_id?: string | undefined; executor_id?: string | undefined; machine?: string | undefined; machine_id?: string | undefined;
    workspace?: string | undefined; workspace_id?: string | undefined; pane_id?: string | undefined; model?: string | undefined;
    new_attempt?: boolean | undefined;
  } = {}): Promise<TeamOutcome<TeamTask>> {
    return this.withDispatchLock(id, () => this.retryDispatchInner(id, override));
  }

  private async retryDispatchInner(id: string, override: {
    target_id?: string | undefined; executor_id?: string | undefined; machine?: string | undefined; machine_id?: string | undefined;
    workspace?: string | undefined; workspace_id?: string | undefined; pane_id?: string | undefined; model?: string | undefined;
    new_attempt?: boolean | undefined;
  }): Promise<TeamOutcome<TeamTask>> {
    const task = this.task(id);
    if (task === undefined) return fail(404, "task_unknown", `Unknown task ${id}`);
    if (task.state === "dispatching") return { ok: true, value: task };
    if (task.state === "dispatched") return { ok: true, value: task };
    if (task.plan === null || task.confirmed_version === null || task.confirmed_version !== task.plan.version) {
      return fail(409, "not_confirmed", "Confirm the completed plan before dispatching");
    }
    const plan = task.plan;
    if (plan.requirement_id !== task.id || plan.requirement_version !== (task.version ?? 1)) {
      return fail(409, "version_mismatch", `Plan version does not match requirement ${task.id} v${task.version ?? 1}; ask the coordinator to resubmit`);
    }
    const team = this.doc.teams.find((item) => item.id === task.team_id);
    let records = task.dispatch_records !== undefined && task.dispatch_records.length > 0
      ? [...task.dispatch_records]
      : this.planTargets(task, plan).map((target) => this.newRecord(task, plan, target));
    const failed = records.filter((record) => record.state !== "succeeded");
    if (failed.length === 0) return { ok: true, value: task };
    const requestedTarget = override.target_id;
    if (requestedTarget !== undefined && !failed.some((record) => record.target_id === requestedTarget || record.dispatch_id === requestedTarget)) {
      return fail(404, "target_unknown", `No failed dispatch target ${requestedTarget} on ${id}`);
    }
    const hasOverride = override.executor_id !== undefined || override.machine !== undefined || override.machine_id !== undefined
      || override.workspace !== undefined || override.workspace_id !== undefined || override.pane_id !== undefined
      || override.model !== undefined || override.new_attempt === true;
    if (requestedTarget === undefined && failed.length > 1 && hasOverride) {
      return fail(400, "target_required", "Multiple targets failed; pass target_id to change or retry one target at a time");
    }
    const selected = requestedTarget === undefined
      ? failed
      : failed.filter((record) => record.target_id === requestedTarget || record.dispatch_id === requestedTarget);
    const now = iso();
    const changedTargetIds: string[] = [];
    const updatedRecords: TeamDispatchRecord[] = [];
    for (const record of records) {
      if (!selected.some((item) => item.dispatch_id === record.dispatch_id)) { updatedRecords.push(record); continue; }
      let nextTarget: TeamDispatchTarget = record.target;
      if (hasOverride && (override.executor_id !== undefined || override.machine !== undefined || override.machine_id !== undefined
        || override.workspace !== undefined || override.workspace_id !== undefined || override.pane_id !== undefined
        || override.model !== undefined)) {
        const nextExecutorId = override.executor_id ?? record.target.executor_id;
        const nextExecutorCfg = team?.executors.find((member) => member.id === nextExecutorId);
        const nextWorkspace = override.workspace ?? record.target.workspace;
        const workspaceChanged = nextWorkspace !== record.target.workspace
          || (override.workspace_id !== undefined && override.workspace_id !== record.target.workspace_id);
        const nextWorkspaceId = override.workspace_id ?? (workspaceChanged
          ? (nextExecutorCfg !== undefined && nextExecutorCfg.workspace === nextWorkspace ? nextExecutorCfg.workspace_id : undefined)
          : (override.executor_id !== undefined && nextExecutorCfg?.workspace === nextWorkspace && nextExecutorCfg.workspace_id !== undefined
            ? nextExecutorCfg.workspace_id : record.target.workspace_id));
        const nextMachine = override.machine ?? (override.executor_id !== undefined ? (nextExecutorCfg?.machine ?? record.target.machine) : record.target.machine);
        const machineChanged = nextMachine !== record.target.machine
          || (override.machine_id !== undefined && override.machine_id !== record.target.machine_id);
        const nextMachineId = override.machine_id ?? (override.executor_id !== undefined
          ? nextExecutorCfg?.machine_id
          : (machineChanged ? undefined : record.target.machine_id));
        const authorized = this.validateTargetAuthorization(team, {
          executor_id: nextExecutorId, machine: nextMachine, workspace: nextWorkspace,
          ...(nextMachineId === undefined ? {} : { machine_id: nextMachineId }),
          ...(nextWorkspaceId === undefined ? {} : { workspace_id: nextWorkspaceId }),
        });
        if (!authorized.ok) return authorized;
        const executor = authorized.value;
        const executorChanged = executor.id !== record.target.executor_id;
        const paneChanged = override.pane_id !== undefined;
        const paneId = paneChanged ? (override.pane_id!.trim() === "" ? undefined : override.pane_id)
          : (executorChanged || workspaceChanged || machineChanged ? undefined : record.target.pane_id);
        const model = override.model !== undefined ? (override.model.trim() === "" ? undefined : override.model.trim()) : record.target.model;
        nextTarget = {
          target_id: record.target_id,
          executor_id: executor.id,
          agent_id: executor.agent_id,
          machine: executor.machine,
          ...(executor.machine_id === undefined ? {} : { machine_id: executor.machine_id }),
          workspace: nextWorkspace,
          ...(nextWorkspaceId === undefined ? {} : { workspace_id: nextWorkspaceId }),
          ...(paneId === undefined ? {} : { pane_id: paneId }),
          ...(model === undefined ? {} : { model }),
        };
        const changed = nextTarget.executor_id !== record.target.executor_id
          || nextTarget.agent_id !== record.target.agent_id
          || nextTarget.machine !== record.target.machine
          || nextTarget.machine_id !== record.target.machine_id
          || nextTarget.workspace !== record.target.workspace
          || nextTarget.workspace_id !== record.target.workspace_id
          || nextTarget.pane_id !== record.target.pane_id
          || nextTarget.model !== record.target.model;
        if (changed) changedTargetIds.push(record.target_id);
      }
      {
        const authorized = this.validateTargetAuthorization(team, nextTarget);
        if (!authorized.ok) return authorized;
      }
      const targetChanged = nextTarget.executor_id !== record.target.executor_id
        || nextTarget.agent_id !== record.target.agent_id
        || nextTarget.machine !== record.target.machine
        || nextTarget.machine_id !== record.target.machine_id
        || nextTarget.workspace !== record.target.workspace
        || nextTarget.workspace_id !== record.target.workspace_id
        || nextTarget.pane_id !== record.target.pane_id
        || nextTarget.model !== record.target.model;
      // A model-only change is not a new delivery identity: it must keep the
      // idempotency key so an uncertain prior delivery stays deduplicated.
      const identityChanged = nextTarget.executor_id !== record.target.executor_id
        || nextTarget.agent_id !== record.target.agent_id
        || nextTarget.machine !== record.target.machine
        || nextTarget.machine_id !== record.target.machine_id
        || nextTarget.workspace !== record.target.workspace
        || nextTarget.workspace_id !== record.target.workspace_id
        || nextTarget.pane_id !== record.target.pane_id;
      const unknownOutcome = this.doc.delivery_receipts?.[record.idempotency_key]?.state === "unknown"
        || record.failure?.code === "delivery_unknown";
      if (unknownOutcome && identityChanged && override.new_attempt !== true) {
        return fail(409, "new_attempt_required",
          "上一次投递结果不确定；改换目标会轮换幂等键并可能重复执行，须由用户确认后显式 new_attempt 重发");
      }
      const rotateKey = identityChanged || override.new_attempt === true;
      const nextAttempt = record.attempt + 1;
      const idempotencyKey = rotateKey
        ? `dispatch:${record.dispatch_id}:a${nextAttempt}:${randomUUID().slice(0, 8)}`
        : record.idempotency_key;
      updatedRecords.push(this.applyRecordPatch(record, {
        target: nextTarget,
        idempotency_key: idempotencyKey,
        attempt: nextAttempt,
        state: "pending",
        started_at: now,
        updated_at: now,
        finished_at: null,
        failure: null,
        progress: null,
        ...(targetChanged ? { session: null, pane_id: null } : {}),
      }));
      if (targetChanged || override.new_attempt === true) {
        // Explicit new attempt after an uncertain outcome gets a fresh delivery key, never automatic.
        if (override.new_attempt === true && this.doc.delivery_receipts?.[record.idempotency_key]?.state === "unknown") {
          delete this.doc.delivery_receipts[record.idempotency_key];
        }
      }
    }
    if (changedTargetIds.length > 0) {
      // Keep the confirmed version; only update target fields so a single failed target can recover in place.
      const primaryTarget = updatedRecords.find((record) => record.target_id === "t1")?.target;
      let nextPlan: TeamTaskPlan = plan;
      if (primaryTarget !== undefined) {
        const planTargetFrom = (record: TeamDispatchRecord): TeamPlanTarget => ({
          executor_id: record.target.executor_id,
          machine: record.target.machine,
          workspace: record.target.workspace,
          ...(record.target.machine_id === undefined ? {} : { machine_id: record.target.machine_id }),
          ...(record.target.workspace_id === undefined ? {} : { workspace_id: record.target.workspace_id }),
          ...(record.target.pane_id === undefined ? {} : { pane_id: record.target.pane_id }),
          ...(record.target.model === undefined ? {} : { model: record.target.model }),
        });
        const executorChanged = primaryTarget.executor_id !== plan.executor_id;
        nextPlan = {
          ...plan,
          executor_id: primaryTarget.executor_id, machine: primaryTarget.machine, workspace: primaryTarget.workspace,
          version: plan.version,
          // Launch overrides were chosen for the old executor; drop them on executor change.
          ...(primaryTarget.machine_id === undefined ? {} : { machine_id: primaryTarget.machine_id }),
          ...(primaryTarget.workspace_id === undefined ? {} : { workspace_id: primaryTarget.workspace_id }),
          ...(primaryTarget.pane_id === undefined ? {} : { pane_id: primaryTarget.pane_id }),
          ...(primaryTarget.model === undefined ? {} : { model: primaryTarget.model }),
          ...(plan.requirement_id === undefined ? {} : { requirement_id: plan.requirement_id }),
          ...(plan.requirement_version === undefined ? {} : { requirement_version: plan.requirement_version }),
          ...(plan.targets === undefined ? {} : {
            targets: plan.targets.map((target, index) => {
              const record = updatedRecords.find((item) => item.target_id === (target.target_id ?? `t${index + 1}`));
              if (record === undefined) {
                return {
                  executor_id: target.executor_id, machine: target.machine, workspace: target.workspace,
                  ...(target.target_id === undefined ? {} : { target_id: target.target_id }),
                  ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
                  ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
                  ...(target.pane_id === undefined ? {} : { pane_id: target.pane_id }),
                  ...(target.model === undefined ? {} : { model: target.model }),
                };
              }
              return {
                ...planTargetFrom(record),
                ...(target.target_id === undefined ? {} : { target_id: target.target_id }),
              };
            }),
          }),
        };
        // exactOptionalPropertyTypes: clear stale optional fields explicitly.
        const mutable = nextPlan as unknown as Record<string, unknown>;
        if (primaryTarget.machine_id === undefined) delete mutable["machine_id"];
        if (primaryTarget.workspace_id === undefined) delete mutable["workspace_id"];
        if (primaryTarget.pane_id === undefined) delete mutable["pane_id"];
        if (primaryTarget.model === undefined) delete mutable["model"];
        if (executorChanged) {
          if (primaryTarget.agent_id === undefined) delete mutable["agent_id"];
          else mutable["agent_id"] = primaryTarget.agent_id;
          delete mutable["session_policy"];
          delete mutable["start_command"];
          delete mutable["launch_args"];
          delete mutable["env_ref"];
        }
      }
      const next: TeamTask = {
        ...task,
        plan: nextPlan,
        dispatch_records: updatedRecords,
        state: "dispatching",
        note: null,
        updated_at: now,
        activity: [...(task.activity ?? []), { at: now, kind: "dispatch_retry", text: `用户修改目标 ${changedTargetIds.join(", ")} 后重试，确认版本保持 v${plan.version}` }].slice(-60),
      };
      this.replace(next);
    } else {
      const next: TeamTask = {
        ...task,
        dispatch_records: updatedRecords,
        state: "dispatching",
        note: null,
        updated_at: now,
        activity: [...(task.activity ?? []), { at: now, kind: "dispatch_retry", text: `重试失败目标：${selected.map((record) => record.target_id).join(", ")}` }].slice(-60),
      };
      this.replace(next);
    }
    const result = await this.runDispatchRecords(id, plan, selected.map((record) => record.dispatch_id));
    this.logActivitySafely(id, "retry_result", result.state === "dispatched" ? "所有目标已派发成功" : "部分目标仍需处理");
    return { ok: true, value: this.task(id) ?? result };
  }

  private logActivitySafely(id: string, kind: string, text: string): void {
    try { this.logActivity(id, kind, text); } catch { /* best effort */ }
  }

  private executorPrompt(task: TeamTask, plan: TeamTaskPlan): string {
    return [
      `[Ovis 舰队成员注入包] 你是团队需求 ${task.id}（第 ${task.version ?? 1} 版）的舰队成员。这是独立需求，与其他需求无关。`,
      `原始需求：${task.requirement}`,
      ...(plan.model ? [`目标模型（按执行环境支持情况应用）：${plan.model}`] : []),
      ...(plan.thinking_level ? [`思考等级：${plan.thinking_level}`] : []),
      ...(plan.purpose ? [`舰队成员用途：${plan.purpose}`] : []),
      ...(plan.env_ref ? [`环境配置引用：${plan.env_ref}`] : []),
      `验收要求：${plan.acceptance.join("；") || "见执行提示词"}`,
      `回报方式：用 ovis report "简短内容" --requirement ${task.id} 只汇报项目进展或是否解决；已解决写 PR 编号和真实下一步（如审核 PR），涉及部署写清部署到哪台机器/环境和完成的工作；需要用户决策用 --type decision --action。没有建议就不要加 --next，--link 只附真实链接，不要强行关联无关内容。同一需求单只保留一条通知，后续直接更新，不重复发送多条；不要只在会话里说。`,
      `--- 执行提示词 ---`,
      plan.prompt,
    ].join("\n");
  }

  private replace(task: TeamTask): void {
    const at = this.doc.tasks.findIndex((item) => item.id === task.id);
    const previous = at >= 0 ? this.doc.tasks[at]?.state : undefined;
    if (at >= 0) this.doc.tasks[at] = task;
    this.save();
    if (task.state === "needs_action" && previous !== "needs_action") this.escalateNeedsAction(task);
  }
}
