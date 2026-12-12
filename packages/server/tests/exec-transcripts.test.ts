// Command transcripts: durable before the send, terminal on every outcome, redacted, bounded, and readable through MCP
// after the call is gone; the audit trail and the operational log stay free of payloads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuditWriter, ExecTranscriptStore, OperationalLogger, RotatingTextWriter, type ConnectionOptions } from "../src/index.ts";
import { MCP_MARKER, requestsOf, startRuntime, until } from "./runtime-fixture.ts";

const SECRET = "sk-" + "Zq81mVxPl0aBcDeFgHiJ";
const KEY = { request_id: "req-1", client_id: "laptop", project_id: "web" };

function store(max_bytes = 1_000_000) {
  const dir = mkdtempSync(path.join(tmpdir(), "reach-transcripts-"));
  const settings = () => ({ max_bytes, retention_days: 5 });
  const writer = (base: string) => new RotatingTextWriter({ dir, base, settings });
  const files = (base: string) => readdirSync(dir).filter((f) => f.startsWith(`${base}-`)).map((f) => path.join(dir, f));
  const contents = (base: string) => files(base).map((f) => readFileSync(f, "utf8")).join("");
  return { dir, transcripts: new ExecTranscriptStore({ dir, writer: writer("exec"), settings }), logger: new OperationalLogger(writer("reach")), audit: new AuditWriter(writer("audit")), files, contents };
}

const result = (stdout: string, extra: object = {}) => ({ op: "exec_run" as const, exit_code: 0, signal: null, timed_out: false, stdout, stderr: "", stdout_truncated: false, stderr_truncated: false, ...extra });

test("long command and output survive rotation: every line fits the size limit, files are private and the read reassembles them", () => {
  const s = store(2_048);
  const command = "echo " + "c".repeat(3_000);
  const stdout = "line\n\u0001\"é😀".repeat(2_000);
  s.transcripts.start({ ...KEY, timeout_ms: 1_000, command, cwd: "." });
  assert.equal(s.transcripts.read("laptop", "web")?.status, "running");
  s.transcripts.finish(KEY, "ok", { kind: "response", request_id: "req-1", ok: true, result: result(stdout, { stdout_truncated: true }) });
  assert.ok(s.files("exec").length > 1);
  for (const file of s.files("exec")) {
    assert.ok(statSync(file).size <= 2_048);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const read = s.transcripts.read("laptop", "web", "req-1")!;
  assert.deepEqual([read.status, read.command, read.stdout, read.stdout_truncated, read.exit_code], ["ok", command, stdout, true, 0]);
  assert.ok(read.started_at && read.ended_at);
});

test("secrets are redacted before disk; the newest of exactly one pair is returned; a symlink is never followed", () => {
  const s = store();
  const run = (request_id: string, project_id: string, out: string) => {
    const key = { ...KEY, request_id, project_id };
    s.transcripts.start({ ...key, timeout_ms: 1_000, command: `run ${out} ${SECRET}`, cwd: "." });
    s.transcripts.finish(key, "ok", { kind: "response", request_id, ok: true, result: result(`token=${SECRET}`, { stderr: SECRET }) });
  };
  run("a", "web", "first");
  run("b", "web", "second");
  run("c", "api", "third");
  assert.ok(!s.contents("exec").includes(SECRET));
  assert.equal(s.transcripts.read("laptop", "web")?.request_id, "b");
  assert.equal(s.transcripts.read("laptop", "web", "a")?.request_id, "a");
  assert.equal(s.transcripts.read("laptop", "web", "c"), null, "another project's request");
  assert.equal(s.transcripts.read("idle", "web"), null);
  const outside = path.join(s.dir, "outside");
  writeFileSync(outside, JSON.stringify({ time: "x", event: "start", ...KEY, request_id: "planted" }) + "\n");
  symlinkSync(outside, path.join(s.dir, "exec-2999-01-01.log"));
  assert.equal(s.transcripts.read("laptop", "web")?.request_id, "b");
});

const withExecute = async (extra: Partial<ConnectionOptions>) => {
  const rt = await startRuntime(extra);
  const clients = rt.config.editableView().clients.map(({ client_id, display_name, enabled, projects }) => ({ client_id, display_name, enabled, projects: projects.map((p) => ({ ...p, capabilities: { ...p.capabilities, execute: p.project_id === "web" } })) }));
  rt.config.applyEdit({ clients });
  const call = async (name: string, args: object) => (await rt.rpc("tools/call", { name, arguments: { client_id: "laptop", project_id: "web", ...args } }, MCP_MARKER)).body.result;
  return { ...rt, call };
};

test("MCP: the transcript is durable before the Client answers, matches the request_id, keeps payloads out of audit and is readable with the Client gone", async () => {
  const s = store();
  const rt = await withExecute({ transcripts: s.transcripts, logger: s.logger, audit: s.audit });
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const running = rt.call("exec_run", { command: "command-marker", cwd: "cwd-marker" });
  await until(() => requestsOf(client).length === 1, "request");
  const request_id = (requestsOf(client)[0] as { request_id: string }).request_id;
  const before = (await rt.call("reach_exec_log_get", {})).structuredContent;
  assert.deepEqual([before.request_id, before.status, before.command, before.cwd], [request_id, "running", "command-marker", "cwd-marker"]);
  client.ws.send(JSON.stringify({ kind: "response", request_id, ok: true, result: result("output-marker", { exit_code: 7 }) }));
  assert.equal((await running)._meta.request_id, request_id);
  client.ws.close();
  await until(() => rt.connections.status().every((c) => !c.online), "offline");
  const after = (await rt.call("reach_exec_log_get", { request_id })).structuredContent;
  assert.deepEqual([after.status, after.exit_code, after.stdout], ["ok", 7, "output-marker"]);
  assert.match(s.contents("audit"), /action=exec_run/);
  assert.ok(!/command-marker|cwd-marker|output-marker/.test(s.contents("audit") + s.contents("reach")));
  const text = (r: { isError?: boolean; content: { text: string }[] }) => (r.isError ? r.content[0]!.text : "OK");
  assert.match(text(await rt.call("reach_exec_log_get", { request_id: "req-none" })), /^NOT_FOUND/);
  assert.match(text(await rt.call("reach_exec_log_get", { project_id: "api" })), /^DENIED/);
  assert.match(text(await rt.call("reach_exec_log_get", { project_id: "nope" })), /^NOT_FOUND/);
  await rt.close();
});

test("MCP preserves bounded BUSY details so the holder request is diagnosable", async () => {
  const rt = await withExecute({});
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const pending = rt.call("exec_run", { command: "true" });
  await until(() => requestsOf(client).length === 1, "request");
  const request = requestsOf(client)[0] as { request_id: string };
  client.ws.send(JSON.stringify({ kind: "response", request_id: request.request_id, ok: false, error: { code: "BUSY", message: "a command is already running in this project", details: { holder_request_id: "req-holder", state: "running", timeout_ms: 600000 } } }));
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /req-holder/);
  assert.match(result.content[0].text, /timeout_ms/);
  await rt.close();
});

test("a Server timeout, a lost Client and a Client refusal each leave a terminal transcript; lost outcomes are EXEC_INDETERMINATE", async () => {
  const s = store();
  const waits: number[] = [];
  const pending: (() => void)[] = [];
  const schedule = (fn: () => void, ms: number) => (waits.push(ms), pending.push(fn), () => undefined);
  const rt = await withExecute({ transcripts: s.transcripts, schedule });
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const { request_timeout_ms: grace, exec_default_timeout_ms: standard } = rt.config.runtimeSettings();
  const route = async (operation: Parameters<typeof rt.connections.route>[2], requestId: string) => {
    const before = requestsOf(client).length;
    const answer = rt.connections.route("laptop", "web", operation, { requestId });
    await until(() => requestsOf(client).length === before + 1, requestId);
    return { answer, wait: waits.at(-1), expire: pending.at(-1)! };
  };
  const slow = await route({ op: "exec_run", command: "true" }, "slow");
  assert.equal(slow.wait, standard + grace);
  assert.equal(requestsOf(client).at(-1)?.operation?.timeout_ms, standard, "the Server pins the effective default into the ordinary command before dispatch");
  slow.expire();
  const timedOut = await slow.answer;
  assert.ok(!timedOut.ok && timedOut.error.code === "EXEC_INDETERMINATE");
  assert.deepEqual([s.transcripts.read("laptop", "web", "slow")?.status, s.transcripts.read("laptop", "web", "slow")?.error?.code], ["EXEC_INDETERMINATE", "EXEC_INDETERMINATE"], "a Server deadline is no Client timeout: the transcript says indeterminate");
  const slowEnd = s.transcripts.read("laptop", "web", "slow");
  assert.deepEqual([slowEnd?.exit_code, slowEnd?.signal, slowEnd?.timed_out], [undefined, undefined, undefined], "no Client evidence is invented");

  const busy = await route({ op: "exec_run", command: "true", timeout_ms: 5_000 }, "busy");
  assert.equal(busy.wait, 5_000 + grace);
  client.ws.send(JSON.stringify({ kind: "response", request_id: "busy", ok: false, error: { code: "BUSY", message: "a command is already running in this project" } }));
  await busy.answer;
  assert.equal(s.transcripts.read("laptop", "web", "busy")?.status, "BUSY");

  const read = await route({ op: "fs_list" }, "read");
  assert.equal(read.wait, grace, "other operations wait only the request timeout");
  client.ws.send(JSON.stringify({ kind: "response", request_id: "read", ok: false, error: { code: "NOT_FOUND", message: "x" } }));
  await read.answer;

  rt.config.applyEdit({ clients: rt.config.editableView().clients.map(({ client_id, display_name, enabled, projects }) => ({ client_id, display_name, enabled, projects })), runtime: { ...rt.config.runtimeSettings(), exec_default_timeout_ms: 7_000, exec_max_timeout_ms: 60_000 } });
  const clamped = await route({ op: "exec_run", command: "true", timeout_ms: 90_000 }, "clamped");
  assert.equal(clamped.wait, 60_000 + grace, "the configured maximum clamps an explicit caller timeout");
  assert.equal(requestsOf(client).at(-1)?.operation?.timeout_ms, 60_000, "the Client receives the clamped effective timeout, not the oversized request");
  client.ws.send(JSON.stringify({ kind: "response", request_id: "clamped", ok: false, error: { code: "BUSY", message: "test complete" } }));
  await clamped.answer;
  const lost = await route({ op: "exec_run", command: "true" }, "lost");
  assert.equal(lost.wait, 7_000 + grace, "a live default setting change applies");
  client.ws.close();
  const gone = await lost.answer;
  assert.ok(!gone.ok && gone.error.code === "EXEC_INDETERMINATE");
  assert.equal(s.transcripts.read("laptop", "web")?.status, "EXEC_INDETERMINATE");
  await rt.close();
});
