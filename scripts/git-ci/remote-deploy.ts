// CI transport for the deployment controller: it runs ON the CI runner, sends the release and the controller to the target host over SSH with a
// pinned host key, runs deploy/prod/deploy.ts there and brings its evidence back. It decides nothing about the deployment: state, locking,
// promotion and rollback belong to the controller, and the target's state, private root and tunnel inputs never leave the target.
//   node scripts/git-ci/remote-deploy.ts deploy   --release <dir> --evidence <file> [--tunnel off]
//   node scripts/git-ci/remote-deploy.ts rollback --evidence <file> [--tunnel off]
//   node scripts/git-ci/remote-deploy.ts status
// The target is deployment data from the environment (REACH_DEPLOY_HOST, _USER, _ROOT, _SSH_KEY_B64, _KNOWN_HOSTS as a file path).
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPOSITORY = path.join(import.meta.dirname, "..", "..");
/** Exactly what deploy.ts needs to run on a bare Node host: itself, the release verifier and the shared package that one imports. */
export const CONTROLLER_FILES = ["package.json", "deploy/prod", "scripts/deploy", "scripts/release/manifest.ts", "packages/shared/package.json", "packages/shared/src", "node_modules/@reach-mcp/shared", "node_modules/zod"];
const REMOTE_TEMPLATE = "/tmp/reach-deploy.XXXXXXXX";
const REMOTE_DIR = /^\/tmp\/reach-deploy\.[A-Za-z0-9]{8}$/;

export type Run = (command: string, args: string[], io?: { stdinFile?: string; capture?: boolean }) => { status: number; stdout: string };
export type Request = { command: "deploy" | "rollback" | "status"; release?: string; evidence?: string; tunnelOff: boolean };

const defaultRun: Run = (command, args, io = {}) => {
  const input = io.stdinFile === undefined ? undefined : openSync(io.stdinFile, "r");
  try {
    const result = spawnSync(command, args, { stdio: [input ?? "ignore", io.capture ? "pipe" : "inherit", "inherit"], encoding: "utf8" });
    if (result.error) throw result.error;
    return { status: result.status ?? 1, stdout: result.stdout ?? "" };
  } finally {
    if (input !== undefined) closeSync(input);
  }
};

export function parseRequest(argv: string[]): Request {
  const [command, ...rest] = argv;
  if (command !== "deploy" && command !== "rollback" && command !== "status") throw new Error("usage: remote-deploy.ts deploy|rollback|status [--release <dir>] [--evidence <file>] [--tunnel off]");
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!["--release", "--evidence", "--tunnel"].includes(rest[i]!) || rest[i + 1] === undefined) throw new Error(`bad argument ${rest[i]}`);
    flags[rest[i]!.slice(2)] = rest[i + 1]!;
  }
  if (flags.tunnel !== undefined && flags.tunnel !== "off") throw new Error("--tunnel only accepts off");
  if (command === "deploy" && !flags.release) throw new Error("missing --release");
  if (command !== "status" && !flags.evidence) throw new Error("missing --evidence");
  return { command, release: flags.release, evidence: flags.evidence, tunnelOff: flags.tunnel === "off" };
}

/** One argument of the remote shell command line. */
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function remoteDeploy(request: Request, env: Record<string, string | undefined>, run: Run = defaultRun) {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set for this environment: nothing was sent`);
    return value;
  };
  const [host, user, root, keyBase64, knownHosts] = ["HOST", "USER", "ROOT", "SSH_KEY_B64", "KNOWN_HOSTS"].map((name) => need(`REACH_DEPLOY_${name}`)) as [string, string, string, string, string];
  const controller = [request.command, "--state", `${root}/state`];
  if (request.command !== "status") {
    controller.push("--private-path", need("REACH_PRIVATE_PATH"), "--admin-bind", need("REACH_ADMIN_BIND"), "--admin-allow-from", need("REACH_ADMIN_ALLOW_FROM"));
    controller.push(...(request.tunnelOff ? ["--tunnel", "off"] : ["--tunnel-binary", `${root}/bin/tunnel-client`, "--tunnel-dir", `${root}/tunnel`]));
  }
  // The image was built and pushed once by "Build Release": the target only pulls it. Only production has a release tag (it follows staging).
  let registry: { server: string; user: string; pass: string } | undefined;
  if (request.command === "deploy") {
    controller.push("--order", need("CI_PIPELINE_IID"), "--image", need("RELEASE_IMAGE"));
    if (env.RELEASE_TAG) controller.push("--release-tag", env.RELEASE_TAG);
    registry = { server: need("CI_REGISTRY"), user: need("CI_REGISTRY_USER"), pass: need("CI_REGISTRY_PASSWORD") };
  }

  const local = mkdtempSync(path.join(tmpdir(), "reach-remote-"));
  try {
    const key = path.join(local, "key");
    writeFileSync(key, Buffer.from(keyBase64, "base64"), { mode: 0o600 });
    const options = ["-i", key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHosts}`, "-o", "GlobalKnownHostsFile=/dev/null", "-o", "ConnectTimeout=15"];
    const ssh = (remote: string, io?: Parameters<Run>[2]) => run("ssh", [...options, `${user}@${host}`, remote], io);
    const must = (result: { status: number; stdout: string }, what: string) => {
      if (result.status !== 0) throw new Error(`${what} failed (exit ${result.status})`);
      return result.stdout;
    };

    const bundle = path.join(local, "bundle.tgz");
    const releaseDir = request.release === undefined ? undefined : path.resolve(request.release);
    const release = releaseDir === undefined ? [] : ["-C", path.dirname(releaseDir), path.basename(releaseDir)];
    // The registry certificate, when the server has a private one, so that a new target can pull.
    const certificate: string[] = [];
    if (registry !== undefined && env.CI_SERVER_TLS_CA_FILE) {
      const folder = path.join(local, "registry-ca", registry.server);
      mkdirSync(folder, { recursive: true });
      copyFileSync(env.CI_SERVER_TLS_CA_FILE, path.join(folder, "ca.crt"));
      certificate.push("-C", local, "registry-ca");
    }
    must(run("tar", ["-czf", bundle, "-C", REPOSITORY, ...CONTROLLER_FILES, ...release, ...certificate]), "packaging the controller");
    const dir = must(ssh(`mktemp -d ${REMOTE_TEMPLATE}`, { capture: true }), "connecting to the target").trim();
    if (!REMOTE_DIR.test(dir)) throw new Error("the target did not return a transfer directory");
    try {
      must(ssh(`tar -xzf - -C ${quote(dir)}`, { stdinFile: bundle }), "transferring the release");
      if (releaseDir !== undefined) controller.push("--release", `${dir}/${path.basename(releaseDir)}`);
      if (request.command !== "status") controller.push("--evidence", `${dir}/evidence.json`);
      const install = request.command === "status" ? "" : `sudo -n bash scripts/deploy/install-host.sh ${quote(root)} && `;
      const run_controller = `sudo -n node deploy/prod/deploy.ts ${controller.map(quote).join(" ")}`;
      let remote = `cd ${quote(dir)} && ${install}${run_controller}`;
      let io: Parameters<Run>[2];
      if (registry !== undefined) {
        // The job's short-lived registry password travels on stdin and is forgotten by the target when the command ends.
        const stdinFile = path.join(local, "registry");
        writeFileSync(stdinFile, registry.pass, { mode: 0o600 });
        io = { stdinFile };
        remote = `cd ${quote(dir)} && ${install.replace(" && ", " </dev/null && ")}sudo -n docker login -u ${quote(registry.user)} --password-stdin ${quote(registry.server)} && { ${run_controller}; rc=$?; sudo -n docker logout ${quote(registry.server)}; [ $rc -ne 0 ] || sudo -n bash scripts/deploy/prune-images.sh ${quote(root)}; exit $rc; }`;
      }
      const { status } = ssh(remote, io);
      if (request.evidence !== undefined) {
        // A refused or interrupted command writes no evidence: the controller's exit status stays the result.
        const evidence = ssh(`cat ${quote(`${dir}/evidence.json`)}`, { capture: true });
        if (evidence.status === 0) {
          mkdirSync(path.dirname(path.resolve(request.evidence)), { recursive: true });
          writeFileSync(request.evidence, evidence.stdout);
        }
      }
      return status;
    } finally {
      ssh(`rm -r -- ${quote(dir)}`);
    }
  } finally {
    rmSync(local, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(remoteDeploy(parseRequest(process.argv.slice(2)), process.env));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
}
