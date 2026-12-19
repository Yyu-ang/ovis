/**
 * Where CodeBuddy keeps a session: `<home>/projects/<cwd as a folder name>/<sessionId>.jsonl`.
 * The folder name is the working directory with the drive letter lowered and its colon and every
 * backslash turned into a hyphen (`c:\DDL\note` → `c-DDL-note`).
 *
 * Nothing in herdr names the session behind a CodeBuddy pane, so the file is chosen by what the
 * store itself can prove: a path the pane reports, or the only session file the pane's own
 * directory holds, or the one file of it that changed while the pane ran. Anything else answers
 * nothing rather than another conversation.
 */
import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { sameDirectory } from "../../platform/directory-key.ts";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { codebuddyFileIdentity } from "./codebuddy.ts";

const FIRST_BYTES = 8192;
const PANE_WINDOW_MS = 10 * 60 * 1000;

export function defaultCodebuddyHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const named = env["CODEBUDDY_HOME"];
  if (named !== undefined && named.trim() !== "") return named;
  return join(userHome(env, platform), ".codebuddy");
}

export function codebuddyProjectFolder(cwd: string): string {
  return cwd.replaceAll("\\", "/")
    .replace(/^([A-Za-z]):\//u, (_match, drive: string) => `${drive.toLowerCase()}-`)
    .replaceAll("/", "-")
    .replace(/^-+|-+$/gu, "");
}

function firstLine(path: string): string | null {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const buffer = Buffer.alloc(FIRST_BYTES);
    const read = readSync(fd, buffer, 0, FIRST_BYTES, 0);
    if (read <= 0) return null;
    const end = buffer.subarray(0, read).indexOf(0x0a);
    return buffer.subarray(0, end < 0 ? read : end).toString("utf8");
  } catch { return null; } finally { closeSync(fd); }
}

export interface CodebuddySessionFile {
  path: string;
  session: string;
}

/**
 * The session file a pane's directory holds, when the store names exactly one. `reportedPath` is a
 * path a pane itself named (herdr's agent_session), and is taken only when its first record agrees
 * on both the session id and the directory.
 */
export function codebuddySessionForPane(
  home: string, cwd: string, reportedPath?: string | null, now = Date.now(),
): CodebuddySessionFile | null {
  if (typeof reportedPath === "string" && reportedPath !== "") {
    const identity = codebuddyFileIdentity(firstLine(reportedPath) ?? "");
    const stem = reportedPath.split(/[\\/]/u).at(-1)?.replace(/\.jsonl$/u, "") ?? "";
    if (identity.session !== null && identity.session === stem && identity.cwd !== null && sameDirectory(identity.cwd, cwd)) {
      return { path: reportedPath, session: identity.session };
    }
    return null;
  }
  const folder = join(home, "projects", codebuddyProjectFolder(cwd));
  let names: string[];
  try { names = readdirSync(folder).filter((name) => name.endsWith(".jsonl")); } catch { return null; }
  const mine: { path: string; session: string; at: number }[] = [];
  for (const name of names) {
    const path = join(folder, name);
    let at: number;
    try { const stat = statSync(path); if (!stat.isFile()) continue; at = stat.mtimeMs; } catch { continue; }
    const identity = codebuddyFileIdentity(firstLine(path) ?? "");
    const stem = name.replace(/\.jsonl$/u, "");
    if (identity.session === null || identity.session !== stem) continue;
    if (identity.cwd === null || !sameDirectory(identity.cwd, cwd)) continue;
    mine.push({ path, session: identity.session, at });
  }
  if (mine.length === 0) return null;
  if (mine.length === 1) return { path: mine[0]!.path, session: mine[0]!.session };
  // more than one: only the single file that changed while the pane was working can be the one it shows
  const live = mine.filter((file) => now - file.at <= PANE_WINDOW_MS);
  if (live.length !== 1) return null;
  return { path: live[0]!.path, session: live[0]!.session };
}
