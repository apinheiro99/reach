#!/usr/bin/env node
// Run one CI validation command and always leave a compact artifact summary.
// The summary records command identity/result only; the raw output is also kept in <gate>.log.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import path from "node:path";
import process from "node:process";

const [name, ...command] = process.argv.slice(2);
if (!name || command.length === 0) {
  console.error("usage: validation-summary.ts <gate-name> <command> [args...]");
  process.exit(2);
}

const started = new Date();
const safe = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "validation";
const outDir = path.resolve("ci-summary");
mkdirSync(outDir, { recursive: true });
// The output is shown as it arrives and kept as a log artifact.
const chunks: Buffer[] = [];
const status_code = await new Promise<number>((resolve) => {
  const child = spawn(command[0] ?? "", command.slice(1), { stdio: ["ignore", "pipe", "pipe"], shell: false, env: process.env });
  child.stdout.on("data", (chunk: Buffer) => (chunks.push(chunk), process.stdout.write(chunk)));
  child.stderr.on("data", (chunk: Buffer) => (chunks.push(chunk), process.stderr.write(chunk)));
  child.on("error", () => resolve(1));
  child.on("close", (code) => resolve(code ?? 1));
});
writeFileSync(path.join(outDir, `${safe}.log`), Buffer.concat(chunks));
const finished = new Date();
const exitCode = status_code;
const status = exitCode === 0 ? "PASS" : "FAIL";
const summary = {
  gate: name,
  status,
  exit_code: exitCode,
  command: command.join(" "),
  pipeline_id: process.env.CI_PIPELINE_ID ?? null,
  pipeline_iid: process.env.CI_PIPELINE_IID ?? null,
  job_id: process.env.CI_JOB_ID ?? null,
  job_name: process.env.CI_JOB_NAME ?? name,
  ref: process.env.CI_COMMIT_REF_NAME ?? null,
  commit_sha: process.env.CI_COMMIT_SHA ?? null,
  started_at: started.toISOString(),
  finished_at: finished.toISOString(),
  duration_seconds: Math.max(0, Math.round((finished.getTime() - started.getTime()) / 1000)),
};

writeFileSync(path.join(outDir, `${safe}.json`), JSON.stringify(summary, null, 2) + "\n");
writeFileSync(
  path.join(outDir, `${safe}.txt`),
  [
    `Gate: ${summary.gate}`,
    `Status: ${summary.status}`,
    `Exit code: ${summary.exit_code}`,
    `Command: ${summary.command}`,
    `Pipeline: ${summary.pipeline_id ?? "-"}`,
    `Job: ${summary.job_id ?? "-"}`,
    `Ref: ${summary.ref ?? "-"}`,
    `Commit: ${summary.commit_sha ?? "-"}`,
    `Duration: ${summary.duration_seconds}s`,
    "",
  ].join("\n"),
);

process.exit(exitCode);
