// The blocking STAGING regression suite, run after the "Staging Gate" against the same running Server, through its direct Admin API and the service plane (no tunnel):
//   node scripts/git-ci/staging-e2e.ts --service-url <origin> --admin-url <origin> --evidence <file>
// Exit 0 only when every case passed and the run left nothing behind; the evidence file lists each case. Cases live in staging-e2e/cases.ts.
import { randomBytes } from "node:crypto";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Untrusted } from "../release/manifest.ts";
import { cases } from "./staging-e2e/cases.ts";
import { adminApi, runSuite, type Ctx } from "./staging-e2e/harness.ts";
import { startTestClient } from "./staging-e2e/test-client.ts";

export type Target = { serviceUrl: string; adminUrl: string; evidence: string };

export function parseTarget(argv: string[]): Target {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]!.startsWith("--") || argv[i + 1] === undefined) throw new Error(`bad argument ${argv[i]}`);
    flags[argv[i]!.slice(2)] = argv[i + 1]!;
  }
  const need = (name: string) => {
    if (!flags[name]) throw new Error(`missing --${name}`);
    return flags[name];
  };
  return { serviceUrl: need("service-url"), adminUrl: need("admin-url"), evidence: need("evidence") };
}

export async function runStagingE2e(target: Target) {
  const admin = adminApi(target.adminUrl);
  const manifest: Untrusted = await (await fetch(`${target.serviceUrl}/release/manifest`, { signal: AbortSignal.timeout(20_000) })).json();
  const build: string = manifest.release.build_id;
  const runId = randomBytes(4).toString("hex");
  const startClient: Ctx["startClient"] = async (options) => startTestClient({ serviceUrl: target.serviceUrl, runId, name: options.name, build: options.build ?? build, ...(options.protocolVersion !== undefined ? { protocolVersion: options.protocolVersion } : {}), ...(options.identity ? { identity: options.identity } : {}) });
  return runSuite(cases, { admin, adminUrl: target.adminUrl, serviceUrl: target.serviceUrl, build, runId, startClient, evidence: target.evidence });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const evidence = await runStagingE2e(parseTarget(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
    process.exit(evidence.result === "passed" ? 0 : 1);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
}
