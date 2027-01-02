import "./platform/adopt-legacy-env.ts";
import { ExtensionBridge } from "./services/browser/extension-bridge.ts";
import { BrowserPanels } from "./services/browser/browser-panels.ts";
import { BrowserControls } from "./services/browser/browser-control.ts";
import { PanelBrowsers } from "./services/browser/headless-page.ts";
import { ChromeProfileImport } from "./services/browser/chrome-profile-import.ts";
import { AuditLog } from "./services/access/audit-log.ts";
import { LAUNCHED_BY_RUST } from "./platform/launcher-channel.ts";
import { launcherUpdates } from "./services/updates/launcher-updates.ts";
import { claimServerState, machineEngine, machineFailure, machineHerdrBinary, machineSnapshot, machineSocket, machineSocketRefusal, machineUnauthorized, MACHINE_DIRECT_CARRIER_ENABLED, ownerSocketPath } from "./services/machines/machine-profile.ts";
import { ProfileFolderError, profileFolderRefusal } from "./platform/profile-marker.ts";
import { refuseStart, tellRefusal } from "./platform/start-refusal.ts";
import { holdForLife, OwnerGuardBusy } from "./platform/owner-guard.ts";
import { fleetPreview } from "./platform/preview.ts";
import { createCore, serverPorts, StoppedSessions, type SocketData } from "./core/index.ts";
import { ClientConnectionLog } from "./routes/client-connection-log.ts";
import { RequestLog } from "./routes/request-log.ts";
import { RelayReceiptIds } from "./services/machines/machine-relay.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { OrderSequence } from "./platform/order-sequence.ts";
import { readHerdrProfiles } from "./services/machines/herdr-profiles.ts";
import { accessSync, chmodSync, constants, lstatSync, rmSync, statSync } from "node:fs";
import { recordDesktopListener } from "./services/desktop-listener.ts";
import { serverUrl } from "./herdr-core/core-lock.ts";
import { appBuild } from "./services/updates/app-revision.ts";
import { dirname, join } from "node:path";
import type { PendingMessage, SessionSnapshot } from "../../packages/protocol/protocol.ts";
import { DEFAULT_PORT } from "../../packages/protocol/protocol.ts";
import { isLoopbackBind, lanExposed } from "./services/access/access.ts";
import { DeviceStore, markBeforeMove } from "./services/access/devices.ts";
import { readDeviceRegistry, type StoredDevice } from "./services/access/device-registry.ts";
import { PreferenceStore } from "./services/preferences.ts";
import { readOmpHeldFilesSetting } from "./agents/omp/omp.ts";
import { readAgentAliases, useApprovalHub } from "./panes/agent-launch.ts";
import { ApprovalHub } from "./approvals/hub.ts";
import { useTerminalCommandDeps } from "./pane-models/type-command.ts";
import { endLeftoverAcpKeepers } from "./services/acp-leftovers.ts";

import { driverApprovals } from "./agents/agent-driver.ts";
import { CodexServers, codexSession } from "./approvals/codex-servers.ts";
import { SeenStore } from "./services/notify/seen.ts";
import type { InboxReport } from "../../packages/protocol/inbox.ts";
import { InboxStore } from "./services/inbox/inbox.ts";
import { TeamStore } from "./services/team/team.ts";
import { ClusterStore } from "./services/clusters/cluster-store.ts";
import { clusterOverviewSource } from "./services/clusters/overview-source.ts";
import { AcpCoordinatorClient } from "./services/team/acp-coordinator.ts";
import { createClusterClassificationAdapter } from "./services/classify/cluster-bridge.ts";
import { classifyHostConfigFromEnv, createHostClassificationRuntime } from "./services/classify/runner.ts";
import { startClassificationTicker } from "./services/classify/ticker.ts";
import { SkillLibraryStore } from "./services/skills/skill-library.ts";
import { resolveReportAgent } from "../../packages/protocol/report-agent.ts";
import { canonicalAgentId, paneMatchesAgent, paneReadiness, paneReadyStatus, resolveMachineRoute, resolveWorkspaceTarget } from "./services/team/targets.ts";
import type { TeamDispatchTarget } from "../../packages/protocol/team-desk.ts";
import { applyPaneModelChange } from "./panes/pane-model.ts";
import type { SeenFinish } from "../../packages/protocol/seen.ts";
import { TailnetIdentitySource } from "./services/access/tailscale.ts";
import { SHELL_AGENTS, ShellAgentLocator } from "./agents/shell-agents.ts";
import { AgentDetector, catalogLocator, defaultLoginProbe } from "./panes/agent-catalog-detect.ts";
import { InstalledLookup } from "./platform/installed-lookup.ts";
import { agentCatalogFor } from "./routes/agent-catalog-routes.ts";
import { AGENT_CATALOG, catalogPlatform } from "../../packages/protocol/agent-catalog.ts";
import { AgentInstaller } from "./panes/agent-catalog-install.ts";
import { herdrSocketPath, ping } from "./herdr/client.ts";
import { coreConnection, coreRestoreScreen, coreSeenMarker, hcBin, hcMachine, heldCoreEndpoint, runtime, type RuntimeAgents, setRuntime, startCoreConfig, startRuntime, stopServedRuntime } from "./herdr-core/runtime.ts";
import { platformProcesses, ResumeReports } from "./agents/resume-report.ts";
import { opencodeDatabasePath, opencodeRootSessions, opencodeSessionsTitled, opencodeTabsOn } from "./agents/opencode/opencode.ts";
import { processEnvironment } from "./agents/letta/letta-store.ts";
import { capabilities } from "./runtime/capabilities.ts";
import { chooseRuntime, runtimeService, type RuntimeChoice, type RuntimeService } from "./herdr-core/runtime-choice.ts";
import { startChosenRuntime } from "./herdr-core/runtime-start.ts";
import { answeredTerminalEnv } from "./herdr-core/terminal-env.ts";
import { moveService, type HcInstaller } from "./services/machines/runtime-move-service.ts";
import { herdrImportSocket } from "./services/machines/runtime-move.ts";
import { moveLockPath } from "./services/machines/runtime-move-lock.ts";
import { bridgePins } from "./herdr-core/pin-label.ts";
import { herdrCoreFacts, rediscoverHc } from "./herdr-core/discovery.ts";
import { HC_RELEASE, hcInstallTarget, installHc } from "./herdr-core/install.ts";
import { userHome } from "../../packages/protocol/user-home.ts";
import { LOCAL_MACHINE, type RuntimeFallback } from "../../packages/protocol/machines.ts";
import { defaultStateDir } from "./services/notify/push.ts";
import { mergeSiblingState, recordedLegacyCredential, siblingStateDir } from "./services/state-merge.ts";
import { mergeTailnetNodes, TailnetNodes } from "./services/access/tailnet-nodes.ts";
import { sweepSshDirs } from "./services/machines/ssh.ts";
import { OpenCodePromptState } from "./agents/opencode/opencode-prompt.ts";
import { noteHookCommand, readHeldApprovals } from "./panes/command-sends.ts";
import { readToldModes } from "./panes/conversation.ts";
import { readToldSessions } from "./panes/transcript-paths.ts";
import { publishConversationDelta } from "./agents/common/conversation-delta.ts";
import { connectUpdater } from "./services/updates/update-api.ts";
import { HerdrUpdater } from "./services/updates/herdr-update.ts";
import { PortalService } from "./services/access/portal.ts";
import { RelayService } from "./relay/service.ts";
import { AccountMailbox, accountServiceUrl, passAccountService } from "./account/mailbox.ts";
import { PcAccountState } from "./account/pc-binding.ts";
import { inspectSavedServerId, relayIdentityPath } from "./relay/identity.ts";
import { snapshotPorts } from "./account/snapshot-ports.ts";
import { mergeLocalRevokes, migrateAccountState } from "./account/legacy-state.ts";
import { checkStateFolder, claimStateFolder, heldStateFolderPath, realStateDirectory, refuseStateSettings, type StateFolderHold, StateFolderRefusal, stateFolderEntry, stateFolderRefusal } from "./platform/state-folder.ts";
import { deviceStoreRows } from "./account/device-store-rows.ts";
import { mergeAccountState } from "./account/account-merge.ts";
import { AccountMove } from "./account/account-move.ts";
import { openPcAccountSocket } from "./account/recovery-server.ts";
import { JoinNotices } from "./services/access/join-notices.ts";
import { Telemetry } from "./services/telemetry.ts";
import { UsageService } from "./services/usage/usage.ts";
import { createSystemSampler } from "./services/system-stats.ts";
import { CLIProxyService } from "./services/usage/cliproxy.ts";
import { CLIProxyRoutes } from "./routes/cliproxy-routes.ts";
import { UsageLoginService } from "./services/usage/usage-login.ts";
import { UsageAccountList } from "./services/usage/usage-account-list.ts";
import { PeerUsageSync } from "./services/usage/usage-peer.ts";
import { VoiceService } from "./services/voice.ts";
import { homedir, hostname as hostName } from "node:os";
import { installAgentSkills } from "./services/agent-skills.ts";
import { loopbackRelay, registerBridge, relayTarget } from "./services/machines/bridge.ts";
import { cameThroughChannel, newBridgeKey, serveBridgeChannel } from "./services/machines/bridge-channel.ts";
import { exportPublicKey, type KeyPair } from "../../packages/crypto/vendor/paseo-e2ee/e2ee.ts";
import { PiSessionReader } from "./agents/pi/pi-session-metadata.ts";
import { herdrConfigPath } from "../../packages/hc/config-file.ts";
import { HerdrSidebarConfig, snapshotWithoutHiddenTokens } from "./herdr-host/herdr-sidebar.ts";
import { closeCodexDaemonSources } from "./agents/codex/codex-daemon.ts";
import { defaultCodexHome } from "./agents/codex/codex-home.ts";
import { holdOpenCodeNative } from "./panes/opencode-native.ts";
import { holdCommandHistory } from "./agents/claude/claude-command-history.ts";
import { holdFilePool } from "./platform/file-pool.ts";
import { handleRequest, type RequestServices, type ServerContext } from "./routes/dispatch.ts";
import type { ServerOptions } from "./routes/server-options.ts";
import { catalogLocate, startSideQuestions } from "./panes/side-question.ts";
import { lanHttpsCertificate, lanHttpsConfig, privateLanAddresses, privateLanPeer } from "./services/access/lan-https.ts";
import { jsonResponse } from "./platform/http.ts";



export const SUBMIT_DELAY_MS = 120;
/**
 * herdr holds a lone ESC typed through the attach pty ~150ms (measured) to tell it from
 * an Alt+key: a composer message waits this long after the pane's last keystroke, so a
 * Stop tapped just before Send still reaches the pane first.
 */
export const TYPED_SETTLE_MS = 300;
/**
 * A terminal key (WS `keys`) goes through herdr's RPC, around the attach pty: it waits this long
 * after the pane's last pty keystroke so it never overtakes typing on its way through the
 * sidecar and the attach, and the whole TYPED_SETTLE_MS when that keystroke ended in an ESC
 * herdr may still be holding. Short enough that a held arrow between typed letters shows no lag.
 */
export const KEY_SETTLE_MS = 40;
/**
 * Nothing of a composer message is typed once this long has passed since it reached the
 * server (it can wait behind a stalled one in the pane's queue): it answers submit_timeout
 * instead. A send that starts in time ends within two more 10s RPCs, before the client
 * stops waiting (SUBMIT_TIMEOUT_MS in apps/web/src/lib/ws.ts), so a message it gave up on never
 * reaches the pane later.
 */
export const SUBMIT_DEADLINE_MS = 45_000;
const DRAFT_CLEAR_WAIT_MS = 1_500;
const DRAFT_CLEAR_POLL_MS = 50;
const SHUTDOWN_DRAIN_MS = 4_000;


/**
 * What Bun.serve admits before a route runs (64 MiB). The ~55.9 MB body of a 40 MiB file is under it,
 * so the attachment route answers it with its JSON reason. The browser refuses a file over
 * MAX_ATTACHMENT_BYTES before it uploads (apps/web/src/lib/api.ts), so only a non-browser client that sends
 * more than this can still see Bun's own empty 413.
 */
const BUN_BODY_CEILING = 64 * 1024 * 1024;

export function herdrCoreInstaller(): HcInstaller {
  return {
    offer: () => hcInstallTarget() !== null && herdrCoreFacts()?.version === null ? { version: HC_RELEASE.version } : null,
    install: async () => {
      const installed = await installHc({ home: userHome() });
      if ((await rediscoverHc()) === null) {
        installed.undo();
        throw new Error("herdr-core was installed, but Ovis does not find it; it was taken out again");
      }
    },
  };
}

/** what herdr-core reads off this PC's agents (herdr-core/runtime.ts RuntimeAgents) */
export const herdrCoreAgents: RuntimeAgents = {
  codexSession,
  adapter: {
    opencodeTitled: (title) => opencodeSessionsTitled(opencodeDatabasePath(), title),
    opencodeRoots: (ids, pid) => opencodeTabsOn((pid === null ? null : processEnvironment(pid)) ?? process.env) ? [] : opencodeRootSessions(opencodeDatabasePath(), ids),
  },
  resumeReports: (hc, platform) => {
    const processes = platformProcesses(platform);
    return processes === null ? null : new ResumeReports({ hc, processes });
  },
};

export interface ServerInstance {
  /** the protected channel's port on 127.0.0.1, which a bridge's registration names (bridge-channel.ts); none without one */
  bridgeChannelPort?: number;
  /** the 127.0.0.1 port the channel carries its requests to (channelListener); none without a channel */
  bridgeChannelTarget?: number;
  readonly context: ServerContext;
  port: number;
  hostname: string;
  lanHttps: { port: number; addresses: readonly string[]; sha256: string } | null;
  statusReady: Promise<void>;
  focusReady: Promise<void>;
  alertsSettled: () => Promise<void>;
  warmAgentCatalog: () => void;
  queueFirstMessage: (paneId: string, text: string, kind: string, requester?: string | null, launchedPid?: number | null) => Promise<PendingMessage>;
  stop: () => Promise<void>;
}

/** whether this process may look up names inside `dir` (search permission), as reading its identity file needs */
const searchable = (dir: string): boolean => {
  try { accessSync(dir, constants.X_OK); return true; } catch { return false; }
};

type SiblingIdentityCheck =
  | { kind: "same"; ownId: string | undefined; otherId: string | undefined }
  | { kind: "different" }
  | { kind: "unreadable"; reason: string };

/**
 * Compares this folder's saved relay identity with a candidate sibling's without creating or
 * modifying either file. Only an absent identity (`missing`) or matching `server_id` counts as the
 * same install; an identity file that exists yet cannot be read or parsed proves nothing and is
 * reported as `unreadable` so the sibling is neither repaired, migrated, nor merged and paired
 * devices stay out until it is fixed or removed.
 */
function compareSiblingIdentity(stateDir: string, other: string): SiblingIdentityCheck {
  const mine = inspectSavedServerId(stateDir);
  const theirs = inspectSavedServerId(other);
  if (theirs.kind === "unreadable") {
    const both = mine.kind === "unreadable"
      ? `, and this folder's relay identity file ${relayIdentityPath(stateDir)} cannot be read (${mine.reason})`
      : "";
    return {
      kind: "unreadable",
      reason: `its relay identity file ${relayIdentityPath(other)} cannot be read (${theirs.reason})${both}. Restore or fix it, or remove ${other} if it is not this install's`,
    };
  }
  if (mine.kind === "unreadable") {
    return {
      kind: "unreadable",
      reason: `this folder's relay identity file ${relayIdentityPath(stateDir)} cannot be read (${mine.reason}), so the two folders cannot be matched. Restore or fix ${relayIdentityPath(stateDir)}`,
    };
  }
  if (mine.kind === "id" && theirs.kind === "id" && mine.id !== theirs.id) return { kind: "different" };
  return {
    kind: "same",
    ownId: mine.kind === "id" ? mine.id : undefined,
    otherId: theirs.kind === "id" ? theirs.id : undefined,
  };
}

/**
 * What this server may do with the install's other state folder `dir`, a real folder of this account's (another
 * account's is no folder of this install, and the caller leaves it alone first): merge from it and write to it (`use`)
 * when it passes a server's own check (checkStateFolder, which repairs one of the owner's it may not read as the server's
 * own folder is repaired). One that another Ovis serving herdr-core holds, or whose hold cannot be checked, is left alone, but a
 * removal of a device recorded there alone cannot be read: `refused` says why and what to do, and the caller keeps
 * paired devices and tailnet sign-ins out where the folder is this install's own.
 */
function siblingStatus(dir: string): { use: boolean; refused: string | null } {
  try { checkStateFolder(dir); return { use: true, refused: null }; }
  catch (error) {
    if (!(error instanceof StateFolderRefusal)) throw error;
    return { use: false, refused: error.message };
  }
}

// Legacy cleanup and a sibling merge can both remove a row or its origin. Check each folder's
// own numbers first, while they can still show that its counter is missing or behind (P21, S29).
function checkedAccount(dir: string): PcAccountState {
  const registry = readDeviceRegistry(join(dir, "devices.json"), false);
  const account = PcAccountState.open(dir);
  if (registry.kind === "ok") account.checkRows(registry.devices);
  return account;
}

export function createServer(
  provided: ServerOptions = {},
): ServerInstance {
  // resolved once: a merge can give the old dir files of its own, after which resolving again could name the other dir
  const stateDir = provided.stateDir ?? defaultStateDir();
  // a second look for the profile's marker (serve() looked before anything else), before anything here reads the
  // folder, the device list first: a profile that started at the same moment may have marked it since
  if (provided.profile !== "machine") {
    const refusal = profileFolderRefusal(stateDir);
    if (refusal !== null) throw new ProfileFolderError(refusal);
  }
  const options = provided.profile === "machine" ? { ...provided,
    machineEngine: machineEngine(stateDir, provided.port ?? Number(process.env["PORT"] ?? 0)),
    // OVIS_TOKEN lets nobody in: the local owner is the caller on the owner's socket
    token: "", hostname: "127.0.0.1", ipv6Loopback: false, lanHttps: undefined, portal: undefined,
    // nothing updates this server from inside it: its updates answer `updates_unmanaged`, whatever updater it is given
    updates: undefined, herdrUpdate: undefined, herdrCoreInstaller: undefined, herdrCoreFacts: undefined, runtimeService: undefined,
    machines: false, bridgeOnly: false, localFiles: true, registerBridge: false, tailscaleServeOnly: false,
  } : provided;
  if (options.profile === "machine") {
    setRuntime("herdr");
    if (options.machineEngine !== "herdr" && options.machineRefusal === undefined) process.env["HERDR_SOCKET"] = join(stateDir, "unavailable", "herdr.sock");
  }
  const bootId = process.env["OVIS_BOOT_ID"] || randomUUID();
  const orderSequence = new OrderSequence(bootId);
  const hostname = options.hostname ?? process.env["HOST"] ?? "127.0.0.1";
  const ipv6Loopback = (options.ipv6Loopback ?? process.env["OVIS_IPV6_LOOPBACK"] === "1") && hostname === "127.0.0.1";
  /** Empty token = gate disabled; every route then behaves exactly as it did before auth existed. */
  const token = options.token ?? process.env["OVIS_TOKEN"] ?? "";
  // A folder of another relay identity is another PC, not a source of rows, account state or pairings, Step 2 on or
  // off (P12, T48): asked before its pin counts for anything, so another PC's folder changes nothing for a PC that
  // follows no list
  // The local pairing registry and owner socket both need the private folder even on a first, accountless run: made 0700
  // where absent, and checked as serve() checks it (claimStateFolder: a real folder of this account's that no other Ovis
  // serving herdr-core holds, its lease let go of at once) before anything here writes to it, unless serve() claimed
  // it already. A bridge starts here (remote-entry.ts, machine-entry.ts)
  if (options.stateFolderHold) heldStateFolderPath(stateDir, options.stateFolderHold);
  else if (options.stateFolderClaimed !== true) checkStateFolder(stateDir);
  const candidate = options.siblingStateDir;
  const ownedSibling = candidate && realStateDirectory(candidate)
    && (process.platform === "win32" || lstatSync(candidate, { throwIfNoEntry: false })?.uid === process.geteuid?.())
    ? candidate : null;
  // the install's other folder is merged from and written to only once it passes the same check as this server's own;
  // one of this install's it may not write keeps paired devices and tailnet sign-ins out instead (siblingStatus).
  // Another install's folder (its relay identity names another PC) is not looked at further, its mode included; one
  // whose identity this account may not even look up (no search permission) or whose relay identity file cannot be
  // read or parsed is neither repaired nor migrated nor merged from, and, as it may be this install's, keeps paired
  // devices and tailnet sign-ins out as a held one does.
  const siblingIdentity = ownedSibling && searchable(ownedSibling) ? compareSiblingIdentity(stateDir, ownedSibling) : null;
  const siblingSeen = !ownedSibling ? null
    : !searchable(ownedSibling) ? { use: false, refused: `its identity cannot be read (no permission to look inside it). Give your account access to it (chmod u+rwx ${ownedSibling}), or remove it if it is not this install's` }
    : siblingIdentity?.kind === "unreadable" ? { use: false, refused: siblingIdentity.reason }
    : siblingIdentity?.kind === "same" ? siblingStatus(ownedSibling) : null;
  const sibling = ownedSibling && siblingSeen?.use === true ? ownedSibling : null;
  const siblingBlocked = ownedSibling && siblingSeen?.refused
    ? `Paired devices and Tailscale sign-ins are kept out while the install's other state folder ${ownedSibling} cannot be read, as a device's removal may be recorded there alone: ${siblingSeen.refused}; then start Ovis again`
    : null;
  if (siblingBlocked !== null) console.warn(`[state] ${siblingBlocked}`);
  const opensAll = true;
  /** paired devices (apps/host/services/access/devices.ts) and the PC's Tailscale login: the two ways in besides the token and this PC itself */
  const ovisRelay = (typeof options.relay === "function" ? options.relay() : options.relay)
    ?? new RelayService({ stateDir, accountService: passAccountService(options.accountService?.url), ...(options.accountService?.fetch ? { accountFetch: options.accountService.fetch } : {}) });
  const serverIdNow = () => ovisRelay.currentIdentity()?.server_id ?? null;
  const pcAccount = checkedAccount(stateDir);
  const damage = pcAccount.strict ?? (sibling ? checkedAccount(sibling).strict : null);
  const activeMigration = damage ? null : migrateAccountState(stateDir);
  const siblingMigration = sibling && !damage ? migrateAccountState(sibling) : null;
  // Local Revokes apply even while the numbered rows must stay untouched.
  const sharedRevokes = sibling && !activeMigration ? mergeLocalRevokes(stateDir, sibling, { migrationDeferred: damage !== null }) : null;
  const migrationError = damage ?? activeMigration ?? sharedRevokes ?? siblingMigration;
  if (sibling && migrationError === null) pcAccount.takeSibling(sibling);
  const blocked = migrationError ?? pcAccount.strict;
  const untouched = blocked !== null;
  if (blocked) console.error(blocked);
  const accountMerge = sibling && !untouched ? mergeAccountState(stateDir, sibling) : null;
  // A browser-only folder never saved a relay identity: the twin rows and the merge record are the evidence, scoped to
  // the one identity this PC has; two different identities are two PCs and witness nothing.
  const ownIdentity = opensAll && sibling && siblingIdentity?.kind === "same" ? siblingIdentity.ownId : undefined;
  const otherIdentity = opensAll && sibling && siblingIdentity?.kind === "same" ? siblingIdentity.otherId : undefined;
  const ownBinding = pcAccount?.binding()?.bind_id;
  const otherBinding = opensAll && sibling && !untouched ? PcAccountState.open(sibling).binding()?.bind_id : undefined;
  const pcIdentity = ownIdentity === undefined || otherIdentity === undefined || ownIdentity === otherIdentity ? ownIdentity ?? otherIdentity : undefined;
  const sharedLegacyIdentity = pcIdentity !== undefined && (ownBinding === undefined || otherBinding === undefined || ownBinding === otherBinding)
    ? pcIdentity : undefined;
  // Before the first migration, the legacy rows themselves establish the PC's account. A recorded clear is never fresh.
  const bindingRule = pcAccount && pcAccount.strict === null && (!pcAccount.migrating || pcAccount.clears().length > 0)
    ? { boundAccount: pcAccount.account() } : {};
  const moved = (pcAccount?.clears() ?? []).flatMap(({ moved }) =>
    moved && moved.from !== bindingRule.boundAccount ? [{ account: moved.from, at: moved.at }] : []);
  const merge = sibling && !untouched ? mergeSiblingState(stateDir, sibling, undefined, opensAll ? { ...bindingRule, holdImports: false,
    dropConflictingKeys: true, sharedLegacyIdentity,
    ...(moved.length ? { moved: (row: StoredDevice) => moved.reduce(markBeforeMove, row) } : {}) } : {}) : null;
  const siblingLegacyCredential = merge ? merge.legacyCredential : !untouched ? recordedLegacyCredential(stateDir) : undefined;
  const accountBlocked = siblingBlocked ?? migrationError ?? accountMerge;
  // A skipped merge leaves this folder without the sibling's saved or pending node denials.
  let tailnetMerge = sibling ? blocked : null;
  if (sibling && !untouched) {
    try { tailnetMerge = mergeTailnetNodes(stateDir, sibling); }
    catch (error) { tailnetMerge = `cannot merge the tailnet nodes of ${sibling}: ${error instanceof Error ? error.message : String(error)}`; }
  }
  const tailnetNodes = new TailnetNodes(stateDir, siblingBlocked ?? tailnetMerge, Date.now, sibling && !untouched ? sibling : null);
  const opened: { rows: ReturnType<typeof deviceStoreRows> | null } = { rows: null };
  const rowsForDevices = (devices: DeviceStore) => opened.rows = deviceStoreRows({ stateDir, serverId: serverIdNow, pc: pcAccount }, devices,
    key => accountMailbox.listHeld(key));
  const devices: DeviceStore = new DeviceStore(stateDir, merge?.devicesBlocked ?? damage ?? pcAccount.strict, accountBlocked, {
    pc: pcAccount, joinedRows: rowsForDevices, siblingLegacyCredential,
    foreignSibling: siblingIdentity !== null && siblingIdentity.kind !== "same",
  });
  devices.attachTailnetNodes(tailnetNodes);
  // a join is told to every window of this PC that opens until one of them sees it (apps/host/services/access/join-notices.ts)
  const joins = new JoinNotices(join(stateDir, "join-notices.json"), (id) => devices.has(id));
  devices.onPaired((event, origin) => joins.add(event, origin));
  const accountRows = opened.rows;
  const accountHolds = { enrolling: () => pcAccount?.binding()?.pending === true };
  const accountMailbox = new AccountMailbox({
    pendingPath: join(stateDir, "account-pending.json"), completionPath: join(stateDir, "account-completion.json"),
    ...(opensAll ? { snapshot: { account: () => devices.account(), ports: () => readPorts?.() ?? null, used: () => accountRows?.store()?.usedReport() ?? [] } } : {}),
    devices, identity: () => ovisRelay.currentIdentity(),
    service: (() => { try { return accountServiceUrl(options.accountService?.url); } catch (error) { return error instanceof Error ? error : new Error(String(error)); } })(), ...(options.accountService?.fetch ? { fetch: options.accountService.fetch } : {}),
  });
  const accountMove = pcAccount === null ? null : AccountMove.open({ stateDir, sibling: sibling ?? null, devices, relay: ovisRelay,
    mailbox: accountMailbox });
  // the machine profile has no open install: from its first answer only the caller on its owner's socket and a device through the relay with its proof get in
  if (options.profile === "machine") devices.closeGate();
  const preferences = new PreferenceStore(stateDir);
  readOmpHeldFilesSetting(() => preferences.get().settings.ompHeldFiles === true);
  // hc's settings file is the person's own too: it takes only the choice they made here, and the one amount it names
  // where they named none, the history hc keeps for each terminal (as much as a browser keeps). A choice made once is
  // written again at each start (nothing when it says so already), so a write that failed, or an hc updated to take the
  // key since, ends up as the switch shows; none of that by itself on a core the desktop app does not own (startCoreConfig)
  let restoreLostScreen = preferences.get().settings.restoreLostScreen;
  void startCoreConfig(restoreLostScreen);
  preferences.subscribe((next) => {
    const on = next.settings.restoreLostScreen;
    if (on === restoreLostScreen) return;
    restoreLostScreen = on;
    if (typeof on === "boolean") coreRestoreScreen(on).catch((error: unknown) => console.warn(`herdr-core: restore_screen could not be written: ${error instanceof Error ? error.message : String(error)}`));
  });
  // a turn a hook tells of goes to the status of its pane, and a command it ran to the chat's send of it: no hook runs
  // before the core below starts an agent
  const approvals = new ApprovalHub(join(stateDir, "approval hooks"), driverApprovals, {
    chatConnected: (paneId): boolean => core.chatConnected(paneId),
    onTurn: (paneId, kind, turn) => core.hookTurn(paneId, kind, turn),
    onCommand: (paneId, kind, command) => noteHookCommand(paneId, kind, command),
    onContext: (paneId, context) => core.hookContextChanged(paneId, context),
    onDelta: (paneId, _kind, delta) => publishConversationDelta(paneId, delta),
    // pi's approvals stay on until a browser turns the shared setting off
    wanted: (kind) => kind !== "pi" || preferences.get().settings.piApprovals !== false,
  });
  const codexServers = new CodexServers(approvals);
  // on herdr-core an agent pinned here is pinned in the Herdr app and its other clients too
  const stopPinBridge = capabilities().pins ? bridgePins(coreConnection(), preferences, LOCAL_MACHINE, stateDir) : null;
  try {
    rmSync(join(stateDir, "claude-rewinds.json"), { force: true });
  } catch (error) {
    console.error(`cannot remove the unused claude-rewinds.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    // the Claude-only hook's folder before the approval hub: its socket and settings name keys no run answers any more
    rmSync(join(stateDir, "claude hooks"), { recursive: true, force: true });
  } catch (error) {
    console.error(`cannot remove the unused claude hooks folder: ${error instanceof Error ? error.message : String(error)}`);
  }
  const herdrSidebar = new HerdrSidebarConfig(options.herdrConfigPath ?? herdrConfigPath());
  const cliProxy = options.cliProxy ?? new CLIProxyService(stateDir);
  const cliProxyRoutes = new CLIProxyRoutes(cliProxy);
  const usageLogin = options.usageLogin ?? new UsageLoginService();
  usageLogin.persistTo(stateDir);
  const usage = options.usage ?? new UsageService(undefined, undefined, (refresh, skipped) => cliProxy.report(refresh, skipped));
  const usageAccounts = new UsageAccountList(stateDir, usage, () => cliProxy.hiddenChanged());
  const peerUsageSync = options.peerUsageSync ?? new PeerUsageSync({
    peers: () => (machines?.list() ?? []).flatMap((machine) => {
      if (machine.id === LOCAL_MACHINE || !machine.enabled || machine.state !== "connected") return [];
      const endpoint = machines!.endpoint(machine.id);
      if (!endpoint) return [];
      return [{ id: machine.id, name: machine.name, endpoint }];
    }),
    knownPeerIds: () => new Set((machines?.list() ?? []).filter((machine) => machine.id !== LOCAL_MACHINE && machine.enabled).map((machine) => machine.id)),
    localName: () => machines?.list().find((machine) => machine.id === LOCAL_MACHINE)?.name ?? hostName(),
    clientId: () => serverIdNow() ?? createHash("sha256").update(stateDir).digest("hex").slice(0, 32),
    bootId,
  });
  const hiddenAccounts = (hidden: unknown): Set<string> => new Set(Array.isArray(hidden) ? hidden.filter((key): key is string => typeof key === "string") : []);
  // an account hidden in Settings (the shared usageHidden) or removed from Ovis has its sign-in looked up no more (#3333)
  let removedReadable = true;
  const skippedAccounts = () => {
    let removed: string[] = [];
    try { removed = usageAccounts.removed(); removedReadable = true; } catch { removedReadable = false; }
    return new Set([...hiddenAccounts(preferences.get().settings.usageHidden), ...removed]);
  };
  const hasLegacyProviderCover = (keys: ReadonlySet<string>, provider: string): boolean => {
    const prefix = `${provider}:`;
    const hubPrefix = `${provider}:cliproxy:`;
    for (const key of keys) {
      if (key.startsWith(prefix) && !key.startsWith(hubPrefix)) return true;
    }
    return false;
  };
  const legacySkipExceptions = (): ReadonlySet<string> => {
    const hidden = hiddenAccounts(preferences.get().settings.usageHidden);
    let removed = new Set<string>();
    let restored = new Set<string>();
    try {
      removed = new Set(usageAccounts.removed());
      restored = new Set(usageAccounts.removedRestored());
    } catch { /* fail closed: no exceptions while removed list cannot be read */ }
    const shown = new Set(usageAccounts.legacyShown());
    const aliases = usageAccounts.legacyAliases();
    const exempt = new Set<string>();
    for (const placeKey of new Set([...restored, ...shown])) {
      const alias = aliases.get(placeKey);
      if (alias !== undefined) {
        if ((!removed.has(alias) || restored.has(placeKey)) && (!hidden.has(alias) || shown.has(placeKey))) {
          exempt.add(placeKey);
        }
        continue;
      }
      // On a cold server restart before first discovery populates `aliases`, check whether either list still holds
      // a legacy cover for this place's provider so restored/un-hidden places are polled on the very first report.
      const placeMatch = /^(codex|opencode)@[0-9a-f]{12}$/.exec(placeKey);
      if (placeMatch === null) continue;
      const provider = placeMatch[1]!;
      const clearedRemoved = !hasLegacyProviderCover(removed, provider) || restored.has(placeKey);
      const clearedHidden = !hasLegacyProviderCover(hidden, provider) || shown.has(placeKey);
      if (clearedRemoved && clearedHidden) exempt.add(placeKey);
    }
    return exempt;
  };
  usage.skipAccounts(skippedAccounts, legacySkipExceptions);
  cliProxy.skipAccounts(skippedAccounts, () => removedReadable);
  // an account shown again is looked up now, not at the browser's next poll; hiding one needs no read,
  // and with Plan limits off nothing is read at all (gh auth token included)
  let usageHidden = hiddenAccounts(preferences.get().settings.usageHidden);
  preferences.subscribe((next) => {
    const before = usageHidden;
    usageHidden = hiddenAccounts(next.settings.usageHidden);
    const aliases = usageAccounts.legacyAliases();
    for (const key of before) {
      if (!usageHidden.has(key)) {
        const alias = aliases.get(key);
        const placeMatch = alias === undefined ? /^(codex|opencode)@[0-9a-f]{12}$/.exec(key) : null;
        if ((alias !== undefined && usageHidden.has(alias)) || (placeMatch !== null && hasLegacyProviderCover(usageHidden, placeMatch[1]!))) {
          usageAccounts.markLegacyShown(key);
        }
      }
    }
    for (const key of usageHidden) {
      if (!before.has(key)) usageAccounts.clearLegacyShown(key);
    }
    if (before.size !== usageHidden.size || [...before].some((key) => !usageHidden.has(key)) || cliProxy.hiddenUnsaved()) cliProxy.hiddenChanged();
    if (!next.settings.showUsage || ![...before].some((key) => !usageHidden.has(key))) return;
    usage.report().catch((error: unknown) => console.warn("usage: could not be read after the hidden accounts changed", error instanceof Error ? error.message : String(error)));
  });
  const systemSampler = options.system === undefined ? (hcMachine() === null ? createSystemSampler() : null) : options.system;
  usageLogin.onLoginEnded((account, provider) => {
    usage.invalidate(provider);
    if (account !== null) {
      try { usageAccounts.restore(account); }
      catch (error) { console.warn("Could not restore the signed-in account to Ovis", error instanceof Error ? error.message : String(error)); }
    }
  });
  const voice = options.voice ?? new VoiceService({ stateDir, env: process.env, fetch });
  /** a login named here is taken as it is: a tagged node has none of its own to read (OVIS_TAILSCALE_OWNER) */
  const namedOwner = options.tailscaleOwner !== undefined ? options.tailscaleOwner : process.env["OVIS_TAILSCALE_OWNER"]?.trim() || undefined;
  const tailnet = options.tailnet ?? new TailnetIdentitySource();
  const identityOf = async (grantPath: boolean, host: string | null, loginPath = false) => {
    // the machine profile believes no Tailscale identity: a header there lets nobody in
    if (options.profile === "machine") return { owner: null, tagged: false, soleLogin: null, dnsName: null, tailnetIp: null };
    // a login is let in only at this PC's tailnet name or address (access.ts), so a named owner still reads them
    if (namedOwner !== undefined) return { ...(grantPath ? await tailnet.freshIdentity(host) : loginPath ? await tailnet.loginIdentity() : { soleLogin: null, dnsName: null, tailnetIp: null }), owner: namedOwner, tagged: false };
    return grantPath ? tailnet.freshIdentity(host) : loginPath ? tailnet.loginIdentity() : tailnet.identity();
  };
  const serveOnly = options.tailscaleServeOnly ?? process.env["OVIS_TAILSCALE_SERVE_ONLY"] === "1";
  /** what lets Portal open an address: this server's own values, never a request's */
  const portalGuards = () => ({ tokenSet: token !== "", serveOnly });

  const shellAgents = options.shellAgents ?? new ShellAgentLocator({ probe: null });
  const agentDetector = options.agentDetector ?? new AgentDetector({ locate: catalogLocator({ probe: null }) });
  // the side questions' copies a run before this one could not throw away, found with the CLI that made them (side-question.ts)
  void startSideQuestions(join(stateDir, "side-questions.json"), catalogLocate(agentDetector));
  const catalogPlatformHere = catalogPlatform(process.platform);
  // the agent's version as the catalog reads it (its version flag, kept per executable): none read is none supported
  readHeldApprovals(approvals);
  readToldModes((paneId) => approvals.toldMode(paneId));
  readToldSessions((paneId, kind) => approvals.toldSession(paneId, kind));
  useApprovalHub(approvals, async (kind) => {
    const entry = AGENT_CATALOG.find((candidate) => candidate.id === kind);
    if (!entry) return null;
    const { state, executable } = await agentDetector.probe(entry, catalogPlatformHere);
    return { version: state.version, executable };
  }, codexServers);
  readAgentAliases(async (kind) => {
    const binary = AGENT_CATALOG.find((candidate) => candidate.id === kind)?.detect.binaries[0];
    return binary === undefined ? null : agentDetector.aliasTarget(binary);
  });
  const installFolder = (binary: string): { path: string; mark: string } | null => {
    const entry = AGENT_CATALOG.find((candidate) => candidate.detect.binaries.includes(binary));
    const dirs = entry !== undefined && catalogPlatformHere !== null ? entry.detect.install_dirs?.[catalogPlatformHere] ?? [] : [];
    const path = catalogPlatformHere === null ? null : agentDetector.inInstallFolder(binary, dirs, catalogPlatformHere);
    if (path === null) return null;
    try { return { path, mark: String(statSync(path).mtimeMs) }; } catch { return null; }
  };
  const herdrKinds = new InstalledLookup({ onPath: (binary, checkProfile) => agentDetector.onPath(binary, checkProfile), inInstallFolder: installFolder, refresh: (interactive) => agentDetector.refreshPath(interactive) });
  const shellKinds = new InstalledLookup({ onPath: (kind, checkProfile) => shellAgents.executable(kind, checkProfile), inInstallFolder: installFolder, refresh: (interactive) => shellAgents.refresh(interactive) });
  const agentOffered = async (kind: string, checkProfile = true): Promise<boolean> => {
    const entry = AGENT_CATALOG.find((candidate) => candidate.id === kind);
    for (const needed of entry?.detect.needs ?? []) if (!(await herdrKinds.has(needed, checkProfile))) return false;
    if (kind in SHELL_AGENTS) return shellKinds.has(kind, checkProfile);
    return herdrKinds.has(entry?.detect.binaries[0] ?? kind, checkProfile);
  };
  const agentInstaller = new AgentInstaller();
  const openCodeState = new OpenCodePromptState();
  const draftTimer = setInterval(() => openCodeState.prune(), 60_000);
  draftTimer.unref();
  // a snapshot as a browser is told it, wherever it goes: without the token values herdr's sidebar rows hide (#2160).
  // A bridge this app starts on a PC (`bridgeOnly`, apps/host/remote-entry.ts) serves only its connection server, with
  // the credential it registered as its token: that server applies its own rows, so it gets every snapshot whole.
  const shownSnapshot = <S extends SessionSnapshot>(snapshot: S): S => options.bridgeOnly ? snapshot : snapshotWithoutHiddenTokens(herdrSidebar.get(), snapshot);
  const browserSnapshot = options.profile === "machine" ? <S extends SessionSnapshot>(snapshot: S): S => machineSnapshot(shownSnapshot(snapshot)) : shownSnapshot;
  const core = createCore({ shellAgents, options: { ...options, codexServers, stateDir, openCodeState, orderSequence, ...(options.profile === "machine" ? { herdrFailure: machineFailure } : {}), serverId: () => ovisRelay.serverId(), seenMoved: (from, to, renumber) => { void seen.moved(LOCAL_MACHINE, from, to, renumber).catch((error) => console.warn("seen: could not carry local reads:", error)); },
    hookContextOf: (paneId, kind) => approvals.contextOf(paneId, kind),
    chatLeft: () => approvals.releaseUnwatched(),
    observeHookAgent: (paneId, kind) => approvals.observeContextAgent(paneId, kind),
    resetLocalPaneBindings: () => { approvals.forgetPanes(); codexServers.forgetPanes(); },
    paneVacated: (paneId) => { approvals.forget(paneId); codexServers.forget(paneId); },
  }, devices, preferences, usage, usageLogin, browserSnapshot, TYPED_SETTLE_MS, KEY_SETTLE_MS, SUBMIT_DEADLINE_MS, SUBMIT_DELAY_MS, DRAFT_CLEAR_WAIT_MS, DRAFT_CLEAR_POLL_MS });
  const { machines, collector, queueFirstMessage, push, agents } = core;
  const seen = new SeenStore(stateDir, (pc, epoch) => machines?.finishEnded(pc, epoch) ?? false);
  let teamReporter: ((report: import("../../packages/protocol/inbox.ts").InboxReport) => void) | null = null;
  let linkReport: ((report: InboxReport) => void) | undefined;
  const inbox = new InboxStore(stateDir, {
    peers: () => (machines?.list() ?? []).flatMap((machine) => {
      if (machine.id === LOCAL_MACHINE || !machine.enabled) return [];
      const endpoint = machines!.endpoint(machine.id);
      return endpoint ? [{ id: machine.id, name: machine.name, url: endpoint.url, token: endpoint.token }] : [];
    }),
    onReport: (report) => teamReporter?.(report),
    onDelivered: (report) => { linkReport?.(report); },
  });
  const localSnapshot = () => machines?.list().find((machine) => machine.id === LOCAL_MACHINE)?.snapshot ?? null;
  const localMachineRow = () => machines?.list().find((machine) => machine.id === LOCAL_MACHINE);
  const localMachineNames = () => {
    const local = localMachineRow();
    return local ? [local.name, LOCAL_MACHINE] : [];
  };
  const peerList = () => (machines?.list() ?? []).flatMap((machine) => {
    if (machine.id === LOCAL_MACHINE || !machine.enabled) return [];
    const endpoint = machines!.endpoint(machine.id);
    return endpoint ? [{ id: machine.id, name: machine.name, url: endpoint.url, token: endpoint.token }] : [];
  });
  const resolveHostMachine = (target: { machine: string; machine_id?: string | undefined }) => {
    const rows = machines?.list() ?? [];
    const local = rows.find((machine) => machine.id === LOCAL_MACHINE);
    const route = resolveMachineRoute(target, local ? [local.name, LOCAL_MACHINE] : [], rows
      .filter((machine) => machine.id !== LOCAL_MACHINE)
      .map((machine) => ({ id: machine.id, name: machine.name })));
    if (!route.ok) return { ok: false as const, code: route.code, message: route.message };
    if (route.kind === "local") {
      if (local === undefined) return { ok: false as const, code: "machine_not_found", message: `本机机器 ${target.machine} 不在机器列表中` };
      return { ok: true as const, machine: local };
    }
    const machine = rows.find((item) => item.id === route.peer.id);
    if (machine === undefined) return { ok: false as const, code: "machine_not_found", message: `机器 ${target.machine} 不在机器列表中` };
    return { ok: true as const, machine };
  };
  const modelControlFor = async (paneId: string) => {
    const services = core.readPaneServices();
    const interaction = core.agents.interaction({
      approvals, openCodeState, serialize: core.serialize, readOnly: false,
      claudeTranscript: (id: string) => services.claudeAgents.sessionOf(id)?.path ?? null,
    });
    return interaction.model(paneId, AbortSignal.timeout(10_000));
  };
  const teamSessions = new Map<string, { pane_id: string; workspace_id?: string; workspace?: string; agent_id: string; machine: string }>();
  const teamStartCommands = new Set<string>();
  const paneMatchesTarget = (paneId: string, target: TeamDispatchTarget, action: "reused" | "created"): boolean => {
    const snapshot = localSnapshot();
    const agentId = target.agent_id ?? "";
    const pane = snapshot?.panes.find((item) => item.pane_id === paneId);
    const recorded = teamSessions.get(paneId);
    if (pane !== undefined) {
      if (agentId !== "" && !paneMatchesAgent(pane, agentId)) return false;
      if (target.workspace_id !== undefined && pane.workspace_id !== target.workspace_id) return false;
      if (target.workspace !== undefined && target.workspace !== "") {
        const resolution = resolveWorkspaceTarget({ workspace: target.workspace, ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }) }, snapshot?.workspaces ?? []);
        if (!resolution.ok || pane.workspace_id !== resolution.workspace.workspace_id) return false;
      }
      if (recorded !== undefined) {
        if (recorded.agent_id !== "" && agentId !== "" && canonicalAgentId(recorded.agent_id) !== canonicalAgentId(agentId)) return false;
        if (recorded.workspace_id !== undefined && target.workspace_id !== undefined && recorded.workspace_id !== target.workspace_id) return false;
        if (recorded.workspace !== undefined && target.workspace !== undefined && target.workspace !== "" && recorded.workspace !== target.workspace) return false;
      }
      return true;
    }
    if (action !== "created") return false;
    if (recorded === undefined) return false;
    if (agentId !== "" && recorded.agent_id !== "" && canonicalAgentId(recorded.agent_id) !== canonicalAgentId(agentId)) return false;
    if (target.workspace_id !== undefined && recorded.workspace_id !== undefined && recorded.workspace_id !== target.workspace_id) return false;
    if (target.workspace !== undefined && target.workspace !== "" && recorded.workspace !== undefined && recorded.workspace !== target.workspace) return false;
    const resolved = resolveHostMachine({ machine: target.machine, ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }) });
    return resolved.ok && resolved.machine.id === LOCAL_MACHINE;
  };
  const clusters = new ClusterStore(stateDir);
  const team = new TeamStore(stateDir, {
    localMachineNames,
    paneStatus: (paneId) => {
      const snapshot = localSnapshot();
      if (snapshot === null) return null;
      const pane = snapshot.panes.find((item) => item.pane_id === paneId);
      return pane === undefined ? null : (pane.agent_status ?? "unknown");
    },
    paneMatches: (paneId, target, action) => paneMatchesTarget(paneId, target, action),
    readyWait: async (paneId, timeoutMs) => {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      while (true) {
        const snapshot = localSnapshot();
        const pane = snapshot?.panes.find((item) => item.pane_id === paneId);
        if (pane !== undefined && paneReadyStatus(pane.agent_status)) return true;
        if (Date.now() >= deadline) return false;
        await Bun.sleep(Math.min(50, Math.max(1, deadline - Date.now())));
      }
    },
    idlePane: (workspaceId, workspace, agentId) => {
      const snapshot = localSnapshot();
      if (snapshot === null) return null;
      const resolution = resolveWorkspaceTarget({
        workspace,
        ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
      }, snapshot.workspaces);
      if (!resolution.ok) return null;
      const pane = snapshot.panes.find((item) => item.workspace_id === resolution.workspace.workspace_id
        && paneMatchesAgent(item, agentId)
        && paneReadyStatus(item.agent_status));
      return pane?.pane_id ?? null;
    },
    machines: () => (machines?.list() ?? []).map((machine) => ({
      id: machine.id, name: machine.name, state: machine.state, enabled: machine.enabled, error: machine.error ?? null,
      workspaces: (machine.snapshot?.workspaces ?? []).map((ws) => ({ id: ws.workspace_id, label: ws.label })),
      panes: (machine.snapshot?.panes ?? []).filter((pane) => pane.agent).map((pane) => ({
        pane_id: pane.pane_id, workspace_id: pane.workspace_id,
        workspace: machine.snapshot?.workspaces.find((ws) => ws.workspace_id === pane.workspace_id)?.label ?? pane.workspace_id,
        agent: pane.agent!, status: pane.agent_status ?? "idle",
      })),
    })),
    peers: peerList,
    validatePane: (paneId, target) => {
      if ((target.machine !== undefined && target.machine.trim() !== "") || target.machine_id !== undefined) {
        const machine = resolveHostMachine({
          machine: target.machine ?? "",
          ...(target.machine_id === undefined ? {} : { machine_id: target.machine_id }),
        });
        if (!machine.ok) return { ok: false, code: machine.code, reason: machine.message };
        if (machine.machine.id !== LOCAL_MACHINE) {
          return { ok: false, code: "machine_not_allowed", reason: `本机派发通道不能校验远端机器 ${target.machine ?? target.machine_id}` };
        }
      }
      const snapshot = localSnapshot();
      if (snapshot === null) return { ok: false, code: "machine_offline", reason: "本机工作区快照尚未就绪" };
      let workspaceId: string | undefined;
      if (target.workspace_id !== undefined || (target.workspace !== undefined && target.workspace !== "")) {
        const resolution = resolveWorkspaceTarget({
          ...(target.workspace === undefined ? {} : { workspace: target.workspace }),
          ...(target.workspace_id === undefined ? {} : { workspace_id: target.workspace_id }),
        }, snapshot.workspaces);
        if (!resolution.ok) return { ok: false, code: resolution.code, reason: resolution.message };
        workspaceId = resolution.workspace.workspace_id;
      }
      const pane = snapshot.panes.find((item) => item.pane_id === paneId);
      if (pane === undefined) return { ok: false, code: "session_missing", reason: `目标会话 ${paneId} 不存在或已关闭` };
      if (workspaceId !== undefined && pane.workspace_id !== workspaceId) {
        return { ok: false, code: "workspace_forbidden", reason: `会话 ${paneId} 不在目标工作区内` };
      }
      if (target.agent_id !== undefined && target.agent_id !== "" && !paneMatchesAgent(pane, target.agent_id)) {
        return { ok: false, code: "agent_mismatch", reason: `会话 ${paneId} 运行的不是 ${target.agent_id}` };
      }
      return { ok: true, status: pane.agent_status ?? "unknown" };
    },
    createSession: async (workspaceId, workspace, label, startCommand, spec) => {
      const snapshot = localSnapshot();
      if (snapshot === null) return { pane_id: "", error: "本机工作区快照尚未就绪", code: "machine_offline" };
      const resolution = resolveWorkspaceTarget({
        workspace,
        ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
      }, snapshot.workspaces);
      if (!resolution.ok) return { pane_id: "", error: resolution.message, code: resolution.code };
      const ws = resolution.workspace;
      const agentId = spec?.agent_id ?? "";
      if (agentId === "" || resolveReportAgent(agentId) === null) return { pane_id: "", error: `未知 Agent ${agentId || "(empty)"}`, code: "agent_unknown" };
      const offered = await agentOffered(agentId, true);
      const existing = snapshot.panes.some((pane) => pane.workspace_id === ws.workspace_id && paneMatchesAgent(pane, agentId));
      const command = startCommand?.trim() ?? "";
      if (!existing && !offered && command === "") {
        return { pane_id: "", error: `Agent ${agentId} 未安装或不可用`, code: "agent_unavailable" };
      }
      const machineName = localMachineRow()?.name ?? spec?.machine ?? LOCAL_MACHINE;
      const model = spec?.model?.trim();
      const args = model ? ["--model", model] : undefined;
      const budget = Math.max(100, Math.min(15_000, typeof spec?.timeout_ms === "number" && Number.isFinite(spec.timeout_ms) ? Math.floor(spec.timeout_ms) : 15_000));
      const deadline = Date.now() + budget;
      let opened: { pane_id: string; workspace_id?: string; agent_started: boolean; error?: { code?: string; message?: string } };
      try {
        opened = await agents.open(
          { workspaceId: ws.workspace_id, label },
          { kind: agentId, ...(args === undefined ? {} : { args }) },
        ).catch((error: unknown) => ({ pane_id: "", agent_started: false as const, error: { code: "session_create_failed", message: error instanceof Error ? error.message : String(error) } }));
      } catch (error) {
        opened = { pane_id: "", agent_started: false, error: { code: "session_create_failed", message: error instanceof Error ? error.message : String(error) } };
      }
      const paneId = opened.pane_id;
      if (paneId === "") return { pane_id: "", error: opened.error?.message ?? `Agent ${agentId} 未能创建会话`, code: opened.error?.code ?? "session_create_failed" };
      teamSessions.set(paneId, {
        pane_id: paneId, workspace_id: ws.workspace_id, workspace: ws.label, agent_id: agentId, machine: machineName,
      });
      const baseResult = { pane_id: paneId, workspace_id: ws.workspace_id, workspace: ws.label, agent_id: agentId, machine: machineName };
      if (!opened.agent_started) {
        const reason = opened.error?.message ?? `Agent ${agentId} 未能启动`;
        if (command === "") {
          return { ...baseResult, ready: false, error: reason, code: opened.error?.code ?? "session_create_failed" };
        }
        if (!teamStartCommands.has(paneId)) {
          teamStartCommands.add(paneId);
          const remaining = Math.max(100, deadline - Date.now());
          let proc: ReturnType<typeof Bun.spawn>;
          try {
            proc = Bun.spawn([process.env["OVIS_HERDR_BIN"] || "herdr", "pane", "run", paneId, command], { stdout: "pipe", stderr: "pipe" });
          } catch (error) {
            return { ...baseResult, ready: false, error: `启动命令失败：${error instanceof Error ? error.message : String(error)}`, code: "session_create_failed" };
          }
          let commandTimedOut = false;
          const timer = setTimeout(() => {
            commandTimedOut = true;
            try { proc.kill(); } catch { /* already exited */ }
          }, remaining);
          const code = await proc.exited.catch(() => -1);
          clearTimeout(timer);
          if (commandTimedOut) return { ...baseResult, ready: false, error: `启动命令在 ${budget}ms 预算内未完成`, code: "session_not_ready" };
          if (code !== 0) return { ...baseResult, ready: false, error: `启动命令退出 ${code}`, code: "session_create_failed" };
        }
      }
      while (true) {
        const pane = localSnapshot()?.panes.find((item) => item.pane_id === paneId);
        if (pane !== undefined && pane.workspace_id === ws.workspace_id && paneMatchesAgent(pane, agentId) && paneReadyStatus(pane.agent_status)) {
          return { ...baseResult, ready: true };
        }
        if (Date.now() >= deadline) break;
        await Bun.sleep(Math.min(100, Math.max(1, deadline - Date.now())));
      }
      return { ...baseResult, ready: false, error: `会话 ${paneId} 中的 Agent 尚未就绪`, code: "session_not_ready" };
    },
    readModel: async (paneId) => {
      try {
        const control = await modelControlFor(paneId);
        if (control === null) return { ok: false, code: "model_unavailable", message: `会话 ${paneId} 的 Agent 不提供模型查询` };
        const state = await control.read();
        if (state === null) return { ok: false, code: "model_unavailable", message: `会话 ${paneId} 的 Agent 不提供模型查询或切换` };
        return { ok: true, models: state.models.map((item) => ({ id: item.id, label: item.label })), currentModel: state.current.model };
      } catch (error) {
        return { ok: false, code: "model_unavailable", message: `模型查询失败：${error instanceof Error ? error.message : String(error)}` };
      }
    },
    changeModel: async (paneId, model) => {
      try {
        const control = await modelControlFor(paneId);
        const outcome = await applyPaneModelChange(control, { model });
        if (!outcome.ok) return { ok: false, code: "model_unavailable", message: outcome.message };
        return { ok: true, applied: outcome.applied, currentModel: outcome.state.current.model };
      } catch (error) {
        return { ok: false, code: "model_unavailable", message: `模型切换失败：${error instanceof Error ? error.message : String(error)}` };
      }
    },
    preflight: async (target, context) => {
      const checked_at = new Date().toISOString();
      const checks: { name: "machine" | "workspace" | "agent" | "model" | "session"; ok: boolean; code?: string; message: string }[] = [];
      const push = (name: "machine" | "workspace" | "agent" | "model" | "session", ok: boolean, message: string, code?: string): void => {
        if (code === undefined) checks.push({ name, ok, message });
        else checks.push({ name, ok, code, message });
      };
      const result = (ok: boolean, code?: string, message?: string, retryable?: boolean, paneId?: string) => ({
        ok, checked_at, checks,
        ...(code === undefined ? {} : { code }),
        ...(message === undefined ? {} : { message }),
        ...(retryable === undefined ? {} : { retryable }),
        ...(paneId === undefined ? {} : { pane_id: paneId }),
      });
      const machineResolution = resolveHostMachine(target);
      if (!machineResolution.ok) {
        push("machine", false, machineResolution.message, machineResolution.code);
        return result(false, machineResolution.code, machineResolution.message, false);
      }
      const machine = machineResolution.machine;
      if (!machine.enabled) {
        push("machine", false, `目标机器 ${machine.name} 已停用`, "machine_disabled");
        return result(false, "machine_disabled", `目标机器 ${machine.name} 已停用`, false);
      }
      if (machine.state !== "connected") {
        const code = machine.state === "reconnecting" ? "machine_reconnecting" : "machine_offline";
        const detail = machine.error === null || machine.error === undefined || machine.error === "" ? machine.state : `${machine.state}: ${machine.error}`;
        push("machine", false, `目标机器 ${machine.name} 当前不可用（${detail}）`, code);
        return result(false, code, `目标机器 ${machine.name} 当前离线或未连接（${detail}）`, true);
      }
      if (machine.view_only === true) {
        push("machine", false, `目标机器 ${machine.name} 为只读，不能执行派发`, "workspace_forbidden");
        return result(false, "workspace_forbidden", `目标机器 ${machine.name} 为只读，不能执行派发`, false);
      }
      push("machine", true, `目标机器 ${machine.name} 已连接`);
      const snapshot = machine.snapshot;
      if (snapshot === null) {
        push("workspace", false, `目标机器 ${machine.name} 的工作区快照尚未就绪`, "machine_offline");
        return result(false, "machine_offline", `目标机器 ${machine.name} 的工作区快照尚未就绪`, true);
      }
      const workspaceResolution = resolveWorkspaceTarget(target, snapshot.workspaces);
      if (!workspaceResolution.ok) {
        push("workspace", false, workspaceResolution.message, workspaceResolution.code);
        return result(false, workspaceResolution.code, workspaceResolution.message, false);
      }
      const ws = workspaceResolution.workspace;
      push("workspace", true, `工作区 ${ws.label} 存在且可访问`);
      const agentId = context.agent_id !== "" ? context.agent_id : (target.agent_id ?? "");
      if (agentId === "") {
        push("agent", false, "舰队未配置 Agent", "agent_unknown");
        return result(false, "agent_unknown", "Executor has no configured agent_id", false);
      }
      const hasExistingAgentSession = snapshot.panes.some((pane) => pane.workspace_id === ws.workspace_id && paneMatchesAgent(pane, agentId));
      const startCommand = context.start_command?.trim() ?? "";
      if (machine.id === LOCAL_MACHINE) {
        const offered = await agentOffered(agentId, true);
        if (!offered && !hasExistingAgentSession && !(context.allow_new_session && startCommand !== "")) {
          push("agent", false, `Agent ${agentId} 未安装或不可用`, "agent_unavailable");
          return result(false, "agent_unavailable", `Agent ${agentId} 在 ${machine.name} 上未安装或不可用`, false);
        }
      } else if (!hasExistingAgentSession && !(context.allow_new_session && startCommand !== "")) {
        push("agent", false, `目标机器上没有 ${agentId} 会话，且未配置可用的启动命令`, "agent_unavailable");
        return result(false, "agent_unavailable", `Agent ${agentId} 在 ${machine.name} 上没有可用会话或启动命令`, false);
      }
      push("agent", true, `Agent ${agentId} 可用`);
      let chosen: string | undefined = target.pane_id;
      if (chosen !== undefined) {
        const pane = snapshot.panes.find((item) => item.pane_id === chosen);
        if (pane === undefined) {
          push("session", false, `目标会话 ${chosen} 不存在`, "session_missing");
          return result(false, "session_missing", `目标会话 ${chosen} 在 ${machine.name} 上不存在`, false);
        }
        if (pane.workspace_id !== ws.workspace_id) {
          push("session", false, `会话 ${chosen} 不在工作区 ${ws.label}`, "workspace_forbidden");
          return result(false, "workspace_forbidden", `会话 ${chosen} 不在工作区 ${ws.label}，拒绝越权派发`, false);
        }
        if (!paneMatchesAgent(pane, agentId)) {
          push("session", false, `会话 ${chosen} 运行的不是 ${agentId}`, "agent_mismatch");
          return result(false, "agent_mismatch", `会话 ${chosen} 的 Agent 身份与目标 ${agentId} 不一致`, false);
        }
        const readiness = paneReadiness(pane.agent_status, chosen);
        if (!readiness.ok) {
          push("session", false, readiness.message, readiness.code);
          return result(false, readiness.code, readiness.message, false);
        }
        push("session", true, `将使用会话 ${chosen}`);
      } else {
        if (context.allow_reuse_idle) {
          const idle = snapshot.panes.find((pane) => pane.workspace_id === ws.workspace_id
            && paneMatchesAgent(pane, agentId)
            && paneReadyStatus(pane.agent_status));
          if (idle !== undefined) {
            chosen = idle.pane_id;
            push("session", true, `将使用会话 ${chosen}`);
          }
        }
        if (chosen === undefined) {
          if (!context.allow_new_session) {
            push("session", false, `工作区 ${ws.label} 没有可复用的空闲 ${agentId} 会话，且未允许新建会话`, "session_missing");
            return result(false, "session_missing", `No idle ${agentId} session in workspace ${ws.label} and session creation is not allowed`, false);
          }
          push("session", true, context.session_policy === "create" ? "将在派发时创建独立会话并等待 Agent 就绪" : "将在派发时创建新会话并等待 Agent 就绪");
        }
      }
      return result(true, undefined, undefined, undefined, chosen);
    },
    send: async (paneId, prompt) => {
      try {
        const proc = Bun.spawn([process.env["OVIS_HERDR_BIN"] || "herdr", "pane", "run", paneId, prompt], { stdout: "pipe", stderr: "pipe", windowsHide: true });
        const code = await proc.exited;
        return code === 0 ? { ok: true } : { ok: false, reason: `herdr pane run exited ${code}`, code: "delivery_failed", retryable: true };
      } catch (error) {
        return { ok: false, reason: `herdr pane run failed: ${error instanceof Error ? error.message : String(error)}`, code: "delivery_failed", retryable: true };
      }
    },
  }, {
    notify: (notice) => {
      const task = notice.task;
      const teamConfig = team.state().teams.find((item) => item.id === task.team_id);
      const coord = teamConfig?.coordinator ?? null;
      const aiId = coord === null ? "" : coord.agent_id;
      const ai = resolveReportAgent(aiId) !== null ? aiId : "hermes";
      const failedTarget = (task.dispatch_records ?? []).find((item) => item.failure !== undefined)?.target;
      const machine = failedTarget?.machine ?? localMachineRow()?.name ?? "local";
      const workspace = failedTarget?.workspace ?? "team";
      const base = {
        machine, workspace, ai, type: "blocked" as const, action: true,
        detail: notice.message, requirement_id: task.id,
        next_step: "打开需求卡处理",
        dedupe_key: `team:${task.id}:${notice.failureCode}`,
      };
      const posted = inbox.post({ ...base, body: `${task.id} 需处理`, jump_label: "处理" });
      if (!posted.ok) inbox.post({ ...base, body: "需处理", jump_label: "处理" });
    },
  });
  teamReporter = (report) => team.applyReport(report);
  linkReport = (report) => { team.recordReport(report); };
  inbox.startSync();
  // #64 classification wiring: ClusterStore + the same multi-machine source as GET /api/overview,
  // tick scheduled here and cleared on stop; a failed tick only logs.
  const classifyAcp = new AcpCoordinatorClient();
  const classifySource = clusterOverviewSource({ core, browserSnapshot, hostname, reports: () => inbox.list().reports });
  const classificationAdapter = createClusterClassificationAdapter({
    store: clusters,
    machines: classifySource.machines,
    reports: classifySource.reports ?? (() => inbox.list().reports),
    stateDir,
  });
  const classificationRuntime = createHostClassificationRuntime({
    config: options.classify ?? {},
    adapter: classificationAdapter,
    acp: classifyAcp,
    teams: () => team.state().teams,
  });
  const classificationTicker = options.profile === "machine" ? null : startClassificationTicker({
    service: classificationRuntime.service,
    intervalMs: classificationRuntime.tickIntervalMs,
    executor: classificationRuntime.executor,
  });
  machines?.subscribe((event) => {
    if (event.type !== "machine-message" || event.machine_id === LOCAL_MACHINE || event.message.type !== "pane-moved") return;
    void seen.moved(event.machine_id, event.message.from, event.message.to).catch((error) => console.warn("seen: could not carry remote reads:", error));
  }, { internal: true });
  // on herdr-core a finish read here is read in the Herdr app and its other clients too: only the
  // pane's finish now, so a read told late never marks a turn that ended since as seen.
  const seenMarker = capabilities().seen === "label" ? coreSeenMarker() : null;
  // returned to the store, whose close() waits for it: a receipt saved during shutdown still reaches `herdr.seen`
  const markSeen = (finish: SeenFinish, again: boolean): Promise<void> | undefined => {
    if (!seenMarker || finish.pc !== LOCAL_MACHINE || machines?.finishEnded(finish.pc, finish.epoch) !== false) return;
    const pane = machines.list().find((machine) => machine.id === LOCAL_MACHINE)?.snapshot?.panes.find((candidate) => candidate.pane_id === finish.pane);
    if (pane?.agent_status !== "done" || pane.finish_id !== finish.id) return;
    return seenMarker.mark(finish.pane, again).catch((error: unknown) => console.warn(`herdr-core: could not mark ${finish.pane} seen:`, error));
  };
  if (seenMarker) {
    seen.subscribe((finish, presented) => presented !== "new" ? markSeen(finish, false) : undefined);
    seen.onPresented((finish) => markSeen(finish, true));
  }
  // started after createCore's PTY host check (apps/host/pty/host.ts probeRustHost), which can hold the thread up to 6 s: that wait
  // would count against the read's own 2.5 s limit, and a read cut short leaves the owner unknown for 5 minutes
  void identityOf(false, null);
  const bridgeToken = options.bridgeToken ?? randomBytes(32).toString("hex");
  const piReader = new PiSessionReader({ deadlineMs: options.piSessionDeadlineMs });

  type PortalStartup = { ok: true } | { ok: false; error: unknown };
  let settlePortalStartup!: (result: PortalStartup) => void;
  let portalStartupResult: PortalStartup | undefined;
  const portalStartup = new Promise<PortalStartup>((resolve) => {
    settlePortalStartup = (result) => {
      if (portalStartupResult !== undefined) return;
      portalStartupResult = result;
      resolve(result);
    };
  });


  // the key of the protected channel this server answers its connection server on (bridge-channel.ts): a bridge this
  // app starts names one of its own (remote-entry.ts), and this PC's own Ovis makes one for this process alone, as its
  // registration names it at each start. Never the relay identity: a start makes none, and a reset of it leaves no
  // channel on its old key. None, no channel
  const channelKey: KeyPair | undefined = options.bridgeChannel ?? (options.registerBridge ? newBridgeKey().keyPair : undefined);
  const envPort = process.env["PORT"];
  const clientConnectionLog = new ClientConnectionLog();
  const socketContext = (bunServer: Bun.Server<SocketData>): ServerContext => ({
    requestIP: (request) => bunServer.requestIP(request),
    timeout: (request, seconds) => { bunServer.timeout(request, seconds); },
    upgrade: (request, options) => bunServer.upgrade(request, options),
    get port() { return bunServer.port; },
    peer: { kind: "socket" },
    services,
  });
  const listeners: Bun.Server<SocketData>[] = [];
  async function stopHost(stopBridges?: () => void): Promise<void> {
    accountMove?.stop();
    accountMailbox.stop();
    classificationTicker?.stop();
    classifyAcp.close();
    inbox.stop();
    team.close();
    accountRows?.stop();
    devices.stop();
    void ovisRelay.shutdown();
    settlePortalStartup({ ok: false, error: new Error("Server stopped before Portal startup cleanup completed") });
    const stoppingMachines = core.stop(() => {
      clearInterval(draftTimer);
      openCodeState.clear();
      stopBridges?.();
    });
    piReader.close();
    stopPinBridge?.stop();
    void usageLogin.stopAll();
    void shellAgents.stop();
    useApprovalHub(null);
    codexServers.stop();
    approvals.stop();
    agentDetector.close();
    for (const listener of listeners) void listener.stop(true);
    await Promise.all([seen.close(), stoppingMachines]);
  }

  let server: Bun.Server<SocketData>;
  try {
    server = Bun.serve<SocketData>({
      port: options.port ?? (envPort ? Number(envPort) : DEFAULT_PORT),
      hostname,
      maxRequestBodySize: BUN_BODY_CEILING,
      fetch: (request, bunServer) => handleRequest(request, socketContext(bunServer)),
      websocket: core.websocket,
    });
    listeners.push(server);
    if (ipv6Loopback) {
      listeners.push(Bun.serve<SocketData>({
        hostname: "::1", port: server.port!, maxRequestBodySize: BUN_BODY_CEILING,
        fetch: (request, bunServer) => handleRequest(request, socketContext(bunServer)),
        websocket: core.websocket,
      }));
    }
    // the machine profile's local owner: the caller on <state folder>/serve.sock, which only this account (and
    // root) can connect to. Bun gives a socket the umask's mode: it is made under 077, the owner's umask comes
    // back for everything made afterwards, and the file is 0600 before anything is served
    if (options.profile === "machine") {
      const path = ownerSocketPath(options.stateFolderHold ? heldStateFolderPath(stateDir, options.stateFolderHold) : stateDir);
      const umask = process.umask(0o077);
      try {
        listeners.push(Bun.serve<SocketData>({
          unix: path, maxRequestBodySize: BUN_BODY_CEILING,
          // a request with no Host (HTTP/1.0) names no host at all: refused like any other that is not exactly localhost
          fetch: (request, bunServer) => request.headers.has("host")
            ? handleRequest(request, { ...socketContext(bunServer), get port() { return server.port; }, ownerSocket: true })
            : machineUnauthorized(new URL(request.url, "http://localhost").pathname),
          websocket: core.websocket,
        }));
        chmodSync(path, 0o600);
      } catch (error) {
        throw new Error(`The machine profile cannot serve its owner on ${path} (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))})`, { cause: error });
      } finally {
        process.umask(umask);
      }
    }
  } catch (error) {
    void stopHost().catch((stopError: unknown) => console.warn("Host cleanup failed after a listen error:", stopError));
    throw error;
  }

  // listening: the runtime's default is read now, or once the launcher has taken this server (index.ts calls up again)
  options.runtimeService?.up?.();

  const requestLog = new RequestLog(stateDir);
  const auditLog = new AuditLog(stateDir);
  const stopRelayAccountWatch = pcAccount?.onBindingChange(() => ovisRelay.accountChanged());
  const recoverySocket = openPcAccountSocket({ stateDir, devices, relay: ovisRelay, accountMailbox, addedRelayOnlineMs: options.accountAddRelayMs });
  const readPorts = () => snapshotPorts({ devices, pc: pcAccount, serverId: serverIdNow,
    lastVersion: () => accountRows?.store()?.lastVersion(pcAccount.account()) ?? null,
    commitList: snapshot => {
      devices.reconcileSnapshotMembers(snapshot);
      accountRows?.store()?.commitList(snapshot);
    },
  });
  // a panel goes with its tab: each roster this server reads says which tabs are left (BrowserPanels.observe)
  const browserPanels = machines ? new BrowserPanels({
    extensions: new ExtensionBridge({ stateDir }),
    stateDir, machines: () => machines.list(), localSnapshot: core.passiveSnapshot,
    forward: (id, remotePort, bind, signal) => machines.forwardWebPort(id, remotePort, bind, server.port ?? DEFAULT_PORT, signal, "panel"),
    release: (id, remotePort, bind) => machines.releaseWebPort(id, remotePort, bind),
  }) : null;
  // an agent's control of a panel's page goes with its pane and the panel (BrowserControls.observe); its page is a tab
  // of that panel's own built-in browser, on a profile of its own in this server's state folder (PanelBrowsers), which
  // the agent may also reach by the DevTools Protocol on a loopback port of its own (agent-cdp-server.ts). The oldest
  // panel this server already kept inherits the one shared profile earlier releases used, sign-ins and all; every
  // other panel starts with a profile of its own. A browser stays warm for five minutes after its last page, so
  // reopening a panel is not a cold start every time, and a panel's browser is started ahead of its first page —
  // at this server's start for the panels it already kept, and as a panel is made for a new one — so the click that
  // opens it does not pay the process and profile start. A panel that goes takes its profile with it.
  const keptPanels = browserPanels?.list().filter((panel) => panel.runs_in === "pc" && !panel.connection) ?? [];
  const oldestPanel = [...keptPanels].sort((a, b) => a.opened_at - b.opened_at)[0]?.id ?? null;
  const panelBrowsers = new PanelBrowsers(stateDir, 300_000, oldestPanel);
  const browserControls = browserPanels && machines
    ? new BrowserControls({ panels: browserPanels, onWebAi: push.onWebAi, machines: () => machines.list(), localSnapshot: core.passiveSnapshot, openPage: panelBrowsers.openPage, cdp: true }) : null;
  // the person's own Chrome profile imported into a panel's, at their confirmed asking (issue #153): the copy
  // replaces agent-browsers/<panel id> while that panel's browser is stopped and held, then muse.ai is opened
  // in it once to see whether the sign-in came across
  const chromeProfileImport = browserPanels ? new ChromeProfileImport({
    stateDir, panels: browserPanels, openPage: panelBrowsers.openPage,
    shutdownInstance: (instance) => panelBrowsers.shutdownInstance(instance),
    holdInstance: (instance) => panelBrowsers.holdInstance(instance),
    releaseInstance: (instance) => panelBrowsers.releaseInstance(instance),
  }) : null;
  if (browserPanels) {
    // one at a time, in the background: eight browsers at once would be their own cold start
    void (async () => { for (const panel of keptPanels) { panelBrowsers.prewarm(panel.id); await Bun.sleep(250); } })();
    let knownPanels = new Set(browserPanels.list().map((panel) => panel.id));
    browserPanels.subscribe(() => {
      const now = browserPanels.list();
      for (const panel of now) if (!knownPanels.has(panel.id) && panel.runs_in === "pc" && !panel.connection) panelBrowsers.prewarm(panel.id);
      for (const id of knownPanels) if (!now.some((panel) => panel.id === id)) void panelBrowsers.forget(id).catch(() => undefined);
      knownPanels = new Set(now.map((panel) => panel.id));
    });
  }
  if (browserPanels) machines?.subscribe((event) => {
    if (event.type !== "machines") return;
    browserPanels.observe(event.machines);
    browserControls?.observe();
  }, { internal: true });
  // every socket hears that its panels changed: an Ovis this PC is paired with hears it on its status socket and has
  // its own windows read this PC's panels again (packages/protocol/browser-panel.ts)
  browserPanels?.subscribe(() => core.broadcastAll({ type: "browser-panels" }));
  // what a restart of the runtime stops is recorded from the first roster on, so it can be offered after the next one
  const stoppedSessions = new StoppedSessions(serverPorts(stateDir, core));
  stoppedSessions.start();
  const skills = new SkillLibraryStore(stateDir, { peers: peerList });
  const services: RequestServices = {
    stoppedSessions,
    skills,
    runtimeMove: options.runtimeService ? moveService({
      stateDir, port: server.port ?? DEFAULT_PORT, serving: runtime, facts: () => options.runtimeService?.facts(),
      lock: { path: moveLockPath(herdrSocketPath()) },
      herdrSocket: herdrSocketPath(),
      stores: { codexHome: options.codexHome, opencodeDb: options.opencodeDb, hermesHome: options.hermesHome, piReader },
      holdsPending: core.holdsPending,
      trackers: core.readPaneServices,
      inputEmpty: core.inputEmpty,
      lane: core.serialize,
      settleAfterTyping: core.settleAfterTyping,
      accepted: () => options.launchAccepted?.() ?? true,
      switching: () => options.runtimeService?.switching?.() ?? false,
      switchRuntime: () => { const answer = options.runtimeService!.request("herdr-core"); return answer.ok ? null : answer.message; },
      ...(options.herdrCoreInstaller ? { installer: options.herdrCoreInstaller } : {}),
      ...(options.herdrImport ? { importFrom: options.herdrImport } : {}),
    }) : null,
    options, relay: ovisRelay, relayReceiptIds: new RelayReceiptIds(), dispatch: handleRequest, hostname, token, bridgeToken, bootId, devices, joins, accountMailbox, accountHolds, accountRows, preferences, herdrSidebar, identityOf, serveOnly, tailnetNodes, whoisNode: (address: string) => tailnet.node(address), portalGuards, shellAgents, agentDetector, agentOffered, agentInstaller, openCodeState, approvals, cliProxyRoutes, usageLogin, usage, usageAccounts, peerUsageSync, systemSampler, fontsDir: join(stateDir, "fonts"), voice, browserSnapshot, core, seen, inbox, team, clusters, piReader, orderSequence, clientConnectionLog, requestLog, auditLog, portalStartup,
    accountMove,
    browserPanels,
    browserControls,
    chromeProfileImport,
    bridgeChannel: channelKey !== undefined,
    tailscaleBinary: options.tailscaleBinary,
    get portalStartupResult() { return portalStartupResult; },
  };
  ovisRelay.resume(services, server.port ?? DEFAULT_PORT);
  accountMove?.resume();
  accountMailbox.start();

  // one listener per address on one port, all or none: a half-bound set would answer where nobody asked it to
  const lanListeners: Bun.Server<SocketData>[] = [];
  let lanHttps: ServerInstance["lanHttps"] = null;
  if (options.lanHttps) {
    const config = options.lanHttps;
    try {
      const addresses = config.host !== undefined ? [config.host] : privateLanAddresses();
      if (addresses.length === 0) throw new Error("this PC has no private IPv4 address to listen on; set OVIS_LAN_HTTPS_HOST");
      const certificate = lanHttpsCertificate(stateDir, config, config.host === "0.0.0.0" ? privateLanAddresses() : addresses);
      let port = config.port;
      for (const address of addresses) {
        const listener = Bun.serve<SocketData>({
          hostname: address, port, maxRequestBodySize: BUN_BODY_CEILING, tls: { cert: certificate.cert, key: certificate.key },
          fetch: (request, bunServer) => privateLanPeer(bunServer.requestIP(request)?.address)
            // the port is the main listener's: Portal and /api/access route plain http to it, never to this TLS one
            ? handleRequest(request, { ...socketContext(bunServer), get port() { return server.port; }, lanHttps: true })
            : new Response("forbidden", { status: 403 }),
          websocket: core.websocket,
        });
        lanListeners.push(listener);
        port = listener.port ?? port;
      }
      lanHttps = { port, addresses, sha256: certificate.sha256 };
    } catch (error) {
      for (const listener of lanListeners.splice(0)) void listener.stop(true);
      console.error(`LAN HTTPS is off: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (options.portal) {
    // a Portal that ends on its own is started again only while this server's own token and serve-only allow it
    options.portal.authorize(portalGuards);
    let resume: Promise<void>;
    try {
      resume = options.portal.resume({ port: server.port ?? DEFAULT_PORT, ...portalGuards() });
    } catch (error) {
      resume = Promise.reject(error);
    }
    void resume.then(
      () => settlePortalStartup({ ok: true }),
      (error: unknown) => settlePortalStartup({ ok: false, error }),
    );
  } else {
    settlePortalStartup({ ok: true });
  }

  // the app's SSH tunnel reaches a bridge on the PC's 127.0.0.1 only (#1960)
  const target = options.registerBridge ? relayTarget(hostname) : null;
  const relay = target ? loopbackRelay(target, server.port ?? 0) : null;
  // the channel ends at a listener this server binds for it alone, so the address its requests go to can be no other
  // program's, whatever HOST this server listens on; they are a `channel` peer there, which only a bearer token admits
  // A request there is the channel's only if it carries the secret the channel's own end puts on what it carries out
  // (bridge-channel.ts CHANNEL_HEADER): another program here that reaches this listener directly is refused before any route
  const channelSecret = randomBytes(32).toString("hex");
  const channelListener = channelKey ? Bun.serve<SocketData>({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: BUN_BODY_CEILING,
    fetch: (request, bunServer) => cameThroughChannel(request, channelSecret)
      ? handleRequest(request, { ...socketContext(bunServer), get port() { return server.port; }, peer: { kind: "channel" } })
      : jsonResponse({ error: { code: "unauthorized", message: "Not through this server's channel" } }, 401),
    websocket: core.websocket,
  }) : null;
  const bridgeChannel = channelKey && channelListener ? serveBridgeChannel(channelKey, channelListener.port ?? 0, { secret: channelSecret }) : null;
  const registration = options.registerBridge ? registerBridge(relay?.port ?? server.port ?? 0, bridgeToken, {
    ...(options.stateFolderHold ? { stateHold: options.stateFolderHold } : {}),
    ...(recoverySocket ? { recoverSocket: recoverySocket.path } : {}),
    ...(bridgeChannel && channelKey ? { channel: { port: bridgeChannel.port, key: exportPublicKey(channelKey.publicKey) } } : {}),
  }) : null;

  const releaseOpenCodeNative = holdOpenCodeNative();
  const releaseFilePool = holdFilePool();
  const releaseCommandHistory = holdCommandHistory();
  core.start();

  // Safe single-line terminal command typing (e.g. Claude Code /model & /effort switches) on local herdr-core.
  if (capabilities().attach === "hc" && hcMachine() === null) {
    useTerminalCommandDeps({
      heldApprovals: (pane) => approvals.held(pane),
      freeInput: (pane, kind, sent, deadline, mayType) => core.freeAgentInput(pane, kind, sent, deadline, mayType),
      inputEmpty: (pane, kind) => core.inputEmpty(pane, kind),
    });
    // keepers an older Ovis started for agent-called agents outlive it in their terminals: end them once
    void endLeftoverAcpKeepers(stateDir).catch((error: unknown) => console.warn(`acp: an older Ovis's keepers were not ended: ${error instanceof Error ? error.message : String(error)}`));
  }
  // an agent an earlier run started keeps its hook for its whole life: once the core is here to
  // take what it tells, its launch is taken up again, so its turns still end and its cards still show (resume)
  approvals.resume();

  return {
    context: socketContext(server),
    port: server.port ?? 0,
    ...(bridgeChannel ? { bridgeChannelPort: bridgeChannel.port } : {}),
    ...(channelListener?.port ? { bridgeChannelTarget: channelListener.port } : {}),
    hostname,
    lanHttps,
    statusReady: Promise.all([collector.ready, collector.structureReady]).then(() => undefined),
    focusReady: collector.focusReady,
    queueFirstMessage,
    alertsSettled: () => push.settled(),
    warmAgentCatalog: () => {
      void agentCatalogFor(catalogPlatform(process.platform), agentDetector).catch((error: unknown) => {
        console.error(`agent catalog warm-up failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
    stop() {
      services.runtimeMove?.stop();
      stoppedSessions.stop();
      // here, not in stopHost: a failed listen stops the host before the panels exist
      browserPanels?.stop();
      browserControls?.stop();
      const browsersStopped = panelBrowsers.stop();
      const stopped = stopHost(() => {
        void options.portal?.shutdown();
        registration?.close();
        bridgeChannel?.stop();
        void channelListener?.stop(true);
        relay?.stop();
        closeCodexDaemonSources();
        releaseOpenCodeNative();
      });
      useTerminalCommandDeps(null);
      stopRelayAccountWatch?.();
      recoverySocket?.stop();
      for (const listener of lanListeners) void listener.stop(true);
      releaseFilePool();
      releaseCommandHistory();
      requestLog.close();
      auditLog.close();
      return Promise.all([stopped, browsersStopped]).then(() => undefined);
    },
  };
}

/**
 * The server, from any entry (this file run, or the compiled CLI's `serve`). Whatever fails once its herdr-core runtime
 * started, the runtime is ended in order first (its record cleared, the core's lock let go of last), and the start's own
 * failure is still what the caller is told.
 */
export async function serve(): Promise<void> {
  try { await startServing(); }
  catch (error) {
    await stopServedRuntime().catch((stopError: unknown) => console.error("The herdr-core runtime did not stop cleanly after a failed start:", stopError));
    if (error instanceof StateFolderRefusal) await refuseStart(error, CANNOT_START);
    throw error;
  }
}

const CANNOT_START = "Ovis cannot start: ";

async function startServing(): Promise<void> {
  const profile = process.env["OVIS_PROFILE"] === "machine";
  if (profile && !fleetPreview()) {
    console.error("The machine profile is a preview and was not started; set OVIS_PREVIEW=fleet beside OVIS_PROFILE=machine to start it.");
    process.exit(1);
  }
  // its owner's door is a unix socket in a folder only that account may enter
  if (profile && process.platform === "win32") {
    console.error("The machine profile does not run on Windows, so no server was started.");
    process.exit(1);
  }
  let ownership: ReturnType<typeof claimServerState> | null = null;
  if (profile) {
    try { ownership = claimServerState(process.env["OVIS_STATE_DIR"]); }
    catch (err) {
      console.error(`${err instanceof Error ? err.message : String(err)}.`);
      process.exit(1);
    }
    process.once("exit", ownership.release);
    console.log(machineHerdrBinary());
    if (process.env["OVIS_TOKEN"]) console.log(`OVIS_TOKEN is not used by the machine profile: this account's programs reach it on ${ownership.socket}, and its port tells anyone only that it is alive.`);
  } else {
    // the settings that name the state folder, checked before defaultStateDir's join drops what they hold
    try { refuseStateSettings(process.env); }
    catch (err) { return refuseStart(err, CANNOT_START); }
    // a folder a machine profile marked is its own, with or without the preview, before anything reads, moves or writes it
    const refusal = profileFolderRefusal(defaultStateDir());
    if (refusal !== null) return refuseStart(refusal);
  }
  // SSH connection folders an earlier server left in /tmp; here, not in createServer, so tests never touch them
  if (!profile) void sweepSshDirs();
  // resolved once, for the same reason as in createServer, and spelled once (stateFolderEntry) as every check and writer
  // below names it: the runtime's start, the folder's claim, telemetry, recover/ and the account state
  let stateDir: string;
  try { stateDir = stateFolderEntry(ownership?.stateDir ?? defaultStateDir()); }
  catch (err) { return refuseStart(err, CANNOT_START); }
  if (!profile && fleetPreview() && process.platform !== "win32") {
    // the folder's own check first (stateFolderRefusal, as the launch plan and the supervisor run it): serve.own is
    // made in no folder this server will refuse
    const refused = stateFolderRefusal(stateDir, process.env);
    if (refused !== null) return refuseStart(refused);
    try {
      holdForLife(join(stateDir, "serve.own"), "shared");
    } catch (err) {
      if (err instanceof OwnerGuardBusy) return refuseStart(`A machine profile serves the Ovis state folder ${stateDir}, so no server was started; give this one another OVIS_STATE_DIR.`);
      console.error(`The state folder's hold could not be taken, so a machine profile could start on it beside this server: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  let launchAccepted = process.env["OVIS_MANAGED"] !== "1";
  let serverRuntime: RuntimeService | undefined;
  process.on("message", (message: unknown) => {
    if (message !== null && typeof message === "object" && (message as { type?: unknown }).type === "bridge-accepted") {
      launchAccepted = true;
      serverRuntime?.up?.();
    }
  });
  const startEnv = { ...process.env };
  let herdrCore: Awaited<ReturnType<typeof startRuntime>>;
  let choice: RuntimeChoice;
  let fallback: RuntimeFallback | undefined;
  let machineRefusal: () => string | null | Promise<string | null> = () => null;
  try {
    if (profile) {
      const engine = machineEngine(stateDir, Number(startEnv["PORT"] ?? 0));
      const refusal = await machineSocket(stateDir, engine);
      machineRefusal = machineSocketRefusal;
      setRuntime("herdr");
      choice = { runtime: "herdr", source: "env", reason: "machine profile", detected: "herdr" };
      herdrCore = null;
      console.log(`Machine engine: ${engine}${refusal ? ` (${refusal})` : ""}`);
    } else {
      const started = await startChosenRuntime(await chooseRuntime({ stateDir, port: Number(startEnv["PORT"] || DEFAULT_PORT), env: startEnv }), () => startRuntime(stateDir, herdrCoreAgents));
      choice = started.choice;
      herdrCore = started.served;
      fallback = started.fallback;
    }
  } catch (err) {
    return refuseStart(err, CANNOT_START);
  }
  // a profile may have marked the folder while the runtime started: looked for again before this server says what it
  // serves or writes its first file there (telemetry.json); createServer looks once more
  const markedSince = profile ? null : profileFolderRefusal(stateDir);
  if (markedSince !== null) {
    await tellRefusal(markedSince);
    await herdrCore?.stop().catch((stopError: unknown) => console.error("The herdr-core runtime did not stop cleanly:", stopError));
    process.exit(1);
  }
  // the folder this server writes to from here on (telemetry.json first), checked as it is now, whichever runtime it
  // serves and after any fallback, and leased for this server's life (let go of as the process ends): a machine
  // profile's own folder was claimed above (claimServerState)
  let stateFolderHold: StateFolderHold | undefined = ownership?.stateFolderHold;
  if (!profile) {
    try {
      const lease = claimStateFolder(stateDir, { heldHere: herdrCore?.held ?? false });
      stateFolderHold = herdrCore?.held ?? lease;
    }
    catch (err) {
      await tellRefusal(err, CANNOT_START);
      await herdrCore?.stop().catch((stopError: unknown) => console.error("The herdr-core runtime did not stop cleanly:", stopError));
      process.exit(1);
    }
  }
  // named after any fallback above, so the line says what this server serves
  if (!profile) console.log(`Runtime: ${choice.runtime} (${choice.reason})`);
  // the skills an agent in this PC's terminals drives Ovis with, current with this version from every start, an update's
  // included, unless the person removed them; here, not in createServer, so tests never write to the home folder
  if (!profile) {
    try { installAgentSkills({ home: homedir(), env: process.env, version: appBuild.version() }, { automatic: true }); }
    catch (error) { console.error(`Agent skills: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const updates = connectUpdater(LAUNCHED_BY_RUST ? launcherUpdates() : undefined);
  const telemetry = new Telemetry({ stateDir, stateFolderHold, version: appBuild.version(), env: process.env, fetch, previousVersion: () => updates.installed().previous_version, runtime: herdrCore === null ? "herdr" : "herdr-core" });
  const portal = profile ? undefined : new PortalService({ stateDir });
  // the direct carrier on this PC's private and Tailscale addresses, which the phone apps' OvisDirect plugin opens (docs/relay.md)
  const tailnet = new TailnetIdentitySource();
  let relay: RelayService | undefined;
  const createRelay = () => relay = new RelayService({ stateDir, ...(profile && !MACHINE_DIRECT_CARRIER_ENABLED ? {} : { direct: { tailnetIp: () => tailnet.identity().tailnetIp } }), accountService: passAccountService() });
  const lanConfig = profile ? null : lanHttpsConfig(process.env);
  if (lanConfig !== null && "error" in lanConfig) console.error(`LAN HTTPS is off: ${lanConfig.error}.`);
  let instance: ReturnType<typeof createServer>;
  serverRuntime = profile ? undefined : runtimeService({ stateDir, port: Number(startEnv["PORT"] || DEFAULT_PORT), serving: choice.runtime, source: choice.source, detected: choice.detected, ...(fallback ? { fallback } : {}), env: startEnv, core: herdrCoreFacts, accepted: () => launchAccepted, restart: (id) => process.send?.({ type: "runtime-restart", id }) });
  try {
    instance = createServer({ updates, ...(profile ? { profile: "machine", machineRefusal, port: Number(startEnv["PORT"] ?? 0) } : { herdrUpdate: new HerdrUpdater(), herdrCoreFacts, herdrCoreInstaller: herdrCoreInstaller(),
      // the desktop app's own server brings herdr's work into its core instead of moving to it
      ...(process.env["OVIS_DESKTOP_APP"] === "1" ? { herdrImport: { source: () => herdrImportSocket(startEnv), core: heldCoreEndpoint } } : {}),
      launchAccepted: () => launchAccepted,
      ...(serverRuntime ? { runtimeService: serverRuntime } : {}) }),
      portal, relay: createRelay, tailnet, telemetry, registerBridge: true, herdrProfiles: readHerdrProfiles, shellAgents: new ShellAgentLocator(), agentDetector: new AgentDetector({ locate: catalogLocator({ probe: defaultLoginProbe() }) }), stateDir, stateFolderClaimed: true, ...(stateFolderHold ? { stateFolderHold } : {}), siblingStateDir: siblingStateDir(stateDir),
      ...(startEnv["OVIS_CODEX_THREAD_ID"] === "0" ? {} : {
        codexStatuslineHome: () => defaultCodexHome(capabilities().spawner === "core" ? answeredTerminalEnv(startEnv) : null),
      }),
      desktopActivity: process.env["OVIS_DESKTOP_APP"] === "1",
      classify: classifyHostConfigFromEnv(startEnv),
      ...(lanConfig !== null && !("error" in lanConfig) ? { lanHttps: lanConfig } : {}) });
    ownership?.listening(instance.port, instance.hostname);
    if (profile) {
      // a device paired at the machine's own address holds a cookie, which opens nothing here: said, not silent
      const unreachable = instance.context.services.devices.list(null).filter((device) => !device.via_relay).map((device) => device.id);
      if (unreachable.length > 0) console.log(`Devices paired at this machine's own address cannot reach it, only devices through the relay can: ${unreachable.join(", ")}`);
    }
    instance.warmAgentCatalog();
  } catch (err) {
    if (err instanceof ProfileFolderError) {
      await tellRefusal(err);
      await herdrCore?.stop().catch((stopError: unknown) => console.error("The herdr-core runtime did not stop cleanly:", stopError));
      process.exit(1);
    }
    const { code, syscall } = err as { code?: string; syscall?: string };
    if (syscall !== "listen" || (code !== "EADDRINUSE" && code !== "EADDRNOTAVAIL" && code !== "EACCES")) {
      if (profile && err instanceof Error && err.message.startsWith("The machine profile cannot serve its owner")) {
        console.error(`${err.message}.`);
        process.exit(1);
      }
      throw err;
    }
    const host = process.env["HOST"] ?? "127.0.0.1";
    const port = process.env["PORT"] || DEFAULT_PORT;
    const reason = code === "EADDRINUSE"
      ? `the port is in use. Another app (or Ovis) may already use it; start with another PORT=, or open http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port} if it is this app`
      : code === "EADDRNOTAVAIL"
        ? "this PC has no such address; try HOST=127.0.0.1"
        : "the port needs permission; try a PORT above 1024";
    await tellRefusal(`Ovis cannot listen on ${host}:${port}: ${reason}.`);
    await herdrCore?.stop().catch((stopError: unknown) => console.error("The herdr-core runtime did not stop cleanly:", stopError));
    process.exit(1);
  }
  let clearDesktopListener: (() => void) | undefined;
  const desktopRecord = process.env["OVIS_DESKTOP_APP"] === "1" ? process.env["OVIS_DESKTOP_COMMAND_RECORD"] : undefined;
  if (desktopRecord !== undefined) {
    try { clearDesktopListener = recordDesktopListener(desktopRecord, process.pid); }
    catch (error) { console.error("Cannot record the desktop listener:", error); }
  }
  telemetry.start();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    try { clearDesktopListener?.(); }
    catch (error) { console.error("Cannot clear the desktop listener record:", error); }
    telemetry.stop();
    // the supervisor kills a server 6 s after SIGTERM (apps/host/supervisor.ts): what the drain has not saved by
    // SHUTDOWN_DRAIN_MS the browser sends again, as its request then fails
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const seenDrained = Promise.race([instance.stop(), new Promise<void>((resolve) => { drainTimer = setTimeout(() => {
      console.warn(`Read receipts and machine bridges did not finish saving within ${SHUTDOWN_DRAIN_MS / 1000} s; stopping anyway`);
      resolve();
    }, SHUTDOWN_DRAIN_MS); })]).finally(() => clearTimeout(drainTimer));
    // Attach sidecars need ~1.2s to release herdr's exclusive client slot; Portal unregisters from
    // its relay, and the pipes it logs to must outlive it
    // herdr-core's adapter answers what the stopping server still asks meanwhile
    const shutdownGrace = new Promise<void>((resolve) => {
      AbortSignal.timeout(2000).addEventListener("abort", () => resolve(), { once: true });
    });
    void Promise.all([seenDrained, shutdownGrace, portal?.shutdown(), relay?.shutdown()]).then(async () => {
      await herdrCore?.stop({ drain: true });
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  if (process.env["OVIS_MANAGED"] === "1") process.on("disconnect", shutdown);
  // where to open this server, named before it says it listens: a second server this core refuses names it
  await herdrCore?.listening(serverUrl(instance.hostname, instance.port));
  console.log(`Ovis listening on http://${instance.hostname}:${instance.port}`);
  if (instance.lanHttps) {
    const { port, addresses, sha256 } = instance.lanHttps;
    const shown = addresses.includes("0.0.0.0") ? privateLanAddresses() : addresses;
    console.log(`LAN HTTPS on ${shown.map((address) => `https://${address}:${port}`).join(", ")} (token or paired device only; certificate SHA-256 ${sha256})`);
  }
  const socket = herdrSocketPath();
  if (!profile) void ping(socket).catch(() => {
    console.error(herdrCore
      ? `herdr-core is not reachable through ${socket}: start it with \`${hcBin()} server start\`, or set OVIS_HC_BIN to hc's full path.`
      : `herdr is not reachable at ${socket}: start herdr, or set HERDR_SOCKET to its socket (named sessions: ~/.config/herdr/sessions/<name>/herdr.sock).`);
  });
  let probe = stateDir;
  while (true) {
    try {
      accessSync(probe, constants.F_OK);
      break;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  try {
    accessSync(probe, constants.W_OK);
  } catch {
    console.error(`cannot write ${stateDir}: settings, devices and updates will not be saved; fix its permissions or set OVIS_STATE_DIR.`);
  }
  if (!isLoopbackBind(instance.hostname)) {
    if (lanExposed({ hostname: instance.hostname, tokenConfigured: (process.env["OVIS_TOKEN"] ?? "") !== "", gated: false })) {
      console.error(
        `WARNING: listening on ${instance.hostname} without OVIS_TOKEN - until a device is paired (Settings → Devices, on this PC) anyone who can reach this address can type into your terminals; pair your devices, set OVIS_TOKEN=<token>, or keep HOST=127.0.0.1 and reach it through Tailscale or an SSH tunnel.`,
      );
    }
    // The bind address says nothing about the transport: a token cookie and every keystroke
    // travel in the clear on plain http, so a listener on the same network gets them.
    if ((process.env["OVIS_TOKEN"] ?? "") !== "") {
      console.error(
        `WARNING: listening on http://${instance.hostname}:${instance.port} - OVIS_TOKEN is not confidential over cleartext http; on an untrusted network anyone who can read the traffic has the token and everything you type. Reach this PC over Tailscale, put it behind a TLS-terminating proxy, or keep HOST=127.0.0.1.`,
      );
    }
  }
}

if (import.meta.main) await serve();
