import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
// @ts-expect-error plain JavaScript shared pipeline configuration
import testConfig, { proofNames } from "../tools/ci/test-config.mjs";

const ci = readFileSync(new URL("../.gitlab-ci.yml", import.meta.url), "utf8");

// Top-level block of a job/template: from its header line to the next top-level key.
function block(name: string): string {
  const lines = ci.split("\n");
  const start = lines.findIndex((l) => l === `${name}:` || l === `"${name}":`);
  assert.ok(start >= 0, `missing block ${name}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[^\s#]/.test(lines[i]!)) { end = i; break; }
  }
  return lines.slice(start, end).join("\n");
}

const validationJobs = ["Public Release Check", "Lint", "Type Check: Root", "Type Check: Shared", "Type Check: Client", "Type Check: Server", "Package Check", "Release Build"];

test("every branch push runs validation, and nothing else creates a pipeline", () => {
  assert.match(block("workflow"), /\$CI_PIPELINE_SOURCE == "push" && \$CI_COMMIT_BRANCH'/);
  assert.match(block(".branch-push-only"), /\$CI_PIPELINE_SOURCE == "push" && \$CI_COMMIT_BRANCH'/);
  assert.match(block(".validate"), /extends: \.branch-push-only/);
  for (const job of validationJobs) {
    const b = block(job);
    assert.match(b, /extends: \.validate/, `${job} must reuse the validation template`);
    assert.match(b, /node scripts\/validation-summary\.ts "/, `${job} must run through the summary wrapper`);
    assert.doesNotMatch(b, /allow_failure/, `${job} must stay blocking`);
  }
});

test("every test is run by the shared split: all files, and each release proof once", () => {
  assert.match(block("test-plan"), /node tools\/ci\/test-split\.mjs plan/);
  assert.match(block("Tests"), /strategy: depend/);
  assert.match(block("Tests"), /needs: \["test-plan", "Release Build"\]/);
  const files = testConfig.groups.unit.list();
  for (const file of readdirSync(new URL(".", import.meta.url)).filter((f) => f.endsWith(".test.ts"))) assert.ok(files.includes(`tests/${file}`), `${file} is listed`);
  const source = readFileSync(new URL("./release/release-build.test.ts", import.meta.url), "utf8");
  const declared = source.match(/^\s*(test|it)(\.\w+)?\(/gm) ?? [];
  assert.equal(proofNames().length, declared.length, "a release proof declared another way would be silently skipped");
});

test("release validation builds once and the proofs reuse that artifact", () => {
  const build = block("Release Build");
  assert.equal((ci.match(/--out \.release-test/g) ?? []).length, 1, "validation builds the expensive release once");
  assert.match(build, /- \.release-test\//);
  assert.deepEqual(testConfig.groups.release.needs, ["Release Build"]);
});

test("type checking is split across root and the three workspaces", () => {
  assert.match(block("Type Check: Root"), /tsc -p tsconfig\.json/);
  for (const [job, workspace] of [["Type Check: Shared", "packages/shared"], ["Type Check: Client", "packages/client"], ["Type Check: Server", "packages/server"]] as const) {
    assert.match(block(job), new RegExp(`npm run typecheck --workspace ${workspace.replace("/", "\\/")}`));
  }
});

test("the validation template publishes ci-summary on success and failure", () => {
  const b = block(".validate");
  assert.match(b, /when: always/);
  assert.match(b, /expire_in: 14 days/);
  assert.match(b, /- ci-summary\//);
});

test("release tag: only after the staging suite, on delivery branches, with the job token and no result tags", () => {
  const b = block("Release Tag");
  assert.match(b, /extends: \.release-push/);
  assert.match(b, /stage: release/);
  assert.match(b, /- job: "E2E Staging"/);
  assert.match(b, /tools\/ci\/release-tag\.sh/);
  assert.doesNotMatch(ci, /ci-tag-|-fail/);
  assert.doesNotMatch(ci, /sslVerify|GIT_SSL_NO_VERIFY|--insecure/i);
});

test("CI has no dependency on any external project", () => {
  assert.doesNotMatch(ci, /git clone/);
  assert.doesNotMatch(ci, /GITGATE_PROJECT_PATH/);
  assert.doesNotMatch(ci, /gitgate/i);
});

test("production delivery: the release job needs every validation job; only the default branch releases and deploys, every other branch stops after validation", () => {
  const release = block("Build Release");
  for (const job of [...validationJobs, "Tests"]) assert.match(release, new RegExp(`- "${job}"`), `Build Release must need ${job}`);
  assert.match(release, /stage: package/);
  assert.match(release, /VERSION="v\$\(date -u -d "\$CI_PIPELINE_CREATED_AT" \+%Y\.%m\)\.\$\(printf "%06d" "\$CI_PIPELINE_IID"\)"/, "the release version is the release tag");
  assert.match(release, /--build-id "\$VERSION" --repository-commit "\$CI_COMMIT_SHA"/, "the release identity is the Git tag version");
  assert.match(release, /extends: \.release-push/);
  const rules = block(".release-push");
  assert.match(rules, /\$CI_COMMIT_TAG'\n\s+when: never/, "no release for tag pipelines");
  assert.match(rules, /\$CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH'\n/);
  assert.doesNotMatch(rules, /feature|sprint/, "a branch never gets a release");
  assert.doesNotMatch(block("Deploy Staging") + block("Deploy Production"), /feature|sprint-/, "a branch never reaches a server");
  assert.doesNotMatch(ci, /Deploy Candidate/);
  assert.doesNotMatch(rules, /task/, "Task branches must not build releases");
  assert.doesNotMatch(ci, /task-37|task-\d+/, "no per-Task branch exception");
  const shared = block(".deploy-release");
  assert.match(shared, /- job: "Build Release"\n\s+artifacts: true/, "deploy consumes the release of the same pipeline");
  assert.match(shared, /node scripts\/git-ci\/remote-deploy\.ts deploy --release release /, "deploy sends the Build Release artifacts to the target's controller");
  const production = block("Deploy Production");
  assert.match(production, /- \.deploy-release\n\s+- \.production/);
  assert.match(production, /\$CI_COMMIT_TAG'\n\s+when: never/);
  assert.match(production, /\$CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH'\n/);
  assert.doesNotMatch(production, /when: manual|feature\//, "Deploy Production runs by itself on the default branch only");
  assert.match(block("Rollback Production"), /\$CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH'\n\s+when: manual\n\s+allow_failure: true/);
  // PO order (2026-11-20): a deployment never waits for a click. The only manual job is Rollback, and it must never block the pipeline.
  const manual = ci.match(/when: manual/g) ?? [];
  assert.equal(manual.length, ci.match(/when: manual\n\s+allow_failure: true/g)?.length, "every manual job is allow_failure: true, so no pipeline is left blocked in manual");
  assert.equal(manual.length, 1, "Rollback Production is the only manual job");
});

const stageList = (): string[] => [...ci.slice(ci.indexOf("\nstages:"), ci.indexOf("\ndefault:")).matchAll(/^ {2}- (\w+)$/gm)].map((m) => m[1]!);
// The templates a job extends, in order.
function parentsOf(job: string): string[] {
  const m = /^ {2}extends:(?:[ ]*\n((?: {4}- .+\n?)+)|[ ]+(.+))/m.exec(block(job));
  return (m?.[1] ?? m?.[2] ?? "").split("\n").map((l) => l.replace(/^\s*- /, "").trim()).filter(Boolean);
}
// A job's stage is its own `stage:` or the one of a template it extends.
const stageOf = (job: string): string => /^ {2}stage: (\w+)$/m.exec(block(job))?.[1] ?? parentsOf(job).map(stageOf).find(Boolean) ?? "";
// The job names in a job's own `needs:`, or in the one of a template it extends.
function needsOf(job: string): string[] {
  const own = /^ {2}needs:(?: \[\]|\n((?: {4}.+\n?)+))/m.exec(block(job));
  if (own) return [...(own[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  return parentsOf(job).map(needsOf).find((n) => n.length > 0) ?? [];
}

test("the delivery order is exactly these stages, and every job sits in the stage that names its step", () => {
  assert.deepEqual(stageList(), ["precheck", "validate", "package", "deploy_staging", "e2e_staging", "release", "deploy_production"]);
  const expected: Record<string, string> = {
    "Release Tag": "release",
    "Build Release": "package",
    "Publish GitHub": "release",
    "Deploy Staging": "deploy_staging",
    "E2E Staging": "e2e_staging",
    "Deploy Production": "deploy_production",
    "Rollback Production": "deploy_production",
  };
  for (const job of validationJobs) expected[job] = "validate";
  for (const [job, stage] of Object.entries(expected)) assert.equal(stageOf(job), stage, `${job} belongs to ${stage}`);
  assert.doesNotMatch(ci, /stage: deploy$/m, "the retired deploy and publish stages are gone");
});

test("stage order is not bypassed: a needs edge never points to a later stage, and production waits for both staging verifications", () => {
  const order = stageList();
  for (const job of ["Build Release", "Release Tag", "Publish GitHub", "Deploy Staging", "E2E Staging", "Deploy Production"]) {
    const deps = needsOf(job);
    assert.ok(deps.length > 0, `${job} lists its prerequisites`);
    for (const dep of deps) assert.ok(order.indexOf(stageOf(dep)) <= order.indexOf(stageOf(job)), `${job} needs ${dep}, which must not be in a later stage`);
  }
  assert.ok(needsOf("E2E Staging").includes("Deploy Staging"), "the verification follows the staging deploy");
  for (const name of ["Deploy Production"]) {
    assert.ok(needsOf(name).includes("E2E Staging"), `${name} waits for the staging verification`);
    assert.ok(needsOf(name).includes("Build Release"), `${name} promotes the pipeline's Build Release`);
  }
  assert.ok(needsOf("Deploy Production").includes("Publish GitHub"), "a failed publication still blocks Deploy Production");
  assert.deepEqual(needsOf("Rollback Production"), [], "rollback stays independent of the staging stages");
});

test("production delivery: the runner only transports to the environment's controller, serialized per environment, with evidence and no target literal", () => {
  const shared = block(".deploy-job");
  assert.match(shared, /artifacts:\n\s+when: always[\s\S]*- deploy-evidence\//);
  assert.doesNotMatch(shared, /tags:|resource_group/, "deploy jobs run on the default reach runner; the lock belongs to the environment");
  assert.match(block(".deploy-release"), /extends: \.deploy-job/);
  assert.match(block(".production"), /environment:\n\s+name: production\n\s+resource_group: reach-production/);
  const staging = block("Deploy Staging");
  assert.match(staging, /extends:\n\s+- \.deploy-release\n\s+- \.target-staging/);
  assert.match(staging, /environment:\n\s+name: staging\n\s+resource_group: reach-staging/);
  assert.match(staging, /REACH_DEPLOY_FLAGS: "--tunnel off"/);
  assert.doesNotMatch(staging, /task|\.production|when: manual/);
  assert.match(staging, /\$CI_COMMIT_TAG'\n\s+when: never/);
  assert.match(block("Rollback Production"), /- \.deploy-job\n\s+- \.production/, "rollback shares the production lock");
  assert.match(block("Rollback Production"), /node scripts\/git-ci\/remote-deploy\.ts rollback /);
  assert.doesNotMatch(ci, new RegExp(["192", "168"].join("\\.") + "\\.|\\b10\\.\\d+\\.\\d+\\.\\d+|\\b172\\.(1[6-9]|2\\d|3[01])\\."), "no private network literal in the pipeline");
  assert.doesNotMatch(ci, /^\s+REACH_DEPLOY_(HOST|USER|SSH_KEY_B64|KNOWN_HOSTS): (?!\$)|StrictHostKeyChecking|ssh-keyscan/m, "target data comes from CI variables, never a literal");
  assert.doesNotMatch(ci.replace(block("Build Release"), ""), /docker (build|compose|push|run)|ssh |scp /, "no deployment logic in the YAML: only Build Release touches images");
  assert.match(block("Build Release"), /docker push "\$CI_REGISTRY_IMAGE:\$CI_COMMIT_SHA"[\s\S]*RELEASE_IMAGE=/, "the image is built once and its digest handed to the deploys");
});

test("E2E Staging checks the running release, then runs the blocking suite, and the production deploy needs it", () => {
  const e2e = block("E2E Staging");
  assert.match(e2e, /extends:\n\s+- \.release-push\n\s+- \.target-staging/, "main only");
  assert.match(e2e, /- job: "Build Release"\n\s+artifacts: true\n\s+- job: "Deploy Staging"/);
  assert.match(e2e, /resource_group: reach-staging/, "no staging deploy changes the Server while the suite runs");
  assert.match(e2e, /environment:\n\s+name: staging\n\s+action: verify/);
  assert.match(e2e, /staging-gate\.ts --release release [\s\S]*staging-e2e\.ts --service-url/, "identity first, then the suite");
  assert.match(e2e, /when: always[\s\S]*- e2e-evidence\//, "the evidence is kept on failure too");
  assert.doesNotMatch(e2e, /allow_failure|when: manual|retry|remote-deploy|tags:/, "a failing case blocks, and nothing retries it to green");
  assert.match(block("Deploy Production"), /needs:[\s\S]*- job: "E2E Staging"/, "a failed verification blocks production");
  assert.doesNotMatch(block("Rollback Production"), /E2E Staging/, "rollback never waits for staging");
});

test("promotion is the exact tested artifact: every deploy job consumes the pipeline's Build Release output through the one transport, and no deploy job builds or repackages", () => {
  const template = block(".deploy-release");
  assert.match(template, /- job: "Build Release"\n\s+artifacts: true/);
  assert.match(template, /node scripts\/git-ci\/remote-deploy\.ts deploy --release release --evidence deploy-evidence\/evidence\.json/);
  assert.doesNotMatch(template, /scripts\/release\.ts|npm run release|docker build|build-image/, "a deploy job never builds");
  for (const name of ["Deploy Staging", "Deploy Production"]) {
    const b = block(name);
    assert.match(b, /\.deploy-release/, `${name} uses the one deployment path`);
    assert.match(b, /- job: "Build Release"|extends:[\s\S]*\.deploy-release/, `${name} gets the same release`);
    assert.doesNotMatch(b, /^ {2}script:|scripts\/release\.ts|npm run release/m, `${name} adds no script of its own`);
  }
  assert.doesNotMatch(block("Deploy Production"), /--tunnel off/, "production keeps the tunnel; only staging passes --tunnel off");
  assert.match(block("Deploy Staging"), /REACH_DEPLOY_FLAGS: "--tunnel off"/);
  assert.match(block("Deploy Production"), /resource_group|\.production/);
});

test("rollback is manual, never builds or takes a release, and its record is the controller's own previous known-good", () => {
  const b = block("Rollback Production");
  assert.match(b, /needs: \[\]/, "no dependency on Build Release or any gate");
  assert.doesNotMatch(b, /--release|Build Release|scripts\/release\.ts|docker build|Staging/, "rollback consumes no artifact and builds nothing");
  assert.match(b, /node scripts\/git-ci\/remote-deploy\.ts rollback --evidence deploy-evidence\/evidence\.json/);
  assert.match(b, /when: manual\n\s+allow_failure: true/);
  assert.match(block(".deploy-job"), /- deploy-evidence\//, "the rollback evidence is kept");
});

test("the delivery record is written by Deploy Production itself, also when it fails", () => {
  const b = block("Deploy Production");
  assert.match(b, /after_script:\n\s+- node scripts\/git-ci\/delivery-evidence\.ts --gate gate-evidence\/staging\.json --e2e e2e-evidence\/staging-e2e\.json --deploy deploy-evidence\/evidence\.json --out delivery-evidence\/summary\.json/);
  assert.match(b, /when: always[\s\S]*- delivery-evidence\//);
});

test("runner routing: every job runs on the logical reach tag, none names a host", () => {
  assert.match(block("default"), /tags:\n\s+- reach\n/);
  assert.deepEqual([...ci.matchAll(/^ +tags:\n +- (\S+)$/gm)].map((m) => m[1]), ["reach"]);
});

const gitgateConfig = JSON.parse(readFileSync(new URL("../.gitgate.json", import.meta.url), "utf8")) as Record<string, unknown>;
const publishScript = readFileSync(new URL("../tools/ci/publish-github.sh", import.meta.url), "utf8");

test("GitHub publication is CI-owned: after the release tag, default branch only, skipped unless enabled", () => {
  const b = block("Publish GitHub");
  assert.match(b, /stage: release/);
  assert.match(b, /\$CI_COMMIT_TAG'\n\s+when: never/, "never for a tag pipeline");
  assert.match(b, /\$CI_PIPELINE_SOURCE == "push" && \$CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH'\n/);
  assert.doesNotMatch(b, /feature\/|when: manual|allow_failure|tags:/);
  assert.match(b, /PUBLISH_GITHUB" != "true"/);
  assert.match(b, /- job: "Release Tag"/);
  assert.match(b, /tools\/ci\/publish-github\.sh/);
});

test("the publish script: pinned host, no force, nothing hardcoded", () => {
  assert.doesNotMatch(publishScript, /--force|StrictHostKeyChecking=(no|accept-new)/);
  assert.match(publishScript, /StrictHostKeyChecking=yes/);
  assert.doesNotMatch(publishScript, /github\.com[:/][A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\.git/, "no owner/repository literal");
});

test("a failed publication blocks Deploy Production", () => {
  const production = block("Deploy Production");
  assert.match(production, /needs:\n\s+- job: "Build Release"\n\s+artifacts: true\n\s+- job: "Publish GitHub"\n\s+artifacts: false/);
  assert.doesNotMatch(block(".deploy-release"), /Publish GitHub/, "the shared template must not reference a job Task branches do not have");
  assert.doesNotMatch(block("Rollback Production"), /Publish GitHub/);
});

test("GitGate is governance-only for REACH: no mirror or publication, branch and CI governance kept", () => {
  assert.equal("mirror_remotes" in gitgateConfig, false);
  assert.deepEqual(gitgateConfig["publish_on"], ["story-done"], "GitGate still publishes the Sprint branch to GitLab on story-done; with no mirror_remotes it never touches GitHub");
  assert.equal(gitgateConfig["integration_branch"], "main");
  assert.deepEqual(gitgateConfig["levels"], ["sprint", "story", "task"]);
  assert.deepEqual(gitgateConfig["ci_gate"], { enabled: true });
  assert.ok(gitgateConfig["branch_prefix"]);
});

test("only the test groups get the CI-only machine id prerequisite", () => {
  assert.deepEqual(testConfig.groups.unit.setup, ["node scripts/git-ci/ensure-machine-id.ts"]);
  assert.deepEqual(testConfig.groups.release.setup, ["node scripts/git-ci/ensure-machine-id.ts"]);
  assert.doesNotMatch(ci, /machine-id\.ts/, "the prerequisite lives in the test configuration");
  const prod = readFileSync(new URL("../packages/client/src/machine-identity.ts", import.meta.url), "utf8");
  assert.doesNotMatch(prod, /process\.env|hostname|randomUUID|CI_MACHINE_ID/, "production resolution has no environment, hostname or CI fallback");
});
