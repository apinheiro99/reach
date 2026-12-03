// The Server trust key (ADR-0005): one persistent key and epoch owner, the signed handshake proof on welcome and reject, the signed release
// envelope and the public trust-key route, and the downgrade guard. The private key never appears in anything observable.
import { mock, test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { followTrustRotations, newNonce, signClientAuth, verifyPrivilegedExec, verifyReleaseEnvelope, verifyServerAuth } from "@reach-mcp/shared/identity";
import { ClientConnectionRegistry, createReleaseHandler, hashCredential, ServerConfigStore, ServerTrustStore, type ArtifactSource } from "../src/index.ts";
import { MAX_RETAINED_ROTATIONS, ServerTrustError } from "../src/server-trust.ts";
import { parseServerArgs, startServer } from "../src/runtime.ts";
import { IDLE, LAPTOP, signedHello } from "./identity-fixture.ts";
import { RUNTIME_DEFAULTS } from "@reach-mcp/shared/runtime-settings";

const tmp = () => mkdtempSync(path.join(tmpdir(), "reach-trust-"));
const MANIFEST = Buffer.from('{"schema_version":2,"release":{"build_id":"b-1"}}\n');
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

test("the store creates one key once, keeps it across restarts, and the file is private", () => {
  const file = path.join(tmp(), "nested", "server-trust.json");
  const first = new ServerTrustStore(file);
  const key = first.publicKey();
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(statSync(file).mode & 0o077, 0, "mode 0600");
  assert.equal(new ServerTrustStore(file).publicKey(), key, "a restart does not regenerate the key");
});

test("a state file that exists but cannot be read is an error, never a reason to generate a new key", () => {
  const file = path.join(tmp(), "server-trust.json");
  const original = new ServerTrustStore(file);
  const text = readFileSync(file, "utf8");
  for (const bad of ["not json", "{}", JSON.stringify({ ...JSON.parse(text), release_epoch: -1 }), JSON.stringify({ ...JSON.parse(text), signing_key: "x" }), JSON.stringify({ ...JSON.parse(text), release_digest: "zz" })]) {
    writeFileSync(file, bad);
    assert.throws(() => new ServerTrustStore(file), ServerTrustError);
    assert.equal(readFileSync(file, "utf8"), bad, "the broken file is left exactly as it was");
  }
  writeFileSync(file, text);
  assert.equal(new ServerTrustStore(file).publicKey(), original.publicKey());
});

test("release epoch: the same bytes keep the epoch (repeated serving and restarts), changed bytes advance it, older bytes served again get a greater one", () => {
  const file = path.join(tmp(), "server-trust.json");
  const store = new ServerTrustStore(file);
  const a = store.envelope(MANIFEST);
  assert.equal(a.release_epoch, 1);
  assert.equal(store.envelope(MANIFEST).release_epoch, 1, "serving it again is not a new release");
  assert.equal(new ServerTrustStore(file).envelope(MANIFEST).release_epoch, 1, "a restart does not advance it");
  const other = Buffer.from('{"schema_version":2,"release":{"build_id":"b-2"}}\n');
  assert.equal(store.envelope(other).release_epoch, 2);
  const rollback = new ServerTrustStore(file).envelope(MANIFEST);
  assert.equal(rollback.release_epoch, 3, "an intentional rollback to older bytes is new metadata with a greater epoch, never a decrement");
  assert.equal(rollback.manifest, MANIFEST.toString("base64url"), "the manifest bytes inside are the ones given, untouched");
});

test("the envelope signature covers the epoch and the exact bytes and verifies with the public key only", () => {
  const store = new ServerTrustStore(path.join(tmp(), "server-trust.json"));
  const env = store.envelope(MANIFEST);
  const bytes = Buffer.from(env.manifest, "base64url");
  assert.deepEqual(bytes, MANIFEST);
  assert.equal(verifyReleaseEnvelope(store.publicKey(), env.release_epoch, bytes, env.signature), true);
  assert.equal(verifyReleaseEnvelope(store.publicKey(), env.release_epoch + 1, bytes, env.signature), false);
  assert.equal(verifyReleaseEnvelope(store.publicKey(), env.release_epoch, Buffer.from(`${MANIFEST}\n`), env.signature), false);
});

test("rotation: the old key signs the new one, the chain is retained and followed by a Client that pinned the first key, and it survives a restart", () => {
  const file = path.join(tmp(), "server-trust.json");
  const store = new ServerTrustStore(file);
  const first = store.publicKey();
  store.rotate();
  store.rotate();
  const reloaded = new ServerTrustStore(file);
  assert.notEqual(reloaded.publicKey(), first);
  const proof = reloaded.proof("welcome", newNonce(), newNonce());
  assert.equal(proof.server_rotations?.length, 2);
  assert.deepEqual(followTrustRotations(first, 0, proof.server_public_key, proof.server_rotations ?? []), { key: proof.server_public_key, generation: 2 });
  assert.equal(followTrustRotations(first, 0, proof.server_public_key, (proof.server_rotations ?? []).slice(1)), null, "a missing statement breaks the chain");
  for (let i = 0; i < MAX_RETAINED_ROTATIONS + 3; i++) reloaded.rotate();
  assert.equal(reloaded.proof("welcome", newNonce(), newNonce()).server_rotations?.length, MAX_RETAINED_ROTATIONS, "only the most recent statements are retained");
});

test("nothing observable carries the private key: proofs, envelopes and the public route never include it", () => {
  const file = path.join(tmp(), "server-trust.json");
  const store = new ServerTrustStore(file);
  const kept = JSON.parse(readFileSync(file, "utf8")) as { signing_key: string };
  const hidden = kept.signing_key;
  const observable = JSON.stringify([store.proof("welcome", newNonce(), newNonce()), store.envelope(MANIFEST), store.publicKey(), String(store), Object.keys(store)]);
  assert.ok(!observable.includes(hidden));
});

/** An artifact source holding only a manifest. */
const source = (manifest: Buffer | null): ArtifactSource => ({ manifest: () => manifest, artifact: () => null });
async function serveRelease(handler: ReturnType<typeof createReleaseHandler>) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

test("release routes: the envelope wraps the exact manifest bytes, the manifest route is unchanged, the trust key is public, and without a trust key or manifest there is no envelope", async () => {
  const trust = new ServerTrustStore(path.join(tmp(), "server-trust.json"));
  const s = await serveRelease(createReleaseHandler({ artifacts: source(MANIFEST), trust }));
  try {
    const plain = Buffer.from(await (await fetch(`${s.base}/release/manifest`)).arrayBuffer());
    assert.deepEqual(plain, MANIFEST, "installers and pre-change Clients still read the exact bytes");
    const env = (await (await fetch(`${s.base}/release/envelope`)).json()) as { release_epoch: number; manifest: string; signature: string };
    assert.deepEqual(Object.keys(env).sort(), ["manifest", "release_epoch", "signature"]);
    assert.deepEqual(Buffer.from(env.manifest, "base64url"), MANIFEST);
    assert.equal(verifyReleaseEnvelope(trust.publicKey(), env.release_epoch, MANIFEST, env.signature), true);
    assert.equal(((await (await fetch(`${s.base}/release/trust-key`)).json()) as { public_key: string }).public_key, trust.publicKey());
    assert.equal((await fetch(`${s.base}/release/envelope`, { method: "POST" })).status, 405);
  } finally {
    await s.close();
  }
  for (const [name, deps] of [["no trust key", { artifacts: source(MANIFEST) }], ["no manifest", { artifacts: source(null), trust }], ["no artifacts", { trust }]] as const) {
    const r = await serveRelease(createReleaseHandler(deps));
    try {
      assert.equal((await fetch(`${r.base}/release/envelope`)).status, 404, `${name}: envelope`);
    } finally {
      await r.close();
    }
  }
});

// ---- the handshake (ADR-0005 §3: challenge, then the Client's nonce only, then the Server proof, then the hello) ----
type Frame = { kind: string; nonce?: string; compatible?: boolean; error?: { code: string }; proof?: { server_public_key: string; server_signature: string } };
async function handshake(options: { trust: boolean; status?: "enabled" | "disabled"; privileged?: { granted: boolean; machine_uuid?: string } }) {
  const dir = tmp();
  const file = path.join(dir, "config.json");
  const machine = options.privileged?.machine_uuid ? { machine_uuid: options.privileged.machine_uuid } : {};
  writeFileSync(file, JSON.stringify({ mcp_bearer_sha256: hashCredential("mcp-marker-" + "Kd40"), clients: [{ client_id: "laptop", enabled: options.status !== "disabled", public_key: LAPTOP.publicKey, ...machine, projects: [{ project_id: "web", physical_root: "/srv/web", capabilities: { read: true, write: true, execute: true, privileged_execute: options.privileged?.granted === true } }] }] }));
  const config = new ServerConfigStore(file);
  config.loadInitial();
  const trust = new ServerTrustStore(path.join(dir, "server-trust.json"));
  const registry = new ClientConnectionRegistry({ config, serverBuild: "srv-1", isBuildCompatible: (b) => b.startsWith("ok-"), ...(options.trust ? { trust } : {}) });
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (socket, req) => registry.accept(socket, req.socket.remoteAddress));
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  const sockets: WebSocket[] = [];
  /**
   * Plays a Client: `steps(challenge)` returns the frames to send after the challenge, each either immediately or after the Server's next frame ("after_auth").
   * Resolves with every frame the Server sent once it admitted, refused or closed.
   */
  const connect = async (steps: (challenge: string) => { first: object; afterAuth?: object }) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on("error", () => undefined);
    let plan: ReturnType<typeof steps> | null = null;
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString()) as Frame;
      frames.push(f);
      if (f.kind === "challenge") {
        plan = steps(f.nonce!);
        ws.send(JSON.stringify(plan.first));
      } else if (f.kind === "server_auth" && plan?.afterAuth) ws.send(JSON.stringify(plan.afterAuth));
    });
    // An admitted session stays open, so the answer is complete once a welcome or reject arrived (and the policy that follows a welcome had a moment to), or the socket closed.
    await new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
      ws.on("message", (d) => (/"kind":"(welcome|reject)"/.test(d.toString()) ? setTimeout(resolve, 40) : undefined));
      setTimeout(resolve, 400);
    });
    return frames;
  };
  const stop = async () => {
    for (const ws of sockets) ws.terminate();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  };
  return { connect, trust, stop, registry };
}
/** A current Client's hello: its own nonce, and the signature over both nonces. */
const mutualHello = (nonce: string, clientNonce: string, extra: Record<string, unknown> = {}) => ({ ...signedHello(LAPTOP, "laptop", nonce, { client_build: "ok-1", client_nonce: clientNonce, ...extra }), signature: signClientAuth(LAPTOP.key, nonce, clientNonce, "laptop") });
const begin = (clientNonce: string) => ({ kind: "auth_begin", client_nonce: clientNonce });
/** The ordinary current flow: nonce only, then (after the Server proof) the hello. */
const current = (clientNonce: string, extra: Record<string, unknown> = {}) => (challenge: string) => ({ first: begin(clientNonce), afterAuth: mutualHello(challenge, clientNonce, extra) });

test("handshake: the Server proves itself over the Client's nonce BEFORE it learns who the Client is, and the admitted welcome carries a second, separate proof", async () => {
  const h = await handshake({ trust: true });
  try {
    const clientNonce = newNonce();
    let challenge = "";
    const frames = await h.connect((n) => ((challenge = n), current(clientNonce)(n)));
    assert.deepEqual(frames.map((f) => f.kind).slice(0, 3), ["challenge", "server_auth", "welcome"], "the order on the wire");
    const auth = frames.find((f) => f.kind === "server_auth")!;
    const welcome = frames.find((f) => f.kind === "welcome")!;
    assert.equal(auth.proof!.server_public_key, h.trust.publicKey());
    assert.equal(verifyServerAuth(auth.proof!.server_public_key, "auth", clientNonce, challenge, auth.proof!.server_signature), true);
    assert.equal(verifyServerAuth(auth.proof!.server_public_key, "welcome", clientNonce, challenge, auth.proof!.server_signature), false, "the auth signature is not a welcome");
    assert.equal(verifyServerAuth(welcome.proof!.server_public_key, "welcome", clientNonce, challenge, welcome.proof!.server_signature), true);
    assert.equal(verifyServerAuth(auth.proof!.server_public_key, "auth", newNonce(), challenge, auth.proof!.server_signature), false, "not valid for another client nonce");
  } finally {
    await h.stop();
  }
});

test("handshake: the Server answers a nonce-only frame with a proof and admits nobody on it", async () => {
  const h = await handshake({ trust: true });
  try {
    const frames = await h.connect(() => ({ first: begin(newNonce()) }));
    assert.deepEqual(frames.map((f) => f.kind), ["challenge", "server_auth"], "no welcome, no reject, no session: the Client has not identified itself");
  } finally {
    await h.stop();
  }
});

test("handshake: a refusal after the hello is signed too, as its own outcome", async () => {
  const h = await handshake({ trust: true, status: "disabled" });
  try {
    const clientNonce = newNonce();
    let challenge = "";
    const frames = await h.connect((n) => ((challenge = n), current(clientNonce)(n)));
    const reject = frames.find((f) => f.kind === "reject")!;
    assert.equal(reject.error?.code, "CLIENT_DISABLED");
    assert.equal(verifyServerAuth(reject.proof!.server_public_key, "reject:CLIENT_DISABLED", clientNonce, challenge, reject.proof!.server_signature), true);
  } finally {
    await h.stop();
  }
});

test("handshake: phase skipping and nonce swapping are refused: a hello without the nonce-only phase, with another nonce, or in the legacy form after it", async () => {
  const h = await handshake({ trust: true });
  try {
    const cases: [string, (challenge: string) => { first: object; afterAuth?: object }][] = [
      ["a current hello with no auth_begin before it", (n) => ({ first: mutualHello(n, newNonce()) })],
      ["a hello carrying another nonce than the one begun", (n) => ({ first: begin(newNonce()), afterAuth: mutualHello(n, newNonce()) })],
      ["the legacy hello (no nonce) after a begun handshake", (n) => ({ first: begin(newNonce()), afterAuth: signedHello(LAPTOP, "laptop", n, { client_build: "ok-1" }) })],
      ["a hello whose signature does not cover both nonces", (n) => { const cn = newNonce(); return { first: begin(cn), afterAuth: { ...mutualHello(n, cn), signature: signedHello(LAPTOP, "laptop", n).signature } }; }],
    ];
    for (const [name, plan] of cases) {
      const frames = await h.connect(plan);
      assert.equal(frames.find((f) => f.kind === "reject")?.error?.code, "AUTH_FAILED", name);
      assert.equal(frames.some((f) => f.kind === "welcome"), false, `${name}: never admitted`);
    }
  } finally {
    await h.stop();
  }
});

test("handshake: a second auth_begin, or one to a Server with no trust key, is refused without a proof", async () => {
  const h = await handshake({ trust: true });
  const bare = await handshake({ trust: false });
  try {
    const twice = await h.connect(() => ({ first: begin(newNonce()), afterAuth: begin(newNonce()) }));
    assert.equal(twice.filter((f) => f.kind === "server_auth").length, 1);
    assert.equal(twice.find((f) => f.kind === "reject")?.error?.code, "BAD_REQUEST");
    const noTrust = await bare.connect(() => ({ first: begin(newNonce()) }));
    assert.equal(noTrust.some((f) => f.kind === "server_auth"), false, "a Server that cannot prove itself never pretends to");
    assert.equal(noTrust.find((f) => f.kind === "reject")?.proof, undefined);
  } finally {
    await h.stop();
    await bare.stop();
  }
});

test("handshake: downgrade guard: a compatible Client that skips the new flow (legacy hello) is refused when the Server has a trust key", async () => {
  const h = await handshake({ trust: true });
  try {
    const frames = await h.connect((n) => ({ first: signedHello(LAPTOP, "laptop", n, { client_build: "ok-1" }) }));
    assert.equal(frames.find((f) => f.kind === "reject")?.error?.code, "AUTH_FAILED");
    assert.equal(frames.some((f) => f.kind === "welcome"), false);
  } finally {
    await h.stop();
  }
});

test("handshake: a pre-change Client (legacy hello, incompatible build, known and Enabled) still gets the management-only welcome it can parse: no proof, no policy", async () => {
  const h = await handshake({ trust: true });
  try {
    const frames = await h.connect((n) => ({ first: signedHello(LAPTOP, "laptop", n, { client_build: "old-9" }) }));
    const welcome = frames.find((f) => f.kind === "welcome");
    assert.ok(welcome, "it is admitted so it can be updated");
    assert.equal(welcome.proof, undefined, "a pre-change Client's strict schema would refuse an added field");
    assert.equal(frames.some((f) => f.kind === "policy_sync" || f.kind === "server_auth"), false);
  } finally {
    await h.stop();
  }
});

test("handshake: without a trust key (setup, tests) no proof is sent and the one-way handshake is unchanged", async () => {
  const h = await handshake({ trust: false });
  try {
    const frames = await h.connect((n) => ({ first: signedHello(LAPTOP, "laptop", n, { client_build: "ok-1" }) }));
    assert.equal(frames.find((f) => f.kind === "welcome")?.proof, undefined);
  } finally {
    await h.stop();
  }
});

test("runtime: the Server creates its trust key next to its config on first start and serves the same key after a restart", async () => {
  const base = tmp();
  const argv = ["--config", path.join(base, "private", "config.json"), "--proposal", path.join(base, "private", "proposal.json"), "--logs", path.join(base, "logs"), "--port", "0", "--admin-port", "0", "--build", "dev-1"];
  const keyOf = async () => {
    const server = await startServer(parseServerArgs(argv));
    try {
      return ((await (await fetch(`http://127.0.0.1:${server.port}/release/trust-key`)).json()) as { public_key: string }).public_key;
    } finally {
      await server.stop();
    }
  };
  const first = await keyOf();
  assert.equal(statSync(path.join(base, "private", "server-trust.json")).mode & 0o077, 0);
  assert.equal(await keyOf(), first, "the same key after a restart");
  void [IDLE, sha];
});

/** Makes every temp-file creation of the durable writer fail once, then restores it. */
function failNextPersist(): void {
  const realOpen = fs.openSync;
  const spy = mock.method(fs, "openSync", (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (String(p).endsWith(".tmp")) {
      spy.mock.restore();
      throw Object.assign(new Error("EIO persist"), { code: "EIO" });
    }
    return realOpen(p, flags, mode);
  });
}

test("a failed envelope persist publishes nothing: epoch, digest and file stay old, a later attempt succeeds", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "reach-trust-")), "trust.json");
  const store = new ServerTrustStore(file);
  const first = store.envelope(Buffer.from("manifest-1"));
  const onDisk = readFileSync(file, "utf8");
  failNextPersist();
  assert.throws(() => store.envelope(Buffer.from("manifest-2")), /EIO persist/);
  assert.equal(readFileSync(file, "utf8"), onDisk);
  assert.equal(store.envelope(Buffer.from("manifest-1")).release_epoch, first.release_epoch, "the old release is still current in memory");
  assert.equal(store.envelope(Buffer.from("manifest-2")).release_epoch, first.release_epoch + 1, "the next successful attempt advances once");
});

test("a failed rotate persist publishes nothing: key, generation and chain stay old", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "reach-trust-")), "trust.json");
  const store = new ServerTrustStore(file);
  const key = store.publicKey();
  const onDisk = readFileSync(file, "utf8");
  failNextPersist();
  assert.throws(() => store.rotate(), /EIO persist/);
  assert.equal(store.publicKey(), key);
  assert.equal(readFileSync(file, "utf8"), onDisk);
  assert.equal(JSON.parse(onDisk).rotation_generation, 0);
  const envelope = store.envelope(Buffer.from("m"));
  assert.equal(verifyReleaseEnvelope(key, envelope.release_epoch, Buffer.from("m"), envelope.signature), true, "signing still uses the old key");
  store.rotate();
  assert.notEqual(store.publicKey(), key);
  assert.equal(new ServerTrustStore(file).publicKey(), store.publicKey(), "a successful rotation is what restarts see");
});

/** A trust file after `rotations` real rotations, plus a helper that rewrites it and expects startup to refuse it. */
function rotatedTrust(rotations: number): { file: string; state: { rotation_generation: number; rotations: { generation: number; new_public_key: string; signature: string }[]; [k: string]: unknown } } {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "reach-trust-")), "trust.json");
  const store = new ServerTrustStore(file);
  for (let i = 0; i < rotations; i++) store.rotate();
  return { file, state: JSON.parse(readFileSync(file, "utf8")) };
}
function refusesAtStartup(file: string, state: unknown): void {
  writeFileSync(file, JSON.stringify(state));
  assert.throws(() => new ServerTrustStore(file), ServerTrustError);
}

test("persisted rotation chains that are valid load: none, full, and truncated to the retained bound", () => {
  for (const n of [0, 3, MAX_RETAINED_ROTATIONS + 2]) {
    const { file, state } = rotatedTrust(n);
    assert.equal(state.rotations.length, Math.min(n, MAX_RETAINED_ROTATIONS));
    assert.equal(new ServerTrustStore(file).publicKey(), new ServerTrustStore(file).publicKey());
  }
});

test("a truncated chain still verifies every link after the oldest retained one", () => {
  const { file, state } = rotatedTrust(MAX_RETAINED_ROTATIONS + 2);
  assert.equal(state.rotations[0]?.generation, 3, "generations 1-2 were truncated; statement 3 has no retained predecessor key");
  const forgedOldest = structuredClone(state);
  forgedOldest.rotations[0]!.signature = state.rotations[1]!.signature;
  writeFileSync(file, JSON.stringify(forgedOldest));
  assert.doesNotThrow(() => new ServerTrustStore(file), "the oldest retained signature is unverifiable by design");
  const forgedLater = structuredClone(state);
  forgedLater.rotations[5]!.signature = state.rotations[6]!.signature;
  refusesAtStartup(file, forgedLater);
});

test("malformed or inconsistent persisted rotations make startup fail closed", () => {
  const { file, state } = rotatedTrust(3);
  const variants: Array<(s: typeof state) => unknown> = [
    (s) => ({ ...s, rotations: [{ ...s.rotations[0], extra: 1 }, ...s.rotations.slice(1)] }),
    (s) => ({ ...s, rotations: [{ ...s.rotations[0], new_public_key: "not-a-key" }, ...s.rotations.slice(1)] }),
    (s) => ({ ...s, rotations: [{ ...s.rotations[0], signature: "@@" }, ...s.rotations.slice(1)] }),
    (s) => ({ ...s, rotations: Array.from({ length: MAX_RETAINED_ROTATIONS + 1 }, () => s.rotations[0]) }),
    (s) => ({ ...s, rotations: [s.rotations[1], s.rotations[0], s.rotations[2]] }),
    (s) => ({ ...s, rotations: [s.rotations[0], s.rotations[2]] }),
    (s) => ({ ...s, rotations: [s.rotations[0], s.rotations[0], s.rotations[2]] }),
    (s) => ({ ...s, rotation_generation: 4 }),
    (s) => ({ ...s, rotations: s.rotations.slice(0, 2) }),
    (s) => ({ ...s, rotations: [s.rotations[0], { ...s.rotations[1], signature: s.rotations[2]!.signature }, s.rotations[2]] }),
    (s) => ({ ...s, unknown_field: true }),
    (s) => ({ ...s, rotations: [] }),
  ];
  for (const variant of variants) refusesAtStartup(file, variant(state));
});

test("an unsafe trust path fails closed before the key is read, and nothing is repaired or regenerated", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "reach-trust-"));
  const file = path.join(dir, "trust.json");
  const key = new ServerTrustStore(file).publicKey();
  const original = readFileSync(file, "utf8");
  assert.equal(statSync(file).mode & 0o777, 0o600);

  fs.chmodSync(file, 0o644);
  assert.throws(() => new ServerTrustStore(file), ServerTrustError, "group/other readable");
  fs.chmodSync(file, 0o640);
  assert.throws(() => new ServerTrustStore(file), ServerTrustError, "group readable");
  assert.equal(statSync(file).mode & 0o777, 0o640, "never chmodded back");
  assert.equal(readFileSync(file, "utf8"), original, "never rewritten");
  fs.chmodSync(file, 0o600);
  assert.equal(new ServerTrustStore(file).publicKey(), key, "the same file loads once it is private");

  const link = path.join(dir, "link.json");
  fs.symlinkSync(file, link);
  assert.throws(() => new ServerTrustStore(link), ServerTrustError, "a symlink to a valid private file");
  const dangling = path.join(dir, "dangling.json");
  fs.symlinkSync(path.join(dir, "missing.json"), dangling);
  assert.throws(() => new ServerTrustStore(dangling), ServerTrustError, "a dangling symlink is not a missing file");
  assert.equal(fs.lstatSync(dangling).isSymbolicLink(), true, "never replaced");
  assert.equal(fs.existsSync(path.join(dir, "missing.json")), false, "never created through the link");

  const directory = path.join(dir, "dir.json");
  fs.mkdirSync(directory, { mode: 0o700 });
  assert.throws(() => new ServerTrustStore(directory), ServerTrustError, "a non-regular path");
});

// ---- privileged execution (ADR-0006): the Server is the only signer, only after the separate grant ----
const MACHINE = "3eb1bd43-9947-eb76-2998-e566ccc2e099";
type PrivilegedFrame = Frame & { request_id?: string; operation?: { op: string; command: string; timeout_ms?: number; cwd?: string }; privileged_authorization?: { expires_at_ms: number; signature: string } };

test("privileged: the routed request carries a Server signature over the exact tuple, bound to the Client's Machine UUID and the pinned timeout", async () => {
  const h = await handshake({ trust: true, privileged: { granted: true, machine_uuid: MACHINE } });
  try {
    const frames = (await h.connect(current(newNonce()))) as PrivilegedFrame[];
    void h.registry.route("laptop", "web", { op: "exec_run_privileged", command: "id -u" });
    for (let i = 0; i < 100 && !frames.some((f) => f.kind === "request"); i++) await new Promise((r) => setTimeout(r, 10));
    const request = frames.find((f) => f.kind === "request")!;
    const auth = request.privileged_authorization!;
    assert.equal(request.operation!.timeout_ms, RUNTIME_DEFAULTS.exec_default_timeout_ms, "the effective timeout is pinned into the operation");
    const claims = { request_id: request.request_id!, client_id: "laptop", machine_uuid: MACHINE, project_id: "web", physical_root: "/srv/web", command: "id -u", cwd: "", timeout_ms: request.operation!.timeout_ms!, expires_at_ms: auth.expires_at_ms };
    assert.equal(verifyPrivilegedExec(h.trust.publicKey(), claims, auth.signature), true);
    assert.ok(auth.expires_at_ms - Date.now() <= claims.timeout_ms + 60_000 + 1_000, "the authorization is short-lived");
  } finally {
    await h.stop();
  }
});

test("privileged: no grant, or no bound Machine UUID, is DENIED before anything is signed or sent; exec_run never carries an authorization", async () => {
  for (const privileged of [{ granted: false, machine_uuid: MACHINE }, { granted: true }]) {
    const h = await handshake({ trust: true, privileged });
    try {
      const frames = (await h.connect(current(newNonce()))) as PrivilegedFrame[];
      const refused = await h.registry.route("laptop", "web", { op: "exec_run_privileged", command: "id -u" });
      assert.equal(refused.ok ? "OK" : refused.error.code, "DENIED", JSON.stringify(privileged));
      void h.registry.route("laptop", "web", { op: "exec_run", command: "id -u" });
      for (let i = 0; i < 100 && !frames.some((f) => f.kind === "request"); i++) await new Promise((r) => setTimeout(r, 10));
      const sent = frames.filter((f) => f.kind === "request");
      assert.equal(sent.length, 1, "only the ordinary command was sent");
      assert.equal(sent[0]!.operation!.op, "exec_run");
      assert.equal(sent[0]!.privileged_authorization, undefined);
    } finally {
      await h.stop();
    }
  }
});
