// exec_run across the real boundaries: MCP -> Server routing -> wire -> the real Client dispatcher and process runner,
// and the transcript read back through MCP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClientDispatcher } from "../packages/client/src/index.ts";
import { ExecTranscriptStore, RotatingTextWriter } from "../packages/server/src/index.ts";
import { MCP_MARKER, startRuntime, until } from "../packages/server/tests/runtime-fixture.ts";

// One contract on both platforms: the same cases, with each platform's own command syntax and the result details that differ by platform
// (a Windows command has no signals, so a timeout carries neither exit code nor signal; cmd.exe ends lines with CRLF).
const WINDOWS = process.platform === "win32";
const SYNTAX = WINDOWS
  ? { pwd: "cd", failure: "echo no>&2 & exit 4", sleep: (s: number) => `ping -n ${s + 1} 127.0.0.1 >nul`, flood: `powershell -NoProfile -Command "'o' * 100000"`, ok: "echo ok", timeoutSignal: null as string | null }
  : { pwd: "pwd", failure: "echo no >&2; exit 4", sleep: (s: number) => `sleep ${s}`, flood: "head -c 100000 /dev/zero | tr '\\0' o", ok: "true", timeoutSignal: "SIGKILL" as string | null };
const same = (a: string, b: string) => (WINDOWS ? a.trim().toLowerCase() === b.toLowerCase() : a === `${b}\n`);

test("success, cwd, nonzero exit, Client timeout, truncation, BUSY and escape refusal, each recoverable by request_id", { skip: process.platform !== "linux" && !WINDOWS }, async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "reach-e2e-")));
  mkdirSync(path.join(root, "sub"));
  const settings = () => ({ max_bytes: 1_000_000, retention_days: 5 });
  const logs = mkdtempSync(path.join(tmpdir(), "reach-e2e-logs-"));
  const transcripts = new ExecTranscriptStore({ dir: logs, writer: new RotatingTextWriter({ dir: logs, base: "exec", settings }), settings });
  const rt = await startRuntime({ transcripts });
  const clients = rt.config.editableView().clients.map(({ client_id, display_name, enabled, projects }) => ({ client_id, display_name, enabled, projects: projects.map((p) => (p.project_id === "web" ? { ...p, physical_root: root, capabilities: { ...p.capabilities, execute: true } } : p)) }));
  rt.config.applyEdit({ clients, runtime: { ...rt.config.runtimeSettings(), exec_output_bytes: 4_096 } });

  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const dispatcher = new ClientDispatcher();
  const policy = client.frames[2] as unknown as Parameters<ClientDispatcher["applyPolicy"]>[0];
  dispatcher.applyPolicy({ ...policy, policies: policy.policies.filter((p) => p.project_id === "web") });
  client.ws.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    if (frame.kind === "request") void dispatcher.handle(frame).then((response) => client.ws.send(JSON.stringify(response)));
  });

  const call = async (name: string, args: object) => (await rt.rpc("tools/call", { name, arguments: { client_id: "laptop", project_id: "web", ...args } }, MCP_MARKER)).body.result;
  const run = async (args: object) => {
    const answer = await call("exec_run", args);
    const request_id = /request_id\W+(req-[0-9a-f-]+)/.exec(answer.content[0].text)?.[1] as string;
    const log = (await call("reach_exec_log_get", { request_id })).structuredContent;
    return { answer, log };
  };

  const sub = path.join(root, "sub");
  const ok = await run({ command: SYNTAX.pwd, cwd: "sub" });
  assert.ok(same(ok.answer.structuredContent.stdout, sub) && same(ok.log.stdout, sub), `cwd printed ${ok.log.stdout}`);
  assert.deepEqual([ok.log.status, ok.log.cwd], ["ok", "sub"]);
  const failed = await run({ command: SYNTAX.failure });
  assert.deepEqual([failed.log.exit_code, failed.log.stderr.trim(), failed.log.status], [4, "no", "ok"]);
  const slow = await run({ command: SYNTAX.sleep(30), timeout_ms: 200 });
  assert.deepEqual([slow.log.timed_out, slow.log.signal], [true, SYNTAX.timeoutSignal]);
  if (WINDOWS) assert.equal(slow.log.exit_code, null, "a Windows timeout has no exit code");
  const big = await run({ command: SYNTAX.flood });
  assert.deepEqual([big.log.stdout.length, big.log.stdout_truncated], [4_096, true]);
  const escaped = await run({ command: SYNTAX.ok, cwd: "missing" });
  assert.deepEqual([escaped.answer.isError, escaped.log.status], [true, "NOT_FOUND"]);

  const first = run({ command: SYNTAX.sleep(1) });
  await until(() => transcripts.read("laptop", "web")?.command === SYNTAX.sleep(1), "first running");
  const second = await run({ command: SYNTAX.ok });
  assert.equal(second.log.status, "BUSY");
  assert.equal((await first).log.status, "ok");
  await rt.close();
});
