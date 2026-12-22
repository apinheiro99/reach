// The read-only Admin routes: state, deployment, system, endpoint catalog, logs and raw log files. Every fact comes from its owner
// (health, system-info, endpoint-catalog, log readers, the connection registry); nothing is written here.
import type { ServerResponse } from "node:http";
import { PROTOCOL_VERSION } from "@reach-mcp/shared/wire";
import { type AdminContext, type AdminRoutes, send } from "./admin-http.ts";
import { ADMIN_API, RAW_LOG_PREFIX } from "./admin-routes.ts";
import { endpointCatalog } from "./endpoint-catalog.ts";
import { releaseVersion } from "./deployment-status.ts";
import { buildHealth } from "./health.ts";
import { DEFAULT_LOG_LIMITS, readLogs } from "./log-reader.ts";
import { listRawLogs, RAW_LOG_MAX_BYTES, readRawLog } from "./raw-logs.ts";
import { deploymentView, systemView } from "./system-info.ts";

/** The log events with each Client's current display name beside its stable id; the stored lines are never rewritten. `window` describes
 *  exactly the returned set: the configured event limit and the time of its oldest and newest event (events come newest first). */
const logsView = ({ deps }: AdminContext) => {
  const { config } = deps;
  const limit = config.runtimeSettings().admin_log_view_events;
  const { events, truncated } = deps.logsDir ? readLogs(deps.logsDir, { ...DEFAULT_LOG_LIMITS, events: limit }) : { events: [], truncated: false };
  const clients = config.isActive() ? config.clientSummaries() : [];
  return { events: events.map((e) => { const name = clients.find((c) => c.client_id === e.client)?.display_name; return name ? { ...e, client_name: name } : e; }), truncated, window: { limit, oldest: events.at(-1)?.time ?? null, newest: events[0]?.time ?? null } };
};

/** Every Client as the Clients screen reads it: config facts and live session facts joined, plus the Server-owned summary counts. */
const clientsView = ({ deps }: AdminContext) => {
  const { config, connections } = deps;
  const sessions = connections.status();
  const clients = config.clientSummaries().map((c) => {
    const session = sessions.find((s) => s.client_id === c.client_id);
    const online = c.status === "enabled" && session?.online === true;
    // connected_since belongs to a live session only (last_seen is the heartbeat and belongs to Offline); update_available is the Server's own build comparison, so the browser compares nothing. A failed historical attempt is not presented as current once the live Client is already on that attempt's target build (for example after manual installer recovery); lifecycle history remains untouched.
    const update = connections.updateView(c.client_id);
    const currentBuild = connections.lastBuild(c.client_id) ?? null;
    const staleFailedResult = online && update.last?.state === "failed" && currentBuild !== null && update.last.target_build === currentBuild;
    return { ...c, online, compatible: session?.compatible ?? null, protocol_version: online ? session.protocol_version : null, update_capable: session?.update_capable ?? null, current_update: update.current, last_update_result: staleFailedResult ? null : update.last, connected_since: online ? session.connected_since : null, update_available: online ? session.client_build !== deps.serverBuild : null, last_seen: connections.lastSeen(c.client_id), client_build: currentBuild, client_version: currentBuild === deps.serverBuild ? releaseVersion(deps.deploymentStatusFile, deps.serverBuild) : currentBuild, policy_refusal: connections.policyRefusal(c.client_id) };
  });
  const count = (status: string) => clients.filter((c) => c.status === status).length;
  // Operational state is one partition: a live compatible session is Online, a live incompatible (management-only) one is Incompatible, no live session is Offline.
  // The Enabled summary leaves out the Incompatible ones: each row's Access (c.status) is unchanged, and an Offline enabled Client still counts.
  const incompatible = clients.filter((c) => c.online && c.compatible === false).length;
  const live = clients.filter((c) => c.online).length;
  return { server_build: deps.serverBuild, server_version: releaseVersion(deps.deploymentStatusFile, deps.serverBuild), server_protocol: PROTOCOL_VERSION, clients, counts: { total: clients.length, enabled: count("enabled") - incompatible, pending: count("pending"), disabled: count("disabled"), online: live - incompatible, incompatible, offline: clients.length - live } };
};

const rawLog = ({ deps }: AdminContext, res: ServerResponse, pathname: string): void => {
  if (pathname === ADMIN_API.rawLogs) return send(res, 200, { files: deps.logsDir ? listRawLogs(deps.logsDir) : [], max_bytes: RAW_LOG_MAX_BYTES });
  let name: string;
  try {
    name = decodeURIComponent(pathname.slice(RAW_LOG_PREFIX.length));
  } catch {
    return send(res, 400);
  }
  const text = deps.logsDir ? readRawLog(deps.logsDir, name) : null;
  if (text === null) return send(res, 404);
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" }).end(text);
};

/** The GET-only views: each path answers 405 to any other method. */
const VIEWS: Record<string, (ctx: AdminContext) => unknown> = {
  [ADMIN_API.state]: (ctx) => ({ setup_mode: !ctx.deps.config.isActive(), health: { ...buildHealth({ ...ctx.deps, uptimeSeconds: ctx.uptimeSeconds }), version: releaseVersion(ctx.deps.deploymentStatusFile, ctx.deps.serverBuild) }, reverse_proxy_warning: ctx.deps.reverseProxyWarning?.() ?? null, runtime: { admin_autosave_debounce_ms: ctx.deps.config.runtimeSettings().admin_autosave_debounce_ms, admin_refresh_interval_ms: ctx.deps.config.runtimeSettings().admin_refresh_interval_ms } }),
  [ADMIN_API.deployment]: ({ deps }) => deploymentView({ serverBuild: deps.serverBuild, ...(deps.deploymentStatusFile === undefined ? {} : { statusFile: deps.deploymentStatusFile }), ...(deps.privateDir === undefined ? {} : { privateDir: deps.privateDir }), ...(deps.logsDir === undefined ? {} : { logsDir: deps.logsDir }) }),
  [ADMIN_API.system]: ({ deps, uptimeSeconds }) => systemView(buildHealth({ ...deps, uptimeSeconds }), [...(deps.logsDir ? [{ name: "Logs", dir: deps.logsDir }] : []), ...(deps.artifactsDir ? [{ name: "Release artifacts", dir: deps.artifactsDir }] : [])], releaseVersion(deps.deploymentStatusFile, deps.serverBuild)),
  [ADMIN_API.logs]: logsView,
  [ADMIN_API.endpoints]: ({ deps, uptimeSeconds }) => {
    const health = buildHealth({ ...deps, uptimeSeconds });
    const endpoints = endpointCatalog({ configActive: health.config_active, artifactsConfigured: deps.artifactsDir !== undefined, installers: deps.installers ?? { sh: false, ps1: false } });
    const http = endpoints.filter((e) => e.method !== "WS").length;
    return { endpoints, counts: { http, websocket: endpoints.length - http, healthy: endpoints.filter((e) => e.status === "healthy").length, errors: endpoints.filter((e) => e.status === "unavailable").length, connected_clients: health.clients.connected }, requests: health.requests, metrics: deps.connections.requestMetrics() };
  },
  [ADMIN_API.clients]: (ctx) => (ctx.deps.config.isActive() ? clientsView(ctx) : { server_build: ctx.deps.serverBuild, clients: [], counts: { total: 0, enabled: 0, pending: 0, disabled: 0, online: 0, incompatible: 0, offline: 0 } }),
};

export const readRoutes: AdminRoutes = (ctx, _req, res, pathname, method) => {
  const raw = pathname === ADMIN_API.rawLogs || pathname.startsWith(RAW_LOG_PREFIX);
  const view = Object.hasOwn(VIEWS, pathname) ? VIEWS[pathname] : undefined;
  if (!raw && !view) return false;
  if (method !== "GET") send(res, 405);
  else if (raw) rawLog(ctx, res, pathname);
  else send(res, 200, view?.(ctx));
  return true;
};
