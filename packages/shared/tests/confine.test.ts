// Check/use races (Issue #284): a path component swapped for a symlink to the outside AFTER the confinement check must
// not redirect a read, traversal, write, edit or remove. Deterministic: the swap runs from the adapter's internal seam,
// exactly between pinning a directory and using it. Linux only, where the pinned-handle guarantee is made.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { confineHooks } from "../src/filesystem/confine.ts";
import { FilesystemReader, FilesystemWriter } from "../src/filesystem/index.ts";

const linuxOnly = { skip: process.platform !== "linux" && "pinned-handle confinement is the Linux guarantee; other hosts are best effort" };

function setup(): { root: string; outside: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), "reach-confine-"));
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  mkdirSync(path.join(root, "sub"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(root, "sub", "file.txt"), "INSIDE content\n");
  writeFileSync(path.join(outside, "file.txt"), "OUTSIDE content\n");
  return { root, outside };
}

/** Runs `body` with `sub` swapped for a symlink to `outside` right after the directory `when` is pinned (once). */
function racing<T>(root: string, outside: string, when: string[], body: () => T): T {
  let swapped = false;
  confineHooks.afterPin = (segments) => {
    if (swapped || segments.join("/") !== when.join("/")) return;
    swapped = true;
    renameSync(path.join(root, "sub"), path.join(root, "sub-moved"));
    symlinkSync(outside, path.join(root, "sub"));
  };
  try {
    return body();
  } finally {
    confineHooks.afterPin = undefined;
    assert.ok(swapped, "the swap really happened between check and use");
  }
}

test("race: a read stays on the pinned in-root file", linuxOnly, () => {
  const { root, outside } = setup();
  const reader = new FilesystemReader({ root });
  const out = racing(root, outside, ["sub"], () => reader.read("sub/file.txt"));
  assert.match(out.content, /INSIDE/);
  assert.doesNotMatch(out.content, /OUTSIDE/);
});

test("race: traversal never lists or searches the outside directory", linuxOnly, () => {
  const { root, outside } = setup();
  const reader = new FilesystemReader({ root });
  const listed = racing(root, outside, [], () => reader.list("", 2));
  assert.ok(!listed.entries.some((e) => e.path.startsWith("sub/")), "the swapped symlink is skipped, never traversed");
  const { root: root2, outside: outside2 } = setup();
  const reader2 = new FilesystemReader({ root: root2 });
  const found = racing(root2, outside2, ["sub"], () => reader2.search({ patterns: ["content"] }));
  assert.deepEqual(found.matches.map((m) => m.text), ["INSIDE content"]);
});

test("race: a write lands under the pinned parent, never outside", linuxOnly, () => {
  const { root, outside } = setup();
  const writer = new FilesystemWriter({ root });
  racing(root, outside, ["sub"], () => writer.write("sub/new.txt", "written"));
  assert.equal(existsSync(path.join(outside, "new.txt")), false);
  assert.equal(readFileSync(path.join(root, "sub-moved", "new.txt"), "utf8"), "written");
});

test("race: a full overwrite and an edit replace only the pinned in-root file", linuxOnly, () => {
  const { root, outside } = setup();
  const writer = new FilesystemWriter({ root });
  racing(root, outside, ["sub"], () => writer.write("sub/file.txt", "replaced"));
  assert.equal(readFileSync(path.join(outside, "file.txt"), "utf8"), "OUTSIDE content\n");
  assert.equal(readFileSync(path.join(root, "sub-moved", "file.txt"), "utf8"), "replaced");
  const { root: root2, outside: outside2 } = setup();
  const writer2 = new FilesystemWriter({ root: root2 });
  racing(root2, outside2, ["sub"], () => writer2.edit("sub/file.txt", "content", "edited"));
  assert.equal(readFileSync(path.join(outside2, "file.txt"), "utf8"), "OUTSIDE content\n");
  assert.equal(readFileSync(path.join(root2, "sub-moved", "file.txt"), "utf8"), "INSIDE edited\n");
});

test("race: a remove moves the pinned in-root entry into the trash and leaves the outside alone", linuxOnly, () => {
  const { root, outside } = setup();
  const writer = new FilesystemWriter({ root, now: () => new Date(2026, 11, 3).getTime() });
  const out = racing(root, outside, ["sub"], () => writer.remove("sub/file.txt"));
  assert.equal(readFileSync(path.join(outside, "file.txt"), "utf8"), "OUTSIDE content\n");
  assert.equal(existsSync(path.join(root, "sub-moved", "file.txt")), false);
  assert.equal(readFileSync(path.join(root, out.movedTo), "utf8"), "INSIDE content\n");
});

test("descriptors: repeated operations do not leak file descriptors", linuxOnly, () => {
  const { root } = setup();
  const reader = new FilesystemReader({ root });
  const writer = new FilesystemWriter({ root });
  const open = () => readdirSync("/proc/self/fd").length;
  const before = open();
  for (let i = 0; i < 200; i++) {
    reader.read("sub/file.txt");
    reader.list("", 3);
    reader.find("file");
    reader.search({ patterns: ["content"] });
    writer.write(`sub/n${i}.txt`, "x");
    writer.edit(`sub/n${i}.txt`, "x", "y");
    writer.remove(`sub/n${i}.txt`);
    assert.throws(() => reader.read("sub/missing.txt"), { code: "NOT_FOUND" });
  }
  assert.ok(open() - before <= 2, `fd count grew from ${before} to ${open()}`);
});
