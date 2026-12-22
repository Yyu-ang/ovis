import { resolveReportAgent } from "../../../../packages/protocol/report-agent.ts";

export interface MachinePeerLike {
  readonly id: string;
  readonly name: string;
}

export type MachineRoute =
  | { readonly ok: true; readonly kind: "local" }
  | { readonly ok: true; readonly kind: "peer"; readonly peer: MachinePeerLike }
  | { readonly ok: false; readonly code: "machine_not_found" | "machine_conflict"; readonly message: string };

/** Resolve a machine target with ID precedence: an explicit ID never falls back to a name match. */
export function resolveMachineRoute(
  target: { readonly machine: string; readonly machine_id?: string | undefined },
  localNames: readonly string[],
  peers: readonly MachinePeerLike[],
): MachineRoute {
  const machineName = target.machine.trim();
  const machineId = target.machine_id?.trim();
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
  if (localNames.length === 0) return { ok: true, kind: "local" };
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

export interface WorkspaceLike {
  readonly workspace_id: string;
  readonly label: string;
}

export type WorkspaceResolution =
  | { readonly ok: true; readonly workspace: WorkspaceLike }
  | { readonly ok: false; readonly code: "workspace_missing" | "workspace_conflict"; readonly message: string };

/** Resolve a workspace target with ID precedence; explicit ID and label must agree when both are present. */
export function resolveWorkspaceTarget(
  target: { readonly workspace?: string | undefined; readonly workspace_id?: string | undefined },
  workspaces: readonly WorkspaceLike[],
): WorkspaceResolution {
  const name = target.workspace?.trim() ?? "";
  const id = target.workspace_id?.trim();
  if (id !== undefined && id !== "") {
    const byId = workspaces.find((item) => item.workspace_id === id);
    if (byId === undefined) {
      return { ok: false, code: "workspace_missing", message: `工作区 ID ${id} 在目标机器上不存在（不会改按名称 ${target.workspace ?? ""} 匹配）` };
    }
    if (name !== "" && byId.label.trim() !== name) {
      return { ok: false, code: "workspace_conflict", message: `工作区 ID ${id} 的名称为「${byId.label}」，与目标名称「${name}」不一致` };
    }
    return { ok: true, workspace: byId };
  }
  if (name === "") return { ok: false, code: "workspace_missing", message: "未指定工作区" };
  const byLabel = workspaces.filter((item) => item.label.trim() === name);
  const byId = workspaces.filter((item) => item.workspace_id === name);
  if (byLabel.length > 1) return { ok: false, code: "workspace_conflict", message: `工作区名称 ${name} 匹配到多个工作区` };
  if (byLabel.length === 1) {
    if (byId.length > 0 && !byId.some((item) => item.workspace_id === byLabel[0]!.workspace_id)) {
      return { ok: false, code: "workspace_conflict", message: `工作区名称 ${name} 同时是另一个工作区的 ID` };
    }
    return { ok: true, workspace: byLabel[0]! };
  }
  if (byId.length > 1) return { ok: false, code: "workspace_conflict", message: `工作区 ID ${name} 匹配到多个工作区` };
  if (byId.length === 1) return { ok: true, workspace: byId[0]! };
  return { ok: false, code: "workspace_missing", message: `工作区 ${name} 在目标机器上不存在或已被删除` };
}

/** Canonical agent kind id used for identity comparison (accepts catalog aliases/display names). */
export function canonicalAgentId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  return resolveReportAgent(trimmed)?.ai_id ?? trimmed.toLowerCase();
}

export function paneMatchesAgent(pane: { readonly agent?: string | null | undefined; readonly display_agent?: string | null | undefined }, agentId: string): boolean {
  const want = canonicalAgentId(agentId);
  const got = canonicalAgentId(pane.agent ?? null);
  return want !== null && got !== null && want === got;
}

export function paneReadyStatus(status: string | null | undefined): boolean {
  return status === "idle" || status === "done";
}

export function paneReadiness(status: string | null | undefined, paneId: string): { ok: true } | { ok: false; code: "session_busy" | "session_missing"; message: string } {
  if (status === null || status === undefined) return { ok: false, code: "session_missing", message: `目标会话 ${paneId} 不存在或已关闭` };
  if (paneReadyStatus(status)) return { ok: true };
  return { ok: false, code: "session_busy", message: `目标会话 ${paneId} 当前状态为 ${status}，不是空闲状态` };
}
