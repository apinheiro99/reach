// The Server's admin surface: one static vanilla page and a tiny JSON API, served by the private admin listener (runtime.ts) under
// / and /admin. It holds no state: configuration is read and written only through ServerConfigStore, operational facts come
// from buildHealth, and policies are pushed by the connection registry. The MCP tunnel routes only /mcp, so it never reaches
// these routes. The Admin handler remains peer-restricted; runtime may compose it behind the shared ingress listener after public service routes are dispatched.
// This file is the front controller: peer check, page and logo, then the domain route handlers in order (paths: admin-routes.ts).
import type { IncomingMessage, ServerResponse } from "node:http";
import { NO_AUDIT } from "./audit.ts";
import { ConfigError, StaleRevisionError } from "./config.ts";
import { NO_LOGGER } from "@reach-mcp/shared/logging";
import { clientRoutes } from "./admin-clients.ts";
import { configRoutes } from "./admin-config.ts";
import { type AdminContext, type AdminDeps, send } from "./admin-http.ts";
import { renderAdminPage } from "./admin-page.ts";
import { readRoutes } from "./admin-read.ts";
import { sshRoutes } from "./admin-ssh.ts";
import { LOGO_PNG } from "./admin-ui/assets.ts";

export type { AdminDeps } from "./admin-http.ts";

const ROUTES = [readRoutes, configRoutes, clientRoutes, sshRoutes];

export function createAdminHandler(deps: AdminDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { config, connections } = deps;
  const logger = deps.logger ?? NO_LOGGER;
  const audit = deps.audit ?? NO_AUDIT;
  const page = renderAdminPage(deps.adminUser === undefined ? {} : { adminUser: deps.adminUser });
  const configView = () => ({ ...config.editableView(), revision: config.revision() });

  const change: AdminContext["change"] = async (res, action, target, apply) => {
    const note = (result: string) => {
      audit.record({ actor: "admin", action, ...(target === undefined ? {} : { target }), result });
      logger.log(result === "ok" ? "RUNNING" : "WARNING", "admin", `${action} ${result}`);
    };
    try {
      const result = apply();
      connections.syncAllPolicies();
      deps.clearReverseProxyWarning?.();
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
  const ctx: AdminContext = { deps, uptimeSeconds: deps.uptimeSeconds ?? process.uptime, configView, change };

  return (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500);
      else res.end();
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (deps.allowFrom && !deps.allowFrom(req.socket.remoteAddress)) return send(res, 403);
    const hasForwarded = req.headers["x-forwarded-host"] !== undefined || req.headers["x-forwarded-proto"] !== undefined || req.headers["x-forwarded-for"] !== undefined;
    if (hasForwarded && !config.isTrustedProxy(req.socket.remoteAddress)) deps.onUntrustedForwarded?.(req.socket.remoteAddress);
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
    for (const routes of ROUTES) if (await routes(ctx, req, res, pathname, method)) return;
    send(res, 404);
  }
}
