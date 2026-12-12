// The STAGING regression suite against a REAL Server composition (packages/server startServer: Admin plane, service plane, log files) on loopback, with the real Client transport:
// the suite passes against a correct Server, leaves nothing behind, and each blocking case fails when the behavior it guards regresses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startServer } from "../packages/server/src/runtime.ts";
import { hashCredential } from "../packages/server/src/index.ts";
import { cases } from "../scripts/git-ci/staging-e2e/cases.ts";
import { adminApi, runSuite, type Admin, type Case, type Ctx, type Reply } from "../scripts/git-ci/staging-e2e/harness.ts";
import { startTestClient } from "../scripts/git-ci/staging-e2e/test-client.ts";
import { parseTarget } from "../scripts/git-ci/staging-e2e.ts";

const BUILD = "srv-e2e";

async function boot() {
  const dir = mkdtempSync(path.join(tmpdir(), "reach-staging-e2e-"));
  const artifacts = path.join(dir, "release");
  mkdirSync(artifacts);
  writeFileSync(path.join(artifacts, "manifest.json"), '{"release":"e2e"}');
  writeFileSync(path.join(artifacts, "install.sh"), readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "install.sh")));
  const server = await startServer({ config: path.join(dir, "config.json"), proposal: path.join(dir, "proposal.json"), logs: path.join(dir, "logs"), artifacts, host: "127.0.0.1", port: 0, adminHost: "127.0.0.1", adminPort: 0, build: BUILD });
  const adminUrl = `http://127.0.0.1:${server.adminPort}`;
  const serviceUrl = `http://127.0.0.1:${server.port}`;
  const admin = adminApi(adminUrl);
  try {
    const { revision } = (await admin.get("/admin/api/config")).json;
    assert.equal((await admin.put("/admin/api/config", { revision, mcp_bearer: "e2e-bearer-0123456789abcdef", clients: [] })).status, 200, "setup mode accepts the first config");
  } catch (error) {
    await server.stop();
    throw error;
  }
  const startClient: Ctx["startClient"] = async (o) => startTestClient({ serviceUrl, runId: "t1", name: o.name, build: o.build ?? BUILD, ...(o.protocolVersion !== undefined ? { protocolVersion: o.protocolVersion } : {}), ...(o.identity ? { identity: o.identity } : {}) });
  const suite = (list: Case[], over: Admin = admin, evidence?: string, start: Ctx["startClient"] = startClient) => runSuite(list, { admin: over, adminUrl, serviceUrl, build: BUILD, runId: "t1", startClient: start, ...(evidence ? { evidence } : {}) });
  return { admin, adminUrl, serviceUrl, suite, startClient, stop: () => server.stop(), dir };
}

/** The Admin API with one route's answer rewritten, to prove a case fails when that behavior regresses. */
const regressed = (admin: Admin, route: RegExp, rewrite: (reply: Reply) => Reply): Admin => ({
  get: async (r) => (route.test(r) ? rewrite(await admin.get(r)) : admin.get(r)),
  put: (r, b) => admin.put(r, b),
  post: async (r, b) => (route.test(r) ? rewrite(await admin.post(r, b)) : admin.post(r, b)),
});

const only = (id: string): Case[] => [cases.find((c) => c.id === id)!];

test("every blocking case passes against a correct Server, leaves nothing behind and writes the evidence", { timeout: 110_000 }, async () => {
  const rt = await boot();
  try {
    const file = path.join(rt.dir, "evidence", "staging-e2e.json");
    const evidence = await rt.suite(cases, rt.admin, file);
    assert.deepEqual(evidence.cases.filter((c) => c.result === "failed"), [], "no case failed");
    assert.deepEqual(evidence.cleanup.problems, []);
    assert.equal(evidence.result, "passed");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), evidence, "the evidence file is the result");
    assert.deepEqual(evidence.cases.map((c) => c.id), cases.map((c) => c.id));
    assert.match(evidence.windows_native, /Task #270/, "the Windows-native owner is referenced, not simulated");
    assert.equal((await rt.admin.get("/admin/api/clients")).json.clients.length, 0, "every test Client was retired");
  } finally {
    await rt.stop();
  }
});

test("each guarded behavior, regressed, fails its own case", { timeout: 110_000 }, async () => {
  const rt = await boot();
  try {
    const failing = async (id: string, admin: Admin) => (await rt.suite(only(id), admin)).cases[0]!;
    const noProxyWarning = regressed(rt.admin, /^\/admin\/api\/state$/, (r) => ({ ...r, json: { ...r.json, reverse_proxy_warning: null } }));
    assert.match((await failing("reverse-proxy-warning-lifecycle", noProxyWarning)).error ?? "", /raises the warning/, "losing the runtime reverse-proxy warning fails the deployed regression case");
    const asClient = regressed(rt.admin, /^\/admin\/api\/logs$/, (r) => ({ ...r, json: { ...r.json, events: r.json.events.map((e: { source: string }) => (e.source === "server" ? { ...e, source: "client" } : e)) } }));
    assert.match((await failing("logs-client-source-reconciliation", asClient)).error ?? "", /Client-source event/, "a Server event that mentions a client_id counted as Client-source fails the Logs case");
    const recompute = regressed(rt.admin, /^\/admin\/api\/clients$/, (r) => ({ ...r, json: { ...r.json, counts: { ...r.json.counts, enabled: r.json.counts.enabled + r.json.counts.incompatible } } }));
    assert.equal((await failing("clients-summary-partition", recompute)).result, "failed", "Incompatible counted as Enabled fails the summary case");
    const noBuilds = regressed(rt.admin, /^\/admin\/api\/clients$/, (r) => ({ ...r, json: { ...r.json, clients: r.json.clients.map((c: object) => ({ ...c, client_build: null })) } }));
    assert.equal((await failing("incompatible-build-lifecycle", noBuilds)).result, "failed", "Admin losing the exact Client build fails the incompatibility lifecycle case");
    const internalOnExact: Ctx["startClient"] = async (o) => {
      const client = await rt.startClient(o);
      return { ...client, find: async (project, pattern) => (/[*?]/.test(pattern) ? client.find(project, pattern) : "INTERNAL") };
    };
    assert.match((await rt.suite(only("exact-filename-find"), rt.admin, undefined, internalOnExact)).cases[0]!.error ?? "", /exact existing filename/, "an exact filename answered INTERNAL fails the exact-filename case");
    const leaky = regressed(rt.admin, /^\/admin\/api\/logs\/raw\//, (r) => ({ ...r, status: 200, text: "secret" }));
    assert.match((await failing("logs-window-and-raw-logs", leaky)).error ?? "", /Raw Logs refuses/, "a traversal answered 200 fails the raw logs case");
    const autoOff = regressed(rt.admin, /^\/admin\/api\/clients$/, (r) => ({ ...r, json: { ...r.json, clients: r.json.clients.map((c: object) => ({ ...c, auto_update: false })) } }));
    assert.match((await failing("auto-update-preserved-and-default", autoOff)).error ?? "", /defaults to auto_update=true/, "a new Client that is not auto_update=true fails the Auto Update case");
    const noUi = regressed(rt.admin, /^\/admin$/, (r) => ({ ...r, text: r.text.replace("const holdsUnsaved = () => drawerOpen ||", "") }));
    assert.match((await failing("projects-drawer-save-once", noUi)).error ?? "", /deployed UI source lost/, "lost UI source is a named failure");
    assert.equal((await rt.admin.get("/admin/api/clients")).json.clients.length, 0, "failing cases still retire their Clients");
  } finally {
    await rt.stop();
  }
});

test("the CLI target needs both origins and an evidence path, and rejects anything else", () => {
  assert.deepEqual(parseTarget(["--service-url", "http://s", "--admin-url", "http://a", "--evidence", "e.json"]), { serviceUrl: "http://s", adminUrl: "http://a", evidence: "e.json" });
  assert.throws(() => parseTarget(["--service-url", "http://s"]), /missing --admin-url/);
  assert.throws(() => parseTarget(["--bogus", "x"]), /missing/);
  assert.throws(() => parseTarget(["service-url"]), /bad argument/);
});

test("the config is keyed by the same digest the Server hashes, so the suite never needs a credential", () => {
  assert.match(hashCredential("e2e-bearer-0123456789abcdef"), /^[0-9a-f]{64}$/);
});
