import type {
  AgentClassifierRunner,
  ClassificationExecutor,
  ClassificationExecutorContext,
  ClassifyExecutorKind,
  CoordinatorClassificationRunner,
  ExecutorDecision,
} from "./types.ts";

export class ClassificationResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClassificationResponseError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractJsonText(text: string): string | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1] !== undefined) return fenced[1].trim();

  const start = text.search(/[[{]/);
  if (start < 0) return null;
  const open = text[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function toDecision(value: unknown): ExecutorDecision | null {
  if (!isRecord(value)) return null;
  const sessionId = value["sessionId"];
  if (typeof sessionId !== "string" || sessionId.length === 0) return null;

  const rawCluster = value["clusterId"];
  const clusterId = rawCluster === null || typeof rawCluster === "string" ? rawCluster : undefined;
  const rawAction = value["action"];
  const action = rawAction === "assign" || rawAction === "move" || rawAction === "remove" ? rawAction : undefined;
  const rawConfidence = value["confidence"];
  const confidence = typeof rawConfidence === "number" && Number.isFinite(rawConfidence)
    ? Math.min(1, Math.max(0, rawConfidence))
    : undefined;
  const rawReason = value["reason"];
  const reason = typeof rawReason === "string" && rawReason.trim().length > 0 ? rawReason.trim() : undefined;

  return {
    sessionId,
    ...(clusterId === undefined ? {} : { clusterId }),
    ...(action === undefined ? {} : { action }),
    ...(confidence === undefined ? {} : { confidence }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function decisionItems(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (!isRecord(parsed)) return null;
  for (const key of ["decisions", "results", "assignments"]) {
    const list = parsed[key];
    if (Array.isArray(list)) return list;
  }
  if (typeof parsed["sessionId"] === "string") return [parsed];
  return null;
}

/** Parses an executor reply (pure JSON, fenced JSON, or JSON embedded in prose). */
export function parseClassificationReply(reply: string): ExecutorDecision[] {
  const trimmed = reply.trim();
  if (trimmed.length === 0) return [];
  const candidates = [trimmed];
  const extracted = extractJsonText(trimmed);
  if (extracted !== null && extracted !== trimmed) candidates.push(extracted);

  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const items = decisionItems(parsed);
    if (items === null) continue;
    const decisions: ExecutorDecision[] = [];
    for (const item of items) {
      const decision = toDecision(item);
      if (decision !== null) decisions.push(decision);
    }
    return decisions;
  }
  throw new ClassificationResponseError("Executor reply did not contain a JSON decision list");
}

export const CLASSIFY_SYSTEM_PROMPT = [
  "You classify coding sessions into cluster groups for the Ovis overview page.",
  "Only return decisions for the candidate sessions in the input.",
  "Return strict JSON: {\"decisions\":[{\"sessionId\":\"...\",\"clusterId\":\"...\"|\"null\",\"action\":\"assign\"|\"move\"|\"remove\",\"confidence\":0..1,\"reason\":\"...\"}]}.",
  "Rules:",
  "- Keep existing classifications stable; only adjust candidates that are new or changed.",
  "- If a session does not clearly fit any cluster, return clusterId null (pending area) instead of forcing it.",
  "- Locked assignments belong to the user: never tell the system to delete or overwrite them; a different clusterId is recorded only as a suggestion for the user.",
  "- Use action \"remove\" when a session should leave its cluster.",
].join("\n");

export function buildClassificationPrompt(context: ClassificationExecutorContext): string {
  const payload = {
    mode: context.mode,
    now: context.now,
    clusters: context.clusters.map((cluster) => ({ id: cluster.id, name: cluster.name, order: cluster.order })),
    candidates: context.candidates.map((candidate) => ({
      sessionId: candidate.session.id,
      reason: candidate.reason,
      locked: candidate.locked,
      current: candidate.current === null
        ? null
        : {
            clusterId: candidate.current.clusterId,
            locked: candidate.current.locked,
            source: candidate.current.source,
            suggestion: candidate.current.suggestion,
          },
      session: {
        machineId: candidate.session.machineId,
        machineName: candidate.session.machineName,
        workspaceId: candidate.session.workspaceId,
        workspaceName: candidate.session.workspaceName,
        title: candidate.session.title,
        status: candidate.session.status,
        lastActivity: candidate.session.lastActivity,
        createdAt: candidate.session.createdAt,
        blockedReason: candidate.session.blockedReason,
        latestReport: candidate.session.latestReport,
      },
    })),
  };
  return `Classify these sessions. Return JSON only.\n${JSON.stringify(payload, null, 2)}`;
}

/** Default execution path: one dedicated Agent evaluates only the candidate sessions. */
export class AgentClassificationExecutor implements ClassificationExecutor {
  readonly kind = "agent" as const;

  constructor(private readonly runner: AgentClassifierRunner) {}

  async evaluate(context: ClassificationExecutorContext): Promise<readonly ExecutorDecision[]> {
    const reply = await this.runner.run({
      system: CLASSIFY_SYSTEM_PROMPT,
      prompt: buildClassificationPrompt(context),
      context,
    });
    return parseClassificationReply(reply);
  }
}

/** Optional execution path: route the classification request through the coordinator. */
export class CoordinatorClassificationExecutor implements ClassificationExecutor {
  readonly kind = "coordinator" as const;

  constructor(private readonly runner: CoordinatorClassificationRunner) {}

  async evaluate(context: ClassificationExecutorContext): Promise<readonly ExecutorDecision[]> {
    const reply = await this.runner.run({
      type: "cluster-classify",
      mode: context.mode,
      now: context.now,
      clusters: context.clusters,
      assignments: context.assignments,
      candidates: context.candidates,
    });
    return parseClassificationReply(reply);
  }
}

export interface ClassificationRunners {
  readonly agent?: AgentClassifierRunner;
  readonly coordinator?: CoordinatorClassificationRunner;
}

/** Builds the executor selected by configuration; dedicated Agent is the default. */
export function createClassificationExecutor(
  kind: ClassifyExecutorKind,
  runners: ClassificationRunners,
): ClassificationExecutor {
  if (kind === "coordinator") {
    if (runners.coordinator === undefined) throw new Error("Coordinator executor is selected but no coordinator runner is provided");
    return new CoordinatorClassificationExecutor(runners.coordinator);
  }
  if (runners.agent === undefined) throw new Error("Agent executor is selected but no agent runner is provided");
  return new AgentClassificationExecutor(runners.agent);
}
