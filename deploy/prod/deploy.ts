// Controlled production delivery for the canonical release: one transaction around build-image.ts and compose.yaml. It runs ON the
// deployment host; the host, credentials and paths are operator inputs (flags / environment), never defaults of this repository.
//   node deploy/prod/deploy.ts deploy   --release <dir> --state <dir> --private-path <dir> --admin-bind <addr> --admin-allow-from <addr-or-cidr,...> [options]
//   node deploy/prod/deploy.ts rollback --state <dir> --private-path <dir> --admin-bind <addr> --admin-allow-from <list> ... (uses the recorded previous deployment)
//   (deploy and rollback: --tunnel off instead of the two tunnel flags runs the Server alone, for a direct-access installation)
//   node deploy/prod/deploy.ts status   --state <dir>
//   node deploy/prod/deploy.ts bootstrap --private-path <dir> --deployer-gid <gid>     (once per fresh host, as root)
// The Server's whole persistent state (configuration, proposal, logs) lives under ONE host directory, --private-path, mounted at /reach-private.
// State (<state>/state.json) keeps two known-good deployments, `current` and `previous`, each: build_id, repository_commit, image,
// private_path (a path only, never contents), deployed_at. A candidate becomes `current` only after the Server answers healthy,
// reports exactly the candidate's build id and commit, and the smoke checks pass; the switch is one atomic rename.
// --order <n> (the pipeline sequence) keeps `deployment_order`, the highest order ever promoted: a deploy that is not newer is refused before
// anything changes. Rollback is explicit, takes no order and keeps the mark, so the pipeline it undid cannot come back by itself.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chownSync, closeSync, constants, copyFileSync, existsSync, fchmodSync, fchownSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleepMs } from "node:timers/promises";
import { MANIFEST_NAME, SERVED_DIR, verifyRelease, type Untrusted } from "../../scripts/release/manifest.ts";
import { buildImage } from "./build-image.ts";
import { writeFileDurable } from "@reach-mcp/shared/durable-file";

const COMPOSE_FILE = path.join(import.meta.dirname, "compose.yaml");
/** Added unless the installation is server-only (direct access, no tunnel). */
const TUNNEL_COMPOSE_FILE = path.join(import.meta.dirname, "compose.tunnel.yaml");
const STATE_FILE = "state.json";
/** The controller's sanitized status projection for the Server: its own directory, so the Server container mounts only this, read-only, and never the state, lock or evidence. */
const STATUS_DIR = "status";
const STATUS_FILE = "server-status.json";
const LOCK_FILE = "deploy.lock";
const STATE_SCHEMA = 2;
/** The node user of the production image: it writes the private root. */
export const CONTAINER_UID = 1000;

export type Deps = {
  run: (cmd: string, args: string[], env: Record<string, string>) => unknown;
  /** One probe, redirects not followed; `challenge` is the WWW-Authenticate header. */
  http: (url: string) => Promise<{ status: number; body: string; challenge?: string | null }>;
  /** Runs one command and says only whether it exited 0 (the output is never kept). */
  probe: (cmd: string, args: string[]) => boolean;
  sleep: (ms: number) => Promise<unknown>;
  now: () => string;
  uid: () => number;
  chown: (file: string, uid: number) => void;
};
export type Options = {
  command?: string;
  state: string;
  docker: string;
  project: string;
  imageRepo: string;
  port: number;
  adminPort: number;
  retries: number;
  intervalMs: number;
  evidence?: string;
  release?: string;
  tunnelBinary?: string;
  tunnelDir?: string;
  /** Direct-access installation: only the Server runs and no tunnel input exists. */
  serverOnly?: boolean;
  adminBind?: string;
  adminAllowFrom?: string;
  privatePath?: string;
  containerUid?: number;
  deployerGid?: number;
  /** The registry image of the release, built once elsewhere: it is pulled. Without it (a manual installation) the image is built here. */
  image?: string;
  /** The sequential release number (vYYYY.MM.NNNNNN): what the installation shows, and a second tag of the same image. */
  releaseTag?: string;
  /** Monotonic pipeline sequence of the candidate. */
  order?: number;
};
/** `release_sha256` (digest of the release manifest) is recorded on every deploy so a rollback and the evidence can name the exact artifact; a record written before it existed simply lacks it. */
type DeploymentRecord = { build_id: string; repository_commit: string; image: string; private_path: string | null; deployed_at: string | null; release_sha256?: string; release_tag?: string };
type State = { schema_version: number; current: DeploymentRecord | null; previous: DeploymentRecord | null; deployment_order?: number; legacy?: { config?: string; proposal?: string } | null };

const text = (v: unknown): v is string => typeof v === "string" && v !== "";
const isOrder = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** Problems of one persisted deployment record (empty = valid). */
const recordProblems = (name: string, r: Untrusted): string[] =>
  r === null
    ? []
    : typeof r !== "object" || Array.isArray(r)
      ? [`${name} must be a record or null`]
      : [
          ...["build_id", "image", "deployed_at"].filter((k: string) => !text(r[k])).map((k: string) => `${name}.${k} must be a non-empty string`),
          ...(r.private_path === null || text(r.private_path) ? [] : [`${name}.private_path must be a non-empty string or null`]),
          ...(/^[0-9a-f]{40}$/.test(r.repository_commit) ? [] : [`${name}.repository_commit must be a 40-hex commit`]),
        ];

/** Fail closed: only a missing state file means "first deployment"; anything unreadable, malformed or unsupported stops the command. */
const readState = (dir: string): State => {
  const file = path.join(dir, STATE_FILE);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return { schema_version: STATE_SCHEMA, current: null, previous: null };
    throw new Error(`deployment state ${file} cannot be read (${code ?? message}): refusing to continue`, { cause: error });
  }
  let state: Untrusted;
  try {
    state = JSON.parse(raw);
  } catch (error) {
    throw new Error(`deployment state ${file} is not valid JSON: refusing to continue, it is not repaired automatically`, { cause: error });
  }
  // Schema 1 recorded separate config and proposal paths; schema 2 records the one private root (unknown for a migrated record).
  if (state !== null && typeof state === "object" && state.schema_version === 1) {
    const migrate = (r: Untrusted) => {
      if (r === null || typeof r !== "object" || Array.isArray(r)) return r;
      const next = { ...r, private_path: null };
      delete next.config;
      delete next.proposal;
      return next;
    };
    // The legacy paths are needed once, to move the data into the private root; they are kept in memory only and never written back.
    const legacy = state.current !== null && typeof state.current === "object" ? { config: state.current.config, proposal: state.current.proposal } : null;
    state = { ...state, schema_version: STATE_SCHEMA, current: migrate(state.current), previous: migrate(state.previous), legacy };
  }
  const problems =
    state === null || typeof state !== "object"
      ? ["the state must be an object"]
      : [...(state.schema_version === STATE_SCHEMA ? [] : [`unsupported schema_version ${JSON.stringify(state.schema_version)}`]), ...recordProblems("current", state.current), ...recordProblems("previous", state.previous), ...(state.deployment_order === undefined || isOrder(state.deployment_order) ? [] : ["deployment_order must be a positive integer"])];
  if (problems.length > 0) throw new Error(`deployment state ${file} is invalid: refusing to continue\n${problems.join("\n")}`);
  return state;
};

/** The one durable, non-secret projection the Server reads (read-only): deployment identity, tunnel mode and the verification that promoted it. Written only after a promotion or a verified rollback. */
function writeStatusAtomic(opts: Options, state: { current: DeploymentRecord; previous: DeploymentRecord | null; deployment_order?: number }, verification: { at: string; checks: Check[] }) {
  const dir = path.join(opts.state, STATUS_DIR);
  mkdirSync(dir, { recursive: true });
  const record = (d: DeploymentRecord) => ({ build_id: d.build_id, repository_commit: d.repository_commit, image: d.image, deployed_at: d.deployed_at, private_path: d.private_path, ...(d.release_sha256 === undefined ? {} : { release_sha256: d.release_sha256 }), ...(d.release_tag === undefined ? {} : { release_tag: d.release_tag }) });
  const status = {
    schema_version: 1,
    tunnel: opts.serverOnly ? "off" : "secure-mcp-tunnel",
    current: record(state.current),
    previous: state.previous === null ? null : { build_id: state.previous.build_id, repository_commit: state.previous.repository_commit, ...(state.previous.release_tag === undefined ? {} : { release_tag: state.previous.release_tag }) },
    ...(state.deployment_order === undefined ? {} : { deployment_order: state.deployment_order }),
    verification: { at: verification.at, ok: verification.checks.every((c) => c.ok), checks: verification.checks.map(({ name, ok }) => ({ name, ok })) },
  };
  writeFileDurable(path.join(dir, STATUS_FILE), `${JSON.stringify(status, null, 2)}\n`, { mode: 0o644 });
}

function writeStateAtomic(dir: string, state: unknown) {
  writeFileDurable(path.join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
}

/** One deployment at a time: the lock file is created exclusively and removed when the command ends. */
async function withLock<T>(dir: string, fn: () => Promise<T>) {
  const lock = path.join(dir, LOCK_FILE);
  try {
    closeSync(openSync(lock, "wx"));
  } catch {
    throw new Error(`another deployment is running or was interrupted (${lock} exists): refusing to start`);
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

export const defaultDeps = (): Deps => ({
  run: (cmd, args, env) => execFileSync(cmd, args, { env: { ...process.env, ...env }, stdio: "inherit" }),
  http: async (url) => {
    const res = await globalThis.fetch(url, { redirect: "manual", signal: globalThis.AbortSignal.timeout(4000) });
    return { status: res.status, body: await res.text(), challenge: res.headers.get("www-authenticate") };
  },
  probe: (cmd, args) => {
    try {
      execFileSync(cmd, args, { stdio: "ignore", timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  },
  sleep: (ms) => sleepMs(ms),
  now: () => new Date().toISOString(),
  uid: () => process.getuid!(),
  chown: (file, uid) => chownSync(file, uid, uid),
});

/** Docker turns a missing bind-mount source into a root-owned directory and the Server then silently starts in setup mode: refuse that before anything runs. */
function assertInputFiles(opts: Options) {
  const wrongKind = (file: string, kind: "isFile" | "isDirectory") => {
    try {
      return !statSync(file)[kind]();
    } catch {
      return true;
    }
  };
  const bad = ([["tunnel-binary", opts.tunnelBinary, "isFile"], ["tunnel-dir", opts.tunnelDir, "isDirectory"]] as const).filter(([, file, kind]) => wrongKind(file as string, kind));
  if (bad.length > 0) throw new Error(`deployment input is missing or of the wrong kind (${bad.map(([name]) => name).join(", ")}): provision it before deploying`);
}

/**
 * The one private root of the Server: an existing directory owned by the container user is reused; a missing one is created owner-only and handed to that
 * user only when that is safe (the deployer already is that user, or is root and chowns just the new directory). Anything else stops before Docker:
 * no chmod widening, no recursive chown of an existing directory, no container-local storage.
 */
function ensurePrivateRoot(deps: Deps, opts: Options) {
  const root = opts.privatePath as string;
  const expected = opts.containerUid ?? CONTAINER_UID;
  if (!existsSync(root)) {
    const uid = deps.uid();
    if (uid !== expected && uid !== 0) throw new Error(`the private root ${root} does not exist and uid ${uid} cannot create a directory owned by uid ${expected} (the Server container's user): create it with that owner, nothing was started`);
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      if (uid !== expected) deps.chown(root, expected);
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      throw new Error(`the private root ${root} could not be created (${code ?? message}): nothing was started`, { cause: error });
    }
  }
  try {
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
    accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    throw new Error(`the private root ${root} is not a usable directory (${code ?? message}): nothing was started`, { cause: error });
  }
  const owner = statSync(root).uid;
  if (owner !== expected) throw new Error(`the private root ${root} is owned by uid ${owner} but the Server container writes as uid ${expected}: fix the owner, nothing was started`);
}

const sameBytes = (a: string, b: string) => existsSync(a) && existsSync(b) && readFileSync(a).equals(readFileSync(b));
const isEmptyDir = (dir: string) => !existsSync(dir) || readdirSync(dir).length === 0;

/** Copy a file or a directory tree; every new entry is handed to the container user when the deployer is root. */
function copyTree(deps: Deps, opts: Options, from: string, to: string) {
  const owned = () => {
    if (deps.uid() === 0) deps.chown(to, opts.containerUid ?? CONTAINER_UID);
  };
  if (statSync(from).isDirectory()) {
    mkdirSync(to, { mode: 0o700 });
    owned();
    for (const name of readdirSync(from)) copyTree(deps, opts, path.join(from, name), path.join(to, name));
  } else {
    copyFileSync(from, to);
    owned();
  }
}

/**
 * One-time move of the previous layout's data (schema 1 state: config and proposal files, logs next to their directory) into the private root.
 * Only that canonical layout is recognised, anything else stops before Docker. The source is copied, never moved or deleted, a populated
 * destination is never overwritten, and an identical destination left by an earlier unfinished attempt is accepted again.
 */
function migrateLegacyData(deps: Deps, opts: Options, legacy: NonNullable<State["legacy"]>) {
  const { config, proposal } = legacy;
  if (!text(config) || !text(proposal)) throw new Error("the previous deployment does not record its config and proposal paths: migrate its Server files into the private root by hand, nothing was started");
  const dir = path.dirname(config);
  if (dir !== path.dirname(proposal)) throw new Error(`the previous config (${config}) and proposal (${proposal}) are not siblings: the legacy layout is ambiguous, migrate it by hand, nothing was started`);
  const logs = path.join(path.dirname(dir), "logs");
  for (const file of [config, proposal]) {
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`the previous Server file ${file} is missing: refusing to start the new root empty over it, nothing was started`);
  }
  const root = opts.privatePath as string;
  const target = { config: path.join(root, "config.json"), proposal: path.join(root, "proposal.json"), logs: path.join(root, "logs") };
  if (sameBytes(config, target.config) && sameBytes(proposal, target.proposal)) return;
  if (existsSync(target.config) || existsSync(target.proposal) || !isEmptyDir(target.logs)) throw new Error(`the private root ${root} already holds Server data that differs from the previous deployment's: refusing to overwrite it, nothing was started`);
  const staging = path.join(root, ".legacy-migration");
  try {
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { mode: 0o700 });
    copyFileSync(config, path.join(staging, "config.json"));
    copyFileSync(proposal, path.join(staging, "proposal.json"));
    if (existsSync(logs)) copyTree(deps, opts, logs, path.join(staging, "logs"));
    for (const name of readdirSync(staging)) {
      rmSync(path.join(root, name), { recursive: true, force: true });
      renameSync(path.join(staging, name), path.join(root, name));
      if (deps.uid() === 0) deps.chown(path.join(root, name), opts.containerUid ?? CONTAINER_UID);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** A candidate must be newer than every deployment ever promoted here; once a host records an order, an unordered deploy is refused too. */
function assertNewer(opts: Options, state: State) {
  const mark = state.deployment_order;
  if (mark !== undefined && (opts.order === undefined || opts.order <= mark)) throw new Error(`deployment order ${opts.order ?? "(none)"} is not newer than ${mark}, already deployed here: refusing a stale deployment, nothing was changed`);
}

/** Everything that must hold before Docker is touched: the root exists with the right owner and, on the first run after the layout change, carries the old data. */
function prepareRoot(deps: Deps, opts: Options, state: State) {
  assertSamePrivateRoot(opts, state.current);
  ensurePrivateRoot(deps, opts);
  if (state.legacy !== undefined && state.legacy !== null) migrateLegacyData(deps, opts, state.legacy);
}

/** A running deployment keeps its private root: moving it is a deliberate migration, not a side effect of a deploy or rollback. */
function assertSamePrivateRoot(opts: Options, record: DeploymentRecord | null) {
  if (record !== null && record.private_path !== null && record.private_path !== opts.privatePath) {
    throw new Error(`the current deployment uses private root ${record.private_path}, not ${opts.privatePath}: refusing to switch it`);
  }
}

/** Owner and deploying group both need full access: the container writes the state, and every deploy checks (and may migrate into) the root. */
const PREPARED_ROOT_MODE = 0o770;

/**
 * One-time privileged preparation of a fresh host's private root. Only a directory created here is changed; an existing one is validated and left as it
 * is. The parent must already exist, so nothing else is created. Ownership and mode are applied through a descriptor that does not follow symlinks.
 */
export function bootstrapPrivateRoot(opts: Pick<Options, "privatePath" | "deployerGid" | "containerUid">, deps: Pick<Deps, "uid"> = defaultDeps()) {
  const root = opts.privatePath as string;
  const owner = opts.containerUid ?? CONTAINER_UID;
  const group = opts.deployerGid as number;
  if (deps.uid() !== 0) throw new Error(`bootstrap prepares the private root for another user and must run as root: nothing was changed`);
  let created = true;
  try {
    // Owner-only until it has its final owner and group.
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code !== "EEXIST") throw new Error(`the private root ${root} could not be created (${code ?? message}); its parent directory must already exist`, { cause: error });
    created = false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    if (created) {
      fchownSync(fd, owner, group);
      fchmodSync(fd, PREPARED_ROOT_MODE);
    }
    const { uid, gid, mode } = fstatSync(fd);
    if (uid !== owner || gid !== group || (mode & 0o070) !== 0o070) {
      throw new Error(`found owner ${uid}, group ${gid}, mode ${(mode & 0o777).toString(8)}; expected owner ${owner}, group ${group} with group read, write and search`);
    }
    return { command: "bootstrap", private_path: root, result: created ? "created" : "ready", uid, gid, mode: (mode & 0o777).toString(8) };
  } catch (error) {
    if (created) rmdirSync(root);
    const { code, message } = error as NodeJS.ErrnoException;
    throw new Error(`the private root ${root} is not ready (${code ?? message}): no existing directory was changed`, { cause: error });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Compose is the only runtime definition; the deployment only chooses the image and the external inputs. Server-only also removes a tunnel left over in the project. */
function apply(deps: Deps, opts: Options, d: DeploymentRecord) {
  // Docker would create a missing bind-mount source as a root-owned directory: the status directory exists before the Server mounts it.
  const statusPath = path.join(opts.state, STATUS_DIR);
  mkdirSync(statusPath, { recursive: true });
  const files = opts.serverOnly ? [COMPOSE_FILE] : [COMPOSE_FILE, TUNNEL_COMPOSE_FILE];
  deps.run(opts.docker, ["compose", "-p", opts.project, ...files.flatMap((file) => ["-f", file]), "up", "-d", ...(opts.serverOnly ? ["--remove-orphans"] : [])], {
    REACH_IMAGE: d.image, REACH_PRIVATE_PATH: opts.privatePath as string, REACH_STATUS_PATH: statusPath,
    REACH_PORT: String(opts.port), REACH_ADMIN_PORT: String(opts.adminPort),
    REACH_ADMIN_BIND: opts.adminBind as string, REACH_ADMIN_ALLOW_FROM: opts.adminAllowFrom as string,
    ...(opts.serverOnly ? {} : { REACH_TUNNEL_BINARY: opts.tunnelBinary as string, REACH_TUNNEL_DIR: opts.tunnelDir as string }),
  });
}

/** The data-plane promotion contract (docs/architecture.md): exactly the unauthenticated Bearer challenge with an empty body. */
export const isDataPlaneChallenge = (res: { status: number; body: string; challenge?: string | null }) => res.status === 401 && res.challenge === "Bearer" && res.body === "";

/** The Secure MCP Tunnel container of a tunnel installation and the readiness probe of its client (health.listen_addr 127.0.0.1:8082 in tunnel-client.yaml), run inside that container. */
const TUNNEL_CONTAINER = "reach-tunnel";
const TUNNEL_READY_SCRIPT = 'fetch("http://127.0.0.1:8082/readyz").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))';

/** Health, running identity and smoke for one deployment. Returns { ok, checks[] } with no secret material. */
type Check = { name: string; ok: boolean; [k: string]: unknown };
async function verify(deps: Deps, opts: Options, d: DeploymentRecord): Promise<{ ok: boolean; checks: Check[] }> {
  const checks: Check[] = [];
  // Readiness and running identity come from the service plane's public release manifest (baked into the running image), never from the Admin plane,
  // whose direct-peer allowlist is deployment policy and must not depend on how a probe reaches the container.
  const manifest = `http://127.0.0.1:${opts.port}/release/manifest`;
  let health: Untrusted = null;
  for (let i = 0; i < opts.retries && health === null; i++) {
    try {
      const res = await deps.http(manifest);
      if (res.status === 200) health = JSON.parse(res.body).release ?? null;
    } catch {
      /* not up yet */
    }
    if (health === null) await deps.sleep(opts.intervalMs);
  }
  checks.push({ name: "health", ok: health !== null });
  const identity = health !== null && health.build_id === d.build_id && health.repository_commit === d.repository_commit;
  checks.push({ name: "running-identity", ok: identity, ...(health === null ? {} : { running_build: health.build_id, running_commit: health.repository_commit }) });
  // The data-plane promotion contract (docs/architecture.md): only the unauthenticated challenge of an active configuration passes; the body is never recorded.
  const smoke = await deps.http(`http://127.0.0.1:${opts.port}/health`).catch(() => ({ status: 0, body: "", challenge: null }));
  const bearer_challenge = smoke.challenge === "Bearer";
  const empty_body = smoke.body === "";
  checks.push({ name: "smoke-data-plane", ok: isDataPlaneChallenge(smoke), data_plane_status: smoke.status, bearer_challenge, empty_body });
  if (!opts.serverOnly) {
    // Production only: the /mcp route the tunnel forwards to answers the same unauthenticated challenge, and the tunnel client itself reports ready (connected to its control plane with this Server as target). Nothing is invoked and no credential is used.
    const mcp = await deps.http(`http://127.0.0.1:${opts.port}/mcp`).catch(() => ({ status: 0, body: "", challenge: null }));
    checks.push({ name: "smoke-mcp-route", ok: isDataPlaneChallenge(mcp), mcp_status: mcp.status });
    let tunnelReady = false;
    for (let i = 0; i < opts.retries && !tunnelReady; i++) {
      tunnelReady = deps.probe(opts.docker, ["exec", TUNNEL_CONTAINER, "node", "-e", TUNNEL_READY_SCRIPT]);
      if (!tunnelReady) await deps.sleep(opts.intervalMs);
    }
    checks.push({ name: "smoke-tunnel-ready", ok: tunnelReady, container: TUNNEL_CONTAINER });
  }
  return { ok: checks.every((c) => c.ok), checks };
}

const brief = (d: DeploymentRecord | null) => (d === null ? null : { build_id: d.build_id, repository_commit: d.repository_commit, image: d.image, ...(d.release_sha256 === undefined ? {} : { release_sha256: d.release_sha256 }) });

async function restore(deps: Deps, opts: Options, d: DeploymentRecord): Promise<{ result: string; checks: Check[] }> {
  try {
    apply(deps, opts, d);
    const { ok, checks } = await verify(deps, opts, d);
    return { result: ok ? "restored" : "restore-unhealthy", checks };
  } catch {
    return { result: "restore-failed", checks: [] };
  }
}

function finish(dir: string, evidencePath: string | undefined, deps: Deps, evidence: object): Untrusted {
  const full = { schema_version: STATE_SCHEMA, finished_at: deps.now(), ...evidence };
  writeFileSync(evidencePath ?? path.join(dir, "evidence.json"), `${JSON.stringify(full, null, 2)}\n`);
  return full;
}

export async function deploy(opts: Options, deps: Deps = defaultDeps()) {
  mkdirSync(opts.state, { recursive: true });
  return withLock(opts.state, async () => {
    const started_at = deps.now();
    const problems = verifyRelease(opts.release as string);
    if (problems.length > 0) throw new Error(`release is not verified, nothing is deployed:\n${problems.join("\n")}`);
    const { release } = JSON.parse(readFileSync(path.join(opts.release as string, SERVED_DIR, MANIFEST_NAME), "utf8"));
    const repository = opts.image?.replace(/@.*$/, "").replace(/:[^:/]*$/, "");
    const image = opts.image === undefined ? `${opts.imageRepo}:${release.build_id}` : opts.releaseTag === undefined ? opts.image : `${repository}:${opts.releaseTag}`;
    // The same release directory has the same manifest bytes in every environment: this digest in the STAGING and PRODUCTION evidence proves one artifact was promoted, never rebuilt.
    const release_sha256 = createHash("sha256").update(readFileSync(path.join(opts.release as string, SERVED_DIR, MANIFEST_NAME))).digest("hex");
    const candidate: DeploymentRecord = { build_id: release.build_id, repository_commit: release.repository_commit, image, private_path: opts.privatePath as string, deployed_at: null, release_sha256, ...(opts.releaseTag === undefined ? {} : { release_tag: opts.releaseTag }) };
    const state = readState(opts.state);
    const previousGood = state.current;
    assertNewer(opts, state);
    prepareRoot(deps, opts, state);
    const report = { command: "deploy", started_at, candidate: brief(candidate), previous_known_good: brief(previousGood) };
    let outcome: { ok: boolean; checks: Check[] };
    try {
      if (!opts.serverOnly) assertInputFiles(opts);
      if (opts.image === undefined) buildImage({ releaseDir: opts.release as string, tag: image, docker: opts.docker });
      else {
        deps.run(opts.docker, ["pull", opts.image], {});
        if (image !== opts.image) {
          deps.run(opts.docker, ["tag", opts.image, image], {});
          deps.run(opts.docker, ["push", image], {});
        }
      }
      apply(deps, opts, candidate);
      outcome = await verify(deps, opts, candidate);
    } catch (error) {
      outcome = { ok: false, checks: [{ name: "apply", ok: false, error: (error as Error).message.split("\n")[0] }] };
    }
    if (outcome.ok) {
      candidate.deployed_at = deps.now();
      const deployment_order = opts.order ?? state.deployment_order;
      writeStateAtomic(opts.state, { schema_version: STATE_SCHEMA, current: candidate, previous: previousGood, deployment_order });
      writeStatusAtomic(opts, { current: candidate, previous: previousGood, ...(deployment_order === undefined ? {} : { deployment_order }) }, { at: candidate.deployed_at, checks: outcome.checks });
      return { exit: 0, evidence: finish(opts.state, opts.evidence, deps, { ...report, result: "promoted", checks: outcome.checks }) };
    }
    const rollback = previousGood === null ? "no-previous-known-good" : (await restore(deps, opts, previousGood)).result;
    return { exit: 1, evidence: finish(opts.state, opts.evidence, deps, { ...report, result: "candidate-failed", checks: outcome.checks, rollback }) };
  });
}

export async function rollback(opts: Options, deps: Deps = defaultDeps()) {
  mkdirSync(opts.state, { recursive: true });
  return withLock(opts.state, async () => {
    const started_at = deps.now();
    const state = readState(opts.state);
    if (state.previous === null) throw new Error("there is no previous known-good deployment: nothing to roll back to");
    const target = state.previous;
    prepareRoot(deps, opts, state);
    const report = { command: "rollback", started_at, from: brief(state.current), to: brief(target) };
    const { result, checks } = await restore(deps, opts, target);
    if (result !== "restored") return { exit: 1, evidence: finish(opts.state, opts.evidence, deps, { ...report, result }) };
    const current = { ...target, private_path: opts.privatePath as string, deployed_at: deps.now() };
    writeStateAtomic(opts.state, { schema_version: STATE_SCHEMA, current, previous: state.current, deployment_order: state.deployment_order });
    writeStatusAtomic(opts, { current, previous: state.current, ...(state.deployment_order === undefined ? {} : { deployment_order: state.deployment_order }) }, { at: current.deployed_at, checks });
    return { exit: 0, evidence: finish(opts.state, opts.evidence, deps, { ...report, result: "restored" }) };
  });
}

export const status = (opts: Pick<Options, "state">): Untrusted => readState(opts.state);

export function parseArgs(argv: string[]): Options {
  const [command, ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]!.startsWith("--") || rest[i + 1] === undefined) throw new Error(`bad argument ${rest[i]}`);
    flags[rest[i]!.slice(2)] = rest[i + 1]!;
  }
  const need = (name: string) => {
    if (flags[name] === undefined) throw new Error(`missing --${name}`);
    return flags[name];
  };
  if (command === "bootstrap") {
    const gid = need("deployer-gid");
    if (!/^[0-9]+$/.test(gid)) throw new Error("--deployer-gid must be a numeric group id");
    if (need("private-path") === "") throw new Error("--private-path must not be empty");
    return { command, privatePath: path.resolve(need("private-path")), deployerGid: Number(gid) } as Options;
  }
  const opts: Options = {
    state: path.resolve(need("state")), docker: flags.docker ?? "docker", project: flags.project ?? "reach", imageRepo: flags["image-repo"] ?? "reach-server",
    port: Number(flags.port ?? 8787), adminPort: Number(flags["admin-port"] ?? 8788),
    retries: Number(flags.retries ?? 30), intervalMs: Number(flags["interval-ms"] ?? 2000), ...(flags.evidence === undefined ? {} : { evidence: path.resolve(flags.evidence) }),
  };
  // The tunnel is required unless the installation says it has none; naming tunnel inputs together with that is a contradiction.
  const tunnel = () => {
    if (flags.tunnel === undefined) return { tunnelBinary: path.resolve(need("tunnel-binary")), tunnelDir: path.resolve(need("tunnel-dir")) };
    if (flags.tunnel !== "off") throw new Error("--tunnel only accepts off");
    if (flags["tunnel-binary"] !== undefined || flags["tunnel-dir"] !== undefined) throw new Error("--tunnel off takes no --tunnel-binary or --tunnel-dir");
    return { serverOnly: true };
  };
  // The Admin exposure and the private root are deployment policy: every command that applies Compose names them, an unset CI variable (empty value) is refused, and there is no default.
  const policy = () => {
    for (const name of ["admin-bind", "admin-allow-from", "private-path"]) if (need(name) === "") throw new Error(`--${name} must not be empty`);
    return { adminBind: flags["admin-bind"], adminAllowFrom: flags["admin-allow-from"], privatePath: path.resolve(flags["private-path"] as string) };
  };
  const order = () => {
    if (flags.order === undefined) return {};
    if (!/^[1-9][0-9]*$/.test(flags.order)) throw new Error("--order must be a positive integer");
    return { order: Number(flags.order) };
  };
  const built = () => ({ ...(flags.image === undefined ? {} : { image: flags.image }), ...(flags["release-tag"] === undefined ? {} : { releaseTag: flags["release-tag"] }) });
  if (command === "deploy") return { command, ...opts, release: path.resolve(need("release")), ...built(), ...tunnel(), ...policy(), ...order() };
  if (command === "rollback") return { command, ...opts, ...tunnel(), ...policy() };
  if (command === "status") return { command, ...opts };
  throw new Error("usage: deploy.ts deploy|rollback|status --state <dir> ... | bootstrap --private-path <dir> --deployer-gid <gid>");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.command === "status") process.stdout.write(`${JSON.stringify(status(opts), null, 2)}\n`);
    else if (opts.command === "bootstrap") process.stdout.write(`${JSON.stringify(bootstrapPrivateRoot(opts), null, 2)}\n`);
    else {
      const { exit, evidence } = await (opts.command === "deploy" ? deploy(opts) : rollback(opts));
      process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
      process.exit(exit);
    }
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
}
