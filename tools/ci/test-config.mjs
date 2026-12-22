// What is this project's own: which tests exist and how one of them runs. The algorithm is test-split.mjs.
import { spawnSync } from "node:child_process";
import { globSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const TIMEOUT = "--test-timeout=120000";
// The release proofs live in one file and are split by top-level test name; they all use the artifact of "Release Build".
const PROOFS = "tests/release/release-build.test.ts";
// Every run also leaves a JUnit report as an artifact.
const report = (name) => {
  mkdirSync("ci-summary", { recursive: true });
  return ["--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=junit", `--test-reporter-destination=${path.resolve("ci-summary", `${name.replace(/[^a-zA-Z0-9]+/g, "-")}.xml`)}`];
};
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const proofNames = () => [...readFileSync(PROOFS, "utf8").matchAll(/^test\("((?:[^"\\]|\\.)*)"/gm)].map((m) => JSON.parse(`"${m[1].replace(/\\(?!["\\])/g, "\\\\")}"`));

function proofs(items) {
  const result = spawnSync(process.execPath, ["--test", ...report(`release-${items[0]}`), TIMEOUT, `--test-name-pattern=^(${items.map(escape).join("|")})$`, PROOFS], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(`${result.stdout}${result.stderr}`);
  const times = new Map([...result.stdout.matchAll(/^\s*[✔✖] (.+) \((\d+(?:\.\d+)?)ms\)/gm)].map((m) => [m[1], Number(m[2])]));
  const tests = items.filter((item) => times.has(item)).map((item) => ({ path: item, duration_ms: Math.max(1, Math.round(times.get(item))) }));
  return { tests, failed: result.status !== 0 };
}

const setup = ["node scripts/git-ci/ensure-machine-id.ts"];

export default {
  default: {
    tags: ["reach"],
    image: "node:24-bookworm",
    cache: { key: { files: ["package-lock.json"] }, paths: [".npm/"] },
    before_script: ["npm ci --cache .npm --prefer-offline --no-audit --no-fund"],
  },
  groups: {
    unit: {
      list: () => ["tests/*.test.ts", "packages/*/tests/*.test.ts", "tools/tests/*.test.mjs"].flatMap((p) => globSync(p)).sort(),
      command: (file) => {
        const cwd = /^packages\/[^/]+/.exec(file)?.[0] ?? ".";
        return { cmd: process.execPath, args: ["--test", ...report(file), TIMEOUT, path.relative(cwd, file)], cwd };
      },
      setup,
      job: {},
    },
    release: {
      list: proofNames,
      batch: proofs,
      setup,
      needs: ["Release Build"],
      job: { variables: { REACH_RELEASE_TEST_OUT: "$CI_PROJECT_DIR/.release-test" } },
    },
  },
};
