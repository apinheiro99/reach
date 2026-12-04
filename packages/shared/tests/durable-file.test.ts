import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileDurable } from "../src/durable-file.ts";

afterEach(() => mock.restoreAll());

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "durable-"));
}

test("writes the exact bytes with the requested mode and leaves no temp file", () => {
  const dir = tempDir();
  const file = path.join(dir, "state.json");
  writeFileDurable(file, "secret\n");
  writeFileDurable(path.join(dir, "status.json"), "{}\n", { mode: 0o644 });
  assert.equal(fs.readFileSync(file, "utf8"), "secret\n");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(dir, "status.json")).mode & 0o777, 0o644 & ~process.umask());
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ["state.json", "status.json"]);
});

test("POSIX order: write, file fsync, close, rename, then parent-directory fsync", { skip: process.platform === "win32" }, () => {
  const dir = tempDir();
  const file = path.join(dir, "state.json");
  const calls: string[] = [];
  const fds = new Map<number, string>();
  const realOpen = fs.openSync;
  mock.method(fs, "openSync", (p: string, ...rest: [string, number?]) => {
    const fd = realOpen(p, ...rest);
    fds.set(fd, p === dir ? "dir" : "file");
    calls.push(`open:${fds.get(fd)}`);
    return fd;
  });
  const wrap = (name: "writeSync" | "fsyncSync" | "closeSync") => {
    const real = fs[name] as (...a: unknown[]) => unknown;
    mock.method(fs, name, (fd: number, ...rest: unknown[]) => {
      calls.push(`${name.replace("Sync", "")}:${fds.get(fd)}`);
      return real(fd, ...rest);
    });
  };
  wrap("writeSync");
  wrap("fsyncSync");
  wrap("closeSync");
  const realRename = fs.renameSync;
  mock.method(fs, "renameSync", (a: string, b: string) => {
    calls.push("rename");
    return realRename(a, b);
  });
  writeFileDurable(file, "new\n");
  assert.deepEqual(calls, ["open:file", "write:file", "fsync:file", "close:file", "rename", "open:dir", "fsync:dir", "close:dir"]);
});

test("a failure before the rename keeps the old target, removes the temp file and throws", () => {
  const dir = tempDir();
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "old\n");
  mock.method(fs, "fsyncSync", () => {
    throw new Error("EIO");
  });
  assert.throws(() => writeFileDurable(file, "new\n"), /EIO/);
  assert.equal(fs.readFileSync(file, "utf8"), "old\n");
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
});

test("a directory fsync failure after the rename is surfaced, with no rollback claimed", { skip: process.platform === "win32" }, () => {
  const dir = tempDir();
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "old\n");
  const realFsync = fs.fsyncSync;
  let n = 0;
  mock.method(fs, "fsyncSync", (fd: number) => {
    if (++n === 2) throw new Error("EIO dir");
    return realFsync(fd);
  });
  assert.throws(() => writeFileDurable(file, "new\n"), /EIO dir/);
  assert.equal(fs.readFileSync(file, "utf8"), "new\n");
});

test("a stale permissive temp file is never reused: the private target is a fresh 0600 inode", { skip: process.platform === "win32" }, () => {
  const dir = tempDir();
  const file = path.join(dir, "trust.json");
  const stale = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(stale, "stale");
  fs.chmodSync(stale, 0o666);
  const flags: string[] = [];
  const realOpen = fs.openSync;
  mock.method(fs, "openSync", (p: string, flag: string, ...rest: [number?]) => {
    if (p !== dir) flags.push(flag);
    return realOpen(p, flag, ...rest);
  });
  writeFileDurable(file, "private\n");
  assert.deepEqual(flags, ["wx"]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(stale, "utf8"), "stale");
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(stale), "trust.json"].sort());
});
