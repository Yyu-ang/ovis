/**
 * The one agent identity a report may carry: the same agent kinds Ovis discovers and
 * Settings → Agents lists (agent-catalog entries + herdr SUPPORTED_AGENT_KINDS), or an
 * agent herdr currently discovers in a pane on this PC. Free text is never an identity:
 * `--ai muse` typed by hand resolves only because `muse` is a catalog kind, and an
 * unknown name is refused instead of being shown as if it were a discovered agent.
 */
import { CATALOG_ENTRIES } from "./agent-catalog-entries.ts";
import { SUPPORTED_AGENT_KINDS, labelledAgent } from "./supported-agents.ts";

export interface ReportAgentIdentity {
  /** Stable agent kind id, as herdr and the catalog name it. */
  readonly ai_id: string;
  /** Display name, as Settings → Agents shows it. */
  readonly ai: string;
}

const BY_KEY = new Map<string, ReportAgentIdentity>();
for (const entry of CATALOG_ENTRIES) {
  const identity = { ai_id: entry.id, ai: entry.name };
  BY_KEY.set(entry.id.toLowerCase(), identity);
  BY_KEY.set(entry.name.toLowerCase(), identity);
}
for (const kind of SUPPORTED_AGENT_KINDS) {
  if (!BY_KEY.has(kind)) BY_KEY.set(kind, { ai_id: kind, ai: kind });
}
/** herdr launcher labels resolve to the agent Ovis reads the pane as. */
const ALIASES: Readonly<Record<string, string>> = { "gentle-shell": "pi", "claude-code": "claude", "antigravity": "agy", "prime": "prime-agent" };

export const KNOWN_REPORT_AGENT_IDS: ReadonlySet<string> = new Set([...BY_KEY.values()].map((item) => item.ai_id));

/**
 * Resolve a claimed agent (flag, env, or pane label) to a discovered/catalog identity.
 * `discovered` is the agent kinds/names herdr currently reports in panes; one of those
 * is accepted even when the catalog has no entry for it (custom herdr agents).
 */
export function resolveReportAgent(
  claimed: string,
  discovered: readonly string[] = [],
): ReportAgentIdentity | null {
  const raw = claimed.trim();
  if (raw === "") return null;
  const labelled = labelledAgent(raw) ?? raw;
  const key = (ALIASES[labelled.toLowerCase()] ?? labelled).toLowerCase();
  const known = BY_KEY.get(key);
  if (known !== undefined) return known;
  for (const item of discovered) {
    const name = item.trim();
    if (name !== "" && name.toLowerCase() === raw.toLowerCase()) {
      return { ai_id: name.toLowerCase(), ai: name };
    }
  }
  return null;
}

export function knownReportAgentList(): string {
  return [...KNOWN_REPORT_AGENT_IDS].sort().join(", ");
}
