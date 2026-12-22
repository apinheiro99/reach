// The Server's one HTTP listener: authenticated stateless Streamable HTTP MCP on /mcp and the Client WebSocket upgrade on
// /client, plus the private /health. "/release/..." goes to the injected public release handler (release.ts) and "/", "/install.sh" and "/install.ps1" to the install-discovery handler (install-discovery.ts); every other path is a 404, and there is no MCP session here. TLS is the reverse proxy's job.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { WebSocketServer } from "ws";
import { authenticateBearer } from "./auth.ts";
import type { ClientConnectionRegistry } from "./connections.ts";
import type { ServerConfigStore } from "./config.ts";
import type { ExecTranscripts } from "./exec-transcripts.ts";
import { buildHealth } from "./health.ts";
import { buildMcpServer } from "./mcp.ts";
import type { ProposalStore } from "./proposals.ts";
import type { SshStore } from "./ssh-store.ts";
import { isInstallPath } from "./install-discovery.ts";
import { isReleasePath } from "./release.ts";

export type HttpServerDeps = {
  config: ServerConfigStore;
  connections: ClientConnectionRegistry;
  proposals: ProposalStore;
  serverBuild: string;
  deploymentStatusFile?: string;
  transcripts?: ExecTranscripts;
  ssh?: SshStore;
  /** Injected build metadata; omitted means the health snapshot reports null. */
  repositoryCommit?: string;
  uptimeSeconds?: () => number;
  /** Handler for the public release routes; without it those paths are 404. */
  release?: (req: IncomingMessage, res: ServerResponse) => void;
  /** Handler for the public install-discovery routes (/, /install.sh, /install.ps1); without it those paths are 404. */
  install?: (req: IncomingMessage, res: ServerResponse) => void;
  /** Direct socket peers explicitly trusted to supply forwarded headers. */
  trustedProxy?: (address: string | undefined) => boolean;
  /** Runtime signal when forwarded headers arrive from a peer that is not trusted. */
  onUntrustedForwarded?: (address: string | undefined) => void;
  /** Optional fallback surface for paths not owned by the service plane (used by the shared public/Admin ingress). */
  fallback?: (req: IncomingMessage, res: ServerResponse) => void;
  /** Let the fallback own / instead of install discovery while all explicit public service paths remain available. */
  fallbackRoot?: boolean;
};

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
const CLIENT_PATH = "/client";

// A request target starting with "//" would parse as a network-path reference (host "install.sh" and path "/"): it is just an unknown path.
const pathOf = (req: IncomingMessage): string => {
  const target = req.url ?? "/";
  return target.startsWith("//") ? target : new URL(target, "http://localhost").pathname;
};

const noteUntrustedForwarded = (deps: HttpServerDeps, req: IncomingMessage): void => {
  const hasForwarded = req.headers["x-forwarded-host"] !== undefined || req.headers["x-forwarded-proto"] !== undefined || req.headers["x-forwarded-for"] !== undefined;
  if (hasForwarded && deps.trustedProxy?.(req.socket.remoteAddress) !== true) deps.onUntrustedForwarded?.(req.socket.remoteAddress);
};

export function createHttpServer(deps: HttpServerDeps): Server {
  const clients = new WebSocketServer({ noServer: true });
  const uptimeSeconds = deps.uptimeSeconds ?? process.uptime;
  // Repeated Authorization lines are joined into one value, which the auth owner's exact parser then refuses.
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    noteUntrustedForwarded(deps, req);
    const pathname = pathOf(req);
    if (pathname === "/" && deps.fallbackRoot && deps.fallback) return deps.fallback(req, res);
    if (pathname === HEALTH_PATH) {
      if (req.method !== "GET") return void res.writeHead(405).end();
      const auth = deps.config.isActive() ? authenticateBearer(() => deps.config.mcpBearerDigest(), req.headers) : 503; // fail closed: no health body without an active configuration
      if (auth !== 200) return void res.writeHead(auth, auth === 401 ? { "WWW-Authenticate": "Bearer" } : {}).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(buildHealth({ ...deps, uptimeSeconds })));
      return;
    }
    if (deps.release && isReleasePath(pathname)) return deps.release(req, res);
    if (deps.install && isInstallPath(pathname)) return deps.install(req, res);
    if (pathname !== MCP_PATH) {
      if (deps.fallback) return deps.fallback(req, res);
      res.writeHead(404).end();
      return;
    }
    const auth = authenticateBearer(() => deps.config.mcpBearerDigest(), req.headers);
    if (auth !== 200) {
      res.writeHead(auth, auth === 401 ? { "WWW-Authenticate": "Bearer" } : {}).end(); // 503: no active configuration, and the SDK is never created
      return;
    }
    const mcp = buildMcpServer(deps);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void transport.close().then(() => mcp.close()));
    mcp.connect(transport).then(() => transport.handleRequest(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.on("upgrade", (req, socket, head) => {
    noteUntrustedForwarded(deps, req);
    if (pathOf(req) !== CLIENT_PATH) {
      socket.destroy();
      return;
    }
    clients.handleUpgrade(req, socket, head, (ws) => deps.connections.accept(ws, req.socket.remoteAddress));
  });
  server.on("close", () => clients.close());
  return server;
}

/** The reverse-proxy ingress: the complete public service plane plus an injected peer-restricted Admin fallback. */
export function createIngressServer(deps: HttpServerDeps & { fallback: (req: IncomingMessage, res: ServerResponse) => void }): Server {
  return createHttpServer({ ...deps, fallbackRoot: true });
}
