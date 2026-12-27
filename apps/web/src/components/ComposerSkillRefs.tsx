import type { OvisSkill } from "../../../../packages/protocol/skill-library.ts";
import { useT } from "../lib/i18n.ts";

/** The expanded body of the highlighted Ovis skill inside the composer's `@` menu, before it is picked or sent. */
export function ComposerSkillPreview({ name, body }: { name: string; body: string }) {
  const t = useT();
  return (
    <div className="border-t border-border-hairline px-3 py-2" role="region" aria-label={t("Skill preview")} data-skill-preview>
      <div className="text-2xs font-medium text-muted">{t("Expanded when sent")} · @{name}</div>
      <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap text-xs" data-skill-preview-body>{body}</pre>
    </div>
  );
}

/** The skills mentioned in the draft, each with the content that will be sent in place of the reference. */
export function ComposerSkillRefs({ skills, missing }: { skills: readonly OvisSkill[]; missing: readonly string[] }) {
  const t = useT();
  if (skills.length === 0 && missing.length === 0) return null;
  return (
    <section className="mb-1 rounded-sm border border-border-hairline bg-surface-well px-2 py-1.5 text-2xs" aria-label={t("Referenced skills")} data-skill-refs>
      <div className="font-medium">{t("Referenced skills")}</div>
      {missing.length > 0 && (
        <p className="my-1 text-status-blocked" role="alert">
          {t("Unavailable skills: {names}. Remove them or pick another skill before sending.", { names: missing.join(", ") })}
        </p>
      )}
      {skills.map((skill) => (
        <div key={skill.id} className="mt-1" data-skill-ref={skill.name}>
          <div className="font-medium">@{skill.name}{skill.description !== "" ? ` · ${skill.description}` : ""}</div>
          <pre className="mt-0.5 max-h-28 overflow-auto whitespace-pre-wrap text-2xs" data-skill-ref-body>{skill.body}</pre>
        </div>
      ))}
      {skills.length > 0 && <div className="mt-1 text-muted">{t("Sent expanded with your message to this session only.")}</div>}
    </section>
  );
}
