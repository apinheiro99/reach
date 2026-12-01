// The one-page delivery record of a pipeline: which commit and release (build id + manifest digest) went through which gate and what PRODUCTION answered. It only reads the evidence
// files the jobs already keep, copies identities and results by name (never a whole record, so nothing else can leak in) and writes one small JSON. A missing file is recorded as "not-run".
//   node scripts/git-ci/delivery-evidence.ts --gate <file> --e2e <file> --deploy <file> --out <file>   (CI_COMMIT_SHA and CI_PIPELINE_IID come from the pipeline)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Untrusted } from "../release/manifest.ts";

const read = (file: string): Untrusted => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
const checks = (list: Untrusted): { name: string; ok: boolean }[] => (Array.isArray(list) ? list.map((c: Untrusted) => ({ name: String(c.name), ok: c.ok === true })) : []);

export type Inputs = { gate: string; e2e: string; deploy: string; commit: string; pipeline: string };

export function deliveryEvidence({ gate, e2e, deploy, commit, pipeline }: Inputs) {
  const g = read(gate);
  const e = read(e2e);
  const d = read(deploy);
  return {
    pipeline_iid: pipeline,
    commit_sha: commit,
    release: { build_id: d?.candidate?.build_id ?? g?.expected?.build_id ?? null, repository_commit: d?.candidate?.repository_commit ?? g?.expected?.repository_commit ?? null, release_sha256: d?.candidate?.release_sha256 ?? null },
    staging_gate: g === null ? "not-run" : { result: g.result, checks: checks(g.checks) },
    staging_e2e: e === null ? "not-run" : { result: e.result, cases: (e.cases ?? []).map((c: Untrusted) => ({ id: String(c.id), result: c.result })) },
    production: d === null ? "not-run" : { command: d.command, result: d.result, checks: checks(d.checks), rollback: d.rollback ?? null, previous_known_good: d.previous_known_good ?? null },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const flags: Record<string, string> = {};
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i += 2) flags[argv[i]!.slice(2)] = argv[i + 1]!;
    for (const name of ["gate", "e2e", "deploy", "out"]) if (!flags[name]) throw new Error(`missing --${name}`);
    const summary = deliveryEvidence({ gate: flags.gate!, e2e: flags.e2e!, deploy: flags.deploy!, commit: process.env.CI_COMMIT_SHA ?? "", pipeline: process.env.CI_PIPELINE_IID ?? "" });
    mkdirSync(path.dirname(path.resolve(flags.out!)), { recursive: true });
    writeFileSync(flags.out!, `${JSON.stringify(summary, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
}
