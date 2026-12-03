// The privileged broker trusts only the Server signature pinned in the control file: every refusal happens before any spawn,
// and a request_id is consumed durably before the command runs, so a captured request never runs twice.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { generateIdentityKey, importPrivateKey, signPrivilegedExec } from "@reach-mcp/shared/identity";
import { PRIVILEGED_REQUEST_FILE, type PrivilegedExecRequest } from "@reach-mcp/shared/wire";
import { brokerRun, PRIVILEGED_LEDGER_FILE } from "../src/privileged-broker.ts";
import type { CommandRequest } from "../src/command-runner.ts";

const MACHINE = "3eb1bd43-9947-eb76-2998-e566ccc2e099";
const NOW = 1_800_000_000_000;
const OUTCOME = { exit_code: 0, signal: null, timed_out: false, stdout: "uid=0\n", stderr: "", stdout_truncated: false, stderr_truncated: false };

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "reach-broker-"));
  const controlDir = path.join(dir, "control");
  const stateDir = path.join(dir, "state");
  const root = path.join(dir, "project");
  mkdirSync(controlDir);
  mkdirSync(path.join(root, "sub"), { recursive: true });
  mkdirSync(path.join(stateDir, "privileged"), { recursive: true });
  const server = generateIdentityKey();
  const control = path.join(controlDir, "update-control.env");
  writeFileSync(control, `REACH_SERVER_ORIGIN=http://server:8787\nREACH_SERVER_TRUST_KEY=${server.publicKey}\n`);
  const runs: CommandRequest[] = [];
  const signed = (overrides: Partial<PrivilegedExecRequest> = {}, key = server.privateKey): PrivilegedExecRequest => {
    const base = { request_id: "req-1", client_id: "client-a", machine_uuid: MACHINE, project_id: "proj", physical_root: root, command: "id", cwd: "sub", timeout_ms: 5_000, expires_at_ms: NOW + 30_000, ...overrides };
    return { schema_version: 1, ...base, output_bytes: 4_096, signature: signPrivilegedExec(importPrivateKey(key), base), ...overrides };
  };
  const write = (request: unknown) => writeFileSync(path.join(stateDir, PRIVILEGED_REQUEST_FILE), JSON.stringify(request));
  const deps = {
    control,
    stateDir,
    now: () => NOW,
    machineUuid: () => MACHINE,
    trustControlOwner: true,
    run: async (r: CommandRequest) => {
      // The id is already consumed when the command starts.
      assert.ok(readFileSync(path.join(controlDir, PRIVILEGED_LEDGER_FILE), "utf8").includes(`"req-`));
      runs.push(r);
      return OUTCOME;
    },
  };
  return { deps, signed, write, runs, root, stateDir, controlDir };
}

const code = (result: Awaited<ReturnType<typeof brokerRun>>) => (result && "error" in result ? result.error.code : result ? "ok" : null);

test("a valid signed request runs once, in the signed cwd, with the signed timeout", async () => {
  const t = setup();
  t.write(t.signed());
  const result = await brokerRun(t.deps);
  assert.deepEqual(result, { schema_version: 1, request_id: "req-1", ...OUTCOME });
  assert.equal(t.runs.length, 1);
  assert.equal(t.runs[0]?.cwd, path.join(t.root, "sub"));
  assert.equal(t.runs[0]?.timeoutMs, 5_000);
  assert.equal(existsSync(path.join(t.stateDir, PRIVILEGED_REQUEST_FILE)), false, "the request is consumed from the state directory");
});

test("a replayed request is refused before spawn", async () => {
  const t = setup();
  const request = t.signed();
  t.write(request);
  await brokerRun(t.deps);
  t.write(request);
  assert.equal(code(await brokerRun(t.deps)), "DENIED");
  assert.equal(t.runs.length, 1);
});

test("unsigned, tampered, wrong-key, expired, far-future and foreign-machine requests never spawn", async () => {
  const other = generateIdentityKey();
  const cases: [string, (t: ReturnType<typeof setup>) => unknown][] = [
    ["unsigned", (t) => ({ ...t.signed(), signature: "A".repeat(86) })],
    ["tampered command", (t) => ({ ...t.signed(), command: "rm -rf /" })],
    ["tampered cwd", (t) => ({ ...t.signed(), cwd: "" })],
    ["tampered timeout", (t) => ({ ...t.signed(), timeout_ms: 6_000 })],
    ["tampered root", (t) => ({ ...t.signed(), physical_root: "/" })],
    ["wrong key", (t) => t.signed({}, other.privateKey)],
    ["expired", (t) => t.signed({ expires_at_ms: NOW })],
    ["far future", (t) => t.signed({ expires_at_ms: NOW + 5_000 + 10 * 60_000 })],
    ["other machine", (t) => t.signed({ machine_uuid: "00000000-0000-0000-0000-000000000000" })],
  ];
  for (const [name, make] of cases) {
    const t = setup();
    t.write(make(t));
    assert.equal(code(await brokerRun(t.deps)), "DENIED", name);
    assert.equal(t.runs.length, 0, name);
    assert.equal(existsSync(path.join(t.controlDir, PRIVILEGED_LEDGER_FILE)), false, `${name}: nothing consumed`);
  }
});

test("a malformed or missing request yields no result at all", async () => {
  const t = setup();
  assert.equal(await brokerRun(t.deps), null);
  t.write({ schema_version: 1, request_id: "req-1" });
  assert.equal(await brokerRun(t.deps), null);
  assert.equal(t.runs.length, 0);
});

test("a signed cwd that escapes the signed root is refused", async () => {
  const t = setup();
  t.write(t.signed({ cwd: "../.." }));
  assert.equal(code(await brokerRun(t.deps)), "OUTSIDE_ROOT");
  assert.equal(t.runs.length, 0);
});

test("an unreadable replay ledger refuses every request", async () => {
  const t = setup();
  writeFileSync(path.join(t.controlDir, PRIVILEGED_LEDGER_FILE), "not json");
  t.write(t.signed());
  assert.equal(code(await brokerRun(t.deps)), "DENIED");
  assert.equal(t.runs.length, 0);
});

test("expired ledger entries are pruned, so the ledger stays bounded", async () => {
  const t = setup();
  writeFileSync(path.join(t.controlDir, PRIVILEGED_LEDGER_FILE), JSON.stringify({ "req-old": NOW - 1 }));
  t.write(t.signed());
  await brokerRun(t.deps);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(t.controlDir, PRIVILEGED_LEDGER_FILE), "utf8"))), ["req-1"]);
});

test("the control file must be root-owned unless a test says otherwise", async () => {
  const t = setup();
  t.write(t.signed());
  const result = await brokerRun({ ...t.deps, trustControlOwner: false, platform: "linux" });
  if (process.getuid?.() === 0) assert.equal(code(result), "ok");
  else assert.equal(code(result), "DENIED");
});
