// The CI-to-target transport, with SSH replaced by a recorder; the controller bundle itself is built with real tar and run with real Node.
import { Buffer } from "node:buffer";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { CONTROLLER_FILES, parseRequest, remoteDeploy, type Run } from "../scripts/git-ci/remote-deploy.ts";

const base = mkdtempSync(path.join(tmpdir(), "reach-remote-test-"));
const root = path.join(import.meta.dirname, "..");
const KEY = "PRIVATE-KEY-MARKER";
const env = {
  REACH_DEPLOY_HOST: "target.example", REACH_DEPLOY_USER: "deployer", REACH_DEPLOY_ROOT: "/srv/reach", REACH_DEPLOY_SSH_KEY_B64: Buffer.from(KEY).toString("base64"),
  REACH_DEPLOY_KNOWN_HOSTS: "/pinned/known_hosts", REACH_PRIVATE_PATH: "/srv/reach/private", REACH_ADMIN_BIND: "127.0.0.1", REACH_ADMIN_ALLOW_FROM: "127.0.0.1,203.0.113.0/24", CI_PIPELINE_IID: "42",
  RELEASE_IMAGE: "registry.example/reach@sha256:abc", CI_REGISTRY: "registry.example", CI_REGISTRY_USER: "ci", CI_REGISTRY_PASSWORD: "$REGISTRY-STDIN",
};
const REMOTE = "/tmp/reach-deploy.AbCd1234";

function recorder(controllerStatus = 0) {
  const calls: { command: string; args: string[]; keyMode?: number; key?: string }[] = [];
  const run: Run = (command, args) => {
    const key = command === "ssh" ? args[args.indexOf("-i") + 1]! : undefined;
    calls.push({ command, args, ...(key === undefined ? {} : { key, keyMode: statSync(key).mode & 0o777 }) });
    const remote = args.at(-1)!;
    if (remote.startsWith("mktemp")) return { status: 0, stdout: `${REMOTE}\n` };
    if (remote.startsWith("cat ")) return { status: 0, stdout: '{"result":"promoted"}\n' };
    return { status: remote.includes("node deploy/prod/deploy.ts") ? controllerStatus : 0, stdout: "" };
  };
  const ssh = () => calls.filter((c) => c.command === "ssh").map((c) => c.args.at(-1)!);
  return { run, calls, ssh };
}

test("a deploy uses pinned SSH, runs the target's controller with the pipeline order, returns evidence and removes only its transfer directory", () => {
  const r = recorder();
  const evidence = path.join(base, "evidence", "evidence.json");
  assert.equal(remoteDeploy({ command: "deploy", release: "release", evidence, tunnelOff: false }, env, r.run), 0);
  for (const call of r.calls.filter((c) => c.command === "ssh")) {
    const args = call.args.join(" ");
    assert.match(args, /StrictHostKeyChecking=yes/);
    assert.match(args, /UserKnownHostsFile=\/pinned\/known_hosts/);
    assert.match(args, /BatchMode=yes/);
    assert.match(args, /IdentitiesOnly=yes/);
    assert.match(args, /deployer@target\.example/);
    assert.equal(call.keyMode, 0o600);
    assert.ok(!args.includes(KEY) && !args.includes(env.REACH_DEPLOY_SSH_KEY_B64), "the key is never an argument");
  }
  const controller = r.ssh().find((c) => c.includes("deploy.ts"))!;
  assert.match(controller, /'--image' 'registry\.example\/reach@sha256:abc'/);
  assert.doesNotMatch(controller, /REGISTRY-STDIN|--release-tag/, "the password travels on stdin; staging has no release tag yet");
  assert.match(controller, /docker logout 'registry\.example'/);
  assert.ok(controller.startsWith(`cd '${REMOTE}' && sudo -n bash scripts/deploy/install-host.sh '/srv/reach' </dev/null && sudo -n docker login -u 'ci' --password-stdin 'registry.example' && { sudo -n node deploy/prod/deploy.ts 'deploy' '--state' '/srv/reach/state'`));
  assert.match(controller, /'--tunnel-binary' '\/srv\/reach\/bin\/tunnel-client' '--tunnel-dir' '\/srv\/reach\/tunnel'/);
  assert.match(controller, /'--order' '42'/);
  assert.ok(controller.includes(`'--release' '${REMOTE}/release'`));
  assert.equal(readFileSync(evidence, "utf8"), '{"result":"promoted"}\n');
  assert.equal(r.ssh().at(-1), `rm -r -- '${REMOTE}'`);
  assert.ok(!existsSync(r.calls.find((c) => c.key)!.key!), "the local key copy is removed");
});

test("the tunnel-free target gets --tunnel off, a failing controller keeps its status and is still cleaned up, and status passes only the state", () => {
  const failing = recorder(1);
  assert.equal(remoteDeploy({ command: "rollback", evidence: path.join(base, "r.json"), tunnelOff: true }, env, failing.run), 1);
  const controller = failing.ssh().find((c) => c.includes("deploy.ts"))!;
  assert.match(controller, /'--tunnel' 'off'/);
  assert.doesNotMatch(controller, /tunnel-binary|--order/);
  assert.equal(failing.ssh().at(-1), `rm -r -- '${REMOTE}'`);
  const status = recorder();
  remoteDeploy({ command: "status", tunnelOff: false }, env, status.run);
  assert.match(status.ssh().find((c) => c.includes("deploy.ts"))!, /deploy\.ts 'status' '--state' '\/srv\/reach\/state'$/);
});

test("missing environment data or a foreign transfer directory stops before anything is sent or removed", () => {
  const r = recorder();
  assert.throws(() => remoteDeploy({ command: "status", tunnelOff: false }, { ...env, REACH_DEPLOY_KNOWN_HOSTS: "" }, r.run), /REACH_DEPLOY_KNOWN_HOSTS is not set/);
  assert.equal(r.calls.length, 0);
  const odd: string[] = [];
  const run: Run = (_command, args) => {
    odd.push(args.at(-1)!);
    return { status: 0, stdout: "/srv\n" };
  };
  assert.throws(() => remoteDeploy({ command: "status", tunnelOff: false }, env, run), /did not return a transfer directory/);
  assert.ok(!odd.some((c) => c.startsWith("rm ")));
  assert.throws(() => parseRequest(["deploy", "--evidence", "/e"]), /missing --release/);
  assert.throws(() => parseRequest(["status", "--tunnel", "on"]), /only accepts off/);
});

test("the transferred files are enough to run the controller on a host that has only Node", () => {
  const bundle = path.join(base, "bundle.tgz");
  const target = mkdtempSync(path.join(base, "target-"));
  execFileSync("tar", ["-czf", bundle, "-C", root, ...CONTROLLER_FILES]);
  execFileSync("tar", ["-xzf", bundle, "-C", target]);
  const result = spawnSync(process.execPath, ["deploy/prod/deploy.ts", "status", "--state", path.join(target, "state")], { cwd: target, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).current, null);
});
