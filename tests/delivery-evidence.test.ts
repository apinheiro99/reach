// The delivery record only copies identities and results, tolerates missing inputs and never carries anything it was not told to copy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deliveryEvidence } from "../scripts/git-ci/delivery-evidence.ts";

const dir = mkdtempSync(path.join(tmpdir(), "reach-delivery-"));
const file = (name: string, value: unknown) => {
  const full = path.join(dir, name);
  writeFileSync(full, JSON.stringify(value));
  return full;
};
const PLANTED = "planted-marker-0123456789";
const sha = "a".repeat(64);
const candidate = { build_id: "v2026.12.000150", repository_commit: "b".repeat(40), image: "reach-server:v2026.12.000150", release_sha256: sha };

test("it links commit, release digest, gate, E2E and production result, and copies nothing it was not told to", () => {
  const summary = deliveryEvidence({
    commit: "c".repeat(40),
    pipeline: "150",
    gate: file("gate.json", { result: "passed", expected: candidate, observed: { admin_server_build: "x" }, checks: [{ name: "build-id", ok: true, token: PLANTED }] }),
    e2e: file("e2e.json", { result: "passed", cases: [{ id: "linux-root-policy", result: "passed", error: PLANTED, ms: 5 }], target: { admin_url: PLANTED } }),
    deploy: file("deploy.json", { command: "deploy", result: "promoted", candidate, previous_known_good: { build_id: "v2026.12.000140", repository_commit: "d".repeat(40), image: "reach-server:v2026.12.000140", release_sha256: "e".repeat(64) }, checks: [{ name: "smoke-tunnel-ready", ok: true, container: PLANTED }], private_path: PLANTED }),
  });
  assert.deepEqual(summary.release, { build_id: "v2026.12.000150", repository_commit: "b".repeat(40), release_sha256: sha });
  assert.deepEqual(summary.staging_gate, { result: "passed", checks: [{ name: "build-id", ok: true }] });
  assert.deepEqual(summary.staging_e2e, { result: "passed", cases: [{ id: "linux-root-policy", result: "passed" }] });
  assert.deepEqual((summary.production as { checks: unknown }).checks, [{ name: "smoke-tunnel-ready", ok: true }]);
  assert.equal((summary.production as { previous_known_good: { build_id: string } }).previous_known_good.build_id, "v2026.12.000140", "rollback target stays identifiable");
  assert.ok(!JSON.stringify(summary).includes(PLANTED), "no input value outside the copied fields reaches the summary");
});

test("a failed promotion is documented too, and a job that never ran is recorded as not-run", () => {
  const failed = deliveryEvidence({ commit: "c".repeat(40), pipeline: "151", gate: file("g2.json", { result: "passed", expected: candidate, checks: [] }), e2e: path.join(dir, "missing-e2e.json"), deploy: file("d2.json", { command: "deploy", result: "candidate-failed", candidate, rollback: "restored", checks: [{ name: "smoke-mcp-route", ok: false }], previous_known_good: { build_id: "v1", repository_commit: "d".repeat(40), image: "i" } }) });
  assert.equal(failed.staging_e2e, "not-run");
  assert.deepEqual([(failed.production as { result: string }).result, (failed.production as { rollback: string }).rollback], ["candidate-failed", "restored"]);
  const none = deliveryEvidence({ commit: "", pipeline: "", gate: path.join(dir, "n1"), e2e: path.join(dir, "n2"), deploy: path.join(dir, "n3") });
  assert.deepEqual([none.staging_gate, none.staging_e2e, none.production, none.release.build_id], ["not-run", "not-run", "not-run", null]);
});
