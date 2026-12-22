// GitHub publication: the CI script pushes the exact tested SHA and its release tag, never by force.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

const SCRIPT = path.join(import.meta.dirname, "..", "tools", "ci", "publish-github.sh");
const TAG = "v2026.11.000042";
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY } });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function scene() {
  const root = mkdtempSync(path.join(tmpdir(), "reach-publish-"));
  const [origin, github, work] = ["origin.git", "github.git", "work"].map((d) => path.join(root, d)) as [string, string, string];
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "init", "--bare", "-b", "main", github);
  git(root, "init", "-b", "main", work);
  git(work, "remote", "add", "origin", origin);
  writeFileSync(path.join(work, "a.txt"), "one");
  git(work, "add", ".");
  git(work, "commit", "-m", "one");
  const sha = git(work, "rev-parse", "HEAD");
  git(work, "tag", TAG, sha);
  git(work, "push", "origin", "main", `refs/tags/${TAG}`);
  const env = { PATH: process.env.PATH ?? "", CI_COMMIT_SHA: sha, CI_PIPELINE_CREATED_AT: "2026-11-23T10:00:00Z", CI_PIPELINE_IID: "42", GITHUB_SSH_KEY_B64: "eA==", GITHUB_REPOSITORY: github, RELEASE_TAG: TAG };
  const run = (extra: Record<string, string> = {}) => spawnSync("bash", [SCRIPT], { cwd: work, encoding: "utf8", env: { ...env, ...extra } });
  return { github, work, sha, run };
}

test("publishes the tested commit and its tag", () => {
  const s = scene();
  const r = s.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(s.github, "rev-parse", "refs/heads/main"), s.sha);
  assert.equal(git(s.github, "rev-parse", `refs/tags/${TAG}^{commit}`), s.sha);
});

test("never overwrites a main that is not an ancestor, and publishes no tag then", () => {
  const s = scene();
  git(s.work, "checkout", "--orphan", "other");
  git(s.work, "commit", "-m", "elsewhere");
  git(s.work, "push", s.github, "other:main");
  assert.notEqual(s.run().status, 0);
  assert.notEqual(git(s.github, "rev-parse", "refs/heads/main"), s.sha);
  assert.equal(git(s.github, "tag"), "");
});

test("refuses a tag that is not the tested commit and fails without variables", () => {
  const s = scene();
  assert.notEqual(s.run({ CI_COMMIT_SHA: "0".repeat(40) }).status, 0);
  assert.notEqual(s.run({ GITHUB_SSH_KEY_B64: "" }).status, 0);
  assert.equal(git(s.github, "tag"), "");
});
