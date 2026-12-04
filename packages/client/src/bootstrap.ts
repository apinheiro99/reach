// The Client's only local configuration: one private KEY=VALUE file with endpoint, client_id, Ed25519 private key and the
// install-time roots (REACH_ROOTS: still validated for existing installs, but never a limit on Server project policy). On first run the Client takes its client_id from the Machine UUID of this OS machine and generates its key pair and writes them back into this
// file; the private key never leaves it and the Server only ever learns the public key. The file is data, not shell: no interpolation, includes, multiline values or env fallback.
// Operational project policy (modes, allowlists, deny rules, limits) is owned by the Server and never read here.
// POSIX: a file readable or writable by group/others is refused, never auto-fixed. Windows: mode bits do not apply, so
// that check is skipped and the operator must protect the file with an ACL.
import type { KeyObject } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { writeFileDurable } from "@reach-mcp/shared/durable-file";
import path from "node:path";
import { generateIdentityKey, importPrivateKey, publicKeyFromPrivate, signClientAuth } from "@reach-mcp/shared/identity";
import { ClientId, PublicKey } from "@reach-mcp/shared/wire";
import { currentMachineUuid } from "./machine-identity.ts";

export const BOOTSTRAP_KEYS = ["REACH_SERVER_URL", "REACH_CLIENT_ID", "REACH_CLIENT_IDENTITY_KEY", "REACH_ROOTS"] as const;
/** The Server trust state the Client owns (ADR-0005): the pinned Server public key, the highest accepted release epoch with its manifest digest, and the rotation generation. Absent on a Client from before pinning. */
export const TRUST_KEYS = ["REACH_SERVER_TRUST_KEY", "REACH_RELEASE_EPOCH", "REACH_RELEASE_DIGEST", "REACH_ROTATION_GENERATION"] as const;
const IDENTITY_KEYS = ["REACH_CLIENT_ID", "REACH_CLIENT_IDENTITY_KEY"] as const;

export type BootstrapOptions = {
  /** Development and tests only: accept ws:// besides wss://. Never inferred from the host name. */
  allowInsecureWs?: boolean;
  /** First run: when the file holds no identity, generate one and write it back. Off by default so tests and tools never mutate a file. */
  createIdentity?: boolean;
  /** Overridable so the Windows branch is testable on any host. */
  platform?: NodeJS.Platform;
  /** The native OS machine identifier the first-run client_id is derived from; tests inject one so they never depend on the host. */
  readNativeMachineId?: () => string;
};

/** Every problem names a key or a line, never a value, so no message can carry the private key. */
export class BootstrapError extends Error {
  readonly problems: readonly string[];

  constructor(problems: string[]) {
    super(`invalid Client bootstrap: ${problems.join("; ")}`);
    this.problems = problems;
  }
}

/** The trust fields a Bootstrap holds; `serverKey` null means no pin yet (a Client from before pinning). */
export type ServerTrust = { serverKey: string | null; releaseEpoch: number; releaseDigest: string | null; rotationGeneration: number };

const isCounter = (n: number) => Number.isSafeInteger(n) && n >= 0;

/**
 * The one ServerTrust invariant (Issue #296), checked when the file is parsed, when a Bootstrap is built and before any change is written:
 * an accepted release is an all-or-none pair (epoch 0 exactly when there is no digest), and without a pinned key there is no release and no
 * rotation generation. A pinned key may have generation 0 and no release yet. Returns the problem, or null when the state is consistent.
 */
export function serverTrustProblem(trust: ServerTrust): string | null {
  const fieldsValid = (trust.serverKey === null || PublicKey.safeParse(trust.serverKey).success) && isCounter(trust.releaseEpoch) && isCounter(trust.rotationGeneration) && (trust.releaseDigest === null || /^[0-9a-f]{64}$/.test(trust.releaseDigest));
  if (!fieldsValid) return "Server trust has an invalid field";
  if ((trust.releaseEpoch === 0) !== (trust.releaseDigest === null)) return "Server trust release epoch and digest must be set together";
  if (trust.serverKey === null && (trust.releaseEpoch !== 0 || trust.rotationGeneration !== 0)) return "Server trust has a release or rotation generation without a pinned Server key";
  return null;
}

export type PublicBootstrap = { endpoint: string; clientId: string; anchors: readonly string[] };

/** Holds the private key in a private field: JSON, inspect and spread of this object never show it. */
export class Bootstrap {
  readonly endpoint: string;
  readonly clientId: string;
  readonly anchors: readonly string[];
  /** The Machine UUID of this OS machine, sent in the hello for correlation only; undefined when the native id cannot be read (a legacy Client still connects). */
  machineUuid: string | undefined;
  #identityKey: KeyObject;
  readonly #file: string | undefined;
  #trust: ServerTrust;

  constructor(endpoint: string, clientId: string, identityKey: KeyObject, anchors: readonly string[], file?: string, trust: ServerTrust = { serverKey: null, releaseEpoch: 0, releaseDigest: null, rotationGeneration: 0 }) {
    const problem = serverTrustProblem(trust);
    if (problem) throw new BootstrapError([problem]);
    this.#trust = trust;
    this.endpoint = endpoint;
    this.clientId = clientId;
    this.#identityKey = identityKey;
    this.anchors = anchors;
    this.#file = file;
  }

  /**
   * Generates a candidate Ed25519 pair WITHOUT touching the active identity: the valid key keeps working until `commit` is called.
   * `publicKey` is all that may leave this process. `commit` writes the candidate to the bootstrap file (every other line kept,
   * mode 0600, temporary file and rename) and only then makes it the active key.
   */
  prepareRotation(): { publicKey: string; commit: () => void } {
    const file = this.#file;
    if (!file) throw new BootstrapError(["this bootstrap has no file to rotate the identity in"]);
    const generated = generateIdentityKey();
    const commit = () => {
      writeBootstrapText(file, readFileSync(file, "utf8").replace(/^(\s*REACH_CLIENT_IDENTITY_KEY\s*=).*$/m, (_, head: string) => `${head}${generated.privateKey}`));
      this.#identityKey = importPrivateKey(generated.privateKey);
    };
    return { publicKey: generated.publicKey, commit };
  }

  /** The public key the Server stores as this Client's identity (base64url). */
  publicKey(): string {
    return publicKeyFromPrivate(this.#identityKey);
  }

  /** Proves possession of the private key for one Server challenge, bound to this connection's own client nonce; the key itself is never exposed. */
  sign(serverNonce: string, clientNonce: string): string {
    return signClientAuth(this.#identityKey, serverNonce, clientNonce, this.clientId);
  }

  /** The pinned Server key, the highest accepted release epoch and digest, and the rotation generation. */
  trust(): Readonly<ServerTrust> {
    return this.#trust;
  }

  /** Pins the Server key (first pin of a Client from before pinning, or the end of a verified rotation chain) and stores it with its generation. */
  pinServerKey(serverKey: string, rotationGeneration: number): void {
    this.#store({ ...this.#trust, serverKey, rotationGeneration }, { REACH_SERVER_TRUST_KEY: serverKey, REACH_ROTATION_GENERATION: String(rotationGeneration) });
  }

  /** Records the highest release epoch and manifest digest this Client accepted. Called only after the signed envelope verified. */
  acceptRelease(releaseEpoch: number, releaseDigest: string): void {
    this.#store({ ...this.#trust, releaseEpoch, releaseDigest }, { REACH_RELEASE_EPOCH: String(releaseEpoch), REACH_RELEASE_DIGEST: releaseDigest });
  }

  /** Writes the changed lines (every other line kept, mode 0600, temporary file and rename) and only then makes the new state the active one. */
  #store(next: ServerTrust, lines: Record<string, string>): void {
    const problem = serverTrustProblem(next);
    if (problem) throw new BootstrapError([problem]);
    if (this.#file) {
      let text = readFileSync(this.#file, "utf8");
      for (const [key, value] of Object.entries(lines)) {
        const pattern = new RegExp(`^(\\s*${key}\\s*=).*$`, "m");
        text = pattern.test(text) ? text.replace(pattern, (_, head: string) => `${head}${value}`) : `${text.endsWith("\n") || text === "" ? text : `${text}\n`}${key}=${value}\n`;
      }
      writeBootstrapText(this.#file, text);
    }
    this.#trust = next;
  }

  publicView(): PublicBootstrap {
    return { endpoint: this.endpoint, clientId: this.clientId, anchors: this.anchors };
  }
}

function parseLines(text: string, problems: string[]): Map<string, string> {
  const values = new Map<string, string>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const eq = line.indexOf("=");
    const key = eq > 0 ? line.slice(0, eq).trim() : "";
    if (!key) return void problems.push(`line ${index + 1}: expected KEY=VALUE`);
    if (!(BOOTSTRAP_KEYS as readonly string[]).includes(key) && !(TRUST_KEYS as readonly string[]).includes(key)) return void problems.push(`line ${index + 1}: unknown key`);
    if (values.has(key)) return void problems.push(`duplicate key ${key}`);
    values.set(key, line.slice(eq + 1).trim());
  });
  return values;
}

function checkEndpoint(value: string, allowInsecureWs: boolean, problems: string[]): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return void problems.push("REACH_SERVER_URL is not an absolute URL");
  }
  const secure = url.protocol === "wss:";
  if (!secure && !(allowInsecureWs && url.protocol === "ws:")) problems.push("REACH_SERVER_URL must use wss://");
  if (url.username || url.password) problems.push("REACH_SERVER_URL must not carry credentials");
  if (url.search || url.hash) problems.push("REACH_SERVER_URL must not carry a query or fragment");
}

function checkSchema(key: string, schema: { safeParse(v: unknown): { success: boolean } }, value: string, problems: string[]): void {
  if (!schema.safeParse(value).success) problems.push(`${key} is invalid`);
}

function canonicalAnchors(value: string, problems: string[]): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return void problems.push("REACH_ROOTS is not valid JSON"), [];
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((r) => typeof r === "string" && r !== "")) {
    return void problems.push("REACH_ROOTS must be a non-empty JSON array of path strings"), [];
  }
  const anchors: string[] = [];
  for (const root of parsed as string[]) {
    if (!path.isAbsolute(root)) {
      problems.push("REACH_ROOTS entry is not an absolute path");
      continue;
    }
    try {
      const real = realpathSync(root);
      if (!statSync(real).isDirectory()) throw new Error("not a directory");
      if (anchors.includes(real)) problems.push("REACH_ROOTS has duplicate anchors");
      else anchors.push(real);
    } catch {
      problems.push("REACH_ROOTS entry is not an existing directory");
    }
  }
  return anchors;
}

/** The optional trust lines; a malformed value is a problem naming the key, never the value. A Client from before pinning has none of them. */
function parseTrust(values: Map<string, string>, problems: string[]): ServerTrust {
  const count = (key: string, allowZero: boolean): number => {
    const raw = values.get(key);
    if (raw === undefined) return 0;
    if (!(allowZero ? /^(0|[1-9][0-9]{0,15})$/ : /^[1-9][0-9]{0,15}$/).test(raw)) problems.push(`${key} is invalid`);
    return Number(raw);
  };
  const serverKey = values.get("REACH_SERVER_TRUST_KEY") ?? null;
  if (serverKey !== null) checkSchema("REACH_SERVER_TRUST_KEY", PublicKey, serverKey, problems);
  const digest = values.get("REACH_RELEASE_DIGEST") ?? null;
  if (digest !== null && !/^[0-9a-f]{64}$/.test(digest)) problems.push("REACH_RELEASE_DIGEST is invalid");
  const trust = { serverKey, releaseEpoch: count("REACH_RELEASE_EPOCH", false), releaseDigest: digest, rotationGeneration: count("REACH_ROTATION_GENERATION", true) };
  const aggregate = problems.length === 0 ? serverTrustProblem(trust) : null;
  if (aggregate) problems.push(aggregate);
  return trust;
}

/** Parses bootstrap text; `permissionProblem` is the result of the file-mode check, folded into the same report. */
export function parseBootstrap(text: string, options: BootstrapOptions = {}, permissionProblem?: string, file?: string): Bootstrap {
  const problems: string[] = permissionProblem ? [permissionProblem] : [];
  const values = parseLines(text, problems);
  for (const key of BOOTSTRAP_KEYS) if (!values.has(key)) problems.push(`missing ${key}`);
  const get = (key: (typeof BOOTSTRAP_KEYS)[number]) => values.get(key) ?? "";
  if (values.has("REACH_SERVER_URL")) checkEndpoint(get("REACH_SERVER_URL"), options.allowInsecureWs === true, problems);
  if (values.has("REACH_CLIENT_ID")) checkSchema("REACH_CLIENT_ID", ClientId, get("REACH_CLIENT_ID"), problems);
  let identityKey: KeyObject | undefined;
  if (values.has("REACH_CLIENT_IDENTITY_KEY")) {
    try {
      identityKey = importPrivateKey(get("REACH_CLIENT_IDENTITY_KEY"));
    } catch {
      problems.push("REACH_CLIENT_IDENTITY_KEY is invalid");
    }
  }
  const trust = parseTrust(values, problems);
  const anchors = values.has("REACH_ROOTS") ? canonicalAnchors(get("REACH_ROOTS"), problems) : [];
  if (problems.length > 0 || !identityKey) throw new BootstrapError(problems);
  return new Bootstrap(get("REACH_SERVER_URL"), get("REACH_CLIENT_ID"), identityKey, anchors, file, trust);
}

export function loadBootstrap(file: string, options: BootstrapOptions = {}): Bootstrap {
  let permissionProblem: string | undefined;
  let text: string;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error("not a file");
    if ((options.platform ?? process.platform) !== "win32" && (stat.mode & 0o077) !== 0) permissionProblem = "bootstrap file must not be accessible by group or others";
    text = readFileSync(file, "utf8");
  } catch {
    throw new BootstrapError(["bootstrap file is missing or unreadable"]);
  }
  if (options.createIdentity && !permissionProblem && !IDENTITY_KEYS.some((key) => new RegExp(`^\\s*${key}\\s*=`, "m").test(text))) text = writeNewIdentity(file, text, options);
  const bootstrap = parseBootstrap(text, options, permissionProblem, file);
  bootstrap.machineUuid = tryMachineUuid(options);
  return bootstrap;
}

function tryMachineUuid(options: BootstrapOptions): string | undefined {
  try {
    return currentMachineUuid(options.readNativeMachineId);
  } catch {
    return undefined;
  }
}

/** Writes this Client's id (the Machine UUID of this OS machine) and a new key pair into the bootstrap file. Returns the new text. */
function writeNewIdentity(file: string, text: string, options: BootstrapOptions): string {
  let machineId: string;
  try {
    machineId = currentMachineUuid(options.readNativeMachineId);
  } catch {
    throw new BootstrapError(["could not derive the Machine UUID from the native machine identifier"]);
  }
  const generated = generateIdentityKey();
  return writeBootstrapText(file, `${text.endsWith("\n") || text === "" ? text : `${text}\n`}REACH_CLIENT_ID=${machineId}\nREACH_CLIENT_IDENTITY_KEY=${generated.privateKey}\n`);
}

/** The one writer of the bootstrap file: the shared durable atomic write, mode 0600. Returns the text it wrote. */
function writeBootstrapText(file: string, text: string): string {
  try {
    writeFileDurable(file, text);
  } catch {
    throw new BootstrapError(["could not write the Client identity to the bootstrap file"]);
  }
  return text;
}
