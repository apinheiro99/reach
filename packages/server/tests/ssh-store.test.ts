import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { probeSsh, SshStore, SshStoreError } from "../src/ssh-store.ts";
const { Server } = createRequire(import.meta.url)("ssh2") as { Server: new (config: { hostKeys: string[] }, listener: (client: { on(event: string, listener: (ctx: { method: string; username: string; password?: string; accept(): void; reject(): void }) => void): void }) => void) => { listen(port: number, host: string, listener: () => void): void; address(): import("node:net").AddressInfo | string | null; close(callback: () => void): void } };

async function sshServer() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "operator" && ctx.password === "correct-horse") ctx.accept();
      else ctx.reject();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("no address");
  return { port: address.port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("SSH probe performs real password authentication", async () => {
  const ssh = await sshServer();
  try {
    await probeSsh("127.0.0.1", "operator", "correct-horse", ssh.port);
    await assert.rejects(probeSsh("127.0.0.1", "operator", "wrong", ssh.port), (e: unknown) => e instanceof SshStoreError && e.code === "connect");
  } finally {
    await ssh.close();
  }
});

test("SSH store enables once, tests before save, encrypts the credential and exposes policy only", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "reach-ssh-"));
  const accepted = async (_host: string, _username: string, credential: string) => {
    if (credential !== "correct-horse") throw new SshStoreError("connect");
  };
  const executed: Array<{ host: string; username: string; credential: string; command: string; sudo: boolean }> = [];
  const execute = async (host: string, username: string, credential: string, command: string, sudo = false) => {
    executed.push({ host, username, credential, command, sudo });
    return { host, stdout: "ok\n", stderr: "", exit_code: 0, signal: null, timed_out: false };
  };
  const store = new SshStore(dir, accepted, execute);
  assert.deepEqual(store.view(), { enabled: false, key_ready: false, connections: [] });

  const enabled = store.setEnabled(true);
  assert.equal(enabled.key_ready, true);
  assert.match(readFileSync(path.join(dir, ".env"), "utf8"), /^REACH_SSH_MASTER_KEY=[A-Za-z0-9+/=]+$/m);

  await assert.rejects(store.add("server.example", "operator", "wrong"), (e: unknown) => e instanceof SshStoreError && e.code === "connect");
  assert.equal(store.view().connections.length, 0);

  const saved = await store.add("server.example", "operator", "correct-horse");
  assert.equal(saved.connections.length, 1);
  const id = saved.connections[0]!.id;
  assert.deepEqual(saved.connections[0], { id, host: "server.example", username: "operator", enabled: true, sudo: false });

  const raw = readFileSync(path.join(dir, "ssh-connections.json"), "utf8");
  assert.ok(!raw.includes("correct-horse"));
  assert.ok(!raw.includes("credential"));
  assert.ok(!raw.includes("password"));

  const normal = await store.execute("server.example", "uname -a");
  assert.equal(normal.stdout, "ok\n");
  assert.deepEqual(executed.at(-1), { host: "server.example", username: "operator", credential: "correct-horse", command: "uname -a", sudo: false });
  await assert.rejects(store.execute("server.example", "id", true), (e: unknown) => e instanceof SshStoreError && e.code === "invalid");
  assert.equal(store.setConnection(id, { sudo: true }).connections[0]!.sudo, true);
  await store.execute("server.example", "id", true);
  assert.equal(executed.at(-1)!.sudo, true);
  assert.equal(store.setConnection(id, { enabled: false }).connections[0]!.enabled, false);
  await assert.rejects(store.execute("server.example", "uname"), (e: unknown) => e instanceof SshStoreError && e.code === "disabled");
  assert.deepEqual(store.rotate().connections[0], { id, host: "server.example", username: "operator", enabled: false, sudo: true });
  assert.ok(!readFileSync(path.join(dir, "ssh-connections.json"), "utf8").includes("correct-horse"));
});
