import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConfigError, hashCredential, ServerConfigStore, uniqueDisplayName } from "../src/index.ts";
import { newIdentity } from "./identity-fixture.ts";
import { EffectiveProjectPolicy, POLICY_SYNC_MAX_PROJECTS, PolicySync, ProjectPolicyInput } from "@reach-mcp/shared/wire";
import { RUNTIME_DEFAULTS } from "@reach-mcp/shared/runtime-settings";

/** An editable view's client without the two read-only facts the edit schema does not accept. */
const editableClient = (view: object): Record<string, unknown> => {
  const client: Record<string, unknown> = { ...view };
  delete client["has_public_key"];
  delete client["pending"];
  return client;
};

const dir = mkdtempSync(path.join(tmpdir(), "reach-server-config-"));
const KEY_A = newIdentity();
const KEY_B = newIdentity();
const MARKER_A = KEY_A.publicKey;
const MARKER_B = KEY_B.publicKey;

const MCP = { mcp_bearer_sha256: hashCredential("mcp-marker-" + "Kd40") };
const project = (id: string, root: string, extra: object = {}) => ({ project_id: id, physical_root: root, capabilities: { read: true, write: false, execute: false }, ...extra });
const client = (id: string, key: string | null, projects: object[], extra: object = {}) => ({
  client_id: id,
  enabled: true,
  ...(key ? { public_key: key } : {}),
  projects,
  ...extra,
});
const valid = () => ({
  mcp_bearer_sha256: hashCredential("mcp-marker-" + "Kd40"),
  clients: [
    client("laptop", MARKER_A, [project("web", "/srv/web", { capabilities: { read: true, write: true, execute: false }, writable_globs: ["docs/**"], deny_globs: ["*.key"], limits: { maxReadLines: 100 } }), project("api", "C:\\work\\api")], { display_name: "Work laptop" }),
    client("desktop", MARKER_B, [project("web", "/home/u/web")]),
  ],
});
let n = 0;
const write = (config: unknown, raw?: string): string => {
  const file = path.join(dir, `config-${n++}.json`);
  writeFileSync(file, raw ?? JSON.stringify(config));
  return file;
};
const problems = (fn: () => void): string => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ConfigError, "a ConfigError, not a raw exception");
    return err.problems.join(" | ");
  }
  return "";
};
const load = (config: unknown, raw?: string) => problems(() => new ServerConfigStore(write(config, raw)).loadInitial());

test("capabilities: legacy mode normalizes once, keeps every restriction, never grants Execute, and persists only the canonical form", () => {
  const rules = { writable_globs: ["docs/**"], deny_globs: ["*.key"], allow_globs: [".env"], limits: { maxReadLines: 10 } };
  const base = { project_id: "web", physical_root: "/srv/web" };
  for (const [mode, write] of [["read_only", false], ["read_write", true]] as const) {
    const canonical = { ...base, ...rules, capabilities: { read: true, write, execute: false, privileged_execute: false } };
    assert.deepEqual(ProjectPolicyInput.parse({ ...base, ...rules, mode }), canonical);
    assert.deepEqual(ProjectPolicyInput.parse(canonical), canonical, "idempotent");
  }
  const capabilities = { read: true, write: false, execute: false };
  for (const bad of [{ ...base, mode: "read_write", capabilities }, { ...base, mode: "admin" }, { ...base, capabilities: { read: true, write: true } }, { ...base, capabilities: { ...capabilities, execute: "yes" } }, base]) {
    assert.equal(ProjectPolicyInput.safeParse(bad).success, false);
  }
  assert.equal(EffectiveProjectPolicy.safeParse({ ...base, mode: "read_only" }).success, false, "the wire takes only the canonical form");

  const file = path.join(mkdtempSync(path.join(tmpdir(), "reach-caps-")), "config.json");
  const store = new ServerConfigStore(file);
  const config = (project: object) => ({ mcp_bearer_sha256: "0".repeat(64), clients: [{ client_id: "laptop", enabled: false, projects: [project] }] });
  store.activateCandidate(config({ ...base, ...rules, mode: "read_write" }));
  const persisted = readFileSync(file, "utf8");
  assert.ok(!persisted.includes('"mode"') && persisted.includes('"capabilities"'));
  assert.throws(() => store.activateCandidate(config({ ...base, mode: "read_only", capabilities })), ConfigError);
  assert.equal(readFileSync(file, "utf8"), persisted, "a refused candidate persists nothing");
  assert.equal(store.snapshot().clients[0]?.projects[0]?.capabilities.write, true);
});

test("a valid file loads; the same project name under two Clients is allowed; roots are not checked on this host", () => {
  const store = new ServerConfigStore(write(valid()));
  store.loadInitial();
  assert.equal(store.isActive(), true);
  assert.deepEqual(store.snapshot().clients.map((c) => [c.client_id, c.projects.map((p) => p.project_id)]), [["laptop", ["web", "api"]], ["desktop", ["web"]]]);
});

test("trusted proxies: legacy config defaults disabled; IP/CIDR edits persist, match only direct peers, and invalid entries are refused", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  assert.deepEqual(store.editableView().trusted_proxies, []);
  assert.equal(store.isTrustedProxy("203.0.113.7"), false);
  const clients = store.editableView().clients.map(editableClient);
  store.applyEdit({ clients, trusted_proxies: ["203.0.113.7", "198.51.100.0/24"] });
  assert.deepEqual(store.editableView().trusted_proxies, ["203.0.113.7", "198.51.100.0/24"]);
  assert.equal(store.isTrustedProxy("203.0.113.7"), true);
  assert.equal(store.isTrustedProxy("198.51.100.88"), true);
  assert.equal(store.isTrustedProxy("198.51.101.1"), false);
  const reloaded = new ServerConfigStore(file);
  reloaded.loadInitial();
  assert.deepEqual(reloaded.editableView().trusted_proxies, ["203.0.113.7", "198.51.100.0/24"]);
  assert.throws(() => store.applyEdit({ clients, trusted_proxies: ["proxy.example"] }), ConfigError);
  assert.deepEqual(store.editableView().trusted_proxies, ["203.0.113.7", "198.51.100.0/24"], "a refused edit changes nothing");
});

test("the per-Client project capacity is the shared PolicySync bound: exactly that many load, one more is refused", () => {
  const many = (count: number) => ({ ...MCP, clients: [client("laptop", MARKER_A, Array.from({ length: count }, (_, i) => project(`p${i}`, `/srv/p${i}`)))] });
  assert.equal(load(many(POLICY_SYNC_MAX_PROJECTS)), "");
  assert.notEqual(load(many(POLICY_SYNC_MAX_PROJECTS + 1)), "");
});

test("strictness: unknown keys, malformed JSON, bad ids, relative roots, bad modes, globs, limits and digests are refused", () => {
  const base = valid();
  const withClient = (patch: object) => ({ ...MCP, clients: [{ ...base.clients[0], ...patch }] });
  const withProject = (patch: object) => ({ ...MCP, clients: [{ ...base.clients[0], projects: [{ ...(base.clients[0]!.projects[0] as object), ...patch }] }] });
  assert.match(load(null, "{ not json"), /not valid JSON/);
  assert.ok(load({ ...base, extra: 1 }));
  assert.ok(load(withClient({ extra: 1 })));
  assert.ok(load(withClient({ client_id: "" })));
  assert.ok(load(withClient({ client_id: "a\u0001b" })));
  assert.ok(load(withClient({ public_key: "ABC" })));
  assert.ok(load(withClient({ public_key: MARKER_A + "x" })), "a public key is exactly 32 bytes of base64url");
  assert.ok(load(withClient({ credential_sha256: "a".repeat(64) })), "the shared credential digest field no longer exists");
  assert.ok(load(withClient({ enabled: "yes" })));
  assert.ok(load(withProject({ physical_root: "relative/path" })));
  assert.ok(load(withProject({ mode: "admin" })));
  assert.ok(load(withProject({ deny_globs: [""] })));
  assert.ok(load(withProject({ limits: { maxReadLines: 0 } })));
  assert.ok(load(withProject({ unknown: true })));
  assert.ok(load({ clients: "none" }));
});

test("uniqueness: duplicate client_id and duplicate project_id inside a Client are refused", () => {
  const base = valid();
  assert.match(load({ ...MCP, clients: [base.clients[0], { ...base.clients[1], client_id: "laptop" }] }), /duplicate client_id/);
  assert.match(load({ ...MCP, clients: [client("c", MARKER_A, [project("p", "/a"), project("p", "/b")])] }), /duplicate project_id within a client/);
});

test("an enabled Client needs a public key and keys are unique; a disabled one may keep or lack it", () => {
  assert.match(load({ ...MCP, clients: [client("c", null, [])] }), /needs a public key/);
  assert.match(load({ ...MCP, clients: [client("a", MARKER_A, []), client("b", MARKER_A, [])] }), /duplicate public key/);
  assert.equal(load({ ...MCP, clients: [client("c", null, [], { enabled: false })] }), "");
  assert.equal(load({ ...MCP, clients: [client("c", MARKER_A, [], { enabled: false })] }), "");
});

test("initial load failure leaves nothing active", () => {
  const store = new ServerConfigStore(write(null, "{ broken"));
  assert.throws(() => store.loadInitial(), ConfigError);
  assert.equal(store.isActive(), false);
  assert.throws(() => store.snapshot(), ConfigError);
  assert.throws(() => new ServerConfigStore(path.join(dir, "missing.json")).loadInitial(), ConfigError);
});

test("an invalid reload keeps the previous snapshot exactly; a valid reload replaces everything, including removals", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  const before = JSON.stringify(store.snapshot());
  const policiesBefore = JSON.stringify(store.effectivePoliciesFor("laptop"));
  writeFileSync(file, "{ truncated");
  assert.throws(() => store.reload(), ConfigError);
  writeFileSync(file, JSON.stringify({ ...MCP, clients: [client("laptop", MARKER_A, [project("web", "/srv/web"), project("web", "/dup")])] }));
  assert.throws(() => store.reload(), ConfigError);
  assert.equal(JSON.stringify(store.snapshot()), before, "the last good snapshot is untouched");
  assert.equal(JSON.stringify(store.effectivePoliciesFor("laptop")), policiesBefore);
  assert.match(readFileSync(file, "utf8"), /web.*dup/s, "the file is never rewritten or repaired");
  writeFileSync(file, JSON.stringify({ ...MCP, clients: [client("laptop", MARKER_A, [project("only", "/srv/only")])] }));
  store.reload();
  assert.deepEqual(store.snapshot().clients.map((c) => c.client_id), ["laptop"], "desktop was removed");
  assert.deepEqual(store.effectivePoliciesFor("laptop")?.map((p) => p.project_id), ["only"]);
  assert.equal(store.effectivePoliciesFor("desktop"), null);
});

test("effective policies are shared-valid, carry only operational fields, and exist only for an enabled registered Client", () => {
  const store = new ServerConfigStore(write({ ...MCP, clients: [...valid().clients, client("off", newIdentity().publicKey, [project("p", "/x")], { enabled: false })] }));
  store.loadInitial();
  const policies = store.effectivePoliciesFor("laptop")!;
  assert.equal(PolicySync.safeParse({ kind: "policy_sync", policies }).success, true);
  assert.deepEqual(policies[0], { project_id: "web", physical_root: "/srv/web", capabilities: { read: true, write: true, execute: false, privileged_execute: false }, writable_globs: ["docs/**"], deny_globs: ["*.key"], limits: { maxReadLines: 100 } });
  const text = JSON.stringify(policies);
  assert.ok(!text.includes("public_key") && !text.includes("display_name") && !text.includes("Work laptop"));
  assert.equal(store.effectivePoliciesFor("off"), null, "disabled");
  assert.equal(store.effectivePoliciesFor("nobody"), null, "unknown");
  assert.equal(store.admissionOf("nobody"), null);
  assert.equal(store.admissionOf("laptop")?.publicKey, MARKER_A);
  policies[0]!.capabilities.write = false;
  assert.equal(store.effectivePoliciesFor("laptop")![0]!.capabilities.write, true, "callers get copies");
});

test("keys: no public key appears in the public snapshot, and the file holds a public key but never a private one", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  const publicText = JSON.stringify(store.snapshot());
  for (const secret of [MARKER_A, MARKER_B, "public_key", "credential_sha256"]) assert.ok(!publicText.includes(secret), "public snapshot is free of key material");
  assert.ok(!readFileSync(file, "utf8").includes(KEY_A.privateKey), "the file never holds a private key");
  writeFileSync(file, JSON.stringify({ ...MCP, clients: [client("c", MARKER_A, [], { public_key: MARKER_A + "!" })] }));
  const message = problems(() => store.reload());
  assert.ok(message && !message.includes(MARKER_A), "errors never echo values");
});

test("the config module holds no network, session, watcher, database or UI code", () => {
  const src = path.join(import.meta.dirname, "..", "src");
  const text = readFileSync(path.join(src, "config.ts"), "utf8");
  assert.ok(!/node:(net|http|https|tls|dgram|child_process)\b|\bws\b|fs\.watch|\bwatch\(|sqlite|yaml/i.test(text));
  assert.ok(!/\/reach\/|reach-private/.test(text), "no hardcoded private path");
});

test("the MCP bearer digest is required and strict, stays out of the public snapshot, and is exposed only through its accessor", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  assert.equal(store.mcpBearerDigest(), valid().mcp_bearer_sha256);
  assert.ok(!JSON.stringify(store.snapshot()).includes("mcp_bearer"), "not in the public view");
  assert.match(load({ clients: [] }), /mcp_bearer_sha256/);
  assert.ok(load({ ...MCP, mcp_bearer_sha256: "ABC", clients: [] }));
  writeFileSync(file, JSON.stringify({ clients: [] }));
  assert.throws(() => store.reload(), ConfigError);
  assert.equal(store.mcpBearerDigest(), valid().mcp_bearer_sha256, "a bad reload keeps the previous digest");
});

test("activateCandidate: the first activation creates the file, activates it, and a fresh store loads it", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "reach-activate-")), "nested", "config.json");
  const store = new ServerConfigStore(file);
  assert.equal(store.isActive(), false);
  store.activateCandidate(valid());
  assert.equal(store.isActive(), true);
  const fresh = new ServerConfigStore(file);
  fresh.loadInitial();
  assert.deepEqual(fresh.snapshot(), store.snapshot());
  assert.equal(statSync(file).mode & 0o077, 0, "the file is private to its owner");
});

test("activateCandidate: an invalid candidate changes neither the file nor the active snapshot", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  const before = readFileSync(file, "utf8");
  const bad = { ...valid(), clients: [client("x", null, [])] };
  assert.throws(() => store.activateCandidate(bad), ConfigError);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(store.snapshot().clients.length, 2);
});

test("activateCandidate: a failed write leaves the previous active snapshot intact and names no path", () => {
  const own = mkdtempSync(path.join(tmpdir(), "reach-failwrite-"));
  const file = path.join(own, "config.json");
  writeFileSync(file, JSON.stringify(valid()));
  const store = new ServerConfigStore(file);
  store.loadInitial();
  rmSync(own, { recursive: true });
  writeFileSync(own, "a file where the directory was"); // the write can no longer succeed
  const other = { ...valid(), clients: [client("solo", MARKER_A, [project("p", "/srv/p")])] };
  assert.throws(() => store.activateCandidate(other), (e: unknown) => e instanceof ConfigError && !e.message.includes(file));
  assert.equal(store.snapshot().clients.length, 2, "no partial active change");
});

test("applyEdit: keeps stored public keys by client_id, hashes a new bearer, and never returns a key or the plaintext", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  const bearer = "new-bearer-" + "Qr72Hs9x";
  const edit = { mcp_bearer: bearer, clients: store.snapshot().clients.map((c) => ({ ...c, display_name: "renamed" })) };
  store.applyEdit(edit);
  assert.equal(store.admissionOf("laptop")?.publicKey, MARKER_A, "public key carried over");
  assert.equal(store.mcpBearerDigest(), hashCredential(bearer));
  const stored = readFileSync(file, "utf8");
  assert.ok(!stored.includes(bearer), "the plaintext is never persisted");
  const view = JSON.stringify(store.editableView());
  assert.ok(!view.includes(MARKER_A) && !view.includes("sha256"), "the editable view carries no key");
  assert.equal(store.editableView().clients[0]?.has_public_key, true);
  assert.throws(() => store.applyEdit({ clients: [] , extra: 1 }), ConfigError);
});

test("applyEdit: the first configuration needs a bearer, and validation errors never echo a submitted secret", () => {
  const store = new ServerConfigStore(path.join(mkdtempSync(path.join(tmpdir(), "reach-first-")), "config.json"));
  assert.throws(() => store.applyEdit({ clients: [] }), (e: unknown) => e instanceof ConfigError && e.problems[0]?.startsWith("mcp_bearer"));
  const secret = "short secret";
  assert.throws(() => store.applyEdit({ mcp_bearer: secret, clients: [] }), (e: unknown) => e instanceof ConfigError && !e.message.includes(secret));
  assert.equal(store.isActive(), false);
  store.applyEdit({ mcp_bearer: "first-bearer-" + "Lk90Zt", clients: [] });
  assert.equal(store.isActive(), true);
});

test("auto_update: legacy configs load OFF, new Pending Clients are ON, an edit that omits it keeps it, true and false round-trip through applyEdit and a fresh reload, and a non-boolean is refused", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  assert.deepEqual(store.editableView().clients.map((c) => c.auto_update), [false, false], "a config written without the field loads OFF");
  store.registerPendingClient("newbox", newIdentity().publicKey);
  assert.equal(store.editableView().clients.find((c) => c.client_id === "newbox")?.auto_update, true, "a new Pending Client is ON");
  const omitting = () => store.snapshot().clients.map(({ client_id, display_name, enabled, projects }) => ({ client_id, ...(display_name ? { display_name } : {}), enabled, projects }));
  const policies = () => store.editableView().clients.map((c) => c.auto_update);
  assert.deepEqual(store.validateEdit({ clients: omitting() }).clients.map((c) => "auto_update" in c), [false, false, false], "omission survives parsing");
  store.applyEdit({ clients: omitting() });
  assert.deepEqual(policies(), [false, false, true], "an edit that omits the field keeps every stored value, ON and OFF");
  const flip = (id: string, auto_update: boolean) => store.applyEdit({ clients: store.snapshot().clients.map((c) => (c.client_id === id ? { ...c, auto_update } : c)) });
  flip("laptop", true);
  const reloaded = new ServerConfigStore(file);
  reloaded.loadInitial();
  assert.deepEqual(reloaded.editableView().clients.map((c) => [c.client_id, c.auto_update]), [["laptop", true], ["desktop", false], ["newbox", true]], "the stored value survives a fresh reload and touches only that Client");
  assert.equal(reloaded.admissionOf("laptop")?.publicKey, MARKER_A, "keys are kept by the edit");
  flip("laptop", false);
  assert.equal(store.editableView().clients[0]?.auto_update, false);
  assert.match(load({ ...valid(), clients: [{ ...valid().clients[0], auto_update: "yes" }] }), /auto_update/);
});

test("registerPendingClient: one atomic write of a new Pending Client with its public key, no project and no access; known ids and reused keys are refused", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  const fresh = newIdentity();
  store.registerPendingClient("newbox", fresh.publicKey, "New box");
  assert.deepEqual(store.admissionOf("newbox"), { status: "pending", publicKey: fresh.publicKey, nextPublicKey: null, machineUuid: null }, "the key is known in every status");
  assert.equal(store.effectivePoliciesFor("newbox"), null, "Pending has no operational access");
  const stored = readFileSync(file, "utf8");
  assert.ok(stored.includes(fresh.publicKey) && !stored.includes(fresh.privateKey));
  assert.throws(() => store.registerPendingClient("newbox", newIdentity().publicKey), ConfigError, "a known client_id is never registered again");
  assert.throws(() => store.registerPendingClient("other", fresh.publicKey), ConfigError, "a registered public key cannot register a second id");
  assert.equal(store.admissionOf("other"), null);
  assert.equal(store.snapshot().clients.length, 3, "the failed registrations changed nothing");
});

test("lifecycle: Enable authorizes the same identity, Disable keeps identity, key and projects, and replacing a key is one atomic write that frees the old one", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  const fresh = newIdentity();
  store.registerPendingClient("newbox", fresh.publicKey);
  assert.equal(store.clientSummaries().find((c) => c.client_id === "newbox")?.status, "pending");
  store.setClientEnabled("newbox", true);
  assert.deepEqual(store.effectivePoliciesFor("newbox"), [], "Enabled: authorized, no project yet");
  assert.equal(store.clientSummaries().find((c) => c.client_id === "newbox")?.status, "enabled");
  store.setClientEnabled("newbox", false);
  assert.equal(store.clientSummaries().find((c) => c.client_id === "newbox")?.status, "disabled", "a human decision ends Pending");
  assert.equal(store.admissionOf("newbox")?.publicKey, fresh.publicKey, "Disable keeps the identity");
  store.setClientEnabled("laptop", false);
  store.setClientEnabled("laptop", true);
  assert.equal(store.effectivePoliciesFor("laptop")?.length, 2, "re-enable restores the same identity and projects");
  const next = newIdentity();
  store.stageClientPublicKey("newbox", next.publicKey);
  assert.deepEqual([store.admissionOf("newbox")?.publicKey, store.admissionOf("newbox")?.nextPublicKey], [fresh.publicKey, next.publicKey], "staging keeps the valid key");
  assert.ok(readFileSync(file, "utf8").includes(fresh.publicKey), "the old key stays on disk until the proof");
  assert.ok(!JSON.stringify(store.editableView()).includes(next.publicKey), "a staged key is never shown");
  store.applyEdit({ clients: store.snapshot().clients });
  assert.equal(store.admissionOf("newbox")?.nextPublicKey, next.publicKey, "a human edit keeps the staged key");
  assert.throws(() => store.stageClientPublicKey("newbox", MARKER_A), ConfigError, "a key already registered cannot be taken");
  assert.throws(() => store.stageClientPublicKey("newbox", fresh.publicKey), ConfigError, "the staged key differs from the current one");
  store.promoteClientPublicKey("newbox");
  assert.deepEqual([store.admissionOf("newbox")?.publicKey, store.admissionOf("newbox")?.nextPublicKey], [next.publicKey, null]);
  assert.ok(!readFileSync(file, "utf8").includes(fresh.publicKey), "the old key is gone from the file after the proof");
  assert.throws(() => store.setClientEnabled("nobody", true), ConfigError);
  assert.throws(() => store.stageClientPublicKey("nobody", next.publicKey), ConfigError);
  const summary = JSON.stringify(store.clientSummaries());
  assert.ok(!summary.includes(next.publicKey) && !summary.includes(MARKER_A), "a summary never carries a public key");
  assert.match(store.clientSummaries()[0]!.fingerprint!, /^ed25519:[0-9a-f]{64}$/);
});

test("logging settings: defaults when omitted, bounded, editable through the one owner and persisted", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  assert.deepEqual(store.loggingSettings(), { max_bytes: 10 * 1024 * 1024, retention_days: 5, level: "RUNNING" }, "defaults while inactive");
  store.loadInitial();
  assert.deepEqual(store.loggingSettings(), { max_bytes: 10 * 1024 * 1024, retention_days: 5, level: "RUNNING" }, "defaults when the file omits them");
  for (const bad of [{ max_bytes: 10, retention_days: 5 }, { max_bytes: 2048, retention_days: 0 }, { max_bytes: 2048, retention_days: 366 }, { max_bytes: 2048.5, retention_days: 5 }, { max_bytes: 2048, retention_days: 5, extra: 1 }]) {
    assert.throws(() => store.applyEdit({ logging: bad, clients: store.snapshot().clients }), ConfigError);
  }
  store.applyEdit({ logging: { max_bytes: 4096, retention_days: 9 }, clients: store.snapshot().clients });
  assert.deepEqual(store.loggingSettings(), { max_bytes: 4096, retention_days: 9, level: "RUNNING" });
  assert.deepEqual(store.editableView().logging, { max_bytes: 4096, retention_days: 9, level: "RUNNING" });
  const fresh = new ServerConfigStore(file);
  fresh.loadInitial();
  assert.deepEqual(fresh.loggingSettings(), { max_bytes: 4096, retention_days: 9, level: "RUNNING" }, "persisted");
  store.applyEdit({ clients: store.snapshot().clients });
  assert.deepEqual(store.loggingSettings(), { max_bytes: 4096, retention_days: 9, level: "RUNNING" }, "an edit without logging keeps it");
  assert.equal("logging" in store.validateEdit({ clients: store.snapshot().clients }), false, "an AI proposal carries no logging settings");
  assert.throws(() => store.validateEdit({ logging: { max_bytes: 4096, retention_days: 9 }, clients: [] }), ConfigError);
});

test("setClientDisplayName: rename persists and reloads, changes only the label, accepts duplicates and the 1 and 100 boundaries, refuses blank, over-long and unknown", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  const fresh = newIdentity();
  store.registerPendingClient("newbox", fresh.publicKey);
  const before = store.snapshot().clients.find((c) => c.client_id === "newbox")!;
  store.setClientDisplayName("newbox", "  Build box  ");
  const after = store.snapshot().clients.find((c) => c.client_id === "newbox")!;
  assert.deepEqual({ ...after, display_name: undefined }, { ...before, display_name: undefined }, "id, status, key and projects are untouched");
  assert.equal(after.display_name, "Build box");
  assert.equal(store.admissionOf("newbox")?.status, "pending", "a Pending Client stays Pending");
  const reloaded = new ServerConfigStore(file);
  reloaded.loadInitial();
  assert.equal(reloaded.clientSummaries().find((c) => c.client_id === "newbox")?.display_name, "Build box", "the rename survives a reload");
  store.setClientDisplayName("laptop", "Build box");
  assert.equal(store.clientSummaries().filter((c) => c.display_name === "Build box").length, 2, "duplicate names on distinct ids are valid");
  store.setClientDisplayName("newbox", "x");
  store.setClientDisplayName("newbox", "y".repeat(100));
  for (const bad of ["", "   ", "z".repeat(101)]) assert.throws(() => store.setClientDisplayName("newbox", bad), ConfigError, `"${bad.slice(0, 5)}" is refused`);
  assert.throws(() => store.setClientDisplayName("nobody", "Name"), ConfigError, "an unknown client is refused");
  assert.equal(store.clientSummaries().find((c) => c.client_id === "newbox")?.display_name, "y".repeat(100), "refusals changed nothing");
  store.stageClientPublicKey("newbox", newIdentity().publicKey);
  store.promoteClientPublicKey("newbox");
  assert.equal(store.clientSummaries().find((c) => c.client_id === "newbox")?.display_name, "y".repeat(100), "key rotation keeps the name");
});

test("a config without display_name stays valid and its summary has no name", () => {
  const store = new ServerConfigStore(write(valid()));
  store.loadInitial();
  assert.ok(store.clientSummaries().some((c) => c.display_name === undefined), "UUID is the fallback shown by the UI");
});

test("friendly names: a colliding hostname becomes name-1, name-2 deterministically and a free one is kept; the name is never identity", () => {
  assert.equal(uniqueDisplayName("studio", []), "studio");
  assert.equal(uniqueDisplayName("studio", ["studio", undefined]), "studio-1");
  assert.equal(uniqueDisplayName("studio", ["studio", "studio-1"]), "studio-2");
  assert.equal(uniqueDisplayName("studio", ["studio-1"]), "studio", "the base is used while it is free");
  assert.ok(uniqueDisplayName("h".repeat(100), ["h".repeat(100)]).length <= 100);
  const store = new ServerConfigStore(write(valid()));
  store.loadInitial();
  store.registerPendingClient("m1", newIdentity().publicKey, "studio");
  store.registerPendingClient("m2", newIdentity().publicKey, "studio");
  store.registerPendingClient("m3", newIdentity().publicKey, "studio");
  assert.deepEqual(store.snapshot().clients.filter((c) => c.client_id.startsWith("m")).map((c) => [c.client_id, c.display_name]), [["m1", "studio"], ["m2", "studio-1"], ["m3", "studio-2"]]);
});

test("machine_uuid is server-owned: unique across Clients, kept through a human edit, absent from the editable view, and bound only once to a known Client", () => {
  const store = new ServerConfigStore(write(valid()));
  store.loadInitial();
  const m = "3eb1bd43-9947-eb76-2998-e566ccc2e099";
  store.registerPendingClient("m1", newIdentity().publicKey, "box", m);
  assert.throws(() => store.registerPendingClient("m2", newIdentity().publicKey, "box", m), ConfigError, "one logical Client per machine");
  assert.equal(store.admissionOf("m2"), null);
  store.registerPendingClient("legacy", newIdentity().publicKey, "old");
  assert.throws(() => store.bindMachineUuid("legacy", m), ConfigError, "a machine already bound to another Client");
  store.bindMachineUuid("legacy", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  assert.equal(store.admissionOf("legacy")!.machineUuid, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  const view = JSON.stringify(store.editableView());
  assert.ok(!view.includes(m), "the editable view does not carry it");
  store.applyEdit({ clients: store.editableView().clients.map(editableClient) });
  assert.equal(store.admissionOf("m1")!.machineUuid, m, "a human edit keeps the binding");
  assert.throws(() => store.bindMachineUuid("ghost", m), ConfigError);
});

test("runtime knobs: absent config yields the canonical defaults; applyEdit persists an override and a fresh store reloads it; the view exposes it and keeps server-owned fields out", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  assert.deepEqual(store.runtimeSettings(), RUNTIME_DEFAULTS, "before any config is active");
  store.loadInitial();
  assert.deepEqual(store.runtimeSettings(), RUNTIME_DEFAULTS, "a config without a runtime section");
  store.registerPendingClient("m1", newIdentity().publicKey, "box", "3eb1bd43-9947-eb76-2998-e566ccc2e099");
  const override = { ...RUNTIME_DEFAULTS, heartbeat_interval_ms: 20_000, stale_ms: 70_000, admin_autosave_debounce_ms: 800 };
  const view = store.editableView();
  store.applyEdit({ runtime: override, clients: view.clients.map(editableClient) });
  assert.deepEqual(store.runtimeSettings(), override);
  assert.deepEqual(store.editableView().runtime, override);
  const reloaded = new ServerConfigStore(file);
  reloaded.loadInitial();
  assert.deepEqual(reloaded.runtimeSettings(), override, "persisted across restart");
  assert.equal(reloaded.admissionOf("m1")!.machineUuid, "3eb1bd43-9947-eb76-2998-e566ccc2e099", "server-owned fields survive a runtime edit");
  assert.ok(!JSON.stringify(store.editableView()).includes("3eb1bd43"));
  store.applyEdit({ clients: store.editableView().clients.map(editableClient) });
  assert.deepEqual(store.runtimeSettings(), override, "an edit without a runtime section keeps the current one");
});

test("Client logging and Server logging are edited and persisted independently", () => {
  const file = write(valid());
  const store = new ServerConfigStore(file);
  store.loadInitial();
  const server = store.loggingSettings();
  const clients = () => store.editableView().clients.map(editableClient);
  store.applyEdit({ client_logging: { level: "DEBUG", retention_days: 9 }, clients: clients() });
  assert.deepEqual(store.loggingSettings(), server);
  store.applyEdit({ logging: { level: "ERROR" }, clients: clients() });
  const reloaded = new ServerConfigStore(file);
  reloaded.loadInitial();
  assert.deepEqual([reloaded.loggingSettings().level, reloaded.clientLoggingSettings().level, reloaded.clientLoggingSettings().retention_days], ["ERROR", "DEBUG", 9]);
});

test("runtime knobs: invalid ranges and unknown fields fail validation and change nothing; an AI proposal can never carry them", () => {
  const store = new ServerConfigStore(write(valid()));
  store.loadInitial();
  const clients = store.editableView().clients.map(editableClient);
  for (const runtime of [{ heartbeat_interval_ms: 5 }, { stale_ms: 1 }, { nope: 1 }, { heartbeat_interval_ms: 60_000, stale_ms: 60_000 }]) {
    assert.throws(() => store.applyEdit({ runtime, clients }), ConfigError);
  }
  assert.deepEqual(store.runtimeSettings(), RUNTIME_DEFAULTS);
  assert.throws(() => store.validateEdit({ runtime: { ...RUNTIME_DEFAULTS, stale_ms: 100_000 }, clients }), ConfigError, "proposals are strict: no runtime field");
});

test("explicit Access Rules: the same glob allowed and denied in one project is refused, distinct rules and old configs without allow_globs load", () => {
  const conflict = valid() as { clients: { projects: Record<string, unknown>[] }[] };
  conflict.clients[0]!.projects[0] = { ...conflict.clients[0]!.projects[0]!, deny_globs: ["a/**"], allow_globs: ["a/**"] };
  const refused = new ServerConfigStore(write(conflict));
  assert.throws(() => refused.loadInitial(), (e: unknown) => e instanceof ConfigError && /conflicting explicit rules/.test(e.problems.join(" ")));
  const fine = valid() as { clients: { projects: Record<string, unknown>[] }[] };
  fine.clients[0]!.projects[0] = { ...fine.clients[0]!.projects[0]!, deny_globs: ["a/**"], allow_globs: ["b/**", ".env"] };
  const ok = new ServerConfigStore(write(fine));
  ok.loadInitial();
  assert.deepEqual(ok.effectivePoliciesFor(ok.snapshot().clients[0]!.client_id)?.[0]?.allow_globs, ["b/**", ".env"], "the effective policy carries the explicit allow rules to the Client");
  const old = new ServerConfigStore(write(valid()));
  old.loadInitial();
  assert.equal(old.effectivePoliciesFor(old.snapshot().clients[0]!.client_id)?.[0]?.allow_globs, undefined);
});
