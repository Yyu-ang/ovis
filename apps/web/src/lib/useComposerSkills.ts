import { useEffect, useMemo, useState } from "react";
import type { SlashCommand } from "../../../../packages/protocol/slash-commands.ts";
import {
  expandOvisSkillReferences, findOvisSkillMentions, ovisSkillNameKey, type OvisSkill, type OvisSkillExpansion,
} from "../../../../packages/protocol/skill-library.ts";
import { loadOvisSkills, readOvisSkillLibrary, skillScope, subscribeOvisSkillLibrary, type OvisSkillLibraryState } from "./ovisSkills.ts";

function commandFor(skill: OvisSkill): SlashCommand {
  const firstLine = skill.body.split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
  return {
    name: skill.name,
    description: skill.description !== "" ? skill.description : firstLine.slice(0, 120),
    source: "skill",
    trigger: "@",
    origin: "user",
    id: `ovis-skill:${skill.id}`,
    ovisLibraryId: skill.id,
  };
}

export interface ComposerSkills {
  readonly library: OvisSkillLibraryState;
  /** rows the `@` menu lists ahead of the pane's own at-skills */
  readonly commands: readonly SlashCommand[];
  readonly bodies: Readonly<Record<string, string>>;
  /** skills mentioned in the current draft, in order */
  readonly referenced: readonly OvisSkill[];
  /** names that were in the library but are unavailable now */
  readonly missing: readonly string[];
  readonly expand: (text: string) => OvisSkillExpansion;
}

const unavailable: OvisSkillLibraryState = { skills: [], loaded: false, error: null, knownNames: new Set(), revision: 0 };

export function useComposerSkills(text: string, enabled = true): ComposerSkills {
  const [loaded, setLibrary] = useState<OvisSkillLibraryState>(() => readOvisSkillLibrary());
  const library = enabled ? loaded : unavailable;
  const scope = skillScope();
  useEffect(() => {
    if (!enabled) return;
    const update = () => setLibrary(readOvisSkillLibrary());
    const off = subscribeOvisSkillLibrary(update);
    update();
    void loadOvisSkills();
    return off;
  }, [enabled, scope]);

  const byKey = useMemo(() => {
    const unique = new Map<string, OvisSkill | null>();
    for (const skill of library.skills) {
      const key = ovisSkillNameKey(skill.name);
      unique.set(key, unique.has(key) ? null : skill);
    }
    return unique;
  }, [library.skills]);
  const commands = useMemo(() => library.skills.filter((skill) => byKey.get(ovisSkillNameKey(skill.name)) === skill).map(commandFor), [byKey, library.skills]);
  const bodies = useMemo(() => Object.fromEntries(library.skills.map((skill) => [skill.name, skill.body])), [library.skills]);

  const { referenced, missing } = useMemo(() => {
    const known = new Set([...library.knownNames, ...library.skills.map((skill) => skill.name)]);
    const mentions = findOvisSkillMentions(text, known);
    const seen = new Set<string>();
    const refs: OvisSkill[] = [];
    const absent: string[] = [];
    for (const mention of mentions) {
      const key = ovisSkillNameKey(mention.name);
      const skill = byKey.get(key);
      if (skill) {
        if (!seen.has(key)) { seen.add(key); refs.push(skill); }
      } else if (library.knownNames.has(mention.name) || [...library.knownNames].some((name) => ovisSkillNameKey(name) === key)) {
        if (!absent.includes(mention.name)) absent.push(mention.name);
      }
    }
    return { referenced: refs, missing: absent };
  }, [byKey, library.knownNames, library.skills, text]);

  const expand = useMemo(() => {
    const map = new Map(library.skills.map((skill) => [skill.id, skill]));
    return (draft: string) => expandOvisSkillReferences(draft, map, library.knownNames);
  }, [library.knownNames, library.skills]);

  return { library, commands, bodies, referenced, missing, expand };
}
