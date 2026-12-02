import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { buildHealth, createHttpServer, ClientConnectionRegistry, ProposalStore, ServerConfigStore } from "../src/index.ts";
import { CLIENT_MARKER, MCP_MARKER, PHYSICAL_ROOT, fakeClock, startRuntime, until, requestsOf, withRuntime } from "./runtime-fixture.ts";

const getHealth = (port: number, token: string | null = MCP_MARKER) => fetch(`http://127.0.0.1:${port}/health`, { headers: token === null ? {} : { Authorization: `Bearer ${token}` } });

test("active runtime: /health with the bearer returns the minimal snapshot and nothing private", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const res = await getHealth(rt.port);
  assert.equal(res.status, 200);
  const text = await res.text();
  const health = JSON.parse(text);
  assert.deepEqual(Object.keys(health).sort(), ["clients", "config_active", "repository_commit", "requests", "server_build", "status", "uptime_seconds"]);
  assert.equal(health.status, "ok");
  assert.equal(health.server_build, "srv-1");
  assert.equal(health.repository_commit, null);
  assert.equal(health.config_active, true);
  assert.equal(health.clients.connected, 1);
  assert.deepEqual(Object.keys(health.clients.sessions[0]).sort(), ["client_build", "client_id", "compatible", "enabled", "last_seen", "online"]);
  assert.equal(health.clients.sessions[0].client_id, "laptop");
  assert.equal(health.clients.sessions[0].online, true);
  assert.equal(typeof health.clients.sessions[0].client_build, "string");
  assert.equal(typeof health.clients.sessions[0].last_seen, "number");
  assert.deepEqual(health.clients.sessions[1], { client_id: "idle", enabled: true, online: false, compatible: null, client_build: null, last_seen: null }, "a configured but disconnected Client is listed offline");
  assert.deepEqual(health.requests, { in_flight: 0, completed: 0, failed: 0, timed_out: 0 });
  for (const secret of [PHYSICAL_ROOT, "/srv/", MCP_MARKER, CLIENT_MARKER, "physical_root", "credential", "sha256", "config.json", "127.0.0.1"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
  await rt.close();
});

test("/health uses the same bearer owner: missing or wrong is 401; only GET; other paths stay 404", async () => {
  const rt = await startRuntime();
  const challenge = await getHealth(rt.port, null);
  assert.deepEqual([challenge.status, challenge.headers.get("www-authenticate"), await challenge.text()], [401, "Bearer", ""], "the promotion contract of docs/production-deployment.md");
  assert.equal((await getHealth(rt.port, "wrong")).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${rt.port}/health`, { method: "POST", headers: { Authorization: `Bearer ${MCP_MARKER}` } })).status, 405);
  for (const p of ["/healthz", "/status", "/metrics", "/admin"]) assert.equal((await fetch(`http://127.0.0.1:${rt.port}${p}`, { headers: { Authorization: `Bearer ${MCP_MARKER}` } })).status, 404, p);
  await rt.close();
});

test("inactive config: /health is a controlled 503 with no body, with or without a bearer", async () => {
  const config = new ServerConfigStore("/nonexistent/config.json");
  const connections = new ClientConnectionRegistry({ config, serverBuild: "srv-9", isBuildCompatible: () => true });
  const server = createHttpServer({ config, connections, proposals: new ProposalStore({ path: "/nonexistent/p.json", config, connections }), serverBuild: "srv-9", repositoryCommit: "abc1234", uptimeSeconds: () => 42.9 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as import("node:net").AddressInfo).port;
  for (const token of [null, MCP_MARKER]) {
    const res = await getHealth(port, token);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), "");
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/nothing`)).status, 404, "the listener keeps serving");
  assert.deepEqual(buildHealth({ config, connections, serverBuild: "srv-9", uptimeSeconds: () => 1 }).clients, { connected: 0, sessions: [] });
  connections.stop();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

test("counters live in the registry and change exactly at request lifecycle boundaries", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const counters = () => rt.connections.requestCounters();
  const ok = rt.connections.route("laptop", "web", { op: "fs_list" }, { requestId: "ok-1" });
  await until(() => requestsOf(client).length === 1, "sent");
  assert.deepEqual(counters(), { in_flight: 1, completed: 0, failed: 0, timed_out: 0 });
  client.ws.send(JSON.stringify({ kind: "response", request_id: "ok-1", ok: true, result: { op: "fs_list", path: "", entries: [], truncated: false } }));
  await ok;
  assert.deepEqual(counters(), { in_flight: 0, completed: 1, failed: 0, timed_out: 0 });
  const bad = rt.connections.route("laptop", "web", { op: "fs_list" }, { requestId: "bad-1" });
  await until(() => requestsOf(client).length === 2, "second sent");
  client.ws.send(JSON.stringify({ kind: "response", request_id: "bad-1", ok: false, error: { code: "DENIED", message: "no" } }));
  await bad;
  assert.deepEqual(counters(), { in_flight: 0, completed: 1, failed: 1, timed_out: 0 });
  await rt.connections.route("laptop", "nope", { op: "fs_list" });
  assert.deepEqual(counters(), { in_flight: 0, completed: 1, failed: 1, timed_out: 0 }, "a refused request was never sent and is not counted");
  const health = JSON.parse(await (await getHealth(rt.port)).text());
  assert.deepEqual(health.requests, { in_flight: 0, completed: 1, failed: 1, timed_out: 0 });
  await rt.close();
});

test("a timed-out request is counted once as timed_out, and its response carries the id that was sent", async () => {
  const rt = await startRuntime({ requestTimeoutMs: 40 });
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const response = await rt.connections.route("laptop", "web", { op: "fs_list" }, { requestId: "slow-1" });
  assert.ok(!response.ok && response.request_id === "slow-1");
  assert.equal(requestsOf(client)[0]!.request_id, "slow-1");
  assert.deepEqual(rt.connections.requestCounters(), { in_flight: 0, completed: 0, failed: 0, timed_out: 1 });
  await rt.close();
});

test("health holds no logger, metrics library, event bus, runtime Git or second id generator", () => {
  const dir = path.join(import.meta.dirname, "..", "src");
  const health = readFileSync(path.join(dir, "health.ts"), "utf8");
  assert.ok(!/child_process|execFile|node:fs|console\.|EventEmitter|prom-client|opentelemetry|randomUUID/.test(health));
  const all = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(path.join(dir, f), "utf8")).join("\n");
  assert.equal([...all.matchAll(/randomUUID\(/g)].length, 1, "one request id generator, in the registry");
  assert.ok(!/console\.|EventEmitter|prom-client|opentelemetry|child_process/.test(all));
  assert.ok(typeof buildHealth === "function");
});

const okResponse = (id: string) => JSON.stringify({ kind: "response", request_id: id, ok: true, result: { op: "fs_list", path: "", entries: [], truncated: false } });

test("request metrics: each sent request that ends (ok, failed, timed out) is sampled exactly once; a refused one is not; a new registry starts empty", async () => {
  const clock = fakeClock();
  await withRuntime({ requestTimeoutMs: 60, now: clock.now, schedule: clock.schedule }, async (rt) => {
    const client = await rt.connectClient();
    await until(() => client.frames.length === 3, "admitted");
    assert.equal(rt.connections.requestMetrics().sample_count, 0);
    assert.deepEqual([rt.connections.requestMetrics().avg_ms, rt.connections.requestMetrics().p95_ms, rt.connections.requestMetrics().rate_per_second], [null, null, null]);
    const ok = rt.connections.route("laptop", "web", { op: "fs_list" }, { requestId: "m-ok" });
    await until(() => requestsOf(client).length === 1, "sent");
    clock.advance(10);
    client.ws.send(okResponse("m-ok"));
    await ok;
    const bad = rt.connections.route("laptop", "web", { op: "fs_list" }, { requestId: "m-bad" });
    await until(() => requestsOf(client).length === 2, "sent");
    clock.advance(20);
    client.ws.send(JSON.stringify({ kind: "response", request_id: "m-bad", ok: false, error: { code: "DENIED", message: "no" } }));
    await bad;
    assert.equal(rt.connections.requestMetrics().sample_count, 2);
    await rt.connections.route("laptop", "nope", { op: "fs_list" });
    assert.equal(rt.connections.requestMetrics().sample_count, 2, "a request refused before sending is not timed");
    const slow = rt.connections.route("laptop", "web", { op: "fs_list" }, { requestId: "m-slow" });
    clock.advance(60);
    await slow;
    const m = rt.connections.requestMetrics();
    assert.equal(m.sample_count, 3, "the timeout is one sample, not a timeout plus a response");
    assert.equal(m.p95_ms, 60, "the timed-out request lasted exactly its timeout on the controlled clock");
    assert.equal(m.avg_ms, 30, "(10 + 20 + 60) / 3");
    assert.deepEqual(rt.connections.requestCounters(), { in_flight: 0, completed: 1, failed: 1, timed_out: 1 });
  });
  await withRuntime({}, async (fresh) => {
    assert.equal(fresh.connections.requestMetrics().sample_count, 0, "a restart (a new registry) resets the sample");
  });
});

test("withRuntime closes the runtime when the body throws, so a failed assertion leaves no handles open", async () => {
  let captured: Awaited<ReturnType<typeof startRuntime>> | undefined;
  await assert.rejects(
    withRuntime({}, async (rt) => {
      captured = rt;
      assert.equal(1, 2, "boom");
    }),
    /boom/,
  );
  assert.ok(captured);
  await assert.rejects(fetch(`http://127.0.0.1:${captured.port}/health`), "the listener is closed after the failed body");
});

test("request metrics: the sample is bounded and drops the oldest first", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const max = rt.connections.requestMetrics().max_samples;
  for (let i = 0; i < max + 5; i++) {
    const pending = rt.connections.route("laptop", "web", { op: "fs_list" }, { requestId: `b-${i}` });
    await until(() => requestsOf(client).length === i + 1, `sent ${i}`);
    client.ws.send(okResponse(`b-${i}`));
    await pending;
  }
  const m = rt.connections.requestMetrics();
  assert.deepEqual([m.sample_count, m.max_samples], [max, max]);
  assert.equal(rt.connections.requestCounters().completed, max + 5, "the counters keep counting; only the sample is bounded");
  await rt.close();
});
