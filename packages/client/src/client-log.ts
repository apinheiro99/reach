// The Client's durable operational log. It exists before anything can fail, on safe local defaults; the Server's policy replaces
// them for the life of the process (never persisted here: the Server config is the one owner).
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_LOGGING, OperationalLogger, RotatingTextWriter, type Logger, type LoggingSettings } from "@reach-mcp/shared/logging";

export type ClientLog = Logger & { dir: string; apply(settings: LoggingSettings): void };

/** `logs` next to the bootstrap file, the state directory the Client identity can write; without a bootstrap argument, the installer's default state place. */
export function clientLogDir(argv: readonly string[], platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const flag = argv.indexOf("--bootstrap");
  const bootstrap = flag >= 0 ? argv[flag + 1] : undefined;
  if (bootstrap && !bootstrap.startsWith("--")) return paths.join(paths.dirname(bootstrap), "logs");
  if (platform === "win32") return paths.join(env.ProgramData ?? "C:\\ProgramData", "REACH", "Client", "logs");
  return paths.join(homedir(), ".local", "state", "reach-client", "logs");
}

export function createClientLog(dir: string): ClientLog {
  let current = DEFAULT_LOGGING;
  const logger = new OperationalLogger(new RotatingTextWriter({ dir, base: "reach-client", settings: () => current }), undefined, () => current.level);
  return {
    dir,
    log: (level, component, message, requestId) => logger.log(level, component, message, requestId),
    apply: (settings) => {
      current = settings;
    },
  };
}
