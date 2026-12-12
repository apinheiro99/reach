// Real processes: each platform's cases run only on that platform; the launch description is checked everywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CleanupPending, launch, makeCommandRunner, runCommand, WINDOWS_JOB_SCRIPT } from "../src/command-runner.ts";

const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "reach-exec-")));
const run = (command: string, extra: { timeoutMs?: number; outputBytes?: number } = {}) => runCommand({ command, cwd, timeoutMs: 10_000, outputBytes: 1_000, ...extra });
const linux = { skip: process.platform !== "linux" };
const windows = { skip: process.platform !== "win32" };

/** A killed process may linger as a zombie until its new parent reaps it; that is dead too. */
const alive = (pid: number): boolean => existsSync(`/proc/${pid}/stat`) && !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
const untilDead = async (pid: number) => {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(alive(pid), false, `process ${pid} survived`);
};

test("cwd, exit code, both streams and the Client's own account; stdin is already at its end", linux, async () => {
  const r = await run("pwd; id -u; cat; echo problem >&2; exit 3");
  assert.deepEqual(r, { exit_code: 3, signal: null, timed_out: false, stdout: `${cwd}\n${process.getuid!()}\n`, stderr: "problem\n", stdout_truncated: false, stderr_truncated: false });
});

test("the deadline kills the whole process group", linux, async () => {
  const r = await run("sleep 30 & echo $!; wait", { timeoutMs: 200 });
  assert.deepEqual([r.timed_out, r.exit_code, r.signal], [true, null, "SIGKILL"]);
  await untilDead(Number(r.stdout.trim()));
});

test("explicit cancellation kills the whole process group without pretending it was a timeout", linux, async () => {
  const abort = new AbortController();
  const pending = runCommand({ command: "sleep 30 & echo $!; wait", cwd, timeoutMs: 10_000, outputBytes: 1_000, signal: abort.signal });
  setTimeout(() => abort.abort(), 100);
  const r = await pending;
  assert.deepEqual([r.timed_out, r.exit_code, r.signal], [false, null, "SIGKILL"]);
  await untilDead(Number(r.stdout.trim()));
});

test("a background job left by a finished command is killed", linux, async () => {
  const r = await run("sleep 30 & echo $!");
  assert.deepEqual([r.exit_code, r.timed_out], [0, false]);
  await untilDead(Number(r.stdout.trim()));
});

test("a descendant that left the group cannot keep the command open", linux, async () => {
  const r = await run("setsid sleep 5 & echo started");
  assert.deepEqual([r.exit_code, r.stdout], [0, "started\n"]);
});

test("each stream is drained to the end and keeps only its byte cap", linux, async () => {
  const r = await run("head -c 5000000 /dev/zero | tr '\\0' o; head -c 5000000 /dev/zero | tr '\\0' e >&2", { outputBytes: 64 });
  assert.deepEqual([r.exit_code, r.stdout, r.stderr, r.stdout_truncated, r.stderr_truncated], [0, "o".repeat(64), "e".repeat(64), true, true]);
});

test("a directory that cannot be used fails compactly", async () => {
  await assert.rejects(runCommand({ command: "exit 0", cwd: path.join(cwd, "missing"), timeoutMs: 1_000, outputBytes: 10 }), { code: "INTERNAL", message: "the command could not be started" });
});

test("each platform launches its own shell and passes the command through untouched", () => {
  const command = 'echo "a & b" %X% $(y)';
  const posix = launch("linux", command);
  assert.deepEqual([posix.file, posix.args, posix.detached], ["/bin/sh", ["-c", command], true]);
  const w = launch("win32", command);
  assert.match(w.file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.equal(w.env?.REACH_COMMAND, command);
  assert.equal(Buffer.from(w.args.at(-1)!, "base64").toString("utf16le"), WINDOWS_JOB_SCRIPT);
});

/** A descendant that writes the marker only if it outlives the command. */
const lateWriter = (marker: string) => `start /b cmd /c "ping -n 4 127.0.0.1 >nul & echo x> ${marker}"`;
const assertNeverWritten = async (marker: string) => {
  await new Promise((r) => setTimeout(r, 5_000));
  assert.equal(existsSync(path.join(cwd, marker)), false, "a descendant survived");
};

test("windows: cwd, exit code, both streams, closed stdin and a variable that does not leak", windows, async () => {
  const r = await run("cd & more & echo problem>&2 & if defined REACH_COMMAND (echo leaked) & exit 3", { timeoutMs: 30_000 });
  assert.deepEqual([r.exit_code, r.signal, r.timed_out], [3, null, false]);
  assert.equal(r.stdout.trim().toLowerCase(), cwd.toLowerCase());
  assert.equal(r.stderr.trim(), "problem");
});

test("windows: the deadline kills the whole tree", windows, async () => {
  const r = await run(`${lateWriter("timeout.txt")} & ping -n 30 127.0.0.1 >nul`, { timeoutMs: 2_000 });
  assert.deepEqual([r.timed_out, r.exit_code, r.signal], [true, null, null]);
  await assertNeverWritten("timeout.txt");
});

test("windows: explicit cancellation kills the whole Job Object without reporting a timeout", windows, async () => {
  const abort = new AbortController();
  const pending = runCommand({ command: `${lateWriter("cancel.txt")} & ping -n 30 127.0.0.1 >nul`, cwd, timeoutMs: 30_000, outputBytes: 1_000, signal: abort.signal });
  setTimeout(() => abort.abort(), 500);
  const r = await pending;
  assert.equal(r.timed_out, false);
  await assertNeverWritten("cancel.txt");
});

test("windows: a background process left by a finished command is killed", windows, async () => {
  const r = await run(lateWriter("left.txt"), { timeoutMs: 30_000 });
  assert.deepEqual([r.exit_code, r.timed_out], [0, false]);
  await assertNeverWritten("left.txt");
});

test("windows: each stream keeps only its byte cap", windows, async () => {
  const r = await run("for /l %i in (1,1,200) do @echo oooooooooo", { timeoutMs: 30_000, outputBytes: 64 });
  assert.deepEqual([r.exit_code, r.stdout.length, r.stdout_truncated], [0, 64, true]);
});

// Issue #281: a member stuck in uninterruptible I/O survives SIGKILL; the probe stands in for it deterministically.
test("a timeout is reported only after the process group is gone", linux, async () => {
  let probes = 0;
  const runner = makeCommandRunner({ groupAlive: () => ++probes < 3, cleanupMs: 2_000 });
  const r = await runner({ command: "sleep 30", cwd, timeoutMs: 100, outputBytes: 100 });
  assert.equal(r.timed_out, true);
  assert.ok(probes >= 3, "the group was probed until it was gone");
});

test("a process group that outlives the cleanup bound is indeterminate, never a finished timeout", linux, async () => {
  let stuck = true;
  const runner = makeCommandRunner({ groupAlive: () => stuck, cleanupMs: 200 });
  const failure = await runner({ command: "sleep 30", cwd, timeoutMs: 100, outputBytes: 100 }).then(() => null, (e: unknown) => e);
  assert.ok(failure instanceof CleanupPending, "no timed_out result while the group survives");
  assert.equal(failure.code, "EXEC_INDETERMINATE");
  assert.equal(failure.stillRunning(), true);
  stuck = false;
  assert.equal(failure.stillRunning(), false);
});
