// The Server's admin surface: one static vanilla page and a tiny JSON API, served by the private admin listener (runtime.ts) under
// / and /admin. It holds no state: configuration is read and written only through ServerConfigStore, operational facts come
// from buildHealth, and policies are pushed by the connection registry. The MCP tunnel routes only /mcp, so it never reaches
// these routes. They listen on their own private port (8788), never the service port and never the tunnel.
import type { IncomingMessage, ServerResponse } from "node:http";
import { NO_AUDIT, type Audit } from "./audit.ts";
import { ConfigError, StaleRevisionError, parseClientAutoUpdateUpdate, parseClientDisplayNameUpdate } from "./config.ts";
import { NO_LOGGER, type Logger } from "@reach-mcp/shared/logging";
import { PROTOCOL_VERSION } from "@reach-mcp/shared/wire";
import { renderAdminPage } from "./admin-page.ts";
import { LOGO_PNG } from "./admin-ui/assets.ts";
import { endpointCatalog } from "./endpoint-catalog.ts";
import { buildHealth, type HealthDeps } from "./health.ts";
import { DEFAULT_LOG_LIMITS, readLogs } from "./log-reader.ts";
import { listRawLogs, RAW_LOG_MAX_BYTES, readRawLog } from "./raw-logs.ts";
import { deploymentView, systemView } from "./system-info.ts";
import type { ProposalStore } from "./proposals.ts";
import type { SourcePolicy } from "./trusted-network.ts";

const MAX_BODY_BYTES = 1_000_000;
const DECISION_ROUTE = /^\/admin\/api\/proposal\/([^/]+)\/(?:items\/([^/]+)\/)?(approve|reject)$/;
const CLIENT_ROUTE = /^\/admin\/api\/clients\/([^/]+)\/(enable|disable|retire|rotate-key|update)$/;
const RAW_LOG_ROUTE = "/admin/api/logs/raw/";
const DISPLAY_NAME_ROUTE = /^\/admin\/api\/clients\/([^/]+)\/display-name$/;
const AUTO_UPDATE_ROUTE = /^\/admin\/api\/clients\/([^/]+)\/auto-update$/;
const ROTATION_HTTP = { rotated: 200, offline: 409, busy: 409, timeout: 504, refused: 422 } as const;
const UPDATE_HTTP = { accepted: 202, offline: 409, busy: 409, current: 409, unsupported: 422 } as const;
const DECISION_HTTP = { approved: 200, rejected: 200, not_found: 404, stale: 409, invalid: 422 } as const;

export type AdminDeps = Omit<HealthDeps, "uptimeSeconds"> & {
  proposals: ProposalStore;
  uptimeSeconds?: () => number;
  logger?: Logger;
  audit?: Audit;
  /** Direct socket peers allowed to use the admin surface. Omitted means no peer check, which is only safe on a loopback listener. */
  allowFrom?: SourcePolicy;
  /** The operator label of the page header; the page's own default when omitted. */
  adminUser?: string;
  /** The log directory the Logs screen reads (read only) and whose space the System screen shows. */
  logsDir?: string;
  /** The Server's private persistent directory, whose availability and writability the Overview shows. */
  privateDir?: string;
  /** The controller-written deployment status projection (read only); without it the deployment facts are unavailable. */
  deploymentStatusFile?: string;
  /** The release artifact directory, when one is configured: its presence makes the release routes configured, and its space is shown. */
  artifactsDir?: string;
  /** Which installer scripts the release artifacts can serve; omitted means none. Only the endpoint catalog reads it. */
  installers?: { sh: boolean; ps1: boolean };
};

const send = (res: ServerResponse, status: number, body?: unknown): void => {
  if (body === undefined) return void res.writeHead(status).end();
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new ConfigError(["request body is too large"]);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ConfigError(["not valid JSON"]);
  }
}

export function createAdminHandler(deps: AdminDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { config, connections, proposals } = deps;
  const uptimeSeconds = deps.uptimeSeconds ?? process.uptime;
  const logger = deps.logger ?? NO_LOGGER;
  const audit = deps.audit ?? NO_AUDIT;
  const page = renderAdminPage(deps.adminUser === undefined ? {} : { adminUser: deps.adminUser });

  /** The editable configuration with the revision it is at: a whole-snapshot edit sends that revision back. */
  const configView = () => ({ ...config.editableView(), revision: config.revision() });

  /** Runs one config change; on success the Clients get the new policies exactly once, on a refusal nothing changed. Audited once either way. */
  const change = async (res: ServerResponse, action: string, target: string | undefined, apply: () => unknown): Promise<void> => {
    const note = (result: string) => {
      audit.record({ actor: "admin", action, ...(target === undefined ? {} : { target }), result });
      logger.log(result === "ok" ? "RUNNING" : "WARNING", "admin", `${action} ${result}`);
    };
    try {
      const result = apply();
      connections.syncAllPolicies();
      note("ok");
      send(res, 200, { ok: true, ...(result === undefined ? {} : { result }), config: configView() });
    } catch (error) {
      if (error instanceof StaleRevisionError) {
        note("stale");
        return send(res, 409, { ok: false, stale: true, problems: ["the configuration changed since it was read: reload it and edit again"] });
      }
      if (!(error instanceof ConfigError)) throw error;
      note("refused");
      send(res, 422, { ok: false, problems: error.problems });
    }
  };

  /** Every Client as the Clients screen reads it: config facts and live session facts joined, plus the Server-owned summary counts. */
  const clientsView = () => {
    const sessions = connections.status();
    const clients = config.clientSummaries().map((c) => {
      const session = sessions.find((s) => s.client_id === c.client_id);
      const online = c.status === "enabled" && session?.online === true;
      // connected_since belongs to a live session only (last_seen is the heartbeat and belongs to Offline); update_available is the Server's own build comparison, so the browser compares nothing; the update facts come from the lifecycle by client id, so a terminal result survives a disconnect.
      return { ...c, online, compatible: session?.compatible ?? null, protocol_version: online ? session.protocol_version : null, update_capable: session?.update_capable ?? null, current_update: connections.updateView(c.client_id).current, last_update_result: connections.updateView(c.client_id).last, connected_since: online ? session.connected_since : null, update_available: online ? session.client_build !== deps.serverBuild : null, last_seen: connections.lastSeen(c.client_id), client_build: connections.lastBuild(c.client_id) ?? null, policy_refusal: connections.policyRefusal(c.client_id) };
    });
    const count = (status: string) => clients.filter((c) => c.status === status).length;
    // Operational state is one partition: a live compatible session is Online, a live incompatible (management-only) one is Incompatible, no live session is Offline.
    // The Enabled summary leaves out the Incompatible ones: each row's Access (c.status) is unchanged, and an Offline enabled Client still counts.
    const incompatible = clients.filter((c) => c.online && c.compatible === false).length;
    const live = clients.filter((c) => c.online).length;
    return { server_build: deps.serverBuild, server_protocol: PROTOCOL_VERSION, clients, counts: { total: clients.length, enabled: count("enabled") - incompatible, pending: count("pending"), disabled: count("disabled"), online: live - incompatible, incompatible, offline: clients.length - live } };
  };

  /** The log events with each Client's current display name beside its stable id; the stored lines are never rewritten. `window` describes
   *  exactly the returned set: the configured event limit and the time of its oldest and newest event (events come newest first). */
  const logsView = () => {
    const limit = config.runtimeSettings().admin_log_view_events;
    const { events, truncated } = deps.logsDir ? readLogs(deps.logsDir, { ...DEFAULT_LOG_LIMITS, events: limit }) : { events: [], truncated: false };
    const clients = config.isActive() ? config.clientSummaries() : [];
    return { events: events.map((e) => { const name = clients.find((c) => c.client_id === e.client)?.display_name; return name ? { ...e, client_name: name } : e; }), truncated, window: { limit, oldest: events.at(-1)?.time ?? null, newest: events[0]?.time ?? null } };
  };

  return (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500);
      else res.end();
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (deps.allowFrom && !deps.allowFrom(req.socket.remoteAddress)) return send(res, 403);
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const method = req.method ?? "GET";
    if (pathname === "/") return void res.writeHead(302, { Location: "/admin" }).end();
    if (pathname === "/admin") {
      if (method !== "GET") return send(res, 405);
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page);
    }
    if (pathname === "/admin/assets/reach-logo.png") {
      if (method !== "GET") return send(res, 405);
      return void res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=3600" }).end(LOGO_PNG);
    }
    if (pathname === "/admin/api/state") {
      if (method !== "GET") return send(res, 405);
      return send(res, 200, { setup_mode: !config.isActive(), health: buildHealth({ ...deps, uptimeSeconds }), runtime: { admin_autosave_debounce_ms: config.runtimeSettings().admin_autosave_debounce_ms, admin_refresh_interval_ms: config.runtimeSettings().admin_refresh_interval_ms } });
    }
    if (pathname === "/admin/api/logs/raw" || pathname.startsWith(RAW_LOG_ROUTE)) {
      if (method !== "GET") return send(res, 405);
      if (pathname === "/admin/api/logs/raw") return send(res, 200, { files: deps.logsDir ? listRawLogs(deps.logsDir) : [], max_bytes: RAW_LOG_MAX_BYTES });
      let name: string;
      try {
        name = decodeURIComponent(pathname.slice(RAW_LOG_ROUTE.length));
      } catch {
        return send(res, 400);
      }
      const text = deps.logsDir ? readRawLog(deps.logsDir, name) : null;
      if (text === null) return send(res, 404);
      return void res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" }).end(text);
    }
    if (pathname === "/admin/api/deployment") {
      if (method !== "GET") return send(res, 405);
      return send(res, 200, deploymentView({ serverBuild: deps.serverBuild, ...(deps.deploymentStatusFile === undefined ? {} : { statusFile: deps.deploymentStatusFile }), ...(deps.privateDir === undefined ? {} : { privateDir: deps.privateDir }), ...(deps.logsDir === undefined ? {} : { logsDir: deps.logsDir }) }));
    }
    if (pathname === "/admin/api/system" || pathname === "/admin/api/endpoints" || pathname === "/admin/api/logs") {
      if (method !== "GET") return send(res, 405);
      const health = buildHealth({ ...deps, uptimeSeconds });
      if (pathname === "/admin/api/system") return send(res, 200, systemView(health, [...(deps.logsDir ? [{ name: "Logs", dir: deps.logsDir }] : []), ...(deps.artifactsDir ? [{ name: "Release artifacts", dir: deps.artifactsDir }] : [])]));
      if (pathname === "/admin/api/logs") return send(res, 200, logsView());
      const endpoints = endpointCatalog({ configActive: health.config_active, artifactsConfigured: deps.artifactsDir !== undefined, installers: deps.installers ?? { sh: false, ps1: false } });
      const http = endpoints.filter((e) => e.method !== "WS").length;
      return send(res, 200, { endpoints, counts: { http, websocket: endpoints.length - http, healthy: endpoints.filter((e) => e.status === "healthy").length, errors: endpoints.filter((e) => e.status === "unavailable").length, connected_clients: health.clients.connected }, requests: health.requests, metrics: deps.connections.requestMetrics() });
    }
    if (pathname === "/admin/api/config") {
      if (method === "GET") return send(res, 200, configView());
      if (method !== "PUT") return send(res, 405);
      let edit: unknown;
      try {
        edit = await readJson(req);
      } catch (error) {
        return send(res, 400, { ok: false, problems: error instanceof ConfigError ? error.problems : ["unreadable request"] });
      }
      // A whole-snapshot edit carries the revision it was read at; the store refuses it (409) when another change came in between.
      const { revision, ...body } = (edit !== null && typeof edit === "object" ? edit : {}) as Record<string, unknown>;
      return change(res, "config_edit", undefined, () => config.applyEditIfCurrent(revision, body));
    }
    if (pathname === "/admin/api/clients") {
      if (method !== "GET") return send(res, 405);
      return config.isActive() ? send(res, 200, clientsView()) : send(res, 200, { server_build: deps.serverBuild, clients: [], counts: { total: 0, enabled: 0, pending: 0, disabled: 0, online: 0, incompatible: 0, offline: 0 } });
    }
    const rename = DISPLAY_NAME_ROUTE.exec(pathname);
    if (rename) {
      if (method !== "PUT") return send(res, 405);
      let id: string;
      let displayName: string;
      try {
        id = decodeURIComponent(rename[1] as string);
        displayName = parseClientDisplayNameUpdate(await readJson(req));
      } catch (error) {
        return send(res, 400, { ok: false, problems: error instanceof ConfigError ? error.problems : ["unreadable request"] });
      }
      return change(res, "client_display_name", id, () => config.setClientDisplayName(id, displayName));
    }
    const autoUpdate = AUTO_UPDATE_ROUTE.exec(pathname);
    if (autoUpdate) {
      if (method !== "PUT") return send(res, 405);
      let id: string;
      let value: boolean;
      try {
        id = decodeURIComponent(autoUpdate[1] as string);
        value = parseClientAutoUpdateUpdate(await readJson(req));
      } catch (error) {
        return send(res, 400, { ok: false, problems: error instanceof ConfigError ? error.problems : ["unreadable request"] });
      }
      return change(res, "client_auto_update", id, () => config.setClientAutoUpdate(id, value));
    }
    const lifecycle = CLIENT_ROUTE.exec(pathname);
    if (lifecycle) {
      if (method !== "POST") return send(res, 405);
      let id: string;
      try {
        id = decodeURIComponent(lifecycle[1] as string);
      } catch {
        return send(res, 400);
      }
      const action = lifecycle[2];
      if (action === "rotate-key") {
        const result = await connections.rotateKey(id);
        return send(res, ROTATION_HTTP[result], { ok: result === "rotated", result });
      }
      if (action === "update") {
        const result = connections.requestUpdate(id);
        return send(res, UPDATE_HTTP[result], { ok: result === "accepted", result });
      }
      if (action === "retire") {
        return change(res, "client_retire", id, () => {
          config.retireClient(id);
          connections.forget(id);
        });
      }
      const enable = action === "enable";
      return change(res, `client_${action}`, id, () => {
        config.setClientEnabled(id, enable);
        if (!enable) connections.disconnect(id);
      });
    }
    if (pathname === "/admin/api/proposal") {
      if (method !== "GET") return send(res, 405);
      return send(res, 200, { proposal: proposals.pending(), unusable: proposals.unusable() });
    }
    const decision = DECISION_ROUTE.exec(pathname);
    if (decision) {
      if (method !== "POST") return send(res, 405);
      const id = decodeURIComponent(decision[1] as string);
      const itemId = decision[2] === undefined ? undefined : decodeURIComponent(decision[2]);
      const approve = decision[3] === "approve";
      const result = itemId === undefined ? (approve ? proposals.approve(id) : proposals.reject(id)) : approve ? proposals.approveItem(id, itemId) : proposals.rejectItem(id, itemId);
      return send(res, DECISION_HTTP[result.status], { ok: result.status === "approved" || result.status === "rejected", ...result, config: configView() });
    }
    send(res, 404);
  }
}
