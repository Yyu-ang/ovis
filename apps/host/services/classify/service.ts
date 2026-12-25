import { finalizeClassification, prepareClassification } from "./engine.ts";
import { createClassificationExecutor, type ClassificationRunners } from "./executor.ts";
import {
  normalizeClassifyConfig,
  type ClassificationAdapter,
  type ClassificationExecutor,
  type ClassificationExecutorContext,
  type ClassifyConfig,
  type ClassifyConfigInput,
  type ClassifyMode,
  type ClassifyRunResult,
  type ExecutorDecision,
} from "./types.ts";

const MINUTE_MS = 60_000;

/** Scheduled patrol is due when it never ran, or when the configured interval has elapsed. */
export function isPatrolDue(lastPatrolAt: number | null, now: number, intervalMinutes: number): boolean {
  if (lastPatrolAt === null) return true;
  return now - lastPatrolAt >= Math.max(1, intervalMinutes) * MINUTE_MS;
}

export function nextPatrolAt(lastPatrolAt: number | null, intervalMinutes: number): number | null {
  if (lastPatrolAt === null) return null;
  return lastPatrolAt + Math.max(1, intervalMinutes) * MINUTE_MS;
}

export interface ClassificationServiceOptions {
  readonly config?: ClassifyConfigInput | ClassifyConfig | null;
  readonly executor: ClassificationExecutor;
  readonly adapter: ClassificationAdapter;
  readonly clock?: () => number;
  readonly initialLastPatrolAt?: number | null;
}

export class ClassificationService {
  private readonly config: ClassifyConfig;
  private readonly executor: ClassificationExecutor;
  private readonly adapter: ClassificationAdapter;
  private readonly clock: () => number;
  private lastPatrolAt: number | null;

  constructor(options: ClassificationServiceOptions) {
    this.config = normalizeClassifyConfig(options.config ?? undefined);
    if (options.executor.kind !== this.config.executor) {
      throw new Error(`Configured executor "${this.config.executor}" does not match executor "${options.executor.kind}"`);
    }
    this.executor = options.executor;
    this.adapter = options.adapter;
    this.clock = options.clock ?? (() => Date.now());
    this.lastPatrolAt = options.initialLastPatrolAt ?? null;
  }

  getConfig(): ClassifyConfig {
    return this.config;
  }

  getLastPatrolAt(): number | null {
    return this.lastPatrolAt;
  }

  /** Incremental run: only new/changed sessions handled; stable assignments are untouched. */
  async runIncremental(now: number = this.clock()): Promise<ClassifyRunResult> {
    return this.run("incremental", now);
  }

  /** Patrol run: re-checks pending items and reviews locked items for suggestions. */
  async runPatrol(now: number = this.clock()): Promise<ClassifyRunResult> {
    const result = await this.run("patrol", now);
    this.lastPatrolAt = now;
    return result;
  }

  /** Entry called by a timer: runs patrol when due, otherwise an incremental pass. */
  async tick(now: number = this.clock()): Promise<ClassifyRunResult> {
    if (isPatrolDue(this.lastPatrolAt, now, this.config.patrolIntervalMinutes)) {
      return this.runPatrol(now);
    }
    return this.runIncremental(now);
  }

  private async run(mode: ClassifyMode, now: number): Promise<ClassifyRunResult> {
    const snapshot = await this.adapter.load(now);
    const prepared = prepareClassification({
      mode,
      now,
      config: this.config,
      clusters: snapshot.clusters,
      sessions: snapshot.sessions,
      state: snapshot.state,
    });

    let decisions: readonly ExecutorDecision[] = [];
    if (prepared.candidates.length > 0) {
      const context: ClassificationExecutorContext = {
        mode,
        now,
        clusters: prepared.clusters,
        assignments: [...prepared.assignments.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
        candidates: prepared.candidates,
      };
      decisions = await this.executor.evaluate(context);
    }

    const outcome = finalizeClassification(prepared, decisions);
    const result: ClassifyRunResult = {
      ok: true,
      mode,
      executor: this.executor.kind,
      ranAt: now,
      clusters: prepared.clusters,
      assignments: outcome.assignments,
      evaluated: outcome.evaluated,
      counts: outcome.counts,
      candidates: outcome.candidates,
    };
    await this.adapter.save(result);
    return result;
  }
}

export interface ClassificationServiceFactoryOptions {
  readonly config?: ClassifyConfigInput | ClassifyConfig | null;
  readonly runners: ClassificationRunners;
  readonly adapter: ClassificationAdapter;
  readonly clock?: () => number;
  readonly initialLastPatrolAt?: number | null;
}

/** Builds the service, choosing the dedicated Agent or coordinator executor from config. */
export function createClassificationService(options: ClassificationServiceFactoryOptions): ClassificationService {
  const config = normalizeClassifyConfig(options.config ?? undefined);
  const executor = createClassificationExecutor(config.executor, options.runners);
  return new ClassificationService({
    config,
    executor,
    adapter: options.adapter,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.initialLastPatrolAt === undefined ? {} : { initialLastPatrolAt: options.initialLastPatrolAt }),
  });
}
