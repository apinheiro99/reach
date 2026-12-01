// The post-deploy acceptance gate of staging: it looks at the running Server from outside its host, over the network, and decides whether this
// pipeline's release may go further. It only reads (GET, no credential, redirects never followed) and deploys nothing.
//   node scripts/git-ci/staging-gate.ts --release <dir> --service-url <origin> --admin-url <origin> --evidence <file> [--retries <n>] [--interval-ms <ms>]
// The expected identity is the manifest of the same release "Build Release" produced; readiness is polled a bounded number of times, then
// every check runs once.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { defaultDeps, isDataPlaneChallenge, type Deps } from "../../deploy/prod/deploy.ts";
import { MANIFEST_NAME, SERVED_DIR, type Untrusted } from "../release/manifest.ts";

export type Gate = { release: string; serviceUrl: string; adminUrl: string; evidence: string; retries: number; intervalMs: number };
type Identity = { build_id: string; repository_commit: string };

/** The parsed body of a 200 answer; anything else (status, transport, not JSON) is "no answer". */
async function readJson(deps: Pick<Deps, "http">, url: string): Promise<{ status: number; json: Untrusted }> {
  const res = await deps.http(url).catch(() => null);
  if (res === null || res.status !== 200) return { status: res?.status ?? 0, json: null };
  try {
    return { status: res.status, json: JSON.parse(res.body) };
  } catch {
    return { status: res.status, json: null };
  }
}

export async function stagingGate(gate: Gate, deps: Pick<Deps, "http" | "sleep"> = defaultDeps()) {
  const { release }: { release: Identity } = JSON.parse(readFileSync(path.join(gate.release, SERVED_DIR, MANIFEST_NAME), "utf8"));
  const expected: Identity = { build_id: release.build_id, repository_commit: release.repository_commit };

  let manifest = await readJson(deps, `${gate.serviceUrl}/release/manifest`);
  let attempts = 1;
  for (; manifest.json === null && attempts < gate.retries; attempts++) {
    await deps.sleep(gate.intervalMs);
    manifest = await readJson(deps, `${gate.serviceUrl}/release/manifest`);
  }
  const running: Untrusted = manifest.json?.release ?? null;
  const health = await deps.http(`${gate.serviceUrl}/health`).catch(() => ({ status: 0, body: "", challenge: null }));
  const admin = await readJson(deps, `${gate.adminUrl}/admin/api/clients`);

  const observed = { build_id: running?.build_id ?? null, repository_commit: running?.repository_commit ?? null, admin_server_build: admin.json?.server_build ?? null };
  const checks = [
    { name: "release-manifest", ok: manifest.json !== null, status: manifest.status },
    { name: "build-id", ok: observed.build_id === expected.build_id },
    { name: "repository-commit", ok: observed.repository_commit === expected.repository_commit },
    { name: "unauthenticated-challenge", ok: isDataPlaneChallenge(health), status: health.status, bearer_challenge: health.challenge === "Bearer", empty_body: health.body === "" },
    { name: "admin-read", ok: admin.status === 200 && observed.admin_server_build === expected.build_id, status: admin.status },
  ];
  const result = { result: checks.every((c) => c.ok) ? "passed" : "failed", attempts, expected, observed, checks };
  mkdirSync(path.dirname(path.resolve(gate.evidence)), { recursive: true });
  writeFileSync(gate.evidence, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

export function parseGate(argv: string[]): Gate {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]!.startsWith("--") || argv[i + 1] === undefined) throw new Error(`bad argument ${argv[i]}`);
    flags[argv[i]!.slice(2)] = argv[i + 1]!;
  }
  const need = (name: string) => {
    if (!flags[name]) throw new Error(`missing --${name}`);
    return flags[name];
  };
  const count = (name: string, fallback: number) => {
    const value = Number(flags[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`);
    return value;
  };
  return { release: need("release"), serviceUrl: need("service-url"), adminUrl: need("admin-url"), evidence: need("evidence"), retries: count("retries", 30), intervalMs: count("interval-ms", 2000) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await stagingGate(parseGate(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.result === "passed" ? 0 : 1);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
}
