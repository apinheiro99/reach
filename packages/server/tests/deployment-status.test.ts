import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuditWriter } from "../src/audit.ts";
import { readDeploymentStatus, releaseVersion } from "../src/deployment-status.ts";
import { deploymentView } from "../src/system-info.ts";
import { RotatingTextWriter } from "@reach-mcp/shared/logging";

const COMMIT = "a".repeat(40);
const projection = (over: Record<string, unknown> = {}) => ({
  schema_version: 1, tunnel: "secure-mcp-tunnel",
  current: { build_id: "v1.2.3", repository_commit: COMMIT, image: "reach-server:v1.2.3", deployed_at: "2026-12-01T10:00:00.000Z", private_path: "/srv/reach-private", release_sha256: "f".repeat(64) },
  previous: { build_id: "v1.2.2", repository_commit: "b".repeat(40) }, deployment_order: 7,
  verification: { at: "2026-12-01T10:00:00.000Z", ok: true, checks: [{ name: "health", ok: true }, { name: "smoke-tunnel-ready", ok: true }] }, ...over,
});
const write = (value: unknown) => {
  const dir = mkdtempSync(path.join(tmpdir(), "reach-depstatus-"));
  const file = path.join(dir, "server-status.json");
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return { dir, file };
};

test("deployment status: a valid PROD projection (tunnel on) and a STAGING one (tunnel off) are read as the controller wrote them", () => {
  const prod = readDeploymentStatus(write(projection()).file);
  assert.ok(prod.available);
  assert.deepEqual([prod.tunnel, prod.current.build_id, prod.current.private_path, prod.previous?.build_id, prod.deployment_order, prod.verification.ok], ["secure-mcp-tunnel", "v1.2.3", "/srv/reach-private", "v1.2.2", 7, true]);
  const staging = readDeploymentStatus(write(projection({ tunnel: "off", previous: null, verification: { at: "2026-12-01T10:00:00.000Z", ok: true, checks: [{ name: "health", ok: true }] } })).file);
  assert.ok(staging.available);
  assert.deepEqual([staging.tunnel, staging.previous], ["off", null]);
});

test("deployment status: not configured, missing, malformed JSON and a wrong schema all fail soft with a closed reason", () => {
  assert.deepEqual(readDeploymentStatus(undefined), { available: false, reason: "not_configured" });
  assert.deepEqual(readDeploymentStatus(path.join(tmpdir(), "reach-no-such-status.json")), { available: false, reason: "missing" });
  assert.deepEqual(readDeploymentStatus(write("{not json").file), { available: false, reason: "invalid" });
  for (const bad of [{ ...projection(), schema_version: 2 }, projection({ tunnel: "sometimes" }), projection({ current: { build_id: "x" } }), projection({ verification: { at: "t", ok: "yes", checks: [] } }), projection({ verification: { at: "t", ok: true, checks: [{ name: "health" }] } }), [], null]) {
    assert.deepEqual(readDeploymentStatus(write(bad).file), { available: false, reason: "invalid" }, JSON.stringify(bad));
  }
});

test("deployment view: a projection for another build is flagged stale, the private directory is the Server's own, and recent actions are the newest audit events only", () => {
  const { dir, file } = write(projection());
  const logs = path.join(dir, "logs");
  mkdirSync(logs);
  const clock = (iso: string) => () => new Date(iso);
  const audit = (iso: string) => new AuditWriter(new RotatingTextWriter({ dir: logs, base: "audit", settings: () => ({ max_bytes: 1_000_000, retention_days: 5 }), now: clock(iso) }), clock(iso));
  for (const [i, action] of ["client_enable", "client_disable", "client_rotate", "config_edit"].entries()) audit(`2026-12-01T10:0${i}:00Z`).record({ actor: "admin", action, client_id: "laptop", result: "ok" });
  writeFileSync(path.join(logs, "reach.log"), "2026-12-01T10:09:00Z INFO runtime operational line that is not an administrative action\n");
  const view = deploymentView({ statusFile: file, privateDir: dir, logsDir: logs, serverBuild: "v1.2.3" });
  assert.ok(view.status.available && view.status.matches_running_build);
  assert.deepEqual(view.recent_actions.map((e) => [e.source, e.event]), [["audit", "config_edit"], ["audit", "client_rotate"], ["audit", "client_disable"]]);
  assert.deepEqual(view.private_mount, { path: dir, available: true, writable: true });
  const stale = deploymentView({ statusFile: file, serverBuild: "v9.9.9" });
  assert.ok(stale.status.available && !stale.status.matches_running_build);
  assert.deepEqual([stale.private_mount, stale.recent_actions], [null, []]);
  assert.deepEqual(deploymentView({ serverBuild: "v1" }).status, { available: false, reason: "not_configured" });
});

test("the version shown is the release of this very build, otherwise the build id", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "reach-version-"));
  const file = path.join(dir, "server-status.json");
  const record = { build_id: "v-build", repository_commit: "a".repeat(40), image: "i", deployed_at: "2026-11-16T00:00:00.000Z", private_path: null, release_tag: "v2026.12.000007" };
  writeFileSync(file, JSON.stringify({ schema_version: 1, tunnel: "off", current: record, previous: null, verification: { at: record.deployed_at, ok: true, checks: [] } }));
  assert.equal(releaseVersion(file, "v-build"), "v2026.12.000007");
  assert.equal(releaseVersion(file, "v-other"), "v-other");
  assert.equal(releaseVersion(undefined, "v-build"), "v-build");
});
