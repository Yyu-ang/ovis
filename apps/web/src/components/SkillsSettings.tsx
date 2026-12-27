import { useEffect, useMemo, useState, type FormEvent } from "react";
import { BookOpen } from "lucide-react";
import { ApiError } from "@ovis/sdk/host";

import { filterOvisSkills, type OvisSkill } from "../../../../packages/protocol/skill-library.ts";
import { useT } from "../lib/i18n.ts";
import {
  addOvisSkill, editOvisSkill, loadOvisSkills, readOvisSkillLibrary, removeOvisSkill, subscribeOvisSkillLibrary,
  type OvisSkillLibraryState,
} from "../lib/ovisSkills.ts";
import { SettingsGroup, SettingsRow } from "./SettingsControls.tsx";

/** Settings → Skills: the reusable Ovis skill library that `@` references in the chat composer (issue #45). */
export function SkillsSettings({ watching }: { watching: boolean }) {
  const t = useT();
  const [library, setLibrary] = useState<OvisSkillLibraryState>(() => readOvisSkillLibrary());
  useEffect(() => {
    if (watching) return;
    const update = () => setLibrary(readOvisSkillLibrary());
    const off = subscribeOvisSkillLibrary(update);
    update();
    void loadOvisSkills(true);
    return off;
  }, [watching]);
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const visible = useMemo(() => filterOvisSkills(library.skills, query), [library.skills, query]);

  const messageFor = (error: unknown, deleting: boolean): string => {
    if (error instanceof ApiError) {
      switch (error.code) {
        case null: break;
        case "skill_name_taken": return t("A skill with that name already exists.");
        case "invalid_skill_name": return t("Enter a skill name with no spaces, @ or /.");
        case "invalid_skill_body": return t("Enter the skill body.");
        case "invalid_skill_description": return t("The description is too long.");
        case "skill_library_full": return t("The skill library is full. Delete a skill first.");
        case "skill_not_found": return deleting ? t("The skill was already deleted.") : t("The skill is no longer available.");
        case "read_only": return t("This device can only watch. Skills can't be changed here.");
        default: break;
      }
      return error.detail || (deleting ? t("The skill could not be deleted.") : t("The skill could not be saved."));
    }
    return error instanceof Error ? error.message : deleting ? t("The skill could not be deleted.") : t("The skill could not be saved.");
  };

  const resetForm = (): void => {
    setEditingId(null);
    setName("");
    setDescription("");
    setBody("");
  };

  const startEdit = (skill: OvisSkill): void => {
    setEditingId(skill.id);
    setName(skill.name);
    setDescription(skill.description);
    setBody(skill.body);
    setProblem(null);
    setNotice(null);
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (watching || busy) return;
    if (name.trim() === "") { setProblem(t("Enter a skill name.")); setNotice(null); return; }
    if (body.trim() === "") { setProblem(t("Enter the skill body.")); setNotice(null); return; }
    setBusy(true);
    setProblem(null);
    setNotice(null);
    const saving = editingId === null
      ? addOvisSkill({ name, description, body })
      : editOvisSkill(editingId, { name, description, body });
    void saving.then(() => {
      const updated = editingId !== null;
      resetForm();
      setNotice(updated ? t("Skill updated.") : t("Skill created."));
    }, (error: unknown) => setProblem(messageFor(error, false))).finally(() => setBusy(false));
  };

  const remove = (skill: OvisSkill): void => {
    if (watching || busy) return;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    void removeOvisSkill(skill.id).then(() => {
      if (editingId === skill.id) resetForm();
      setNotice(t("Skill deleted."));
    }, (error: unknown) => setProblem(messageFor(error, true))).finally(() => setBusy(false));
  };

  return (
    <section className="settings-section" data-section="skills" tabIndex={-1} aria-label={t("Skill library")}>
      <SettingsGroup>
        <SettingsRow icon={BookOpen} label={t("Skill library")} wide
          description={t("Reusable skills for chat. Type @ in a session's message box to reference one; Ovis expands its body when you send. Skills are shared across workspaces and paired PCs.")}>
          <span />
        </SettingsRow>
      </SettingsGroup>
      <div className="settings-card flex flex-col gap-3 p-3" data-skill-library>
        {watching ? <p className="m-0 text-status-blocked text-xs" role="note">{t("This device can only watch. Skills can't be changed here.")}</p> : <>
        <div className="flex flex-col gap-2">
          <label className="text-xs font-medium" htmlFor="skill-library-search">{t("Search skills")}</label>
          <input id="skill-library-search" className="input" type="search" value={query}
            placeholder={t("Search skills")} onChange={(event) => setQuery(event.target.value)} />
        </div>
        {library.error !== null && <p className="m-0 text-status-blocked text-xs" role="alert">{library.error}</p>}
        {!library.loaded && library.error === null && <p className="m-0 text-muted text-xs" role="status">{t("Loading skills…")}</p>}
        {library.loaded && library.skills.length === 0 && (
          <p className="m-0 text-muted text-xs">{t("No skills yet. Create one to reference it with @ in chat.")}</p>
        )}
        {library.skills.length > 0 && visible.length === 0 && (
          <p className="m-0 text-muted text-xs" role="status">{t("No skills match your search.")}</p>
        )}
        {visible.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={t("Skills")}>
            {visible.map((skill) => (
              <li key={skill.id} data-skill-id={skill.id} data-skill-name={skill.name}
                className="rounded-sm border border-border-hairline p-2">
                <div className="flex flex-wrap items-baseline gap-2">
                  <strong className="text-sm">@{skill.name}</strong>
                  {skill.description !== "" && <span className="text-muted text-xs">{skill.description}</span>}
                  {!watching && (
                    <span className="ml-auto flex gap-2">
                      <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => startEdit(skill)}>{t("Edit skill")}</button>
                      <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => remove(skill)}>{t("Delete skill")}</button>
                    </span>
                  )}
                </div>
                <pre className="mt-1 mb-0 max-h-32 overflow-auto whitespace-pre-wrap text-xs">{skill.body}</pre>
              </li>
            ))}
          </ul>
        )}
        {!watching && (
          <form className="flex flex-col gap-2 border-t border-border-hairline pt-3" onSubmit={submit} aria-label={editingId === null ? t("New skill") : t("Edit skill")}>
            <h3 className="m-0 text-sm font-medium">{editingId === null ? t("New skill") : t("Edit skill")}</h3>
            <label className="text-xs font-medium" htmlFor="skill-library-name">{t("Name")}</label>
            <input id="skill-library-name" className="input" value={name} maxLength={64} disabled={busy}
              placeholder={t("Skill name")} onChange={(event) => setName(event.target.value)} />
            <label className="text-xs font-medium" htmlFor="skill-library-description">{t("Description (optional)")}</label>
            <input id="skill-library-description" className="input" value={description} maxLength={400} disabled={busy}
              placeholder={t("Skill description")} onChange={(event) => setDescription(event.target.value)} />
            <label className="text-xs font-medium" htmlFor="skill-library-body">{t("Body")}</label>
            <textarea id="skill-library-body" className="input min-h-24" value={body} maxLength={20000} disabled={busy}
              placeholder={t("Skill body")} onChange={(event) => setBody(event.target.value)} />
            <div className="flex flex-wrap gap-2">
              <button type="submit" className="btn" disabled={busy}>{busy ? t("Saving skill…") : editingId === null ? t("Create skill") : t("Save changes")}</button>
              {editingId !== null && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => { resetForm(); setProblem(null); }}>{t("Cancel")}</button>}
            </div>
          </form>
        )}
        {problem !== null && <p className="m-0 text-status-blocked text-xs" role="alert">{problem}</p>}
        {notice !== null && <p className="m-0 text-xs" role="status">{notice}</p>}
        </>}
      </div>
    </section>
  );
}
