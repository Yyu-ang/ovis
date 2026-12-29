import { useCallback, useEffect, useState } from "react";
import type { UpdateChannel } from "../../../../packages/protocol/update.ts";
import { readAppUpdate, type AppUpdate, type DesktopAppUpdate } from "./desktopUpdate.ts";
import { callNative, hasNativeMethod } from "./nativeApp.ts";

type PreviewAction = "state" | "check" | "install" | "channel" | "web";

interface PreviewState extends AppUpdate {
  candidate?: string;
  latest?: string;
  notes?: string;
  verifying: boolean;
  webUpdates: boolean;
}

export interface PhoneAppUpdate extends DesktopAppUpdate {
  /** the app's own name (Ovis Preview, Ovis Nightly) */
  name: string;
  state: PreviewState;
  manageWeb: () => void;
}

/** An app from before the name was sent is a preview build: it was the only one with a feed */
export function readAppName(value: unknown): string {
  const name = (value as { name?: unknown } | null)?.name;
  return typeof name === "string" && name !== "" ? name : "Ovis Preview";
}

/**
 * Settings → About's row for the phone's preview app and the Nightly (the Android build types "preview" and "nightly",
 * PreviewUpdater): its version, a check that downloads a newer build, Restart to Update, which hands it to the system
 * installer, and in the Nightly, Get beta updates (channel "beta" on, "stable" off). Null in a browser, in every other
 * app build (they answer "off"), and in an app from before the method.
 */
export function usePreviewAppUpdate(): PhoneAppUpdate | null {
  const [native] = useState(() => hasNativeMethod("HerdrShell", "previewUpdate"));
  const [state, setState] = useState<PreviewState | null>(null);
  const [name, setName] = useState("Ovis Preview");
  const ask = useCallback(async (action: PreviewAction, options: Record<string, unknown> = {}, progressOnly = false) => {
    const raw = await callNative<unknown>("HerdrShell", "previewUpdate", { action, ...options });
    const answer = readAppUpdate(raw);
    if (answer) {
      const { candidate, latest, notes, verifying, webUpdates, code } = raw as Record<string, unknown>;
      setState(now => progressOnly && !now?.verifying &&
        now?.phase !== "checking" && now?.phase !== "downloading" ? now : {
        ...answer,
        version: typeof code === "number" ? answer.version + " (" + code + ")" : answer.version,
        ...(typeof candidate === "string" && { candidate }),
        ...(typeof latest === "string" && { latest }),
        ...(typeof notes === "string" && { notes }),
        verifying: verifying === true,
        webUpdates: webUpdates === true,
      });
      setName(readAppName(raw));
    }
    return answer;
  }, []);
  // a check already running (the one when the app opens) is joined, so the row hears when it ends
  useEffect(() => {
    if (!native) return;
    void ask("state").then((now) => {
      if (now?.phase === "checking" || now?.phase === "downloading") return ask("check");
    }).catch(() => {});
  }, [native, ask]);
  // The check resolves only at completion. Poll lightweight state while busy, never start
  // a second download. Late progress cannot replace a final response or a newer candidate.
  const busy = state?.phase === "checking" || state?.phase === "downloading" || state?.verifying;
  useEffect(() => {
    if (!busy) return;
    let open = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try { await ask("state", {}, true); }
      catch { /* The outstanding check still reports completion. */ }
      finally { if (open) timer = setTimeout(() => { void refresh(); }, 400); }
    };
    timer = setTimeout(() => { void refresh(); }, 400);
    return () => { open = false; clearTimeout(timer); };
  }, [busy, ask]);
  const check = useCallback(() => {
    setState((now) => now && { ...now, phase: "checking", error: null, notes: "", latest: "" });
    // a refused check ends the checking phase, so the row can be tried again
    void ask("check").catch((error: unknown) => {
      setState((now) => now && { ...now, phase: "failed", error: error instanceof Error ? error.message : String(error) });
    });
  }, [ask]);
  const install = useCallback(() => {
    void ask("install", state?.candidate ? { candidate: state.candidate } : {}).catch(() => {});
  }, [ask, state?.candidate]);
  // the switch follows the app's answer, so a setting that was not saved leaves it as it was
  const setChannel = useCallback((channel: UpdateChannel) => { void ask("channel", { channel }).catch(() => {}); }, [ask]);
  return native && state && state.phase !== "off"
    ? { state, name, installing: state.verifying, check, install, manageWeb: () => { void ask("web").catch(() => {}); }, setChannel: state.channel === null ? null : setChannel }
    : null;
}
