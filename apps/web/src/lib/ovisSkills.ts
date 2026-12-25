/**
 * The web client's view of the Ovis skill library (issue #45): one module store the settings page and the
 * chat composer share, so creating, editing or deleting a skill updates the `@` menu at once. Names ever
 * loaded stay in `knownNames` for the session, so a skill deleted while a draft still mentions it is
 * reported as unavailable at send time instead of going out as bare `@name`.
 */
import { createOvisSkill, deleteOvisSkill, fetchOvisSkills, updateOvisSkill } from "./api.ts";
import type { OvisSkill, OvisSkillInput, OvisSkillPatch } from "../../../../packages/protocol/skill-library.ts";

export interface OvisSkillLibraryState {
  readonly skills: readonly OvisSkill[];
  readonly loaded: boolean;
  readonly error: string | null;
  readonly knownNames: ReadonlySet<string>;
  readonly revision: number;
}

let state: OvisSkillLibraryState = { skills: [], loaded: false, error: null, knownNames: new Set(), revision: 0 };
const known = new Set<string>();
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;

function publish(next: Omit<OvisSkillLibraryState, "knownNames">): void {
  state = { ...next, knownNames: new Set(known) };
  for (const listener of [...listeners]) listener();
}

export function readOvisSkillLibrary(): OvisSkillLibraryState {
  return state;
}

export function subscribeOvisSkillLibrary(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function remember(skills: readonly OvisSkill[]): void {
  for (const skill of skills) known.add(skill.name);
}

export async function loadOvisSkills(force = false): Promise<void> {
  if (inFlight !== null) return inFlight;
  if (state.loaded && !force) return;
  inFlight = fetchOvisSkills().then((response) => {
    remember(response.skills);
    publish({ skills: response.skills, loaded: true, error: null, revision: response.revision });
  }, (error: unknown) => {
    publish({ skills: state.skills, loaded: state.loaded, error: error instanceof Error ? error.message : String(error), revision: state.revision });
  }).finally(() => { inFlight = null; });
  return inFlight;
}

export async function addOvisSkill(input: OvisSkillInput): Promise<OvisSkill> {
  const skill = await createOvisSkill(input);
  remember([skill]);
  const skills = [...state.skills.filter((item) => item.id !== skill.id), skill].sort((a, b) => a.name.localeCompare(b.name));
  publish({ skills, loaded: true, error: null, revision: state.revision + 1 });
  return skill;
}

export async function editOvisSkill(id: string, patch: OvisSkillPatch): Promise<OvisSkill> {
  const skill = await updateOvisSkill(id, patch);
  remember([skill]);
  const skills = state.skills.map((item) => item.id === skill.id ? skill : item).sort((a, b) => a.name.localeCompare(b.name));
  publish({ skills, loaded: true, error: null, revision: state.revision + 1 });
  return skill;
}

export async function removeOvisSkill(id: string): Promise<void> {
  await deleteOvisSkill(id);
  // the removed name stays in `known`, so a draft that still mentions it is refused at send time
  publish({ skills: state.skills.filter((item) => item.id !== id), loaded: true, error: null, revision: state.revision + 1 });
}

/** Tests start from an empty library; also lets a fresh sign-in drop names from an earlier one. */
export function resetOvisSkillLibrary(): void {
  known.clear();
  inFlight = null;
  publish({ skills: [], loaded: false, error: null, revision: 0 });
}
