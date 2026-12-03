// The Client half only hands the signed request over and accepts the result for exactly that request_id: a stale or mismatched result never
// answers another call, and no answer within the bound is indeterminate, never a guess.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PRIVILEGED_REQUEST_FILE, PRIVILEGED_RESULT_FILE, type PrivilegedExecRequest } from "@reach-mcp/shared/wire";
import { makePrivilegedExecutor } from "../src/privileged-executor.ts";

const OUTCOME = { exit_code: 0, signal: null, timed_out: false, stdout: "0\n", stderr: "", stdout_truncated: false, stderr_truncated: false };
const request = (request_id: string): PrivilegedExecRequest => ({ schema_version: 1, request_id, client_id: "c", machine_uuid: "3eb1bd43-9947-eb76-2998-e566ccc2e099", project_id: "p", physical_root: "/srv/p", command: "id", cwd: "", timeout_ms: 1_000, output_bytes: 4_096, expires_at_ms: 1_900_000_000_000, signature: "A".repeat(86) });

test("the request is written for the broker and only the result with its own request_id answers", async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "reach-priv-exec-"));
  const result = path.join(stateDir, PRIVILEGED_RESULT_FILE);
  const execute = makePrivilegedExecutor({
    stateDir,
    trigger: async () => {
      assert.equal(JSON.parse(readFileSync(path.join(stateDir, PRIVILEGED_REQUEST_FILE), "utf8")).request_id, "req-2");
      writeFileSync(result, JSON.stringify({ schema_version: 1, request_id: "req-1", ...OUTCOME, stdout: "stale\n" }));
      setTimeout(() => writeFileSync(result, JSON.stringify({ schema_version: 1, request_id: "req-2", ...OUTCOME })), 300);
    },
  });
  assert.deepEqual(await execute(request("req-2")), OUTCOME);
});

test("a broker refusal comes back as the same typed error; no answer in time is indeterminate", async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "reach-priv-exec-"));
  const refused = makePrivilegedExecutor({ stateDir, trigger: async () => writeFileSync(path.join(stateDir, PRIVILEGED_RESULT_FILE), JSON.stringify({ schema_version: 1, request_id: "req-1", error: { code: "DENIED", message: "already used" } })) });
  await assert.rejects(refused(request("req-1")), { code: "DENIED" });
  const silent = makePrivilegedExecutor({ stateDir, trigger: async () => undefined, overheadMs: 0 });
  await assert.rejects(silent(request("req-3")), { code: "EXEC_INDETERMINATE" });
  const missing = makePrivilegedExecutor({ stateDir, trigger: async () => Promise.reject(new Error("no task")) });
  await assert.rejects(missing(request("req-4")), { code: "INTERNAL" });
});
