#!/usr/bin/env node
// Shared by every project, byte for byte: do not adapt it here, change test-config.mjs.
// plan     -> recovers the timings and writes the child pipeline (ci-plan/child.yml, JSON is valid YAML)
// run <g>  -> runs one shard of group <g> and times each item
// history  -> joins the timings and publishes them for the next pipeline
// The number of shards follows the wall time the group really took; the time of each item only balances them (LPT).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const TARGET_MS = 90_000;
export const MAX_SHARDS = 16;
const HISTORY = "ci-history/test-durations.json";
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const positive = (ms) => Number.isFinite(ms) && ms > 0;

export function readHistory(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return {
      tests: (data.tests ?? []).filter((t) => typeof t?.path === "string" && positive(t.duration_ms)),
      wall_ms: Object.fromEntries(Object.entries(data.wall_ms ?? {}).filter(([, ms]) => positive(ms))),
    };
  } catch {
    return { tests: [], wall_ms: {} };
  }
}

export const shardCount = (wall) => Math.max(1, Math.min(Math.ceil((wall ?? 0) / TARGET_MS), MAX_SHARDS));

/** Longest Processing Time first: the longest item goes to the lightest shard. An unknown item weighs the median. */
export function buildShards(items, tests, wanted) {
  if (items.length === 0 || new Set(items).size !== items.length) throw new Error("empty or duplicated test inventory");
  const known = new Map(tests.filter((t) => items.includes(t.path)).map((t) => [t.path, t.duration_ms]));
  const sorted = [...known.values()].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 1;
  const estimate = (item) => known.get(item) ?? median;
  const shards = Array.from({ length: Math.max(1, Math.min(wanted, items.length, MAX_SHARDS)) }, () => ({ ms: 0, items: [] }));
  for (const item of [...items].sort((a, b) => estimate(b) - estimate(a) || byName(a, b))) {
    const lightest = shards.reduce((best, shard) => (shard.ms < best.ms ? shard : best));
    lightest.items.push(item);
    lightest.ms += estimate(item);
  }
  return shards.map((shard) => shard.items);
}

export function childPipeline(config, counts, reuse) {
  const jobs = {};
  if (!reuse) {
    for (const [name, group] of Object.entries(config.groups)) {
      jobs[`Tests: ${name}`] = {
        ...group.job,
        stage: "test",
        parallel: counts[name],
        // group.needs: jobs of the parent pipeline whose artifacts the tests use (a built release, for instance).
        needs: ["test-plan", ...(group.needs ?? [])].map((job) => ({ pipeline: "$PARENT_PIPELINE_ID", job })),
        script: [...(group.setup ?? []), `node tools/ci/test-split.mjs run ${name}`],
        artifacts: { when: "always", expire_in: "3 days", paths: ["ci-results/", "ci-summary/", ...(group.artifacts ?? [])] },
      };
    }
  }
  return {
    default: config.default,
    stages: ["test", "history"],
    ...jobs,
    "test-history": {
      stage: "history",
      needs: [{ pipeline: "$PARENT_PIPELINE_ID", job: "test-plan" }, ...Object.keys(jobs).map((job) => ({ job, artifacts: true }))],
      before_script: [],
      script: ["node tools/ci/test-split.mjs history"],
      artifacts: { expire_in: "3 days", paths: ["ci-results/test-durations.json"] },
    },
  };
}

function write(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

// The package registry keeps the last timings across branches: the default branch reuses validations and measures nothing.
function registry(args) {
  const url = `${process.env.CI_API_V4_URL}/projects/${process.env.CI_PROJECT_ID}/packages/generic/test-durations/latest/test-durations.json`;
  const ca = process.env.CI_SERVER_TLS_CA_FILE ? ["--cacert", process.env.CI_SERVER_TLS_CA_FILE] : [];
  return spawnSync("curl", ["-fsS", ...ca, "--header", `JOB-TOKEN: ${process.env.CI_JOB_TOKEN}`, ...args, url], { stdio: "inherit" }).status === 0;
}

async function plan(config) {
  mkdirSync("ci-history", { recursive: true });
  if (process.env.CI_API_V4_URL && !registry(["-o", HISTORY])) console.log("no duration history yet");
  const history = readHistory(HISTORY);
  const counts = {};
  for (const [name, group] of Object.entries(config.groups)) counts[name] = buildShards(await group.list(), history.tests, shardCount(history.wall_ms[name])).length;
  write("ci-plan/history.json", history);
  const reuse = process.env.REUSE_VALIDATION === "true";
  write("ci-plan/child.yml", childPipeline(config, counts, reuse));
  console.log(reuse ? "validation reused: no test runs again" : `shards: ${JSON.stringify(counts)}; history of ${history.tests.length} items`);
}

// group.command(item) runs one item (several at a time); group.batch(items) runs them all at once and reports the times itself.
export async function runShard(group, items) {
  if (group.batch) return group.batch(items);
  const queue = [...items];
  const tests = [];
  let failed = false;
  const one = (item) => new Promise((resolve) => {
    const { cmd, args = [], cwd = "." } = group.command(item);
    const start = performance.now();
    const output = [];
    const child = spawn(cmd, args, { cwd });
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.on("error", (error) => output.push(Buffer.from(`${error.message}\n`)));
    child.on("close", (code) => {
      tests.push({ path: item, duration_ms: Math.max(1, Math.round(performance.now() - start)) });
      failed ||= code !== 0;
      process.stdout.write(`\n== ${item}${code === 0 ? "" : ` FAILED (${code})`}\n${Buffer.concat(output).toString()}`);
      resolve();
    });
  });
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await one(item);
  };
  const parallel = group.concurrency ?? Math.max(1, availableParallelism() - 1);
  await Promise.all(Array.from({ length: parallel }, worker));
  return { tests, failed };
}

async function run(config, name) {
  const group = config.groups[name];
  if (!group) throw new Error(`unknown test group ${name}`);
  const index = Number(process.env.CI_NODE_INDEX ?? 1);
  const all = await group.list();
  const items = buildShards(all, readHistory("ci-plan/history.json").tests, Number(process.env.CI_NODE_TOTAL ?? 1))[index - 1] ?? [];
  console.log(`shard ${index}: ${items.length} of ${all.length} items`);
  mkdirSync("ci-results", { recursive: true });
  const start = performance.now();
  const { tests, failed } = await runShard(group, items);
  write(`ci-results/durations-${name}-${index}.json`, { tests, wall_ms: { [name]: Math.round(performance.now() - start) } });
  process.exitCode = failed ? 1 : 0;
}

// A reused validation measures nothing: the history that `plan` recovered is published again.
export function joinTimings() {
  let parts = [];
  try {
    parts = readdirSync("ci-results").filter((f) => /^durations-.+-\d+\.json$/.test(f));
  } catch {
    // no shard ran
  }
  if (parts.length === 0) return readHistory("ci-plan/history.json");
  const all = parts.map((f) => readHistory(`ci-results/${f}`));
  const wall_ms = {};
  for (const part of all) for (const [name, ms] of Object.entries(part.wall_ms)) wall_ms[name] = (wall_ms[name] ?? 0) + ms;
  return { tests: all.flatMap((p) => p.tests).sort((a, b) => byName(a.path, b.path)), wall_ms };
}

function history() {
  const data = joinTimings();
  write("ci-results/test-durations.json", data);
  if (process.env.CI_API_V4_URL && !registry(["--upload-file", "ci-results/test-durations.json"])) process.exitCode = 1;
  console.log(`${data.tests.length} timings`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, name] = process.argv.slice(2);
  const { default: config } = await import(pathToFileURL(path.resolve(import.meta.dirname, "test-config.mjs")).href);
  if (command === "plan") await plan(config);
  else if (command === "run" && name) await run(config, name);
  else if (command === "history") history();
  else {
    console.error("usage: test-split.mjs <plan|run <group>|history>");
    process.exit(2);
  }
}
