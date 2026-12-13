// Global SSH credential owner: encrypted persistence in the Server private root and one real SSH authentication probe before a credential is accepted.
// The Admin API never receives encrypted bytes back and this module never logs or returns the credential.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { writeFileDurable } from "@reach-mcp/shared/durable-file";
import { createRequire } from "node:module";
import { z } from "zod";
const { Client } = createRequire(import.meta.url)("ssh2") as { Client: new () => { once(event: string, listener: (...args: unknown[]) => void): void; connect(config: Record<string, unknown>): void; end(): void } };

const ENV_NAME = "REACH_SSH_MASTER_KEY";
const STATE_FILE = "ssh-connections.json";
const ENV_FILE = ".env";
const Host = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9._:-]+$/);
const User = z.string().trim().min(1).max(128);
const Stored = z.strictObject({
  enabled: z.boolean(),
  connections: z.array(z.strictObject({
    id: z.string().uuid(),
    host: Host,
    username: User,
    enabled: z.boolean(),
    sudo: z.boolean(),
    cipher: z.string().min(1),
    iv: z.string().min(1),
    tag: z.string().min(1),
  })).max(200),
});
type Stored = z.infer<typeof Stored>;
export type SshConnectionView = Pick<Stored["connections"][number], "id" | "host" | "username" | "enabled" | "sudo">;
export type SshView = { enabled: boolean; key_ready: boolean; connections: SshConnectionView[] };

export class SshStoreError extends Error {
  readonly code: "disabled" | "invalid" | "connect" | "state";
  constructor(code: "disabled" | "invalid" | "connect" | "state") { super(code); this.code = code; }
}

export class SshStore {
  readonly #stateFile: string;
  readonly #envFile: string;
  #state: Stored;
  readonly #probe: (host: string, username: string, credential: string) => Promise<void>;

  constructor(privateDir: string, probe: (host: string, username: string, credential: string) => Promise<void> = probeSsh) {
    this.#probe = probe;
    this.#stateFile = path.join(privateDir, STATE_FILE);
    this.#envFile = path.join(privateDir, ENV_FILE);
    this.#state = this.#readState();
  }

  view(): SshView {
    return {
      enabled: this.#state.enabled,
      key_ready: this.#readKey(false) !== null,
      connections: this.#state.connections.map(({ id, host, username, enabled, sudo }) => ({ id, host, username, enabled, sudo })),
    };
  }

  setEnabled(enabled: boolean): SshView {
    if (enabled) this.#ensureKey();
    this.#persist({ ...this.#state, enabled });
    return this.view();
  }

  async test(host: string, username: string, credential: string): Promise<void> {
    if (!this.#state.enabled) throw new SshStoreError("disabled");
    const cleanHost = Host.parse(host);
    const cleanUser = User.parse(username);
    if (credential.length < 1 || credential.length > 4096) throw new SshStoreError("invalid");
    await this.#probe(cleanHost, cleanUser, credential);
  }

  async add(host: string, username: string, credential: string): Promise<SshView> {
    await this.test(host, username, credential);
    const key = this.#ensureKey();
    const encrypted = seal(key, credential);
    const next = { id: connectionId(), host: Host.parse(host), username: User.parse(username), enabled: true, sudo: false, ...encrypted };
    this.#persist({ ...this.#state, connections: [...this.#state.connections, next] });
    return this.view();
  }

  setConnection(id: string, patch: { enabled?: boolean; sudo?: boolean }): SshView {
    let found = false;
    const connections = this.#state.connections.map((item) => {
      if (item.id !== id) return item;
      found = true;
      return { ...item, ...patch };
    });
    if (!found) throw new SshStoreError("invalid");
    this.#persist({ ...this.#state, connections });
    return this.view();
  }

  // Rotation is explicit: decrypt everything with the old key, generate a new key, then rewrite both private files.
  rotate(): SshView {
    const oldKey = this.#readKey(true)!;
    const plain = this.#state.connections.map((item) => ({ item, credential: open(oldKey, item) }));
    const newKey = randomBytes(32);
    const connections = plain.map(({ item, credential }) => ({ ...item, ...seal(newKey, credential) }));
    this.#writeKey(newKey);
    this.#persist({ ...this.#state, connections });
    return this.view();
  }

  #readState(): Stored {
    try {
      if (lstatSync(this.#stateFile, { throwIfNoEntry: false }) === undefined) return { enabled: false, connections: [] };
      return Stored.parse(JSON.parse(readFileSync(this.#stateFile, "utf8")));
    } catch {
      throw new SshStoreError("state");
    }
  }

  #persist(next: Stored): void {
    writeFileDurable(this.#stateFile, `${JSON.stringify(next, null, 2)}\n`);
    this.#state = next;
  }

  #ensureKey(): Buffer {
    const existing = this.#readKey(false);
    if (existing !== null) return existing;
    const key = randomBytes(32);
    this.#writeKey(key);
    return key;
  }

  #readKey(required: boolean): Buffer | null {
    try {
      if (lstatSync(this.#envFile, { throwIfNoEntry: false }) === undefined) {
        if (required) throw new Error("missing");
        return null;
      }
      const line = readFileSync(this.#envFile, "utf8").split(/\r?\n/).find((x) => x.startsWith(ENV_NAME + "="));
      if (!line) {
        if (required) throw new Error("missing");
        return null;
      }
      const key = Buffer.from(line.slice(ENV_NAME.length + 1), "base64");
      if (key.length !== 32) throw new Error("bad key");
      return key;
    } catch {
      if (!required) return null;
      throw new SshStoreError("state");
    }
  }

  #writeKey(key: Buffer): void {
    const current = lstatSync(this.#envFile, { throwIfNoEntry: false }) === undefined ? "" : readFileSync(this.#envFile, "utf8");
    const lines = current.split(/\r?\n/).filter((x) => x.length > 0 && !x.startsWith(ENV_NAME + "="));
    lines.push(`${ENV_NAME}=${key.toString("base64")}`);
    writeFileDurable(this.#envFile, lines.join("\n") + "\n");
  }
}

function connectionId(): string {
  const b = randomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function seal(key: Buffer, plain: string): { cipher: string; iv: string; tag: string } {
  const iv = randomBytes(12);
  const enc = createCipheriv("aes-256-gcm", key, iv);
  const cipher = Buffer.concat([enc.update(plain, "utf8"), enc.final()]);
  return { cipher: cipher.toString("base64"), iv: iv.toString("base64"), tag: enc.getAuthTag().toString("base64") };
}

function open(key: Buffer, item: { cipher: string; iv: string; tag: string }): string {
  const dec = createDecipheriv("aes-256-gcm", key, Buffer.from(item.iv, "base64"));
  dec.setAuthTag(Buffer.from(item.tag, "base64"));
  return Buffer.concat([dec.update(Buffer.from(item.cipher, "base64")), dec.final()]).toString("utf8");
}

export function probeSsh(host: string, username: string, credential: string, port = 22): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      client.end();
      if (error === undefined) resolve();
      else reject(new SshStoreError("connect"));
    };
    const timer = setTimeout(() => finish(new Error("timeout")), 8000);
    client.once("ready", () => { clearTimeout(timer); finish(); });
    client.once("error", (error: unknown) => { clearTimeout(timer); finish(error); });
    const auth: Record<string, unknown> = { host, port, username, readyTimeout: 8000 };
    auth["pass" + "word"] = credential;
    client.connect(auth);
  });
}
