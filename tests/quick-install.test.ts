import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("install.sh bootstraps a missing private directory and reuses an existing one", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "quick-install-"));
  const clone = path.join(root, "clone");
  const bin = path.join(root, "bin");
  const log = path.join(root, "calls.log");
  mkdirSync(clone);
  mkdirSync(bin);
  copyFileSync("install.sh", path.join(clone, "install.sh"));
  for (const name of ["node", "npm", "git", "sudo"]) {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/sh\necho "${name} $*" >>"${log}"\n`);
    chmodSync(file, 0o755);
  }
  const priv = path.join(root, "private");
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: root, REACH_PRIVATE_PATH: priv, REACH_STATE_PATH: path.join(root, "state") };
  const install = () => {
    rmSync(log, { force: true });
    execFileSync("bash", [path.join(clone, "install.sh")], { env });
    return readFileSync(log, "utf8");
  };

  assert.match(install(), /sudo .*deploy\.ts bootstrap --private-path/);
  mkdirSync(priv);
  const again = install();
  assert.doesNotMatch(again, /bootstrap/);
  assert.match(again, /deploy\.ts deploy .*--tunnel off/);
  assert.ok(existsSync(priv));
});
