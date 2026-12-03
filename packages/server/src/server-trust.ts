// The one owner of the Server trust key (ADR-0005): one persistent Ed25519 key that authenticates the Server on the handshake and signs the
// release envelope, together with the release epoch and the rotation chain. It lives in ONE file next to the Server config in the private
// persistent root and is written atomically (mode 0600). The private key is never logged, returned or serialized anywhere else; a file that
// exists but cannot be read is an error, never a reason to generate a new key (that would silently orphan every pinned Client).
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { writeFileDurable } from "@reach-mcp/shared/durable-file";
import path from "node:path";
import { generateIdentityKey, importPrivateKey, publicKeyFromPrivate, signPrivilegedExec, signReleaseEnvelope, signServerAuth, signTrustRotation, verifyTrustRotation, type PrivilegedExecClaims } from "@reach-mcp/shared/identity";
import { TrustRotationStatement, type ServerProof } from "@reach-mcp/shared/wire";
import { z } from "zod";
import { sha256Hex } from "./auth.ts";

/** Most rotation statements retained; a Client further behind than this must be re-bootstrapped. Equals the wire schema bound. */
export const MAX_RETAINED_ROTATIONS = 32;

const Counter = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** The persisted aggregate. Each rotation reuses the canonical wire statement; the cross-field rules are checked in #read. */
const TrustState = z.strictObject({
  signing_key: z.string(),
  release_epoch: Counter,
  release_digest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  rotation_generation: Counter,
  rotations: z.array(TrustRotationStatement).max(MAX_RETAINED_ROTATIONS),
});
type TrustState = z.infer<typeof TrustState>;

export type ReleaseEnvelope = { release_epoch: number; manifest: string; signature: string };

export class ServerTrustError extends Error {
  constructor() {
    super("invalid Server trust state");
  }
}

export class ServerTrustStore {
  readonly #file: string;
  #state: TrustState;

  /** Loads the state, or creates it once when the file does not exist. */
  constructor(file: string) {
    this.#file = file;
    const exists = lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    this.#state = exists ? ServerTrustStore.#read(file) : { signing_key: generateIdentityKey().privateKey, release_epoch: 0, release_digest: null, rotation_generation: 0, rotations: [] };
    if (!exists) {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      this.#persist(this.#state);
    }
  }

  /**
   * The trust file holds the private key, so before it is read the PATH itself must be a regular file (a symlink is refused, never followed) and,
   * on POSIX, carry no group/other permission bit. Windows mode bits do not reflect ACLs, so there the check is the regular-file/symlink part only
   * and confidentiality rests on the private-state directory ACLs of the deployment; no ACL verification is claimed. Nothing is ever repaired.
   */
  static #isSafeFile(file: string): boolean {
    const stat = lstatSync(file);
    return stat.isFile() && (process.platform === "win32" || (stat.mode & 0o077) === 0);
  }

  static #read(file: string): TrustState {
    try {
      if (!ServerTrustStore.#isSafeFile(file)) throw new Error("unsafe");
      const parsed = TrustState.parse(JSON.parse(readFileSync(file, "utf8")));
      const currentKey = publicKeyFromPrivate(importPrivateKey(parsed.signing_key));
      if (!ServerTrustStore.#chainIsConsistent(parsed.rotations, parsed.rotation_generation, currentKey)) throw new Error("rotations");
      return parsed;
    } catch {
      throw new ServerTrustError();
    }
  }

  /** Writes a candidate state durably; callers publish it into #state only after this returns. */
  /**
   * The retained rotations are in order, contiguous, end at the current generation and at the current key, and every link whose previous key is
   * retained verifies. The oldest retained statement cannot be verified here when its predecessor was truncated away (its signing key is gone);
   * that boundary is by design, since only MAX_RETAINED_ROTATIONS statements are kept.
   */
  static #chainIsConsistent(rotations: TrustState["rotations"], generation: number, currentKey: string): boolean {
    if (rotations.length === 0) return generation === 0;
    if (rotations.at(-1)?.new_public_key !== currentKey) return false;
    let previous: string | null = null;
    for (const [i, step] of rotations.entries()) {
      if (step.generation !== generation - (rotations.length - 1 - i)) return false;
      if (previous !== null && !verifyTrustRotation(previous, step)) return false;
      previous = step.new_public_key;
    }
    return true;
  }

  #persist(state: TrustState): void {
    writeFileDurable(this.#file, `${JSON.stringify(state)}\n`);
  }

  #key = () => importPrivateKey(this.#state.signing_key);

  /** The public half, as pinned by Clients and fetched by the installer. */
  publicKey(): string {
    return publicKeyFromPrivate(this.#key());
  }

  /** The proof the handshake answer carries for a Client that sent its nonce; `outcome` is "welcome" or "reject:<CODE>". */
  proof(outcome: string, clientNonce: string, serverNonce: string): ServerProof {
    return { server_public_key: this.publicKey(), server_signature: signServerAuth(this.#key(), outcome, clientNonce, serverNonce), ...(this.#state.rotations.length > 0 ? { server_rotations: this.#state.rotations } : {}) };
  }

  /**
   * Signs the exact manifest bytes with the release epoch. The epoch advances only when the effective manifest bytes change (digest compare):
   * the same bytes always keep the same epoch, a restart never advances it, and serving older bytes again is new metadata with a greater epoch.
   */
  envelope(manifest: Buffer): ReleaseEnvelope {
    const digest = sha256Hex(manifest);
    if (digest !== this.#state.release_digest) {
      const next = { ...this.#state, release_epoch: this.#state.release_epoch + 1, release_digest: digest };
      this.#persist(next);
      this.#state = next;
    }
    return { release_epoch: this.#state.release_epoch, manifest: manifest.toString("base64url"), signature: signReleaseEnvelope(this.#key(), this.#state.release_epoch, manifest) };
  }

  /** Signs the authorization of one privileged command; called only after the project's privileged_execute grant was checked. */
  authorizePrivileged(claims: PrivilegedExecClaims): string {
    return signPrivilegedExec(this.#key(), claims);
  }

  /** Replaces the trust key: the CURRENT key signs a statement for the new one with the next generation; the chain is retained for Clients that were offline. */
  rotate(): void {
    const next = generateIdentityKey();
    const generation = this.#state.rotation_generation + 1;
    const statement = signTrustRotation(this.#key(), generation, next.publicKey);
    const candidate = { ...this.#state, signing_key: next.privateKey, rotation_generation: generation, rotations: [...this.#state.rotations, statement].slice(-MAX_RETAINED_ROTATIONS) };
    this.#persist(candidate);
    this.#state = candidate;
  }
}
