import { UPDATE_STEPS, type UpdateStatus, type UpdateStep } from "../../../../packages/protocol/update.ts";
import { formatBytes } from "./bridgeProgress.ts";
import { t } from "./i18n.ts";

export const STEPS: ReadonlyArray<{ step: UpdateStep; label: string }> = [
  { step: "download", label: "Downloading the update" },
  { step: "dependencies", label: "Installing dependencies" },
  { step: "typecheck", label: "Checking the new version" },
  { step: "build", label: "Building the app" },
  { step: "restart", label: "Restarting the app" },
];

export interface UpdateProgressView {
  step: string;
  label: string;
  percent: number;
  detail?: string | null;
}

export function describeUpdate(status: Pick<UpdateStatus, "phase" | "step" | "download_progress" | "download_size"> | null | undefined): UpdateProgressView | null {
  if (!status?.step || (status.phase !== "building" && status.phase !== "restarting")) return null;
  const index = UPDATE_STEPS.indexOf(status.step);
  const label = STEPS.find((entry) => entry.step === status.step)?.label;
  if (index < 0 || !label) return null;
  let percent = Math.round(((index + 0.5) / UPDATE_STEPS.length) * 100);
  let detail: string | null = null;
  if (status.step === "download") {
    const progress = status.download_progress;
    if (progress && progress.size > 0) {
      const done = Math.max(0, Math.min(progress.downloaded, progress.size));
      percent = Math.min(100, Math.floor((done / progress.size) * 100));
      detail = `${t("{done} of {total}", { done: formatBytes(done), total: formatBytes(progress.size) })} · ${percent}%`;
    } else if (typeof status.download_size === "number" && status.download_size > 0) {
      percent = 0;
      detail = formatBytes(status.download_size);
    }
  }
  return {
    step: t("Step {n} of {total}", { n: index + 1, total: UPDATE_STEPS.length }),
    label,
    percent,
    ...(detail === null ? {} : { detail }),
  };
}