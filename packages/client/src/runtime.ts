// The Client process composition: the one place that builds a running Client. Endpoint, id, credential
// come only from the bootstrap file; the command line carries the build id and the explicit development switch.
import { parseFlags } from "@reach-mcp/shared/cli";
import { DEFAULT_LOGGING, OperationalLogger, RotatingTextWriter } from "@reach-mcp/shared/logging";
import type { WireError } from "@reach-mcp/shared/wire";
import { loadBootstrap } from "./bootstrap.ts";
import { ClientDispatcher } from "./dispatcher.ts";
import { ClientTransport } from "./transport.ts";
import { readApplyReceipt } from "./apply-receipt.ts";
import { runUpdate } from "./updater.ts";
import { makePrivilegedExecutor } from "./privileged-executor.ts";
import path from "node:path";
import { LogOutbox, logTail, type ClientLog } from "./client-log.ts";

export type ClientArgs = { bootstrap: string; build: string; allowInsecureWs: boolean };

export const CLIENT_USAGE = "usage: client --bootstrap <file> --build <id> [--allow-insecure-ws]";

export function parseClientArgs(argv: readonly string[]): ClientArgs {
  const flags = parseFlags(argv, { bootstrap: { required: true }, build: { required: true }, "allow-insecure-ws": { boolean: true } });
  return { bootstrap: flags.bootstrap as string, build: flags.build as string, allowInsecureWs: flags["allow-insecure-ws"] === true };
}

export function createClientLog(dir: string): ClientLog {
  let current = DEFAULT_LOGGING;
  const outbox = new LogOutbox(logTail(dir));
  const file = new RotatingTextWriter({ dir, base: "reach-client", settings: () => current });
  // The logger has already redacted and filtered the line: the file and the Server get exactly the same text.
  const write = (line: string) => {
    const written = file.write(line);
    outbox.push(line);
    return written;
  };
  const logger = new OperationalLogger({ write }, undefined, () => current.level);
  return {
    dir,
    outbox,
    log: (level, component, message, requestId) => logger.log(level, component, message, requestId),
    apply: (settings) => {
      current = settings;
    },
  };
}

export type RunningClient = { transport: ClientTransport; stop(): void };

export function startClient(args: ClientArgs, onTerminal?: (error: WireError) => void, log?: ClientLog): RunningClient {
  const bootstrap = loadBootstrap(args.bootstrap, { allowInsecureWs: args.allowInsecureWs, createIdentity: true });
  const stateDir = path.dirname(args.bootstrap);
  const dispatcher = new ClientDispatcher({ privileged: { executor: makePrivilegedExecutor({ stateDir }), clientId: bootstrap.clientId, machineUuid: bootstrap.machineUuid } });
  const transport = new ClientTransport(bootstrap, { build: args.build, handler: dispatcher, updater: (updateId, report) => runUpdate({ bootstrap, endpoint: bootstrap.endpoint, build: args.build, updateId, stateDir }, report), receipt: () => readApplyReceipt(stateDir), ...(onTerminal ? { onTerminal } : {}), ...(log ? { logger: log, onLogging: log.apply, outbox: log.outbox } : {}) });
  transport.start();
  return { transport, stop: () => transport.stop() };
}
