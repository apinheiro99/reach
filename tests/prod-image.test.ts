// Production Server image assembly: structural contract (no Docker needed) plus the build helper driven with a stand-in docker.
// The real image build and container run are separate evidence; the real Server behind the entrypoint is proved in `npm run check:release`.
import { Buffer } from "node:buffer";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { buildImage, stageContext } from "../deploy/prod/build-image.ts";
import { LAYOUT, serverArgs } from "../deploy/prod/entrypoint.ts";
import { buildManifest, INSTALLERS, REQUIRED_ARTIFACTS } from "../scripts/release/manifest.ts";

const PROD = path.join(import.meta.dirname, "..", "deploy", "prod");
const text = (name: string): string => readFileSync(path.join(PROD, name), "utf8");
const code = (name: string): string => text(name).replace(/^\s*(#|\/\/).*$/gm, "");
const BUILD_ID = "prod-test-7";
const COMMIT = "c".repeat(40);
const base = mkdtempSync(path.join(tmpdir(), "reach-prod-"));

/** A small but valid canonical release: real manifest builder, stand-in archive bytes. */
function release(name = "rel") {
  const dir = path.join(base, name);
  mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  mkdirSync(path.join(dir, "server"));
  const records = REQUIRED_ARTIFACTS.map((t) => {
    const fileName = `reach-${t.role}-${t.platform}.${t.os === "win32" ? "zip" : "tgz"}`;
    const bytes = Buffer.from(`${fileName} bytes`);
    writeFileSync(path.join(dir, t.role === "server" ? "server" : "artifacts", fileName), bytes);
    return { role: t.role, platform: t.platform, name: fileName, bytes };
  });
  const installers = INSTALLERS.map(({ name }) => ({ name, bytes: Buffer.from(`${name} stand-in`) }));
  for (const i of installers) writeFileSync(path.join(dir, "artifacts", i.name), i.bytes);
  writeFileSync(path.join(dir, "artifacts", "manifest.json"), JSON.stringify(buildManifest({ buildId: BUILD_ID, repositoryCommit: COMMIT, records, installers })));
  return dir;
}

/** A stand-in docker that records its arguments and the context it was given. */
function fakeDocker() {
  const log = path.join(base, `docker-${readdirSync(base).length}.log`);
  const bin = `${log}.sh`;
  writeFileSync(bin, `#!/bin/sh\necho "$@" > "${log}"\nfor last; do :; done\nls -R "$last" >> "${log}"\necho "$last" > "${log}.ctx"\n`);
  chmodSync(bin, 0o755);
  return { bin, log };
}

test("the Dockerfile only wraps release bytes: no install/build/test, no source copy, no Git, non-root, labels from build args", () => {
  const df = code("Dockerfile");
  assert.doesNotMatch(df, /npm (ci|install|run)|\bgit\b|apt-get|curl|wget|COPY \.|COPY \.\.|ADD /i);
  assert.match(df, /^USER node$/m);
  assert.match(df, /COPY server\/runtime\.tgz/);
  assert.match(df, /COPY artifacts\/ \/opt\/reach\/artifacts\//);
  assert.match(df, /org\.opencontainers\.image\.version="\$\{REACH_BUILD_ID\}"/);
  assert.match(df, /org\.opencontainers\.image\.revision="\$\{REACH_REPOSITORY_COMMIT\}"/);
  assert.match(df, /^ENTRYPOINT \["node", "\/opt\/reach\/entrypoint\.ts"\]$/m);
  assert.doesNotMatch(df, /(?<![/\w-])reach-private|\/reach\/reach-|192\.168\.|\.lab\b/);
});

const PRIVATE_LAN = new RegExp(["192", "168"].join("\\.") + "\\.|\\b10\\.\\d+\\.\\d+\\.\\d+|\\b172\\.(1[6-9]|2\\d|3[01])\\.");

test("the entrypoint takes build id and commit from the baked manifest and runs the canonical launcher with the baked artifacts", () => {
  const dir = release("entry");
  const layout = { ...LAYOUT, artifacts: path.join(dir, "artifacts") };
  const args = serverArgs({}, layout);
  const flag = (name: string) => args[args.indexOf(`--${name}`) + 1];
  assert.equal(args[0], "/opt/reach/server/reach-server.mjs");
  assert.deepEqual([flag("build"), flag("repository-commit")], [BUILD_ID, COMMIT]);
  assert.deepEqual([flag("config"), flag("proposal"), flag("logs"), flag("artifacts")], ["/reach-private/config.json", "/reach-private/proposal.json", "/reach-private/logs", layout.artifacts]);
  assert.deepEqual([flag("port"), flag("host"), flag("admin-port"), flag("admin-host")], ["8787", "0.0.0.0", "8788", "0.0.0.0"]);
  assert.equal(flag("deployment-status"), "/reach-deployment/server-status.json", "the read-only controller projection");
  assert.ok(!args.includes("--data-port"), "two listeners only: service and admin");
  assert.ok(!args.includes("--admin-allow-from") && !args.some((a: string) => PRIVATE_LAN.test(a)), "no allowlist and no LAN value is invented by default; the Server then refuses the non-loopback Admin host");
  const allowed = serverArgs({ REACH_ADMIN_ALLOW_FROM: "203.0.113.0/24,127.0.0.1" }, layout);
  assert.deepEqual([allowed[allowed.indexOf("--admin-allow-from") + 1], allowed.filter((a) => a === "--admin-host").length, allowed.filter((a) => a === "--admin-allow-from").length], ["203.0.113.0/24,127.0.0.1", 1, 1], "the deployment allowlist is passed through once");
  assert.ok(!serverArgs({ REACH_ADMIN_ALLOW_FROM: "" }, layout).includes("--admin-allow-from"), "an empty value is not passed");
  const custom = serverArgs({ REACH_PORT: "9001" }, layout);
  assert.equal(custom[custom.indexOf("--port") + 1], "9001");
  assert.equal(serverArgs({ REACH_ADMIN_PORT: "9002" }, layout)[serverArgs({ REACH_ADMIN_PORT: "9002" }, layout).indexOf("--admin-port") + 1], "9002");
  assert.ok(!/BUILD|COMMIT/.test(text("entrypoint.ts").replace(/build_id|repository_commit|--build|--repository-commit/g, "")), "no build identity is read from the environment");
});

test("Compose runs a built image and mounts exactly ONE private directory at /reach-private, with exactly two published ports and a restart policy", () => {
  const yaml = text("compose.yaml").replace(/^\s*#.*$/gm, "");
  assert.doesNotMatch(yaml, /^\s*build:/m, "Compose never builds from source");
  assert.match(yaml, /image: \$\{REACH_IMAGE:\?/);
  assert.match(yaml, /restart: unless-stopped/);
  assert.match(yaml, /container_name: \$\{REACH_CONTAINER_NAME:-reach-server\}/, "the container has the clean name reach-server by default");
  const volumes = [...yaml.matchAll(/^\s+- (\$\{REACH_[A-Z_]+:\?[^}]*\}:[^\s]+)$/gm)].map((m) => m[1]!.replace(/\$\{(REACH_[A-Z_]+):\?[^}]*\}/, "$1"));
  assert.deepEqual(volumes, ["REACH_PRIVATE_PATH:/reach-private", "REACH_STATUS_PATH:/reach-deployment:ro"], "one Server persistence mount plus the controller status directory, read-only; no legacy config, proposal or log mounts");
  assert.equal((yaml.match(/^\s+- \$\{REACH_[A-Z_]+:\?/gm) ?? []).length, 2, "no other mount");
  assert.doesNotMatch(yaml, /REACH_(CONFIG_FILE|PROPOSAL_FILE|LOG_DIR)|\/run\/reach|\/var\/log\/reach/, "no legacy Server storage path");
  assert.doesNotMatch(yaml, /docker\.sock|privileged|network_mode: host|volumes:\s*\n\s*\w+:|\s- \/:|\s- \/\w+:\/\w+/);
  const ports = [...yaml.matchAll(/^\s+- "([^"]+:8[0-9]{3})"$/gm)].map((m) => m[1]!);
  assert.deepEqual(ports, ["${REACH_BIND:-0.0.0.0}:${REACH_PORT:-8787}:8787", "${REACH_ADMIN_BIND:?host address to publish the Admin plane on}:${REACH_ADMIN_PORT:-8788}:8788"], "service reachable by default; the Admin publication is whatever the deployment sets in REACH_ADMIN_BIND, with no default");
  assert.match(yaml, /environment:\n\s+REACH_ADMIN_ALLOW_FROM: \$\{REACH_ADMIN_ALLOW_FROM:\?/, "the Server receives its Admin allowlist from the deployment and has no default one");
  assert.doesNotMatch(text("compose.yaml"), PRIVATE_LAN, "no private network literal in Compose");
  assert.doesNotMatch(yaml, /8789|REACH_DATA/, "no third listener");
});

test("the base Compose file is the Server alone and the tunnel file adds exactly the Tunnel; the Tunnel is read-only mounted, unpublished and independent of the Server", () => {
  const services = (file: string) => [...text(file).replace(/^\s*#.*$/gm, "").matchAll(/^\s{2}([a-z-]+):$/gm)].map((m) => m[1]!).filter((name) => name !== "services");
  assert.deepEqual([services("compose.yaml"), services("compose.tunnel.yaml")], [["reach-server"], ["reach-tunnel"]]);
  assert.doesNotMatch(text("compose.yaml").replace(/^\s*#.*$/gm, ""), /tunnel/i, "the base file needs no tunnel input");
  const full = text("compose.tunnel.yaml").replace(/^\s*#.*$/gm, "");
  const tunnel = full.split(/^\s{2}reach-tunnel:$/m)[1]!;
  assert.match(tunnel, /container_name: \$\{REACH_TUNNEL_CONTAINER_NAME:-reach-tunnel\}/);
  assert.match(tunnel, /restart: unless-stopped/);
  assert.match(tunnel, /user: "1000:1000"/);
  assert.match(tunnel, /until node -e .*reach-server:8787\/health.*exec \/usr\/local\/bin\/tunnel-client run --config \/run\/reach-tunnel\/tunnel-client\.yaml/, "the Tunnel waits for the Server before it starts");
  assert.deepEqual([...tunnel.matchAll(/^\s+- (\$\{REACH_TUNNEL_[A-Z]+:\?[^}]*\}:[^\s]+)$/gm)].map((m) => m[1]!.split("}:").pop()), ["/usr/local/bin/tunnel-client:ro", "/run/reach-tunnel:ro"]);
  assert.match(tunnel, /^\s+- \/etc\/ssl\/certs\/ca-certificates\.crt:\/etc\/ssl\/certs\/ca-certificates\.crt:ro$/m, "the Tunnel trusts the host CA bundle read-only");
  assert.doesNotMatch(tunnel, /^\s+ports:|depends_on|8788|8789|REACH_ADMIN|network_mode|privileged|docker\.sock/m, "the Tunnel publishes nothing, never names the admin listener and does not gate the Server");
  assert.doesNotMatch(full, /sk-|tunnel_[0-9a-f]{8}|api[_-]?key:|Bearer /i, "no credential or tunnel identity in the public file");
});

test("the healthcheck probes the public release manifest of the service listener without a credential, never the Admin plane, and the image declares it", () => {
  const hc = code("healthcheck.ts");
  assert.match(hc, /\/release\/manifest/);
  assert.match(hc, /REACH_PORT/);
  assert.doesNotMatch(hc, /Authorization|bearer|\/health\b|\/mcp|\/admin|ADMIN/i);
  assert.match(text("Dockerfile"), /^HEALTHCHECK .*healthcheck\.ts/m);
});

test("a verified release is staged to exactly the Dockerfile inputs, and docker gets the manifest's identity", () => {
  const dir = release("good");
  const { bin, log } = fakeDocker();
  const identity = buildImage({ releaseDir: dir, tag: "reach-server:test", docker: bin });
  assert.deepEqual(identity, { build_id: BUILD_ID, repository_commit: COMMIT });
  const call = readFileSync(log, "utf8");
  assert.match(call, new RegExp(`build --build-arg REACH_BUILD_ID=${BUILD_ID} --build-arg REACH_REPOSITORY_COMMIT=${COMMIT} -t reach-server:test `));
  for (const wanted of ["Dockerfile", "entrypoint.ts", "healthcheck.ts", "runtime.tgz", "manifest.json", "reach-client-linux-x64.tgz", "reach-client-win32-x64.zip"]) assert.ok(call.includes(wanted), wanted);
  assert.ok(!existsSync(readFileSync(`${log}.ctx`, "utf8").trim()), "the temporary context is removed");
  const context = mkdtempSync(path.join(base, "ctx-"));
  stageContext(dir, context);
  assert.deepEqual(readdirSync(context).sort(), ["Dockerfile", "artifacts", "entrypoint.ts", "healthcheck.ts", "server"]);
});

test("the Server archive is the one the manifest declares, staged under a neutral name; deploy/prod hardcodes no release filename", () => {
  const dir = release("declared");
  const context = mkdtempSync(path.join(base, "ctx-"));
  stageContext(dir, context);
  assert.deepEqual(readFileSync(path.join(context, "server", "runtime.tgz")), readFileSync(path.join(dir, "server", "reach-server-linux-x64.tgz")));
  assert.deepEqual(readdirSync(path.join(context, "server")), ["runtime.tgz"]);
  for (const name of ["Dockerfile", "build-image.ts", "entrypoint.ts", "healthcheck.ts", "compose.yaml"]) assert.doesNotMatch(text(name), /reach-(server|client)-(linux|win32)/, name);
  const renamed = release("renamed");
  const m = JSON.parse(readFileSync(path.join(renamed, "artifacts", "manifest.json"), "utf8"));
  const rec = m.artifacts.find((a: { role: string }) => a.role === "server");
  renameSync(path.join(renamed, "server", rec.name), path.join(renamed, "server", "other-name.tgz"));
  rec.name = "other-name.tgz";
  writeFileSync(path.join(renamed, "artifacts", "manifest.json"), JSON.stringify(m));
  const ctx2 = mkdtempSync(path.join(base, "ctx-"));
  stageContext(renamed, ctx2);
  assert.ok(existsSync(path.join(ctx2, "server", "runtime.tgz")), "a renamed declared artifact is still found through the manifest");
});

test("a corrupted, missing or undeclared release stops before Docker is called", () => {
  const { bin, log } = fakeDocker();
  const corrupt = release("corrupt");
  writeFileSync(path.join(corrupt, "server", "reach-server-linux-x64.tgz"), "tampered");
  const undeclared = release("undeclared");
  writeFileSync(path.join(undeclared, "artifacts", "extra.bin"), "x");
  const missing = release("missing");
  writeFileSync(path.join(missing, "artifacts", "manifest.json"), "{}");
  for (const dir of [corrupt, undeclared, missing]) assert.throws(() => buildImage({ releaseDir: dir, tag: "t", docker: bin }), /release is not verified/);
  assert.ok(!existsSync(log), "docker was never invoked");
});

test("the CLI requires a release and a tag, and refuses a bad release with a non-zero exit", () => {
  const cli = path.join(PROD, "build-image.ts");
  assert.equal(spawnSync(process.execPath, [cli], { encoding: "utf8" }).status, 2);
  const bad = spawnSync(process.execPath, [cli, "--release", path.join(base, "nowhere"), "--tag", "t"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /release is not verified/);
});

test("the production assets carry no self-update, downloader or private topology", () => {
  for (const name of ["Dockerfile", "entrypoint.ts", "healthcheck.ts", "compose.yaml", "compose.tunnel.yaml", "build-image.ts"]) {
    assert.doesNotMatch(text(name).replace(/^\s*(#|\/\/).*$/gm, ""), /curl|wget|auto-?update|watchtower|docker\.sock|(?<![/\w-])reach-private|\/reach\/reach-private|192\.168\.|\.lab\b/i, name);
  }
});

test("the root .env contract: .env.example is tracked and names the private path and Admin policy with no value, and a local .env stays ignored", () => {
  const root = path.join(import.meta.dirname, "..");
  const example = readFileSync(path.join(root, ".env.example"), "utf8");
  for (const name of ["REACH_PRIVATE_PATH", "REACH_STATUS_PATH", "REACH_IMAGE", "REACH_ADMIN_BIND", "REACH_ADMIN_ALLOW_FROM", "REACH_TUNNEL_BINARY", "REACH_TUNNEL_DIR"]) assert.match(example, new RegExp(`^${name}=$`, "m"), `${name} is declared empty`);
  assert.doesNotMatch(example, PRIVATE_LAN, "no private network value");
  const ignored = (file: string) => spawnSync("git", ["check-ignore", "-q", file], { cwd: root }).status === 0;
  assert.equal(ignored(".env"), true, "the local .env is ignored");
  assert.equal(ignored(".env.example"), false, ".env.example is not ignored");
});
