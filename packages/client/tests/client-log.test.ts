import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { clientLogDir } from "../src/client-log.ts";
import { createClientLog } from "../src/runtime.ts";

const fresh = () => mkdtempSync(path.join(tmpdir(), "reach-client-log-"));
const logText = (dir: string) => readdirSync(dir).map((f) => readFileSync(path.join(dir, f), "utf8")).join("");

test("the log directory sits next to the bootstrap on both platforms, with an OS default when no bootstrap is named", () => {
  assert.equal(clientLogDir(["--bootstrap", "/var/lib/reach/bootstrap.env"], "linux"), "/var/lib/reach/logs");
  assert.equal(clientLogDir(["--bootstrap", "C:\\ProgramData\\REACH\\Client\\bootstrap.env"], "win32"), "C:\\ProgramData\\REACH\\Client\\logs");
  assert.equal(clientLogDir(["--bootstrap"], "win32", { ProgramData: "D:\\Data" }), "D:\\Data\\REACH\\Client\\logs");
  assert.match(clientLogDir([], "linux"), /\.local\/state\/reach-client\/logs$/);
});

test("safe defaults filter and redact; an applied Server policy changes the threshold and rotation at once", () => {
  const dir = fresh();
  const log = createClientLog(dir);
  log.log("DEBUG", "main", "hidden by default");
  const fake = "abc123secret";
  log.log("RUNNING", "main", `token=${fake} Bearer abcdefghijklmnop`);
  assert.ok(!/hidden by default|abc123secret|abcdefghijklmnop/.test(logText(dir)));
  assert.match(logText(dir), /RUNNING main \w+=\[REDACTED\]/);
  log.apply({ level: "DEBUG", max_bytes: 1024, retention_days: 1 });
  writeFileSync(path.join(dir, "reach-client-2000-01-01.log"), "old\n");
  for (let i = 0; i < 40; i++) log.log("DEBUG", "main", "visible now " + "x".repeat(60));
  assert.ok(readdirSync(dir).some((f) => /\.log\.1$/.test(f)), "rotated by size");
  assert.match(logText(dir), /visible now/);
});

test("retention removes dated files older than the policy", () => {
  const dir = fresh();
  const old = path.join(dir, "reach-client-2000-01-01.log");
  writeFileSync(old, "old\n");
  createClientLog(dir).log("ERROR", "main", "x");
  assert.equal(existsSync(old), false);
});

test("a startup failure before any connection is recorded durably", () => {
  const state = fresh();
  const main = path.join(import.meta.dirname, "..", "src", "main.ts");
  const run = spawnSync(process.execPath, [main, "--bootstrap", path.join(state, "bootstrap.env"), "--build", "b1"], { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(logText(path.join(state, "logs")), /ERROR main startup failed: invalid Client bootstrap: bootstrap file is missing/);
});
