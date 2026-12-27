/**
 * Ovis' reusable skill library (issue #45): content templates a person writes once and sends on demand by
 * referencing `@name` in a chat composer. A skill is Ovis data (an id, a name, an optional description and a
 * body), not an agent's own installed skill: Ovis never writes it into an agent's skills folder or global
 * instructions. GET /api/skills lists and searches; POST creates; PATCH /api/skills/:id edits; DELETE removes.
 * GET /api/skills/sync returns the document peers pull so the same library is available on every paired PC.
 */

export const OVIS_SKILLS_PATH = "/api/skills";
export const OVIS_SKILLS_SYNC_PATH = "/api/skills/sync";
export const OVIS_SKILL_NAME_MAX = 64;
export const OVIS_SKILL_DESCRIPTION_MAX = 400;
export const OVIS_SKILL_BODY_MAX = 20_000;
export const OVIS_SKILL_LIBRARY_MAX = 500;

export interface OvisSkill {
  /** Stable identity across renames and across PCs; never the name. */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface OvisSkillInput {
  readonly name: string;
  readonly description?: string | undefined;
  readonly body: string;
}

export interface OvisSkillPatch {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly body?: string | undefined;
}

export interface OvisSkillLibraryResponse {
  /** A configured peer could not confirm its copy. Cached rows are for preview only. */
  readonly stale?: true;
  readonly skills: readonly OvisSkill[];
  readonly revision: number;
}

export interface OvisSkillSyncResponse extends OvisSkillLibraryResponse {
  readonly host_id: string;
  readonly deleted: Readonly<Record<string, string>>;
}

export type OvisSkillInputResult =
  | { readonly ok: true; readonly value: OvisSkillInput }
  | { readonly ok: false; readonly code: string; readonly message: string };

const NAME_FORBIDDEN = /[\s@/\\]/u;

export function normalizeOvisSkillName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.normalize("NFC").trim();
  if (name.length === 0 || name.length > OVIS_SKILL_NAME_MAX) return null;
  if (NAME_FORBIDDEN.test(name) || /\p{Cc}/u.test(name)) return null;
  return name;
}

export const ovisSkillNameKey = (name: string): string => name.normalize("NFC").toLocaleLowerCase();

export function ovisSkillInputFrom(raw: unknown): OvisSkillInputResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "invalid_skill", message: "skill body must be an object" };
  }
  const record = raw as Record<string, unknown>;
  const name = normalizeOvisSkillName(record["name"]);
  if (name === null) {
    return { ok: false, code: "invalid_skill_name", message: `name is required, at most ${OVIS_SKILL_NAME_MAX} characters, with no spaces, @ or /` };
  }
  if (typeof record["body"] !== "string" || record["body"].trim().length === 0) {
    return { ok: false, code: "invalid_skill_body", message: "body is required" };
  }
  const body = record["body"].trim();
  if (body.length > OVIS_SKILL_BODY_MAX) {
    return { ok: false, code: "invalid_skill_body", message: `body is at most ${OVIS_SKILL_BODY_MAX} characters` };
  }
  const description = record["description"] === undefined ? "" : record["description"];
  if (typeof description !== "string" || description.trim().length > OVIS_SKILL_DESCRIPTION_MAX) {
    return { ok: false, code: "invalid_skill_description", message: `description is optional and at most ${OVIS_SKILL_DESCRIPTION_MAX} characters` };
  }
  return { ok: true, value: { name, description: description.trim(), body } };
}

export type OvisSkillPatchResult =
  | { readonly ok: true; readonly value: OvisSkillPatch }
  | { readonly ok: false; readonly code: string; readonly message: string };

export function ovisSkillPatchFrom(raw: unknown): OvisSkillPatchResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "invalid_skill", message: "skill body must be an object" };
  }
  const record = raw as Record<string, unknown>;
  const patch: { name?: string; description?: string; body?: string } = {};
  if (record["name"] !== undefined) {
    const name = normalizeOvisSkillName(record["name"]);
    if (name === null) return { ok: false, code: "invalid_skill_name", message: `name is required, at most ${OVIS_SKILL_NAME_MAX} characters, with no spaces, @ or /` };
    patch.name = name;
  }
  if (record["description"] !== undefined) {
    if (typeof record["description"] !== "string" || record["description"].trim().length > OVIS_SKILL_DESCRIPTION_MAX) {
      return { ok: false, code: "invalid_skill_description", message: `description is optional and at most ${OVIS_SKILL_DESCRIPTION_MAX} characters` };
    }
    patch.description = record["description"].trim();
  }
  if (record["body"] !== undefined) {
    if (typeof record["body"] !== "string" || record["body"].trim().length === 0) {
      return { ok: false, code: "invalid_skill_body", message: "body is required" };
    }
    const body = record["body"].trim();
    if (body.length > OVIS_SKILL_BODY_MAX) return { ok: false, code: "invalid_skill_body", message: `body is at most ${OVIS_SKILL_BODY_MAX} characters` };
    patch.body = body;
  }
  if (Object.keys(patch).length === 0) return { ok: false, code: "invalid_skill", message: "send at least one of name, description or body" };
  return { ok: true, value: patch };
}

export type OvisSkillMention = { readonly start: number; readonly end: number; readonly name: string };

/**
 * The occurrences of candidate skill names written as `@name` in text. Longer names win over shorter ones
 * they start with; matching is case-insensitive on the normalized name. A name directly followed by another
 * word character (`@auditx` for skill `audit`) is not a mention.
 */
export function findOvisSkillMentions(text: string, names: Iterable<string>): OvisSkillMention[] {
  const sorted = [...new Set(names)].filter((name) => name.length > 0).sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return [];
  const mentions: OvisSkillMention[] = [];
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf("@", from);
    if (at < 0) break;
    if (at > 0 && !/\s/u.test(text[at - 1]!)) { from = at + 1; continue; }
    let matched: { name: string; length: number } | null = null;
    for (const name of sorted) {
      const candidate = text.slice(at + 1, at + 1 + name.length);
      if (ovisSkillNameKey(candidate) !== ovisSkillNameKey(name)) continue;
      // A skill name that is followed by a whitespace or punctuation ends there; another name part means the
      // person typed some other handle/file and Ovis must leave it alone.
      const next = text[at + 1 + name.length] ?? "";
      if (/[\p{L}\p{N}_/\\-]/u.test(next) || (next === "." && /\S/u.test(text[at + 2 + name.length] ?? ""))) continue;
      matched = { name, length: name.length };
      break;
    }
    if (matched === null) { from = at + 1; continue; }
    mentions.push({ start: at, end: at + 1 + matched.length, name: text.slice(at + 1, at + 1 + matched.length) });
    from = at + 1 + matched.length;
  }
  return mentions;
}

export type OvisSkillExpansion =
  | { readonly ok: true; readonly message: string; readonly names: readonly string[] }
  | { readonly ok: false; readonly missing: readonly string[]; readonly names: readonly string[] };

/**
 * The message composed from a composer draft that references skills: each referenced skill's body is placed
 * first (once each, in order of mention), then the person's own input with the `@name` mentions removed.
 * The target session receives the expanded skill content and never a bare `@name`. A name that was in the
 * library when loaded (`knownNames`) but is gone now is reported as missing, so a deleted skill is refused
 * rather than sent as plain text.
 */
export function expandOvisSkillReferences(
  text: string,
  skills: ReadonlyMap<string, Pick<OvisSkill, "name" | "body">>,
  knownNames: ReadonlySet<string> = new Set(),
): OvisSkillExpansion {
  const byKey = new Map<string, Pick<OvisSkill, "name" | "body">>();
  const conflicts = new Set<string>();
  for (const skill of skills.values()) {
    const key = ovisSkillNameKey(skill.name);
    if (byKey.has(key)) conflicts.add(key);
    byKey.set(key, skill);
  }
  const known = new Set([...knownNames].map(ovisSkillNameKey));
  const allNames = new Set<string>([...skills.values()].map((skill) => skill.name));
  for (const name of knownNames) {
    if (!known.has(ovisSkillNameKey(name))) continue;
    allNames.add(name);
  }
  const mentions = findOvisSkillMentions(text, allNames);
  const names: string[] = [];
  const bodies: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const covered = new Set<string>();
  for (const mention of mentions) {
    const key = ovisSkillNameKey(mention.name);
    const skill = byKey.get(key);
    if (skill === undefined || conflicts.has(key)) {
      if (!missing.includes(mention.name)) missing.push(mention.name);
      continue;
    }
    covered.add(`${mention.start}:${mention.end}`);
    if (!seen.has(key)) {
      seen.add(key);
      names.push(skill.name);
      bodies.push(skill.body);
    }
  }
  if (missing.length > 0) return { ok: false, missing, names };
  if (names.length === 0) return { ok: true, message: text, names: [] };
  let input = "";
  let cursor = 0;
  for (const mention of mentions) {
    if (!covered.has(`${mention.start}:${mention.end}`)) continue;
    input += text.slice(cursor, mention.start);
    cursor = mention.end;
  }
  input += text.slice(cursor);
  const cleaned = input.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+\n/g, "\n").trim();
  const message = cleaned.length === 0 ? bodies.join("\n\n") : `${bodies.join("\n\n")}\n\n${cleaned}`;
  return { ok: true, message, names };
}

/** A search over name, description and body, case-insensitive; empty query lists all. */
export function filterOvisSkills(skills: readonly OvisSkill[], query: string): OvisSkill[] {
  const q = query.trim().toLocaleLowerCase();
  if (q.length === 0) return [...skills];
  return skills.filter((skill) => skill.name.toLocaleLowerCase().includes(q)
    || skill.description.toLocaleLowerCase().includes(q)
    || skill.body.toLocaleLowerCase().includes(q));
}
