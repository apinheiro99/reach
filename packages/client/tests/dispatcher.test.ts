import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FsError } from "@reach-mcp/shared/filesystem";
import { clientRuntimeOf, RUNTIME_DEFAULTS } from "@reach-mcp/shared/runtime-settings";
import { ClientDispatcher, buildRuntime, type CommandRequest, type ProjectRuntime } from "../src/index.ts";
import { CleanupPending } from "../src/command-runner.ts";
import { OperationResult, ResponseEnvelope, type Operation, type PolicySync } from "@reach-mcp/shared/wire";
import { textPdf } from "@reach-mcp/shared/testing/pdf-fixture";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "reach-dispatch-")));
const anchor = path.join(base, "anchors");
const outside = path.join(base, "outside");
mkdirSync(anchor);
mkdirSync(outside);

const dir = (name: string): string => {
  const d = path.join(anchor, name);
  mkdirSync(d, { recursive: true });
  return d;
};
const pol = (project_id: string, physical_root: string, extra: object = {}) => ({ project_id, physical_root, capabilities: { read: true, write: true, execute: false } as const, ...extra });
const snapshot = (...policies: object[]): PolicySync => ({ kind: "policy_sync", policies }) as PolicySync;
const req = (project_id: string, operation: Operation, request_id = "r1") => ({ kind: "request" as const, request_id, project_id, operation });
const fail = (response: ResponseEnvelope) => (response.ok ? "OK" : response.error.code);

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const tick = () => new Promise((r) => setTimeout(r, 5));

/** Manual timers for the mutation deadline. */
function timers() {
  const pending: (() => void)[] = [];
  return { schedule: (fn: () => void) => (pending.push(fn), () => void pending.splice(pending.indexOf(fn), 1)), fireOldest: () => pending.shift()?.(), count: () => pending.length };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 3, 8, 2, 0, 0, 0]), Buffer.alloc(4)]);

test("policy snapshots are atomic: a bad entry, a duplicate or a missing root changes nothing; the next snapshot replaces", () => {
  const a = dir("snap-a");
  const b = dir("snap-b");
  const d = new ClientDispatcher();
  d.applyPolicy(snapshot(pol("a", a), pol("b", b)));
  assert.deepEqual(d.projects(), ["a", "b"]);
  assert.throws(() => d.applyPolicy(snapshot(pol("c", a), pol("gone", path.join(anchor, "nowhere")))));
  assert.deepEqual(d.projects(), ["a", "b"], "one missing root rejects the whole snapshot");
  assert.throws(() => d.applyPolicy(snapshot(pol("dup", a), pol("dup", b))));
  assert.throws(() => d.applyPolicy(snapshot(pol("rel", "relative/path"))));
  assert.deepEqual(d.projects(), ["a", "b"]);
  d.applyPolicy(snapshot(pol("b", b)));
  assert.deepEqual(d.projects(), ["b"], "a project missing from the next snapshot is gone");
  d.applyPolicy(snapshot());
  assert.deepEqual(d.projects(), []);
});

test("a refused snapshot names the failing project and a bounded reason only; unclassified errors are INTERNAL", () => {
  const file = path.join(anchor, "plain-file");
  writeFileSync(file, "x");
  const d = new ClientDispatcher();
  const refusal = (dispatcher: ClientDispatcher, ...policies: object[]) => {
    try {
      dispatcher.applyPolicy(snapshot(...policies));
    } catch (err) {
      const { code, projectId, message } = err as { code: string; projectId: string; message: string };
      assert.equal(message, "policy snapshot refused");
      return [code, projectId];
    }
    return "applied";
  };
  assert.deepEqual(refusal(d, pol("ok", dir("refusal-ok")), pol("gone", path.join(anchor, "missing"))), ["NOT_FOUND", "gone"]);
  assert.deepEqual(refusal(d, pol("file", file)), ["NOT_DIRECTORY", "file"]);
  assert.deepEqual(refusal(d, pol("dup", dir("refusal-dup")), pol("dup", dir("refusal-dup"))), ["BAD_REQUEST", "dup"]);
  const broken = new ClientDispatcher({ createRuntime: () => { throw new Error("secret " + outside); } });
  assert.deepEqual(refusal(broken, pol("boom", dir("refusal-boom"))), ["INTERNAL", "boom"]);
  assert.deepEqual(d.projects(), []);
});

test("a project root can be widened to its parent or to the filesystem root, and operations stay confined to the accepted root", async () => {
  const nested = dir("widen/nested");
  const parent = path.dirname(nested);
  writeFileSync(path.join(parent, "above.txt"), "above\n");
  const d = new ClientDispatcher();
  d.applyPolicy(snapshot(pol("reach", nested)));
  assert.equal(fail(await d.handle(req("reach", { op: "fs_read", path: "../above.txt" }))), "OUTSIDE_ROOT");
  d.applyPolicy(snapshot(pol("reach", parent)));
  assert.equal(fail(await d.handle(req("reach", { op: "fs_read", path: "above.txt" }))), "OK");
  assert.equal(fail(await d.handle(req("reach", { op: "fs_read", path: "../outside.txt" }))), "OUTSIDE_ROOT");
  // "/" on POSIX, the drive root (C:\\) on Windows.
  d.applyPolicy(snapshot(pol("reach", path.parse(base).root)));
  assert.deepEqual(d.projects(), ["reach"]);
});

test("unknown project answers NOT_FOUND with the request id", async () => {
  const d = new ClientDispatcher();
  const r = await d.handle(req("nope", { op: "fs_list" }, "abc"));
  assert.equal(fail(r), "NOT_FOUND");
  assert.equal(r.request_id, "abc");
});

test("mode and policy: read_only never touches disk; writable_globs, deny_globs and limits reach the primitives", async () => {
  const ro = dir("mode-ro");
  const rw = dir("mode-rw");
  mkdirSync(path.join(rw, "docs"));
  mkdirSync(path.join(rw, "secret"));
  writeFileSync(path.join(rw, "secret", "x.txt"), "hidden\n");
  writeFileSync(path.join(rw, "lines.txt"), "1\n2\n3\n4\n5\n");
  const d = new ClientDispatcher();
  d.applyPolicy(snapshot(pol("ro", ro, { capabilities: { read: true, write: false, execute: false } }), pol("rw", rw, { writable_globs: ["docs/**"], deny_globs: ["secret/**"], limits: { maxReadLines: 2 } })));
  assert.equal(fail(await d.handle(req("ro", { op: "fs_write", path: "a.txt", content: "x" }))), "DENIED");
  assert.equal(fail(await d.handle(req("ro", { op: "fs_remove", path: "a.txt" }))), "DENIED");
  assert.throws(() => readFileSync(path.join(ro, "a.txt")), "nothing was written");
  assert.equal(fail(await d.handle(req("rw", { op: "fs_write", path: "docs/a.txt", content: "ok" }))), "OK");
  assert.equal(readFileSync(path.join(rw, "docs/a.txt"), "utf8"), "ok");
  assert.equal(fail(await d.handle(req("rw", { op: "fs_write", path: "src.txt", content: "no" }))), "DENIED", "outside writable_globs");
  assert.equal(fail(await d.handle(req("rw", { op: "fs_read", path: "secret/x.txt" }))), "DENIED", "Server deny glob");
  const read = await d.handle(req("rw", { op: "fs_read", path: "lines.txt" }));
  assert.ok(read.ok && read.result.op === "fs_read" && read.result.end_line === 2 && read.result.next_start_line === 3, "Server limit applied");
});

test("read=false denies every read and Git without touching a primitive, and write=true grants no read; revocation applies at once", async () => {
  const touched: string[] = [];
  const spy = new Proxy({}, { get: (_, name) => () => void touched.push(String(name)) });
  const runtime = { reader: spy, writer: spy, git: spy, pdf: () => void touched.push("pdf") } as unknown as ProjectRuntime;
  const root = dir("no-read");
  const d = new ClientDispatcher({ createRuntime: () => runtime });
  d.applyPolicy(snapshot(pol("p", root, { capabilities: { read: false, write: true, execute: false } })));
  for (const op of [{ op: "fs_list" }, { op: "fs_read", path: "a" }, { op: "fs_read_pdf", path: "a.pdf" }, { op: "git_read", git: { action: "status" } }] as const) assert.equal(fail(await d.handle(req("p", op))), "DENIED", op.op);
  d.applyPolicy(snapshot(pol("p", root, { capabilities: { read: false, write: false, execute: false } })));
  assert.equal(fail(await d.handle(req("p", { op: "fs_write", path: "a", content: "x" }))), "DENIED");
  assert.deepEqual(touched, []);
  d.applyPolicy(snapshot(pol("p", root, { capabilities: { read: true, write: false, execute: false } })));
  assert.equal(fail(await d.handle(req("p", { op: "exec_run", command: "git status" }))), "DENIED", "read without execute never runs a command");
  assert.deepEqual(touched, []);
});

const EXEC = { read: false, write: false, execute: true };
const done = { exit_code: 0, signal: null, timed_out: false, stdout: "", stderr: "", stdout_truncated: false, stderr_truncated: false };
const exec = (extra: object = {}): Operation => ({ op: "exec_run", command: "true", ...extra });

test("exec_run: Execute and a supported OS are required before anything runs; cwd goes through the project's path resolver", async () => {
  const calls: CommandRequest[] = [];
  const runner = async (request: CommandRequest) => (calls.push(request), done);
  const root = dir("exec-cwd");
  mkdirSync(path.join(root, "sub"));
  writeFileSync(path.join(root, "file"), "x");
  symlinkSync(outside, path.join(root, "link"));
  const d = new ClientDispatcher({ os: "linux", runCommand: runner });
  d.applyPolicy(snapshot(pol("no", dir("exec-no")), pol("p", root, { capabilities: EXEC, deny_globs: ["secret/**"] })));
  assert.equal(fail(await d.handle(req("no", exec()))), "DENIED");
  for (const [cwd, code] of [["../exec-no", "OUTSIDE_ROOT"], ["link", "SYMLINK_REFUSED"], ["secret/x", "DENIED"], ["missing", "NOT_FOUND"], ["file", "NOT_DIRECTORY"]] as const) assert.equal(fail(await d.handle(req("p", exec({ cwd })))), code, cwd);
  assert.equal(calls.length, 0);
  assert.equal(fail(await d.handle(req("p", exec()))), "OK");
  assert.equal(fail(await d.handle(req("p", exec({ cwd: "sub", timeout_ms: 7 })))), "OK");
  assert.deepEqual(calls.map((c) => [c.cwd, c.timeoutMs]), [[root, RUNTIME_DEFAULTS.exec_default_timeout_ms], [path.join(root, "sub"), 7]]);
  const windows = new ClientDispatcher({ os: "win32", runCommand: runner });
  windows.applyPolicy(snapshot(pol("p", root, { capabilities: EXEC })));
  assert.equal(fail(await windows.handle(req("p", exec()))), "OK");
  const other = new ClientDispatcher({ os: "darwin", runCommand: runner });
  other.applyPolicy(snapshot(pol("p", root, { capabilities: EXEC })));
  assert.equal(fail(await other.handle(req("p", exec()))), "BAD_REQUEST");
  assert.equal(calls.length, 3);
});

test("exec_run: a second command of one project is BUSY at once, another project overlaps, and the slot is freed after a failure", async () => {
  const gate = deferred();
  let started = 0;
  const d = new ClientDispatcher({ os: "linux", runCommand: async () => (started++, await gate.promise, done) });
  d.applyPolicy(snapshot(pol("a", dir("busy-a"), { capabilities: EXEC }), pol("b", dir("busy-b"), { capabilities: EXEC })));
  const a = d.handle(req("a", exec(), "run-a"));
  const b = d.handle(req("b", exec(), "run-b"));
  const busy = await d.handle(req("a", exec(), "run-a-2"));
  assert.equal(fail(busy), "BUSY");
  assert.ok(!busy.ok && busy.error.details?.holder_request_id === "run-a" && busy.error.details.state === "running" && typeof busy.error.details.started_at === "string" && typeof busy.error.details.timeout_ms === "number", "BUSY identifies the exact holder without exposing command text");
  await tick();
  assert.equal(started, 2);
  gate.resolve();
  assert.deepEqual((await Promise.all([a, b])).map(fail), ["OK", "OK"]);
  assert.equal(fail(await d.handle(req("a", exec({ cwd: "missing" })))), "NOT_FOUND");
  assert.equal(fail(await d.handle(req("a", exec()))), "OK");
});

test("exec_run: a command whose process group outlived its cleanup keeps the project BUSY until the group is gone (Issue #281)", async () => {
  let lingering = true;
  let calls = 0;
  const d = new ClientDispatcher({ os: "linux", runCommand: async () => { if (calls++ === 0) throw new CleanupPending(() => lingering); return done; } });
  d.applyPolicy(snapshot(pol("a", dir("linger-a"), { capabilities: EXEC })));
  assert.equal(fail(await d.handle(req("a", exec()))), "EXEC_INDETERMINATE");
  assert.equal(fail(await d.handle(req("a", exec()))), "BUSY", "no new command beside the surviving one");
  lingering = false;
  assert.equal(fail(await d.handle(req("a", exec()))), "OK", "the slot is free as soon as the group is gone");
  assert.equal(calls, 2);
});

test("exec_run: runtime settings pushed with a snapshot apply to later commands; a snapshot without them keeps the current ones", async () => {
  const limits: number[][] = [];
  const d = new ClientDispatcher({ os: "linux", runCommand: async (r) => (limits.push([r.timeoutMs, r.outputBytes]), done) });
  const project = pol("p", dir("exec-runtime"), { capabilities: EXEC });
  const runtime = { ...clientRuntimeOf(RUNTIME_DEFAULTS), exec_default_timeout_ms: 2_000, exec_output_bytes: 5_000 };
  d.applyPolicy({ ...snapshot(project), runtime });
  await d.handle(req("p", exec()));
  await d.handle(req("p", exec({ timeout_ms: 9_000 })));
  d.applyPolicy(snapshot(project));
  await d.handle(req("p", exec()));
  assert.deepEqual(limits, [[2_000, 5_000], [9_000, 5_000], [2_000, 5_000]]);
});

test("exec_status and exec_cancel expose and cancel only the exact current request", async () => {
  let seenSignal: AbortSignal | undefined;
  const d = new ClientDispatcher({
    os: "linux",
    runCommand: (r) => new Promise((resolve) => {
      seenSignal = r.signal;
      r.signal?.addEventListener("abort", () => resolve({ ...done, signal: "SIGTERM" }), { once: true });
    }),
  });
  d.applyPolicy(snapshot(pol("p", dir("exec-control"), { capabilities: EXEC })));
  const running = d.handle(req("p", exec(), "run-1"));
  await tick();
  const status = await d.handle(req("p", { op: "exec_status" }, "status-1"));
  assert.ok(status.ok && status.result.op === "exec_status" && status.result.current?.request_id === "run-1" && status.result.current.state === "running");
  const stale = await d.handle(req("p", { op: "exec_cancel", request_id: "old-run" }, "cancel-stale"));
  assert.equal(fail(stale), "NOT_FOUND");
  assert.equal(seenSignal?.aborted, false);
  const cancelled = await d.handle(req("p", { op: "exec_cancel", request_id: "run-1" }, "cancel-1"));
  assert.ok(cancelled.ok && cancelled.result.op === "exec_cancel" && cancelled.result.cancelled && cancelled.result.request_id === "run-1");
  assert.equal(seenSignal?.aborted, true);
  assert.equal(fail(await running), "OK");
  const idle = await d.handle(req("p", { op: "exec_status" }, "status-2"));
  assert.ok(idle.ok && idle.result.op === "exec_status" && idle.result.current === null);
});

test("exec_status reports cleanup with the original request id and cancel re-signals that exact lingering tree", async () => {
  let lingering = true;
  let cancels = 0;
  const d = new ClientDispatcher({ os: "linux", runCommand: async () => { throw new CleanupPending(() => lingering, () => { cancels++; }); } });
  d.applyPolicy(snapshot(pol("p", dir("exec-cleanup-status"), { capabilities: EXEC })));
  assert.equal(fail(await d.handle(req("p", exec(), "run-cleanup"))), "EXEC_INDETERMINATE");
  const status = await d.handle(req("p", { op: "exec_status" }, "status-cleanup"));
  assert.ok(status.ok && status.result.op === "exec_status" && status.result.current?.request_id === "run-cleanup" && status.result.current.state === "cleanup");
  assert.equal(fail(await d.handle(req("p", { op: "exec_cancel", request_id: "wrong" }, "cancel-wrong"))), "NOT_FOUND");
  assert.equal(cancels, 0);
  const cancelled = await d.handle(req("p", { op: "exec_cancel", request_id: "run-cleanup" }, "cancel-cleanup"));
  assert.equal(fail(cancelled), "OK");
  assert.equal(cancels, 1);
  lingering = false;
  const idle = await d.handle(req("p", { op: "exec_status" }, "status-idle"));
  assert.ok(idle.ok && idle.result.op === "exec_status" && idle.result.current === null);
});

test("exec_run: the real runner answers a wire-valid result from the project root", { skip: process.platform !== "linux" }, async () => {
  const root = dir("exec-real");
  const d = new ClientDispatcher();
  d.applyPolicy(snapshot(pol("p", root, { capabilities: EXEC })));
  const r = await d.handle(req("p", exec({ command: "pwd" })));
  assert.ok(r.ok && r.result.op === "exec_run" && r.result.stdout === `${root}\n` && OperationResult.safeParse(r.result).success);
});

test("restricted write: temp/** and exact files are writable, an unlisted path is denied, deny beats the allowlist and delete moves to .lixeira", async () => {
  const root = dir("restricted");
  mkdirSync(path.join(root, "temp"));
  writeFileSync(path.join(root, "temp", "old.txt"), "old\n");
  const d = new ClientDispatcher();
  d.applyPolicy(snapshot(pol("r", root, { writable_globs: ["temp/**", ".gitlab-ci.yml"], deny_globs: ["temp/private/**"] })));
  assert.equal(fail(await d.handle(req("r", { op: "fs_write", path: "temp/new.txt", content: "ok" }))), "OK");
  assert.equal(fail(await d.handle(req("r", { op: "fs_write", path: ".gitlab-ci.yml", content: "ok" }))), "OK", "an exact file is a rule");
  assert.equal(fail(await d.handle(req("r", { op: "fs_write", path: "src/app.ts", content: "no" }))), "DENIED", "unlisted path");
  assert.equal(fail(await d.handle(req("r", { op: "fs_write", path: "temp/private/k.txt", content: "no" }))), "DENIED", "deny wins over the allowlist");
  const removed = await d.handle(req("r", { op: "fs_remove", path: "temp/old.txt" }));
  assert.ok(removed.ok && removed.result.op === "fs_remove" && removed.result.moved_to.startsWith(".lixeira/"), "delete is move-to-trash");
  assert.throws(() => readFileSync(path.join(root, "temp", "old.txt")), "the original is gone from its place");
});

test("every operation maps to a wire-valid result with the request's id and op", async () => {
  const p = dir("ops");
  mkdirSync(path.join(p, "sub"));
  writeFileSync(path.join(p, "sub", "note.txt"), "needle here\nsecond\n");
  writeFileSync(path.join(p, "pic.png"), PNG);
  writeFileSync(path.join(p, "doc.pdf"), textPdf([["hello pdf"]]));
  const gitRun = (...args: string[]) => execFileSync("git", ["-C", p, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args]);
  gitRun("init", "-q", "-b", "main");
  gitRun("add", "-A");
  gitRun("commit", "-q", "-m", "first");
  writeFileSync(path.join(p, "sub", "note.txt"), "needle changed\n");
  const d = new ClientDispatcher();
  d.applyPolicy(snapshot(pol("ops", p)));
  const ops: Operation[] = [
    { op: "fs_list" },
    { op: "fs_find", pattern: "note" },
    { op: "fs_read", path: "sub/note.txt" },
    { op: "fs_search", patterns: ["needle"], context_lines: 1 },
    { op: "fs_read_image", path: "pic.png" },
    { op: "fs_read_pdf", path: "doc.pdf" },
    { op: "git_read", git: { action: "status" } },
    { op: "git_read", git: { action: "diff" } },
    { op: "git_read", git: { action: "log" } },
    { op: "git_read", git: { action: "show", rev: "HEAD" } },
    { op: "fs_write", path: "new.txt", content: "hello" },
    { op: "fs_edit", path: "new.txt", old_text: "hello", new_text: "bye" },
    { op: "fs_remove", path: "new.txt" },
  ];
  for (const [i, operation] of ops.entries()) {
    const response = await d.handle(req("ops", operation, `id-${i}`));
    assert.equal(response.request_id, `id-${i}`);
    assert.ok(response.ok, `${operation.op}: ${response.ok ? "" : response.error.code + " " + response.error.message}`);
    assert.equal(response.result.op, operation.op);
    assert.ok(ResponseEnvelope.safeParse(response).success && OperationResult.safeParse(response.result).success, operation.op);
  }
  const image = await d.handle(req("ops", { op: "fs_read_image", path: "pic.png" }));
  assert.ok(image.ok && image.result.op === "fs_read_image" && Buffer.from(image.result.data_base64, "base64").equals(PNG) && image.result.mime_type === "image/png");
  const log = await d.handle(req("ops", { op: "git_read", git: { action: "log" } }));
  assert.ok(log.ok && log.result.op === "git_read" && log.result.git.action === "log" && log.result.git.commits[0]?.subject === "first", "the action picks its own result shape");
  const notRepo = dir("not-a-repo");
  d.applyPolicy(snapshot(pol("plain", notRepo)));
  assert.equal(fail(await d.handle(req("plain", { op: "git_read", git: { action: "status" } }))), "NOT_FOUND");
});

test("git_read targets a nested repository by repo and never picks one for the caller", async () => {
  const root = dir("multi");
  for (const name of ["beta", "alpha"]) {
    const repo = path.join(root, name);
    mkdirSync(repo);
    writeFileSync(path.join(repo, "f.txt"), `${name}\n`);
    const g = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args]);
    g("init", "-q", "-b", "main");
    g("add", "-A");
    g("commit", "-q", "-m", `in ${name}`);
  }
  mkdirSync(path.join(root, "plain"));
  writeFileSync(path.join(root, "file.txt"), "x");
  symlinkSync(path.join(root, "alpha"), path.join(root, "linked"));
  const d = new ClientDispatcher();
  d.applyPolicy(snapshot(pol("multi", root)));
  for (const name of ["alpha", "beta"]) {
    const log = await d.handle(req("multi", { op: "git_read", repo: name, git: { action: "log" } }));
    assert.ok(log.ok && log.result.op === "git_read" && log.result.git.action === "log" && log.result.git.commits[0]?.subject === `in ${name}`, name);
    for (const git of [{ action: "status" }, { action: "diff" }, { action: "show", rev: "HEAD" }] as const) assert.ok((await d.handle(req("multi", { op: "git_read", repo: name, git }))).ok, `${name} ${git.action}`);
  }
  const ambiguous = await d.handle(req("multi", { op: "git_read", git: { action: "status" } }));
  assert.ok(!ambiguous.ok && ambiguous.error.code === "INVALID_ARGUMENT");
  assert.match(ambiguous.error.message, /choose one with repo: alpha, beta$/);
  assert.ok(!ambiguous.error.message.includes(root), "the physical root never leaves the host");
  const refusals: [string, string][] = [["missing", "NOT_FOUND"], ["file.txt", "NOT_DIRECTORY"], ["plain", "NOT_FOUND"], ["linked", "SYMLINK_REFUSED"]];
  for (const [repo, code] of refusals) assert.equal(fail(await d.handle(req("multi", { op: "git_read", repo, git: { action: "status" } }))), code, repo);
  const single = dir("single-nested");
  mkdirSync(path.join(single, "only", ".git"), { recursive: true });
  d.applyPolicy(snapshot(pol("single", single)));
  assert.equal(fail(await d.handle(req("single", { op: "git_read", git: { action: "status" } }))), "INVALID_ARGUMENT", "one nested repository is still not chosen implicitly");
});

/** A runtime whose reads and writes wait on gates and record what ran. */
function gated() {
  const log: string[] = [];
  const gates = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const gate = (name: string) => {
    log.push(`start ${name}`);
    const g = deferred();
    gates.set(name, g);
    return g.promise.then(() => void log.push(`end ${name}`));
  };
  const open = async (name: string) => {
    for (let i = 0; i < 50 && !gates.has(name); i++) await tick();
    gates.get(name)?.resolve();
    await tick();
  };
  const runtime = (project: string): ProjectRuntime => ({
    reader: {
      resolve: () => { throw new Error("unused"); },
      list: async (p = "") => (await gate(`${project}:list:${p}`), { path: p, entries: [], truncated: false }),
      find: async () => ({ path: "", pattern: "", matches: [], truncated: false, scanned: 0 }),
      read: async () => { throw new Error("unused"); },
      search: async () => { throw new Error("unused"); },
      readImage: async () => { throw new Error("unused"); },
    },
    writer: {
      write: async (p: string) => (await gate(`${project}:write:${p}`), { path: p, bytes: 1 }),
      edit: async () => { throw new Error("unused"); },
      remove: async () => { throw new Error("unused"); },
    },
    git: () => { throw new Error("unused"); },
    pdf: async () => { throw new Error("unused"); },
  });
  return { log, open, runtime };
}

test("reads overlap: no read queue, not even behind a running mutation", async () => {
  const g = gated();
  const d = new ClientDispatcher({ createRuntime: (p) => g.runtime(p.project_id) });
  d.applyPolicy(snapshot(pol("p", dir("conc-reads"))));
  const w = d.handle(req("p", { op: "fs_write", path: "w", content: "x" }, "w"));
  const r1 = d.handle(req("p", { op: "fs_list", path: "one" }, "r1"));
  const r2 = d.handle(req("p", { op: "fs_list", path: "two" }, "r2"));
  await tick();
  assert.deepEqual([...g.log].sort(), ["start p:list:one", "start p:list:two", "start p:write:w"], "all started before any finished");
  for (const n of ["p:list:two", "p:list:one", "p:write:w"]) await g.open(n);
  assert.deepEqual((await Promise.all([w, r1, r2])).map((r) => r.request_id), ["w", "r1", "r2"]);
});

test("same-project mutations run strictly FIFO; another project is independent", async () => {
  const g = gated();
  const d = new ClientDispatcher({ createRuntime: (p) => g.runtime(p.project_id) });
  d.applyPolicy(snapshot(pol("a", dir("fifo-a")), pol("b", dir("fifo-b"))));
  const a1 = d.handle(req("a", { op: "fs_write", path: "1", content: "x" }, "a1"));
  const a2 = d.handle(req("a", { op: "fs_write", path: "2", content: "x" }, "a2"));
  const a3 = d.handle(req("a", { op: "fs_write", path: "3", content: "x" }, "a3"));
  const b1 = d.handle(req("b", { op: "fs_write", path: "1", content: "x" }, "b1"));
  await tick();
  assert.deepEqual(g.log, ["start a:write:1", "start b:write:1"], "A's second waits; B starts while A runs");
  await g.open("b:write:1");
  assert.equal((await b1).request_id, "b1");
  await g.open("a:write:1");
  await g.open("a:write:2");
  await g.open("a:write:3");
  await Promise.all([a1, a2, a3]);
  assert.deepEqual(g.log.filter((l) => l.includes("a:")), ["start a:write:1", "end a:write:1", "start a:write:2", "end a:write:2", "start a:write:3", "end a:write:3"]);
});

test("a timed-out mutation is reported indeterminate once, keeps its slot until it really settles, and is never replayed", async () => {
  const g = gated();
  const t = timers();
  let writes = 0;
  const d = new ClientDispatcher({
    schedule: t.schedule,
    createRuntime: (p) => {
      const rt = g.runtime(p.project_id);
      const write = rt.writer!.write;
      rt.writer!.write = (...args: Parameters<typeof write>) => (writes++, write(...args));
      return rt;
    },
  });
  d.applyPolicy(snapshot(pol("p", dir("timeout"))));
  const first = d.handle(req("p", { op: "fs_write", path: "slow", content: "x" }, "m1"));
  const second = d.handle(req("p", { op: "fs_write", path: "next", content: "x" }, "m2"));
  await tick();
  t.fireOldest();
  const late = await first;
  assert.equal(fail(late), "MUTATION_INDETERMINATE");
  assert.equal(late.request_id, "m1");
  await tick();
  assert.equal(writes, 1, "the second mutation did not overtake the unsettled first");
  assert.deepEqual(g.log, ["start p:write:slow"]);
  await g.open("p:write:slow");
  await g.open("p:write:next");
  assert.equal(fail(await second), "OK");
  assert.equal(writes, 2, "each mutation ran exactly once: no replay");
  assert.deepEqual(g.log, ["start p:write:slow", "end p:write:slow", "start p:write:next", "end p:write:next"]);
});

test("the overwrite guard runs when a queued mutation executes, not when it is queued", async () => {
  const p = dir("guard");
  writeFileSync(path.join(p, "a.txt"), "plain\n");
  const gate = deferred();
  const d = new ClientDispatcher({
    createRuntime: (policy) => {
      const rt = buildRuntime(policy);
      const write = rt.writer!.write.bind(rt.writer);
      let first = true;
      rt.writer!.write = async (...args: Parameters<typeof write>) => {
        if (first) {
          first = false;
          await gate.promise;
        }
        return write(...args);
      };
      return rt;
    },
  });
  d.applyPolicy(snapshot(pol("p", p)));
  const one = d.handle(req("p", { op: "fs_write", path: "b.txt", content: "one" }, "w1"));
  const two = d.handle(req("p", { op: "fs_write", path: "a.txt", content: "overwrite" }, "w2"));
  await tick();
  const key = "-----BEGIN " + "PRIVATE KEY" + "-----\nabc\n-----END " + "PRIVATE KEY" + "-----\n";
  writeFileSync(path.join(p, "a.txt"), key);
  gate.resolve();
  assert.equal(fail(await one), "OK");
  assert.equal(fail(await two), "DENIED", "the second write saw the bytes present when it ran");
  assert.equal(readFileSync(path.join(p, "a.txt"), "utf8"), key, "the protected file was not overwritten");
});

test("an operation error becomes a compact response without a stack or raw message", async () => {
  const p = dir("errors");
  const d = new ClientDispatcher({
    createRuntime: (policy) => ({ ...buildRuntime(policy), reader: { ...buildRuntime(policy).reader, list: () => { throw new Error("boom " + p); } } }),
  });
  d.applyPolicy(snapshot(pol("p", p)));
  const r = await d.handle(req("p", { op: "fs_list" }));
  assert.ok(!r.ok);
  assert.equal(r.error.code, "INTERNAL");
  assert.ok(!JSON.stringify(r).includes(p));
});

test("an invalid mutation timeout is refused", () => {
  for (const bad of [0, -1, Number.NaN]) assert.throws(() => new ClientDispatcher({ mutationTimeoutMs: bad }), RangeError);
});

test("a queued mutation runs under the policy active when it starts: read_only, removal and a tighter glob all stop it", async () => {
  for (const change of ["read_only", "removed", "tighter"] as const) {
    const root = dir(`requeue-${change}`);
    const g = gated();
    const writes: string[] = [];
    const d = new ClientDispatcher({
      createRuntime: (policy) => {
        const rt = g.runtime(policy.project_id);
        const write = rt.writer!.write;
        const allow = policy.writable_globs;
        rt.writer!.write = (p: string) => {
          if (allow && !allow.some((glob) => p.startsWith(glob.replace("/**", "/")))) throw new FsError("DENIED", "outside writable globs");
          writes.push(p);
          return write(p, "");
        };
        return rt;
      },
    });
    d.applyPolicy(snapshot(pol("p", root)));
    const running = d.handle(req("p", { op: "fs_write", path: "first", content: "x" }, "A"));
    const queued = d.handle(req("p", { op: "fs_write", path: "docs/second", content: "x" }, "B"));
    await tick();
    assert.deepEqual(g.log, ["start p:write:first"], "B is queued behind A");
    if (change === "read_only") d.applyPolicy(snapshot(pol("p", root, { capabilities: { read: true, write: false, execute: false } })));
    if (change === "removed") d.applyPolicy(snapshot());
    if (change === "tighter") d.applyPolicy(snapshot(pol("p", root, { writable_globs: ["other/**"] })));
    await g.open("p:write:first");
    assert.equal(fail(await running), "OK", "the running mutation finishes under the runtime it started with");
    assert.equal(fail(await queued), change === "removed" ? "NOT_FOUND" : "DENIED", change);
    assert.deepEqual(writes, ["first"], "the queued writer was never called");
  }
});

test("one Client, several Effective Project Configurations: both are active at once, requests reach the right root, and a refused snapshot changes nothing", async () => {
  const web = dir("multi-web");
  const api = dir("multi-api");
  writeFileSync(path.join(web, "who.txt"), "web\n");
  writeFileSync(path.join(api, "who.txt"), "api\n");
  const d = new ClientDispatcher();
  const two = snapshot(pol("web", web), pol("api", api, { capabilities: { read: true, write: false, execute: false } }));
  d.applyPolicy(two);
  assert.deepEqual(d.projects(), ["web", "api"], "both logical projects are active in the one dispatcher");
  const who = async (project: string) => {
    const r = await d.handle(req(project, { op: "fs_read", path: "who.txt" }));
    return r.ok && r.result.op === "fs_read" ? r.result.content : fail(r);
  };
  assert.match(String(await who("web")), /web/);
  assert.match(String(await who("api")), /api/);
  assert.equal(fail(await d.handle(req("api", { op: "fs_write", path: "x.txt", content: "no" }))), "DENIED", "each project keeps its own mode");
  assert.equal(fail(await d.handle(req("web", { op: "fs_write", path: "x.txt", content: "yes" }))), "OK");
  assert.throws(() => readFileSync(path.join(api, "x.txt")), "a write for one project never lands in the other");
  assert.throws(() => d.applyPolicy(snapshot(pol("web", web), pol("api", api), pol("third", path.join(anchor, "nowhere")))));
  assert.deepEqual(d.projects(), ["web", "api"], "a third project with a missing root rejects the whole snapshot");
  assert.match(String(await who("web")), /web/, "the previous valid snapshot stays active and working");
  assert.equal(fail(await d.handle(req("third", { op: "fs_list" }))), "NOT_FOUND");
});

// ---- privileged execution (ADR-0006) ----------------------------------------------------------------------------

const AUTH = { expires_at_ms: 1_900_000_000_000, signature: "A".repeat(86) };
const privileged = (extra: object = {}): Operation => ({ op: "exec_run_privileged", command: "id -u", timeout_ms: 5_000, ...extra });
const grants = (execute: boolean, privileged_execute: boolean) => ({ read: true, write: false, execute, privileged_execute });

test("exec_run_privileged: Execute alone never elevates, and ordinary exec_run never reaches the broker", async () => {
  const root = dir("priv-execute-only");
  const handed: unknown[] = [];
  const d = new ClientDispatcher({ os: "linux", runCommand: async () => ({ exit_code: 0, signal: null, timed_out: false, stdout: "1000\n", stderr: "", stdout_truncated: false, stderr_truncated: false }), privileged: { executor: async (r) => (handed.push(r), Promise.reject(new Error("unreachable"))), clientId: "c", machineUuid: "m" } });
  d.applyPolicy(snapshot({ ...pol("p", root), capabilities: grants(true, false) }));
  assert.equal(fail(await d.handle({ ...req("p", privileged()), privileged_authorization: AUTH })), "DENIED");
  assert.equal(fail(await d.handle(req("p", exec()))), "OK");
  assert.equal(handed.length, 0, "nothing was handed to the broker");
});

test("exec_run_privileged: the Server-signed tuple goes to the broker unchanged; without authorization nothing is handed over", async () => {
  const root = dir("priv-handoff");
  mkdirSync(path.join(root, "sub"), { recursive: true });
  const handed: Record<string, unknown>[] = [];
  const outcome = { exit_code: 0, signal: null, timed_out: false, stdout: "0\n", stderr: "", stdout_truncated: false, stderr_truncated: false };
  const d = new ClientDispatcher({ os: "linux", privileged: { executor: async (r) => (handed.push(r), outcome), clientId: "client-a", machineUuid: "machine-a" } });
  d.applyPolicy(snapshot({ ...pol("p", root), capabilities: grants(false, true) }));
  assert.equal(fail(await d.handle(req("p", privileged()))), "DENIED", "no authorization, no hand-off");
  const response = await d.handle({ ...req("p", privileged({ cwd: "sub" })), privileged_authorization: AUTH });
  assert.deepEqual(response, { kind: "response", request_id: "r1", ok: true, result: { op: "exec_run_privileged", ...outcome } });
  assert.equal(handed.length, 1);
  assert.deepEqual({ ...handed[0], output_bytes: undefined }, { schema_version: 1, request_id: "r1", client_id: "client-a", machine_uuid: "machine-a", project_id: "p", physical_root: root, command: "id -u", cwd: "sub", timeout_ms: 5_000, output_bytes: undefined, ...AUTH });
});

test("exec_run_privileged: one privileged command per Client at a time; a second is BUSY, never queued", async () => {
  const a = dir("priv-busy-a");
  const b = dir("priv-busy-b");
  const gate = deferred();
  const outcome = { exit_code: 0, signal: null, timed_out: false, stdout: "", stderr: "", stdout_truncated: false, stderr_truncated: false };
  const d = new ClientDispatcher({ os: "linux", privileged: { executor: async () => (await gate.promise, outcome), clientId: "c", machineUuid: "m" } });
  d.applyPolicy(snapshot({ ...pol("a", a), capabilities: grants(false, true) }, { ...pol("b", b), capabilities: grants(false, true) }));
  const first = d.handle({ ...req("a", privileged()), privileged_authorization: AUTH });
  await tick();
  const status = await d.handle(req("a", { op: "exec_status" }, "status-priv"));
  assert.ok(status.ok && status.result.op === "exec_status" && status.result.current?.request_id === "r1" && status.result.current.cancelable === false, "a privileged-only project can see its running exec, marked timeout-only");
  assert.equal(fail(await d.handle(req("a", { op: "exec_cancel", request_id: "r1" }, "cancel-priv"))), "DENIED", "the unprivileged Client cannot cancel root/SYSTEM work");
  assert.equal(fail(await d.handle({ ...req("b", privileged(), "r2"), privileged_authorization: AUTH })), "BUSY");
  gate.resolve();
  assert.equal(fail(await first), "OK");
  assert.equal(fail(await d.handle({ ...req("b", privileged(), "r3"), privileged_authorization: AUTH })), "OK", "the slot is free again");
});

test("exec_run_privileged: a Client without a Machine UUID or broker refuses", async () => {
  const root = dir("priv-unavailable");
  for (const options of [{ os: "linux" as const }, { os: "linux" as const, privileged: { executor: async () => Promise.reject(new Error("x")), clientId: "c", machineUuid: undefined } }]) {
    const d = new ClientDispatcher(options);
    d.applyPolicy(snapshot({ ...pol("p", root), capabilities: grants(false, true) }));
    assert.equal(fail(await d.handle({ ...req("p", privileged()), privileged_authorization: AUTH })), "DENIED");
  }
});
