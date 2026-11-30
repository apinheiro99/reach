// The Client's durable operational log. It exists before anything can fail, on safe local defaults; the Server's policy replaces
// them for the life of the process (never persisted here: the Server config is the one owner).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Logger, LoggingSettings } from "@reach-mcp/shared/logging";
import { LOG_BATCH_MAX_LINES } from "@reach-mcp/shared/wire";

export type ClientLog = Logger & { dir: string; outbox: LogOutbox; apply(settings: LoggingSettings): void };

const OUTBOX_MAX_LINES = 200;

/** The bounded tail of the local log the Server has not acknowledged yet; the oldest lines are dropped first and the file keeps them all. */
export class LogOutbox {
  #lines: string[];
  #inFlight = 0;
  /** Set by the transport: called when a line arrives. */
  onLine: () => void = () => undefined;

  constructor(earlier: readonly string[] = []) {
    this.#lines = earlier.slice(-OUTBOX_MAX_LINES);
  }

  push(line: string): void {
    this.#lines.push(line);
    if (this.#lines.length > OUTBOX_MAX_LINES) {
      this.#lines.shift();
      this.#inFlight = Math.max(0, this.#inFlight - 1);
    }
    this.onLine();
  }

  /** The next batch to send, or null while one is unacknowledged or nothing is waiting. */
  take(): string[] | null {
    if (this.#inFlight > 0 || this.#lines.length === 0) return null;
    const batch = this.#lines.slice(0, LOG_BATCH_MAX_LINES);
    this.#inFlight = batch.length;
    return batch;
  }

  acknowledge(): void {
    this.#lines.splice(0, this.#inFlight);
    this.#inFlight = 0;
  }

  /** The connection is gone: whatever was not acknowledged is sent again on the next one. */
  reset(): void {
    this.#inFlight = 0;
  }
}

/** The last lines an earlier run left on disk, so the Server can learn why that run ended; empty when there is nothing readable. */
export function logTail(dir: string): string[] {
  try {
    const files = readdirSync(dir)
      .filter((name) => /^reach-client-\d{4}-\d{2}-\d{2}\.log(\.\d+)?$/.test(name))
      .map((name) => path.join(dir, name))
      .map((file) => ({ file, info: statSync(file) }))
      .filter(({ info }) => info.isFile())
      .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
    const newest = files[0];
    return newest ? readFileSync(newest.file, "utf8").split("\n").filter((line) => line !== "" && line.length <= 1000).slice(-OUTBOX_MAX_LINES) : [];
  } catch {
    return [];
  }
}

/** `logs` next to the bootstrap file, the state directory the Client identity can write; without a bootstrap argument, the installer's default state place. */
export function clientLogDir(argv: readonly string[], platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const flag = argv.indexOf("--bootstrap");
  const bootstrap = flag >= 0 ? argv[flag + 1] : undefined;
  if (bootstrap && !bootstrap.startsWith("--")) return paths.join(paths.dirname(bootstrap), "logs");
  if (platform === "win32") return paths.join(env.ProgramData ?? "C:\\ProgramData", "REACH", "Client", "logs");
  return paths.join(homedir(), ".local", "state", "reach-client", "logs");
}
