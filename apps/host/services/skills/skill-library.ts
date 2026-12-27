/**
 * Durable Ovis skill library (issue #45). One JSON document in the state folder, written atomically; each
 * paired PC keeps a copy and pulls its peers' documents when the library is read or with the peer endpoint
 * (GET /api/skills/sync), so a skill created on one PC is available on the others without a separate
 * service or a background poll. Local edits win by `updated_at`; deletions leave a tombstone so they travel
 * too. A skill's id is stable across edits and across PCs.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  OVIS_SKILL_LIBRARY_MAX, ovisSkillInputFrom, ovisSkillNameKey, ovisSkillPatchFrom, type OvisSkill, type OvisSkillInput,
  type OvisSkillLibraryResponse, type OvisSkillPatch, type OvisSkillSyncResponse,
} from "../../../../packages/protocol/skill-library.ts";
import { isJsonObject } from "../../platform/http.ts";
import { readStateDocument, writeStateDocument } from "../../platform/state-document.ts";

export interface SkillPeer { readonly id: string; readonly name: string; readonly url: string; readonly token: string }

interface SkillDocument {
  version: 1;
  host_id: string;
  revision: number;
  skills: Record<string, OvisSkill>;
  deleted: Record<string, string>;
}

export type SkillMutationResult =
  | { readonly ok: true; readonly skill: OvisSkill }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly status?: 409 };

const SKILL_ID = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_-]{1,80}$/;
const SKILLS_FILE = "skills.json";
const PEER_TIMEOUT_MS = 900;
const PEER_RETRY_MS = 20_000;

function emptyDocument(): SkillDocument {
  return { version: 1, host_id: randomUUID(), revision: 0, skills: {}, deleted: {} };
}

function readSkill(raw: unknown): OvisSkill | null {
  if (!isJsonObject(raw)) return null;
  const { id, name, description, body, created_at, updated_at } = raw;
  if (typeof id !== "string" || !SKILL_ID.test(id)) return null;
  const parsed = ovisSkillInputFrom({ name, description, body });
  if (!parsed.ok || typeof created_at !== "string" || typeof updated_at !== "string"
    || !Number.isFinite(Date.parse(created_at)) || !Number.isFinite(Date.parse(updated_at))) return null;
  return { id, ...parsed.value, description: parsed.value.description ?? "", created_at, updated_at };
}

function parseDocument(kind: "missing" | "malformed" | "json", value: unknown): SkillDocument | null {
  if (kind === "missing") return emptyDocument();
  if (kind !== "json" || !isJsonObject(value)) return null;
  if (value["version"] !== 1 || typeof value["host_id"] !== "string") return null;
  const skills: Record<string, OvisSkill> = {};
  const rawSkills = isJsonObject(value["skills"]) ? value["skills"] : {};
  for (const [id, raw] of Object.entries(rawSkills)) {
    const skill = readSkill(raw);
    if (skill !== null && skill.id === id) skills[id] = skill;
  }
  const deleted: Record<string, string> = {};
  if (isJsonObject(value["deleted"])) {
    for (const [id, at] of Object.entries(value["deleted"])) {
      if (SKILL_ID.test(id) && typeof at === "string") deleted[id] = at;
    }
  }
  const revision = typeof value["revision"] === "number" && Number.isSafeInteger(value["revision"]) && value["revision"] >= 0 ? value["revision"] : 0;
  return { version: 1, host_id: value["host_id"], revision, skills, deleted };
}

export class SkillLibraryStore {
  private readonly path: string;
  private doc: SkillDocument;
  private readonly peers: () => readonly SkillPeer[];
  private readonly fetchImpl: typeof fetch;
  private readonly failedPeers = new Map<string, number>();
  private inFlight: Promise<void> | null = null;

  constructor(stateDir: string, options: { peers?: () => readonly SkillPeer[]; fetch?: typeof fetch } = {}) {
    this.path = join(stateDir, SKILLS_FILE);
    this.peers = options.peers ?? (() => []);
    this.fetchImpl = options.fetch ?? fetch;
    this.doc = this.read();
  }

  private read(): SkillDocument {
    try {
      const read = readStateDocument(this.path);
      const parsed = parseDocument(read.kind, read.kind === "json" ? read.value : undefined);
      if (parsed !== null) return parsed;
      console.error(`${this.path} is not an Ovis skills document; starting empty and keeping it as ${this.path}.bad on the next save`);
    } catch (error) {
      console.error(`Cannot read ${this.path} (${(error as NodeJS.ErrnoException).code ?? "error"}); starting empty`);
    }
    return emptyDocument();
  }

  private save(): void {
    this.doc.revision += 1;
    writeStateDocument(this.path, `${JSON.stringify(this.doc, null, 2)}\n`, false);
  }

  private sorted(): OvisSkill[] {
    return Object.values(this.doc.skills).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  list(query = ""): OvisSkillLibraryResponse {
    const q = query.trim().toLocaleLowerCase();
    const skills = this.sorted().filter((skill) => q.length === 0
      || skill.name.toLocaleLowerCase().includes(q)
      || skill.description.toLocaleLowerCase().includes(q)
      || skill.body.toLocaleLowerCase().includes(q));
    const stale = this.peers().some((peer) => this.failedPeers.has(peer.id));
    return { skills, revision: this.doc.revision, ...(stale ? { stale: true } : {}) };
  }

  get(id: string): OvisSkill | null {
    return Object.hasOwn(this.doc.skills, id) ? this.doc.skills[id]! : null;
  }

  create(input: OvisSkillInput): SkillMutationResult {
    const parsed = ovisSkillInputFrom(input);
    if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message };
    const live = Object.values(this.doc.skills);
    if (live.length >= OVIS_SKILL_LIBRARY_MAX) {
      return { ok: false, code: "skill_library_full", message: `the skill library holds at most ${OVIS_SKILL_LIBRARY_MAX} skills` };
    }
    if (this.nameTaken(parsed.value.name)) {
      return { ok: false, code: "skill_name_taken", message: `a skill named ${parsed.value.name} already exists`, status: 409 };
    }
    const now = new Date().toISOString();
    const skill: OvisSkill = {
      id: randomUUID(),
      name: parsed.value.name,
      description: parsed.value.description ?? "",
      body: parsed.value.body,
      created_at: now,
      updated_at: now,
    };
    this.doc.skills[skill.id] = skill;
    delete this.doc.deleted[skill.id];
    this.save();
    return { ok: true, skill };
  }

  update(id: string, patch: OvisSkillPatch): SkillMutationResult {
    const existing = this.get(id);
    if (existing === null) return { ok: false, code: "skill_not_found", message: "the skill does not exist" };
    const parsed = ovisSkillPatchFrom(patch);
    if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message };
    if (parsed.value.name !== undefined && this.nameTaken(parsed.value.name, id)) {
      return { ok: false, code: "skill_name_taken", message: `a skill named ${parsed.value.name} already exists`, status: 409 };
    }
    const updated: OvisSkill = {
      ...existing,
      ...(parsed.value.name === undefined ? {} : { name: parsed.value.name }),
      ...(parsed.value.description === undefined ? {} : { description: parsed.value.description }),
      ...(parsed.value.body === undefined ? {} : { body: parsed.value.body }),
      updated_at: new Date().toISOString(),
    };
    // Two edits inside the same millisecond must still order: keep a strictly newer timestamp.
    if (updated.updated_at <= existing.updated_at) {
      const next = new Date(Date.parse(existing.updated_at) + 1).toISOString();
      (updated as { updated_at: string }).updated_at = next;
    }
    this.doc.skills[id] = updated;
    this.save();
    return { ok: true, skill: updated };
  }

  remove(id: string): { ok: true; id: string } | { ok: false; code: string; message: string } {
    const existing = this.get(id);
    if (existing === null) return { ok: false, code: "skill_not_found", message: "the skill does not exist" };
    delete this.doc.skills[id];
    let at = new Date().toISOString();
    const previous = existing.updated_at;
    if (at <= previous) at = new Date(Date.parse(previous) + 1).toISOString();
    this.doc.deleted[id] = at;
    this.save();
    return { ok: true, id };
  }

  private nameTaken(name: string, exceptId?: string): boolean {
    const key = ovisSkillNameKey(name);
    return Object.values(this.doc.skills).some((skill) => skill.id !== exceptId && ovisSkillNameKey(skill.name) === key);
  }

  syncDocument(): OvisSkillSyncResponse {
    return {
      skills: this.sorted(),
      revision: this.doc.revision,
      host_id: this.doc.host_id,
      deleted: { ...this.doc.deleted },
    };
  }

  /** Merge a peer's document: newer wins per skill id, tombstones included. Returns whether anything changed. */
  merge(incoming: OvisSkillSyncResponse): boolean {
    let changed = false;
    for (const raw of incoming.skills) {
      const skill = readSkill(raw);
      if (skill === null) continue;
      const current = this.doc.skills[skill.id];
      if (current === undefined && Object.keys(this.doc.skills).length >= OVIS_SKILL_LIBRARY_MAX) continue;
      const tombstone = this.doc.deleted[skill.id];
      if (tombstone !== undefined && tombstone >= skill.updated_at) continue;
      if (current !== undefined && current.updated_at >= skill.updated_at) continue;
      this.doc.skills[skill.id] = skill;
      delete this.doc.deleted[skill.id];
      changed = true;
    }
    for (const [id, deletedAt] of Object.entries(incoming.deleted)) {
      if (!SKILL_ID.test(id) || typeof deletedAt !== "string" || !Number.isFinite(Date.parse(deletedAt))) continue;
      const current = this.doc.skills[id];
      const tombstone = this.doc.deleted[id];
      if (tombstone !== undefined && tombstone >= deletedAt) continue;
      if (current !== undefined && current.updated_at > deletedAt) continue;
      if (current !== undefined) delete this.doc.skills[id];
      this.doc.deleted[id] = deletedAt;
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  /**
   * Pull paired PCs' skill documents once. On-demand only (no timer): called by GET /api/skills before it
   * answers. A peer that fails is skipped for a short while and retried on a later read.
   */
  async syncPeers(): Promise<void> {
    // A click that follows a preview must not reuse a read started before that
    // click. Other callers waiting on that same read can share its successor.
    if (this.inFlight !== null) await this.inFlight;
    if (this.inFlight !== null) return this.inFlight;
    const peers = this.peers().filter((peer) => peer.id !== "local");
    if (peers.length === 0) return;
    this.inFlight = (async () => {
      const now = Date.now();
      for (const peer of peers) {
        const failedAt = this.failedPeers.get(peer.id);
        if (failedAt !== undefined && now - failedAt < PEER_RETRY_MS) continue;
        try {
          const response = await this.fetchImpl(`${peer.url.replace(/\/$/, "")}/api/skills/sync`, {
            headers: { authorization: `Bearer ${peer.token}`, "x-herdr-machine": "1" },
            redirect: "error",
            signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
          });
          if (!response.ok) { this.failedPeers.set(peer.id, Date.now()); continue; }
          const body = await response.json() as Partial<OvisSkillSyncResponse>;
          if (!Array.isArray(body.skills) || typeof body.host_id !== "string" || !isJsonObject(body.deleted)) {
            this.failedPeers.set(peer.id, Date.now());
            continue;
          }
          this.failedPeers.delete(peer.id);
          this.merge({
            skills: body.skills,
            deleted: body.deleted as Record<string, string>,
            revision: typeof body.revision === "number" ? body.revision : 0,
            host_id: body.host_id,
          });
        } catch {
          this.failedPeers.set(peer.id, Date.now());
        }
      }
    })().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
}
