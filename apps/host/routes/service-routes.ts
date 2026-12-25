import { jsonResponse, setRequestRoute } from "../platform/http.ts";
import { handleTelemetryRequest } from "../services/telemetry.ts";
import { handlePreferencesRequest } from "../services/preferences.ts";
import { handleSeenRequest } from "../services/notify/seen.ts";
import { handleInboxRequest } from "./inbox-routes.ts";
import { handleTeamRequest } from "./team-routes.ts";
import { handleClusterRequest, type ClusterRouteSource } from "./cluster-routes.ts";
import { clusterOverviewSource } from "../services/clusters/overview-source.ts";
import { sendClusterInstruction } from "./cluster-send.ts";
import { LOCAL_MACHINE } from "../../../packages/protocol/machines.ts";
import { handleSystemRequest } from "../services/system-stats.ts";
import { USER_FONTS_PATH } from "../../../packages/protocol/user-fonts.ts";
import { handleUserFontsRequest } from "../services/user-fonts.ts";
import { handleSharedUsageRequest, handleStatuslineRequest, handleUsageRequest, legacyGrokPlaceKey } from "../services/usage/usage.ts";
import { bearerMatches } from "../services/access/auth.ts";
import { NO_ROUTE, stillDrives, type RouteAnswer, type RouteRequest } from "./route-request.ts";

/** Machines and reports the #64 clustering overview aggregates over: every PC's roster, with this PC read when no machine list exists. */
function clusterSource(ctx: RouteRequest["ctx"]): ClusterRouteSource {
  const { core, browserSnapshot, inbox, hostname } = ctx.services;
  return {
    ...clusterOverviewSource({ core, browserSnapshot, hostname, reports: () => inbox.list().reports }),
    deliver: async (instruction) => {
      if (instruction.machineId === LOCAL_MACHINE) {
        return sendClusterInstruction(core.socketHandlers, {
          paneId: instruction.paneId, text: instruction.text, grant: instruction.grant,
        });
      }
      // a connected PC's session: forward to that PC's own cluster route, with its local session id
      const endpoint = core.machines?.endpoint(instruction.machineId) ?? null;
      if (endpoint === null) {
        return { ok: false, code: "machine_offline", message: "The PC with this session is offline. Nothing was sent." };
      }
      const prefix = `${instruction.machineId}:`;
      const localSessionId = instruction.sessionId.startsWith(prefix)
        ? `${LOCAL_MACHINE}:${instruction.sessionId.slice(prefix.length)}`
        : instruction.sessionId;
      try {
        const response = await fetch(`${endpoint.url.replace(/\/$/, "")}/api/clusters/send-instruction`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.token}` },
          body: JSON.stringify({ sessionId: localSessionId, text: instruction.text }),
          signal: AbortSignal.timeout(55_000),
        });
        const body = await response.json().catch(() => null) as {
          ok?: unknown; error?: { code?: unknown; message?: unknown };
        } | null;
        if (response.ok && body?.ok === true) return { ok: true };
        const code = typeof body?.error?.code === "string" && body.error.code !== "" ? body.error.code : "delivery_failed";
        const message = typeof body?.error?.message === "string" && body.error.message !== ""
          ? body.error.message
          : `The other PC refused the instruction (${response.status}).`;
        if (response.ok) return { ok: false, code: "delivery_unknown", message, unknown: true };
        if (code === "delivery_unknown") return { ok: false, code, message, unknown: true };
        return { ok: false, code, message };
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        return timedOut
          ? { ok: false, code: "machine_timeout", message: "The other PC did not answer in time; the instruction may not have been sent.", unknown: true }
          : { ok: false, code: "machine_offline", message: "The other PC could not be reached; nothing was sent." };
      }
    },
  };
}

/** What this PC keeps for its browsers: connection reports, telemetry, preferences, finishes seen, its load and fonts. */
export function serviceRoutes(route: RouteRequest): RouteAnswer | Promise<RouteAnswer> {
  const { request, url, pathname, ctx, client } = route;
  const { options, preferences, seen, clientConnectionLog } = ctx.services;
  if (pathname === "/api/connection-diagnostics") { setRequestRoute(pathname); return clientConnectionLog.handle(request, client ?? "unknown"); }
  if (pathname === "/api/telemetry") { setRequestRoute(pathname); return handleTelemetryRequest(request, options.telemetry); }
  // what every browser of this server shares; a watching device reads it and cannot change it (above)
  if (pathname === "/api/preferences") { setRequestRoute(pathname); return handlePreferencesRequest(request, preferences); }
  // the finishes read in some browser of this server; a watching device reads them and cannot add to them (above)
  if (pathname === "/api/seen") { setRequestRoute(pathname); return handleSeenRequest(request, seen); }
  // AI report center: local reports and synced PC reports live in one durable local store
  if (pathname.startsWith("/api/inbox/")) { setRequestRoute(pathname); return handleInboxRequest(request, url, pathname, ctx.services.inbox, route.readOnly); }
  // team desk: requirement cards, coordinator plans and confirmed dispatch
  if (pathname === "/api/team" || pathname.startsWith("/api/team/")) { setRequestRoute(pathname); return handleTeamRequest(request, url, pathname, ctx.services.team, route.readOnly, { canExecute: !route.readOnly && (route.permissions.owner || route.bridgeAuthorized) && stillDrives(route) }); }
  // #64 work clusters: the clustering overview (machines, workspaces, sessions, five-colour status) and its writes
  if (pathname === "/api/overview" || pathname === "/api/clusters" || pathname.startsWith("/api/clusters/")) {
    setRequestRoute(pathname);
    return handleClusterRequest(request, url, pathname, ctx.services.clusters, clusterSource(ctx), route.readOnly, route.permissions.terminalGrant(false));
  }

  if (pathname === "/api/system") { setRequestRoute(pathname); return handleSystemRequest(request, ctx.services.systemSampler); }
  if (pathname === USER_FONTS_PATH || pathname.startsWith(`${USER_FONTS_PATH}/`)) return handleUserFontsRequest(request, pathname, ctx.services.fontsDir, url.search);
  return NO_ROUTE;
}

/** Plan usage: this PC's readings, a peer PC's exchange, its accounts, the status line and the sign-in a reading needs. */
export function usageRoutes(route: RouteRequest): RouteAnswer | Promise<RouteAnswer> {
  const { request, url, pathname, ctx, relayPeer, access, bridgeAuthorized, readOnly, loginOwner } = route;
  const { options, token, preferences, usageLogin, usage } = ctx.services;
  const { collector } = ctx.services.core;
  if (pathname === "/api/usage") {
    setRequestRoute(pathname);
    return handleUsageRequest(request, url, ctx.services.usageAccounts, {
      peerSync: ctx.services.peerUsageSync,
      isEnabled: () => preferences.get().settings.showUsage === true,
      excludedKeys: () => ctx.services.usageAccounts.peerExcludedKeys(preferences.get().settings.usageHidden),
      onReport: (report) => {
        const currentHidden = preferences.get().settings.usageHidden;
        if (!Array.isArray(currentHidden) || currentHidden.length === 0) return;
        const grokPlaces = new Set(report.providers.filter((provider) => provider.id === "grok" && provider.key.startsWith("grok@")).map((provider) => provider.key));
        const aliases = ctx.services.usageAccounts.legacyAliases();
        const legacyToPlaces = new Map<string, string[]>();
        for (const provider of report.providers) {
          const alias = aliases.get(provider.key);
          if (alias === undefined || legacyGrokPlaceKey(alias) === provider.key) continue;
          const list = legacyToPlaces.get(alias);
          if (list) list.push(provider.key);
          else legacyToPlaces.set(alias, [provider.key]);
        }
        if (grokPlaces.size === 0 && legacyToPlaces.size === 0) return;
        const shownExceptions = new Set(ctx.services.usageAccounts.legacyShown());
        let migrated = false;
        const nextHidden: string[] = [];
        const seenHidden = new Set<string>();
        const pushHidden = (key: string) => {
          if (!seenHidden.has(key)) { seenHidden.add(key); nextHidden.push(key); }
        };
        for (const key of currentHidden) {
          if (typeof key !== "string") continue;
          const grokPlace = legacyGrokPlaceKey(key);
          if (grokPlace !== null && grokPlaces.has(grokPlace)) {
            migrated = true;
            pushHidden(grokPlace);
            continue;
          }
          // Preserve one-to-many legacy workspace/org keys so sibling and future homes stay covered,
          // and expand every currently discovered place unless explicitly un-hidden.
          pushHidden(key);
          for (const placeKey of legacyToPlaces.get(key) ?? []) {
            if (!shownExceptions.has(placeKey) && !seenHidden.has(placeKey)) {
              migrated = true;
              pushHidden(placeKey);
            }
          }
        }
        if (migrated) {
          try { preferences.set({ settings: { usageHidden: nextHidden } }); } catch {}
        }
      },
    });
  }
  if (pathname === "/api/usage/shared") {
    setRequestRoute(pathname);
    return handleSharedUsageRequest(request, url, ctx.services.usageAccounts, {
      peerSync: ctx.services.peerUsageSync,
      isEnabled: () => preferences.get().settings.showUsage === true,
      excludedKeys: () => ctx.services.usageAccounts.peerExcludedKeys(preferences.get().settings.usageHidden),
      order: () => {
        const saved = preferences.get().settings.usageOrder;
        return Array.isArray(saved) ? saved.filter((key): key is string => typeof key === "string") : [];
      },
    });
  }
  if (pathname === "/api/usage/peer") {
    setRequestRoute(pathname);
    if (request.method !== "POST") return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST /api/usage/peer" } }, 405, { allow: "POST" });
    // Managed SSH / hc bridges authenticate with the single-purpose bearer written into their descriptor (`bridgeOnly`).
    const managedBridgeAuthorized = options.bridgeOnly === true && relayPeer === undefined && ctx.lanHttps !== true && bearerMatches(request, token);
    const verifiedPeerPc = bridgeAuthorized || managedBridgeAuthorized
      ? { senderId: "bridge", canPublish: true }
      : access.level === "full" && !readOnly && access.device !== undefined
        ? { senderId: `device:${access.device.id}`, canPublish: false }
        : null;
    if (verifiedPeerPc === null) {
      return jsonResponse({ error: { code: "forbidden", message: "Only an authenticated peer connection can exchange usage readings" } }, 403);
    }
    if (request.headers.get("x-herdr-machine") !== "1") {
      return jsonResponse({ error: { code: "invalid_machine_request", message: "Use peer usage sync from a connected PC" } }, 403);
    }
    // Bilateral explicit opt-in everywhere: Plan limits (`showUsage === true`) must be explicitly enabled
    // on this server (including managed SSH/hc bridges, whose state dir is independent of any standalone app).
    const peerSyncEnabled = () => preferences.get().settings.showUsage === true;
    return ctx.services.peerUsageSync
      ? ctx.services.peerUsageSync.handleSync(request, {
        senderId: verifiedPeerPc.senderId,
        canPublish: verifiedPeerPc.canPublish,
        isEnabled: peerSyncEnabled,
        excludedKeys: () => ctx.services.usageAccounts.peerExcludedKeys(preferences.get().settings.usageHidden),
        report: async (refresh) => {
          const { report, removedReadable } = await ctx.services.usageAccounts.reportWithStatus(refresh);
          return { report, peerEligible: removedReadable };
        },
        cachedReport: () => {
          const { report, removedReadable } = ctx.services.usageAccounts.cachedReportWithStatus();
          return { report, peerEligible: removedReadable };
        },
      })
      : jsonResponse({ boot_id: ctx.services.bootId, enabled: false, ...(verifiedPeerPc.canPublish ? {} : { can_publish: false }), matched: [], accepted: [], readings: [] }, 200, { "cache-control": "no-store" });
  }
  if (pathname === "/api/usage/accounts") { setRequestRoute(pathname); return ctx.services.usageAccounts.handle(request); }
  // on or off only: the server decides what is installed and where (apps/host/agents/claude/statusline-install.ts)
  if (pathname === "/api/usage/statusline") { setRequestRoute(pathname); return handleStatuslineRequest(request, usage); }
  if (pathname === "/api/usage/login") { setRequestRoute(pathname); ctx.timeout(request, 30); return usageLogin.handle(request, collector.trackPane, loginOwner); }
  // the browser's sign-in dialog: a followed login's prompt, the code its page showed, and stopping it (a watching device: none)
  if (pathname === "/api/usage/login/prompt" || pathname === "/api/usage/login/code" || pathname === "/api/usage/login/cancel") { setRequestRoute(pathname); return usageLogin.handlePrompt(request, readOnly, loginOwner); }
  return NO_ROUTE;
}
