// A dedicated test Client for the STAGING suite: the real Client transport and dispatcher (the same code a deployed Client runs) with a fresh Ed25519 identity and a
// private temporary root, so a case can enrol it, enable it through the Admin API, change its project policy and read back what the Client itself applied.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseBootstrap } from "../../../packages/client/src/bootstrap.ts";
import { ClientDispatcher } from "../../../packages/client/src/dispatcher.ts";
import { createClientLog } from "../../../packages/client/src/runtime.ts";
import { ClientTransport } from "../../../packages/client/src/transport.ts";
import { generateIdentityKey } from "../../../packages/shared/src/identity.ts";
import type { GitRead, OperationResult } from "../../../packages/shared/src/wire/operations.ts";

type GitReadResult = Extract<OperationResult, { op: "git_read" }>["git"];
import type { Admin } from "./harness.ts";

export type TestClient = {
  id: string;
  /** Kept so a case can reconnect the same Client with another build (a live, build-incompatible session). */
  identity: { privateKey: string };
  /** The directory the install-time REACH_ROOTS anchors: a project root outside it is still valid (the Server owns policy). */
  anchor: string;
  /** A fresh directory outside the anchor, for cases that move a project root away from the anchors. */
  parent: string;
  dispatcher: ClientDispatcher;
  /** Lists the project's root through the Client's own dispatcher: proof that the policy it holds right now is the one serving requests. */
  list(project: string): Promise<string[] | string>;
  /** Finds files through the Client's own dispatcher, like list: the matched paths, or the error code. */
  find(project: string, pattern: string): Promise<string[] | string>;
  /** One git_read through the Client's own dispatcher: the Git result, or the error code and message. */
  gitRead(project: string, git: GitRead, repo?: string): Promise<GitReadResult | { code: string; message: string }>;
  /** The Server's latest refusal as the Client transport kept it (the structured WireError the process boundary formats), or null. */
  refusal(): { code: string; message: string; details?: Record<string, string | number | boolean> } | null;
  stop(): void;
  /** Stops the transport, retires the Client at the Server and removes the temporary directories. */
  retire(admin: Admin): Promise<void>;
};

/** The Client WebSocket endpoint of a service origin: plain ws:// is the V1 transport. */
export const clientEndpoint = (serviceUrl: string): string => `${serviceUrl.replace(/^http/, "ws")}/client`;

export function startTestClient(options: { serviceUrl: string; runId: string; name: string; build: string; protocolVersion?: number | null; identity?: { privateKey: string } }): TestClient {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "reach-e2e-client-")));
  const anchor = path.join(base, "anchor");
  const parent = path.join(base, "outside");
  mkdirSync(anchor);
  mkdirSync(path.join(parent, "child"), { recursive: true });
  const id = `e2e-${options.runId}-${options.name}`;
  const key = options.identity ?? generateIdentityKey();
  const bootstrap = parseBootstrap(`REACH_SERVER_URL=${clientEndpoint(options.serviceUrl)}\nREACH_CLIENT_ID=${id}\nREACH_CLIENT_IDENTITY_KEY=${key.privateKey}\nREACH_ROOTS=${JSON.stringify([anchor])}\n`, { allowInsecureWs: true });
  const dispatcher = new ClientDispatcher();
  const log = createClientLog(path.join(base, "logs"));
  const transport = new ClientTransport(bootstrap, { build: options.build, ...(options.protocolVersion !== undefined ? { protocolVersion: options.protocolVersion } : {}), handler: dispatcher, logger: log, onLogging: log.apply, outbox: log.outbox });
  transport.start();
  const stop = () => transport.stop();
  return {
    id,
    identity: key,
    anchor,
    parent,
    dispatcher,
    async list(project) {
      const reply = await dispatcher.handle({ kind: "request", request_id: `req-${options.runId}-${Date.now()}`, project_id: project, operation: { op: "fs_list", path: "" } });
      if (!reply.ok) return reply.error.code;
      return reply.result.op === "fs_list" ? reply.result.entries.map((e) => e.path) : "UNEXPECTED_RESULT";
    },
    async find(project, pattern) {
      const reply = await dispatcher.handle({ kind: "request", request_id: `req-${options.runId}-${Date.now()}`, project_id: project, operation: { op: "fs_find", pattern } });
      if (!reply.ok) return reply.error.code;
      return reply.result.op === "fs_find" ? reply.result.matches.map((e) => e.path) : "UNEXPECTED_RESULT";
    },
    async gitRead(project, git, repo) {
      const reply = await dispatcher.handle({ kind: "request", request_id: `req-${options.runId}-${Date.now()}`, project_id: project, operation: { op: "git_read", git, ...(repo === undefined ? {} : { repo }) } });
      if (!reply.ok) return { code: reply.error.code, message: reply.error.message };
      return reply.result.op === "git_read" ? reply.result.git : { code: "UNEXPECTED_RESULT", message: reply.result.op };
    },
    refusal: () => transport.snapshot().lastError,
    stop,
    async retire(admin) {
      stop();
      await admin.post(`/admin/api/clients/${encodeURIComponent(id)}/retire`);
      rmSync(base, { recursive: true, force: true });
    },
  };
}
