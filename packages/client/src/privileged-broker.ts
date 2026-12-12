// The one privileged execution owner (ADR-0006): run as root (Linux, the installer's path unit) or SYSTEM (Windows, the installer's one-shot task)
// from the install directory, never by the Client account. It trusts nothing the runtime account can write: the request is transport only and
// runs only when the Server trust signature pinned in the root/SYSTEM-owned control file covers its exact claims, it is unexpired and bounded,
// it names THIS machine, and its request_id was never consumed. The consumed id is committed before any spawn, and the command runs through the
// same runner as an ordinary exec_run, so timeout, output bounds and process-tree cleanup are identical.
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { writeFileDurable } from "@reach-mcp/shared/durable-file";
import { verifyPrivilegedExec } from "@reach-mcp/shared/identity";
import {
  PRIVILEGED_MARKER_FILE,
  PRIVILEGED_MAX_FUTURE_MS,
  PRIVILEGED_REQUEST_FILE,
  PRIVILEGED_RESULT_FILE,
  PrivilegedExecRequest,
  type PrivilegedExecResult,
  toWireError,
  WireFault,
} from "@reach-mcp/shared/wire";
import { FsError } from "@reach-mcp/shared/filesystem";
import { runCommand, type CommandRunner } from "./command-runner.ts";
import { currentMachineUuid } from "./machine-identity.ts";

/** The installer's root/SYSTEM-owned control file in the control directory (shared with the update lifecycle). */
export const CONTROL_FILE = "update-control.env";
/** The replay ledger lives next to the control file, in the root/SYSTEM-only control domain. */
export const PRIVILEGED_LEDGER_FILE = "privileged-ledger.json";
/** A request file larger than this is not a request. */
const MAX_REQUEST_BYTES = 256 * 1024;

export type BrokerDeps = {
  /** The root/SYSTEM-owned update control file holding REACH_SERVER_TRUST_KEY. */
  control: string;
  /** The Client state directory (the bootstrap's directory): request and result travel through it. */
  stateDir: string;
  now?: () => number;
  machineUuid?: () => string;
  run?: CommandRunner;
  platform?: NodeJS.Platform;
  /** Tests only: skip the root ownership check of the control file (a test cannot create root-owned files). */
  trustControlOwner?: boolean;
};

const deny = (message: string) => new FsError("DENIED", message);

/** The pinned Server key, only from a regular, non-link control file owned by root (Linux); on Windows the installer's ACL protects its directory. */
function pinnedKey(control: string, platform: NodeJS.Platform, trustOwner: boolean): string {
  const stat = lstatSync(control, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw deny("the privileged control is missing: rerun the installer");
  if (platform !== "win32" && !trustOwner && (stat.uid !== 0 || (stat.mode & 0o022) !== 0)) throw deny("the privileged control is not owned by root or is writable by others");
  const key = /^REACH_SERVER_TRUST_KEY=([A-Za-z0-9_-]{43})$/m.exec(readFileSync(control, "utf8"))?.[1];
  if (!key) throw deny("the privileged control has no Server trust key");
  return key;
}

/** Reads the request without following a link and within a size bound; anything else is not a request. */
function readRequest(file: string): PrivilegedExecRequest {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw new WireFault("BAD_REQUEST", "no privileged request");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_REQUEST_BYTES) throw new WireFault("BAD_REQUEST", "the privileged request is not a bounded regular file");
    const parsed = PrivilegedExecRequest.safeParse(JSON.parse(readFileSync(fd, "utf8")));
    if (!parsed.success) throw new WireFault("BAD_REQUEST", "the privileged request is malformed");
    return parsed.data;
  } catch (error) {
    if (error instanceof WireFault) throw error;
    throw new WireFault("BAD_REQUEST", "the privileged request is malformed");
  } finally {
    closeSync(fd);
  }
}

/** The signed claims of the request: the signature must cover exactly these, so editing any field invalidates it. */
const claimsOf = (r: PrivilegedExecRequest) => ({ request_id: r.request_id, client_id: r.client_id, machine_uuid: r.machine_uuid, project_id: r.project_id, physical_root: r.physical_root, command: r.command, cwd: r.cwd, timeout_ms: r.timeout_ms, expires_at_ms: r.expires_at_ms });

type Ledger = Record<string, number>;

/**
 * Consumes the request_id durably before anything runs: ids already consumed are refused, expired entries are dropped on every call, and
 * since only bounded-future authorizations are accepted the ledger can never grow without bound. A ledger that cannot be read is refused.
 */
function consume(file: string, requestId: string, expiresAt: number, now: number): void {
  let ledger: Ledger = {};
  if (lstatSync(file, { throwIfNoEntry: false })) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.values(parsed).some((v) => !Number.isSafeInteger(v))) throw new Error("shape");
      ledger = parsed as Ledger;
    } catch {
      throw deny("the privileged replay ledger is unreadable: refusing every request until it is repaired");
    }
  }
  const live = Object.fromEntries(Object.entries(ledger).filter(([, until]) => until > now));
  if (requestId in live) throw deny("this privileged request was already used");
  writeFileDurable(file, `${JSON.stringify({ ...live, [requestId]: expiresAt })}\n`);
}

/** The signed cwd inside the signed root, resolved on this host; a cwd that leaves the root through `..` or a link is refused. */
function workingDirectory(root: string, cwd: string): string {
  const realRoot = realpathSync(root);
  const target = realpathSync(path.resolve(realRoot, cwd));
  const relative = path.relative(realRoot, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new FsError("OUTSIDE_ROOT", "the privileged cwd is outside the project root");
  if (!statSync(target).isDirectory()) throw new FsError("NOT_DIRECTORY", "the privileged cwd is not a directory");
  return target;
}

/** Verifies and runs the pending request; always returns the result to write, never throws for a refusal. */
export async function brokerRun(deps: BrokerDeps): Promise<PrivilegedExecResult | null> {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const requestFile = path.join(deps.stateDir, PRIVILEGED_REQUEST_FILE);
  rmSync(path.join(deps.stateDir, PRIVILEGED_MARKER_FILE), { force: true });
  let request: PrivilegedExecRequest;
  try {
    request = readRequest(requestFile);
  } catch {
    return null; // nothing to correlate a result to: a result is never invented
  } finally {
    rmSync(requestFile, { force: true });
  }
  try {
    const key = pinnedKey(deps.control, platform, deps.trustControlOwner === true);
    if (!verifyPrivilegedExec(key, claimsOf(request), request.signature)) throw deny("the privileged request is not authorized by the pinned Server key");
    const at = now();
    if (request.expires_at_ms <= at) throw deny("the privileged authorization has expired");
    if (request.expires_at_ms > at + request.timeout_ms + PRIVILEGED_MAX_FUTURE_MS) throw deny("the privileged authorization expires too far in the future");
    if (request.machine_uuid !== (deps.machineUuid ?? currentMachineUuid)()) throw deny("the privileged request is for another machine");
    const cwd = workingDirectory(request.physical_root, request.cwd);
    consume(path.join(path.dirname(deps.control), PRIVILEGED_LEDGER_FILE), request.request_id, request.expires_at_ms, at);
    const previousBrokerMarker = process.env.REACH_PRIVILEGED_BROKER;
    process.env.REACH_PRIVILEGED_BROKER = "1";
    try {
      const outcome = await (deps.run ?? runCommand)({ command: request.command, cwd, timeoutMs: request.timeout_ms, outputBytes: request.output_bytes });
      return { schema_version: 1, request_id: request.request_id, ...outcome };
    } finally {
      if (previousBrokerMarker === undefined) delete process.env.REACH_PRIVILEGED_BROKER;
      else process.env.REACH_PRIVILEGED_BROKER = previousBrokerMarker;
    }
  } catch (error) {
    return { schema_version: 1, request_id: request.request_id, error: toWireError(error) };
  }
}

/** The broker process: one request, one result, a safe one-line log with the result class only (never the command or its output). */
export async function brokerMain(argv: readonly string[]): Promise<number> {
  const option = (name: string) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const controlDir = option("--control-dir");
  const stateDir = option("--state-dir");
  if (!controlDir || !stateDir || !path.isAbsolute(controlDir) || !path.isAbsolute(stateDir)) {
    process.stderr.write("usage: reach-client.mjs --privileged-broker --control-dir <abs-dir> --state-dir <abs-dir>\n");
    return 2;
  }
  const result = await brokerRun({ control: path.join(controlDir, CONTROL_FILE), stateDir });
  if (!result) {
    process.stderr.write("reach-privileged-broker: no valid request\n");
    return 0;
  }
  writeFileDurable(path.join(stateDir, PRIVILEGED_RESULT_FILE), JSON.stringify(result), { mode: 0o644 });
  process.stderr.write(`reach-privileged-broker: request_id=${result.request_id} result=${"error" in result ? result.error.code : "ok"}\n`);
  return 0;
}
