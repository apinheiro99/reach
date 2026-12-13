// What every private Admin route handler shares: the dependencies, the per-handler context and the small HTTP helpers (JSON answer,
// bounded JSON body, the 400 refusal of an unreadable request). No state and no routing live here.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Audit } from "./audit.ts";
import { ConfigError } from "./config.ts";
import type { Logger } from "@reach-mcp/shared/logging";
import type { HealthDeps } from "./health.ts";
import type { ProposalStore } from "./proposals.ts";
import type { SourcePolicy } from "./trusted-network.ts";
import type { SshStore } from "./ssh-store.ts";

const MAX_BODY_BYTES = 1_000_000;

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
  /** Global SSH credential owner. Omitted only in focused tests that do not exercise SSH routes. */
  ssh?: SshStore;
  /** Recent untrusted forwarded-header signal for the Overview. Null means no current warning. */
  reverseProxyWarning?: () => { last_seen: number; peer: string | null } | null;
  /** Runtime signal when accepted Admin traffic carries forwarded headers from a peer that is not trusted. */
  onUntrustedForwarded?: (address: string | undefined) => void;
  /** Clears the process-local reverse-proxy warning after a config change; fresh untrusted traffic recreates it immediately. */
  clearReverseProxyWarning?: () => void;
};

/** What the front controller hands each domain handler, built once per Admin handler. */
export type AdminContext = {
  deps: AdminDeps;
  uptimeSeconds: () => number;
  /** The editable configuration with the revision it is at: a whole-snapshot edit sends that revision back. */
  configView: () => object;
  /** Runs one config change; on success the Clients get the new policies exactly once, on a refusal nothing changed. Audited once either way. */
  change: (res: ServerResponse, action: string, target: string | undefined, apply: () => unknown) => Promise<void>;
};

/** One domain's routes: answers and returns true when the path is its own, otherwise returns false and writes nothing. */
export type AdminRoutes = (ctx: AdminContext, req: IncomingMessage, res: ServerResponse, pathname: string, method: string) => boolean | Promise<boolean>;

export const send = (res: ServerResponse, status: number, body?: unknown): void => {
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

/** Reads the JSON body and parses it; an unreadable or invalid request is answered 400 here and comes back undefined. */
export async function readRequest<T>(req: IncomingMessage, res: ServerResponse, parse: (body: unknown) => T): Promise<{ value: T } | undefined> {
  try {
    return { value: parse(await readJson(req)) };
  } catch (error) {
    send(res, 400, { ok: false, problems: error instanceof ConfigError ? error.problems : ["unreadable request"] });
    return undefined;
  }
}
