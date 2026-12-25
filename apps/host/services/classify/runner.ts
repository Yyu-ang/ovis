import type { TeamAcpConfig } from "../../../../packages/protocol/team-desk.ts";
import type { AcpCoordinatorRunner } from "../team/acp-coordinator.ts";
import {
  createClassificationExecutor,
  CLASSIFY_SYSTEM_PROMPT,
  type ClassificationRunners,
} from "./executor.ts";
import { ClassificationService } from "./service.ts";
import {
  normalizeClassifyConfig,
  type AgentClassifierInput,
  type AgentClassifierRunner,
  type ClassificationAdapter,
  type ClassificationExecutor,
  type ClassificationExecutorContext,
  type ClassifyConfig,
  type ClassifyConfigInput,
  type ClassifyExecutorKind,
  type CoordinatorClassificationRunner,
  type CoordinatorClassificationRequest,
  type ExecutorDecision,
} from "./types.ts";

/** Dedicated Agent ACP fallback when nothing else is configured (same ACP harness the team coordinator uses). */
export const DEFAULT_DEDICATED_AGENT_ACP: TeamAcpConfig = {
  command: "hermes",
  args: ["acp"],
  permission_mode: "read_only",
  lifecycle: "on_demand",
};

/** ACP/coordinator channel is not usable right now: the tick degrades to pending-only instead of forcing clusters. */
export class ClassificationRunnerUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClassificationRunnerUnavailable";
  }
}

export interface ClassifyHostConfig extends ClassifyConfigInput {
  /** Timer interval of ClassificationService.tick; default 5 minutes. */
  readonly tickIntervalMs?: number;
  /** Dedicated Agent ACP config (executor "agent"); unset = team coordinator ACP config, then DEFAULT_DEDICATED_AGENT_ACP. */
  readonly acp?: TeamAcpConfig;
}

export const CLASSIFY_DEFAULT_TICK_INTERVAL_MS = 5 * 60_000;

export interface AcpPromptRunnerOptions {
  readonly acp: AcpCoordinatorRunner;
  readonly teamId: string;
  readonly resolveConfig: () => TeamAcpConfig | null;
  readonly unavailableReason: string;
}

/** Dedicated Agent path: runs the classification prompt through the existing ACP coordinator client. */
export class AcpAgentClassificationRunner implements AgentClassifierRunner {
  constructor(private readonly options: AcpPromptRunnerOptions) {}

  async run(input: AgentClassifierInput): Promise<string> {
    return promptAcp(this.options, `${input.system}\n\n${input.prompt}`);
  }
}

/** Coordinator path: reuses the team's ACP coordinator configuration and sends the request over ACP. */
export class AcpCoordinatorClassificationRunner implements CoordinatorClassificationRunner {
  constructor(private readonly options: AcpPromptRunnerOptions) {}

  async run(request: CoordinatorClassificationRequest): Promise<string> {
    return promptAcp(this.options, `${CLASSIFY_SYSTEM_PROMPT}\n\n${JSON.stringify(request, null, 2)}`);
  }
}

async function promptAcp(options: AcpPromptRunnerOptions, prompt: string): Promise<string> {
  const config = options.resolveConfig();
  if (config === null) throw new ClassificationRunnerUnavailable(options.unavailableReason);
  let outcome: Awaited<ReturnType<AcpCoordinatorRunner["runPrompt"]>>;
  try {
    outcome = await options.acp.runPrompt({ teamId: options.teamId, config, prompt });
  } catch (error) {
    throw new ClassificationRunnerUnavailable(`ACP runner failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!outcome.ok) {
    throw new ClassificationRunnerUnavailable(outcome.reason ?? outcome.code ?? "ACP runner unavailable");
  }
  return outcome.text ?? "";
}

export interface ClassifyRuntimeStatus {
  readonly degraded: boolean;
  readonly lastError: string | null;
  readonly lastDegradedAt: number | null;
  readonly lastEvaluatedAt: number | null;
}

/**
 * Wraps the configured executor: when the ACP/coordinator runner is unavailable or fails, the tick
 * still records pending placeholders (returns no decisions, nothing is forced into a cluster) and
 * the degradation is recorded honestly in `status` (logged by the ticker), never reported as success.
 */
export class DegradingClassificationExecutor implements ClassificationExecutor {
  private current: ClassifyRuntimeStatus = { degraded: false, lastError: null, lastDegradedAt: null, lastEvaluatedAt: null };

  constructor(private readonly inner: ClassificationExecutor) {}

  get kind(): ClassifyExecutorKind {
    return this.inner.kind;
  }

  status(): ClassifyRuntimeStatus {
    return this.current;
  }

  async evaluate(context: ClassificationExecutorContext): Promise<readonly ExecutorDecision[]> {
    try {
      const decisions = await this.inner.evaluate(context);
      this.current = { degraded: false, lastError: null, lastDegradedAt: this.current.lastDegradedAt, lastEvaluatedAt: context.now };
      return decisions;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.current = { degraded: true, lastError: reason, lastDegradedAt: context.now, lastEvaluatedAt: context.now };
      return [];
    }
  }
}

/** Picks the enabled ACP coordinator config out of the persisted team desk document (if any). */
export function teamCoordinatorAcpConfig(
  teams: readonly { readonly coordinator?: { readonly enabled?: boolean; readonly mode?: string; readonly acp?: TeamAcpConfig } | null }[],
): TeamAcpConfig | null {
  for (const team of teams) {
    const coordinator = team.coordinator;
    if (coordinator === undefined || coordinator === null) continue;
    if (coordinator.enabled !== true) continue;
    if (coordinator.mode !== "acp" || coordinator.acp === undefined) continue;
    return coordinator.acp;
  }
  return null;
}

export interface HostClassificationRuntimeOptions {
  readonly config: ClassifyHostConfig;
  readonly adapter: ClassificationAdapter;
  readonly acp: AcpCoordinatorRunner;
  /** Reads the currently persisted team desk teams; the coordinator ACP config is resolved at tick time. */
  readonly teams: () => readonly { readonly coordinator?: { readonly enabled?: boolean; readonly mode?: string; readonly acp?: TeamAcpConfig } | null }[];
  readonly clock?: () => number;
  readonly initialLastPatrolAt?: number | null;
}

export interface HostClassificationRuntime {
  readonly config: ClassifyConfig;
  readonly service: ClassificationService;
  readonly executor: DegradingClassificationExecutor;
  readonly tickIntervalMs: number;
  readonly clock: () => number;
}

/** Builds the wired service: config -> executor kind -> ACP runner (dedicated Agent / coordinator) -> degrading wrapper. */
export function createHostClassificationRuntime(options: HostClassificationRuntimeOptions): HostClassificationRuntime {
  const config = normalizeClassifyConfig(options.config);
  const coordinatorConfig = () => teamCoordinatorAcpConfig(options.teams());
  const agentConfig = () => options.config.acp ?? coordinatorConfig() ?? DEFAULT_DEDICATED_AGENT_ACP;
  const runners: ClassificationRunners = {
    agent: new AcpAgentClassificationRunner({
      acp: options.acp,
      teamId: "cluster-classify:agent",
      resolveConfig: agentConfig,
      unavailableReason: "no ACP agent configuration is available for the dedicated classification Agent",
    }),
    coordinator: new AcpCoordinatorClassificationRunner({
      acp: options.acp,
      teamId: "cluster-classify:coordinator",
      resolveConfig: coordinatorConfig,
      unavailableReason: "no enabled ACP coordinator is configured in the team desk",
    }),
  };
  const executor = new DegradingClassificationExecutor(createClassificationExecutor(config.executor, runners));
  const service = new ClassificationService({
    config,
    executor,
    adapter: options.adapter,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.initialLastPatrolAt === undefined ? {} : { initialLastPatrolAt: options.initialLastPatrolAt }),
  });
  const tickIntervalMs = typeof options.config.tickIntervalMs === "number" && Number.isFinite(options.config.tickIntervalMs) && options.config.tickIntervalMs > 0
    ? Math.max(1000, options.config.tickIntervalMs)
    : CLASSIFY_DEFAULT_TICK_INTERVAL_MS;
  return { config, service, executor, tickIntervalMs, clock: options.clock ?? (() => Date.now()) };
}

function envNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Reads the host's classification options from the existing OVIS_* environment configuration.
 * Defaults: executor "agent" (dedicated Agent), delay 7 min, patrol every 15 min, minConfidence 0.6,
 * tick every 5 min. All are optional; unknown values fall back to the classify defaults.
 */
export function classifyHostConfigFromEnv(env: Readonly<Record<string, string | undefined>>): ClassifyHostConfig {
  const executor = env["OVIS_CLASSIFY_EXECUTOR"] === "coordinator" ? "coordinator" : env["OVIS_CLASSIFY_EXECUTOR"] === "agent" ? "agent" : undefined;
  const delayMinutes = envNumber(env["OVIS_CLASSIFY_DELAY_MINUTES"]);
  const patrolIntervalMinutes = envNumber(env["OVIS_CLASSIFY_PATROL_MINUTES"]);
  const minConfidence = envNumber(env["OVIS_CLASSIFY_MIN_CONFIDENCE"]);
  const tickIntervalMs = envNumber(env["OVIS_CLASSIFY_TICK_MS"]);
  let acp: TeamAcpConfig | undefined;
  const acpJson = env["OVIS_CLASSIFY_ACP"];
  if (acpJson !== undefined && acpJson.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(acpJson);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj["command"] === "string" && obj["command"].trim() !== "") {
          const rawArgs = obj["args"];
          acp = {
            command: obj["command"],
            ...(Array.isArray(rawArgs) && rawArgs.every((item) => typeof item === "string") ? { args: rawArgs as string[] } : {}),
            ...(typeof obj["cwd"] === "string" ? { cwd: obj["cwd"] } : {}),
            ...(typeof obj["model"] === "string" ? { model: obj["model"] } : {}),
            permission_mode: "read_only",
            lifecycle: obj["lifecycle"] === "persistent" ? "persistent" : "on_demand",
          };
        }
      }
    } catch {
      acp = undefined;
    }
  } else if (env["OVIS_CLASSIFY_ACP_COMMAND"] !== undefined && env["OVIS_CLASSIFY_ACP_COMMAND"].trim() !== "") {
    const args = (env["OVIS_CLASSIFY_ACP_ARGS"] ?? "acp").split(/\s+/).filter((item) => item !== "");
    acp = { command: env["OVIS_CLASSIFY_ACP_COMMAND"].trim(), args, permission_mode: "read_only", lifecycle: "on_demand" };
  }
  return {
    ...(executor === undefined ? {} : { executor }),
    ...(delayMinutes === undefined ? {} : { delayMinutes }),
    ...(patrolIntervalMinutes === undefined ? {} : { patrolIntervalMinutes }),
    ...(minConfidence === undefined ? {} : { minConfidence }),
    ...(tickIntervalMs === undefined ? {} : { tickIntervalMs }),
    ...(acp === undefined ? {} : { acp }),
  };
}
