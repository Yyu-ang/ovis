import { useEffect, useState } from "react";
import { apiFetch } from "../lib/host.ts";
import { useT } from "../lib/i18n.ts";
import { UiDialog, UiDialogBody, UiDialogFooter, UiDialogHeader, UiDialogTitle } from "./ui/Dialog.tsx";

/**
 * Forwarding a browser into Ovis (#152) and importing a Chrome profile (#153) share one
 * dialog: the source step lists the three sources side by side -- a local tab through the
 * paired extension, the host environment's own Web Muse sessions, and a Chrome profile
 * imported from this PC. Unified DOM mirroring (#152) is still in progress, so each source
 * opens in its current mode and the dialog says so instead of promising the mirror.
 * The import entry skips the source step and lands on the profile list.
 */

export interface ChromeProfile {
  dir: string;
  name: string;
  user_name?: string | null;
}

export interface ChromeProfiles {
  chrome_running: boolean;
  chrome_found: boolean;
  profiles: ChromeProfile[];
}

export interface ChromeImportResult {
  panel_id: string;
  profile: { dir: string; name: string };
  backup?: string | null;
  verification: { state: "signed-in" | "needs-login" | "unknown"; detail?: string | null };
}

export interface ChromeImportApi {
  listProfiles: () => Promise<ChromeProfiles>;
  importProfile: (profileDir: string) => Promise<ChromeImportResult>;
}

async function readJson(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = body !== null && typeof body === "object" ? (body as { error?: { message?: unknown } }).error : undefined;
    throw new Error(typeof error?.message === "string" && error.message ? error.message : `HTTP ${response.status}`);
  }
  return body;
}

export const chromeImportApi: ChromeImportApi = {
  listProfiles: async () => readJson(await apiFetch("/api/browser-panels/chrome-profiles", { cache: "no-store" })) as Promise<ChromeProfiles>,
  importProfile: async (profileDir) => readJson(await apiFetch("/api/browser-panels/chrome-profiles/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profile_dir: profileDir, confirm: true }),
  })) as Promise<ChromeImportResult>,
};

type Step = "source" | "list" | "confirm" | "result";

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ChromeImportDialog({ initialStep, hostSessions, onClose, onPickLocalTab, onOpenHostSession, onNewHostSession, onOpenPanel, api = chromeImportApi }: {
  initialStep: "source" | "import";
  /** The host environment's existing Web Muse sessions, named for the source step. */
  hostSessions: readonly { id: string; label: string }[];
  onClose: () => void;
  onPickLocalTab: () => void;
  onOpenHostSession: (id: string) => void;
  onNewHostSession: () => void;
  onOpenPanel: (panelId: string) => void;
  api?: ChromeImportApi;
}) {
  const t = useT();
  const [step, setStep] = useState<Step>(initialStep === "source" ? "source" : "list");
  const [listing, setListing] = useState<ChromeProfiles | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<ChromeProfile | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ChromeImportResult | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (step !== "list") return;
    let live = true;
    setLoading(true);
    setError("");
    api.listProfiles()
      .then(next => { if (live) setListing(next); })
      .catch(cause => { if (live) setError(reason(cause)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [step, refresh, api]);

  const running = listing?.chrome_running === true;
  const runImport = async () => {
    if (!selected || !confirmed || running || busy) return;
    setBusy(true);
    setError("");
    try {
      setResult(await api.importProfile(selected.dir));
      setStep("result");
    } catch (cause) {
      setError(reason(cause));
    } finally {
      setBusy(false);
    }
  };
  const importAnother = () => {
    setSelected(null);
    setConfirmed(false);
    setResult(null);
    setError("");
    setStep("list");
    setRefresh(n => n + 1);
  };

  const sourceCard = "my-2 w-full rounded-md border border-border p-3 text-left hover:bg-elevated disabled:opacity-60";
  const title = step === "source" ? t("Forward a browser")
    : step === "confirm" ? t("Import this Chrome profile?")
    : t("Import Chrome profile…");

  return <UiDialog open overModal busy={busy} onClose={onClose} className="w-[min(100%,560px)]">
    <UiDialogHeader><UiDialogTitle>{title}</UiDialogTitle></UiDialogHeader>
    <UiDialogBody>
      {step === "source" && <>
        <p className="my-3 text-sm">{t("Where should this browser come from?")}</p>
        <p className="my-3 text-sm text-text-dim" role="status">{t("Unified mirroring is still in progress; for now, each source opens in the current mode.")}</p>
        <button type="button" className={sourceCard} onClick={onPickLocalTab}>
          <strong className="block">{t("Local browser tab")}</strong>
          <span className="block text-sm text-text-dim">{t("Pick a Muse or ChatGPT tab from a paired browser on this computer or the private network.")}</span>
        </button>
        <div className="my-2 rounded-md border border-border p-3">
          <strong className="block">{t("Host environment")}</strong>
          <span className="block text-sm text-text-dim">{t("Open an existing Web Muse session on this PC, or start a new one.")}</span>
          {hostSessions.length === 0
            ? <span className="mt-2 block text-sm text-text-dim">{t("No Web Muse session on this PC yet")}</span>
            : hostSessions.map(session => <button type="button" key={session.id} className="my-1 block w-full rounded-md border border-border p-2 text-left hover:bg-elevated"
              onClick={() => onOpenHostSession(session.id)}>{session.label}</button>)}
          <button type="button" className="btn mt-2" onClick={onNewHostSession}>{t("New Web Muse session")}</button>
        </div>
        <button type="button" className={sourceCard} onClick={() => setStep("list")}>
          <strong className="block">{t("Import Chrome profile…")}</strong>
          <span className="block text-sm text-text-dim">{t("Import a Chrome profile from this PC, with its sign-ins.")}</span>
        </button>
      </>}
      {step === "list" && <>
        <p className="my-3 text-sm">{t("Choose a Chrome profile to import")}</p>
        {loading && <p role="status" className="my-3 text-sm">{t("Looking for Chrome profiles…")}</p>}
        {!loading && listing && !listing.chrome_found && <p role="status" className="my-3 text-sm">{t("Chrome was not found on this PC.")}</p>}
        {!loading && listing?.chrome_found && listing.profiles.length === 0 && <p role="status" className="my-3 text-sm">{t("No Chrome profiles were detected on this PC.")}</p>}
        {running && <p role="alert" className="my-3 text-sm text-status-blocked">{t("Chrome is running. Close Chrome first, then refresh — importing while it runs can copy a half-written profile.")}</p>}
        {listing?.profiles.map(profile => <button type="button" key={profile.dir} className={sourceCard}
          disabled={running || busy}
          onClick={() => { setSelected(profile); setConfirmed(false); setError(""); setStep("confirm"); }}>
          <strong className="block truncate">{profile.name}</strong>
          {profile.user_name && <span className="block truncate text-sm">{profile.user_name}</span>}
          <span className="block truncate text-sm text-text-dim">{profile.dir}</span>
        </button>)}
        {error && <p role="alert" className="my-3 text-sm text-status-blocked">{t("Could not read the Chrome profiles on this PC.")} {error}</p>}
      </>}
      {step === "confirm" && selected && <>
        <p className="my-3 text-sm"><strong>{selected.name}</strong>{selected.user_name ? ` · ${selected.user_name}` : ""} · <span className="text-text-dim">{selected.dir}</span></p>
        <ul className="my-3 list-disc space-y-2 pl-5 text-sm">
          <li>{t("This copies every site sign-in in {name} into a new Ovis browser environment on this PC.", { name: selected.name })}</li>
          <li>{t("The copy stays on this PC. Nothing is uploaded.")}</li>
          <li>{t("After importing, the copy and Chrome drift apart. Using both can invalidate sessions, so a site may ask you to sign in again in one of them.")}</li>
          <li>{t("The target environment's original profile is backed up first, so the import can be rolled back.")}</li>
          <li>{t("Deleting the panel later deletes this imported environment and its sign-ins.")}</li>
        </ul>
        {running && <p role="alert" className="my-3 text-sm text-status-blocked">{t("Chrome is running. Close Chrome first, then refresh — importing while it runs can copy a half-written profile.")}</p>}
        <label className="my-3 flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1 flex-none" checked={confirmed} disabled={busy}
            onChange={event => setConfirmed(event.target.checked)} />
          <span>{t("I understand this copies all sign-ins in this profile into Ovis on this PC.")}</span>
        </label>
        {error && <p role="alert" className="my-3 text-sm text-status-blocked">{t("The import did not finish.")} {error}</p>}
      </>}
      {step === "result" && result && <>
        <p className="my-3 text-sm"><strong>{result.verification.state === "signed-in" ? t("Imported and signed in")
          : result.verification.state === "needs-login" ? t("Imported — sign-in needed")
          : t("Imported — sign-in not verified")}</strong></p>
        <p className="my-3 text-sm">{result.verification.state === "signed-in"
          ? t("{name} is imported and its sign-in checked out. Open the session to use it.", { name: result.profile.name })
          : result.verification.state === "needs-login"
          ? t("{name} is imported, but its sign-in did not carry over. Open the session and sign in again.", { name: result.profile.name })
          : t("{name} is imported, but Ovis could not verify its sign-in. Open the session and sign in again if asked.", { name: result.profile.name })}</p>
        {result.verification.detail && <p className="my-3 text-sm text-text-dim">{result.verification.detail}</p>}
        {result.backup && <p className="my-3 break-all text-sm text-text-dim">{t("Backup of the original profile: {backup}", { backup: result.backup })}</p>}
      </>}
    </UiDialogBody>
    <UiDialogFooter>
      {step === "list" && <>
        {initialStep === "source" && <button type="button" className="btn" disabled={busy} onClick={() => setStep("source")}>{t("Back")}</button>}
        <button type="button" className="btn" disabled={busy || loading} onClick={() => setRefresh(n => n + 1)}>{t("Refresh")}</button>
      </>}
      {step === "confirm" && <>
        <button type="button" className="btn" disabled={busy} onClick={() => setStep("list")}>{t("Back")}</button>
        <button type="button" className="btn btn-primary" disabled={busy || !confirmed || running} onClick={() => void runImport()}>
          {busy ? t("Importing…") : t("Import profile")}
        </button>
      </>}
      {step === "result" && result && <>
        <button type="button" className="btn" onClick={importAnother}>{t("Import another profile")}</button>
        <button type="button" className="btn btn-primary" onClick={() => onOpenPanel(result.panel_id)}>
          {result.verification.state === "signed-in" ? t("Open session") : t("Open session to sign in again")}
        </button>
      </>}
      <button type="button" className="btn" disabled={busy} onClick={onClose}>{step === "result" ? t("Done") : t("Cancel")}</button>
    </UiDialogFooter>
  </UiDialog>;
}
