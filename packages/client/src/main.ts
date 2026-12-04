// Client process entry: parse the command line, start the Client, stop it on SIGTERM or SIGINT. systemd owns restarts.
import { CliError } from "@reach-mcp/shared/cli";
import { BootstrapError } from "./bootstrap.ts";
import { clientLogDir } from "./client-log.ts";
import { brokerMain } from "./privileged-broker.ts";
import { CLIENT_USAGE, createClientLog, parseClientArgs, startClient, type RunningClient } from "./runtime.ts";

// Distinct from 1 (crash) and 2 (usage): the Linux unit lists it in RestartPreventExitStatus so a refused Client never restarts in a loop.
const REFUSED_EXIT_CODE = 3;

const argv = process.argv.slice(2);
// The installer-owned privileged broker runs from the same install, as root/SYSTEM, for one request; it never starts a Client.
if (argv[0] === "--privileged-broker") process.exit(await brokerMain(argv.slice(1)));
const log = createClientLog(clientLogDir(argv));
// A monitor only records: the default crash behavior (and the unit's restart) is unchanged.
process.on("uncaughtExceptionMonitor", (error) => log.log("CRITICAL", "main", `unexpected fatal error: ${error.name}: ${error.message}`));
log.log("RUNNING", "main", `client starting pid=${process.pid} platform=${process.platform}`);

// The one operator-facing refusal text: the code, the Server's message and its bounded non-secret details (an incompatible build names both builds).
function refusalText(error: { code: string; message: string; details?: Record<string, string | number | boolean> }): string {
  const details = Object.entries(error.details ?? {}).map(([key, value]) => `${key}=${value}`).join(" ");
  return `${error.code}: ${error.message}${details ? ` (${details})` : ""}`;
}

let client: RunningClient;
try {
  // A terminal admission rejection (bad key, duplicate Client, incompatible build) can never heal by retrying: say why and fail, so systemd and the operator see it.
  client = startClient(parseClientArgs(argv), (error) => {
    log.log("ERROR", "main", `stopping, the Server refused this Client: ${refusalText(error)}`);
    process.stderr.write(`reach-client: the Server refused this Client: ${refusalText(error)}\n`);
    client.stop();
    process.exit(REFUSED_EXIT_CODE);
  }, log);
} catch (error) {
  if (!(error instanceof CliError) && !(error instanceof BootstrapError)) throw error;
  log.log("ERROR", "main", `startup failed: ${error.message}`);
  process.stderr.write(`${error.message}\n${CLIENT_USAGE}\n`);
  process.exit(2);
}
log.log("RUNNING", "main", "client started");
process.stdout.write("reach-client started\n");
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    log.log("RUNNING", "main", `client stopping on ${signal}`);
    client.stop();
    process.exit(0);
  });
}
