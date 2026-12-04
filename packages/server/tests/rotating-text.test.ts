import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuditWriter, OperationalLogger, RotatingTextWriter, type LogSettings } from "../src/index.ts";

const fresh = () => mkdtempSync(path.join(tmpdir(), "reach-rot-"));
const at = (iso: string) => new Date(iso);

/** Cleanup runs inline by default so retention assertions stay synchronous; `queue` collects deferred steps instead. */
function writerFor(dir: string, settings: LogSettings, clock: { now: Date }, base = "reach", queue?: (() => void)[]) {
  const defer = queue === undefined ? (run: () => void) => run() : (run: () => void) => void queue.push(run);
  return new RotatingTextWriter({ dir, base, settings: () => settings, now: () => clock.now, defer });
}
const drain = (queue: (() => void)[]) => {
  let turns = 0;
  for (let run = queue.shift(); run !== undefined; run = queue.shift()) {
    run();
    turns++;
  }
  return turns;
};

test("operational log line: exact format, one line, no control or ANSI characters", () => {
  const dir = fresh();
  const clock = { now: at("2026-03-04T05:06:07.000Z") };
  const logger = new OperationalLogger(writerFor(dir, { max_bytes: 100_000, retention_days: 5 }, clock), () => clock.now);
  logger.log("INFO", "connections", "client connected client_id=laptop", "req-1");
  logger.log("ERROR", "admin", "line one\nline two\t\x1b[31mred\x1b[0m\r\n");
  const lines = readFileSync(path.join(dir, "reach-2026-03-04.log"), "utf8").split("\n");
  assert.equal(lines[0], "2026-03-04T05:06:07.000Z INFO connections request_id=req-1 client connected client_id=laptop");
  assert.equal(lines[1], "2026-03-04T05:06:07.000Z ERROR admin line one line two red");
  assert.equal(lines.length, 3, "two lines and the trailing newline");
  assert.ok([...lines.slice(0, 2).join("")].every((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127), "no control characters");
});

test("audit line: exact compact fields, absent ones omitted, values sanitized", () => {
  const dir = fresh();
  const clock = { now: at("2026-03-04T05:06:07.000Z") };
  const audit = new AuditWriter(writerFor(dir, { max_bytes: 100_000, retention_days: 5 }, clock, "audit"), () => clock.now);
  audit.record({ actor: "chatgpt", action: "fs_write", client_id: "laptop", project_id: "web", target: "src/a\nb.ts", request_id: "req-9", result: "ok" });
  audit.record({ actor: "admin", action: "config_edit", result: "refused" });
  assert.equal(
    readFileSync(path.join(dir, "audit-2026-03-04.log"), "utf8"),
    "2026-03-04T05:06:07.000Z\tactor=chatgpt\taction=fs_write\tclient_id=laptop\tproject_id=web\ttarget=src/a b.ts\trequest_id=req-9\tresult=ok\n" +
      "2026-03-04T05:06:07.000Z\tactor=admin\taction=config_edit\tresult=refused\n",
  );
});

test("size rotation happens before the append that would pass the limit: same-day segments are .1, .2 of the dated file", () => {
  const dir = fresh();
  const clock = { now: at("2026-03-04T10:00:00") };
  const w = writerFor(dir, { max_bytes: 30, retention_days: 5 }, clock);
  for (const line of ["a".repeat(19), "b".repeat(19), "c".repeat(19), "d".repeat(19)]) w.write(line); // each is 20 bytes with its newline
  assert.deepEqual(readdirSync(dir).sort(), ["reach-2026-03-04.log", "reach-2026-03-04.log.1", "reach-2026-03-04.log.2", "reach-2026-03-04.log.3"]);
  assert.equal(readFileSync(path.join(dir, "reach-2026-03-04.log"), "utf8"), `${"a".repeat(19)}\n`);
  assert.equal(readFileSync(path.join(dir, "reach-2026-03-04.log.3"), "utf8"), `${"d".repeat(19)}\n`);
  for (const name of readdirSync(dir)) assert.ok(readFileSync(path.join(dir, name)).length <= 30, `${name} stays within the limit`);
});

test("a restart continues in the highest segment of the day instead of overwriting or restarting the numbering", () => {
  const dir = fresh();
  const clock = { now: at("2026-03-04T10:00:00") };
  const settings = { max_bytes: 30, retention_days: 5 };
  writerFor(dir, settings, clock).write("a".repeat(19));
  writerFor(dir, settings, clock).write("b".repeat(19));
  writerFor(dir, settings, clock).write("c".repeat(5));
  assert.deepEqual(readdirSync(dir).sort(), ["reach-2026-03-04.log", "reach-2026-03-04.log.1"]);
  assert.equal(readFileSync(path.join(dir, "reach-2026-03-04.log.1"), "utf8"), `${"b".repeat(19)}\nccccc\n`);
});

test("a new day starts a new dated base file with no rotation of the old one", () => {
  const dir = fresh();
  const clock = { now: at("2026-03-04T23:59:00") };
  const w = writerFor(dir, { max_bytes: 100_000, retention_days: 5 }, clock);
  w.write("late");
  clock.now = at("2026-03-05T00:00:30");
  w.write("early");
  assert.equal(readFileSync(path.join(dir, "reach-2026-03-04.log"), "utf8"), "late\n");
  assert.equal(readFileSync(path.join(dir, "reach-2026-03-05.log"), "utf8"), "early\n");
});

test("retention removes every segment of an expired date together and only this writer's regular files; symlinks, directories and other names are untouched", () => {
  const dir = fresh();
  const outside = path.join(fresh(), "precious.txt");
  writeFileSync(outside, "keep me");
  for (const name of ["reach-2026-01-01.log", "reach-2026-01-01.log.1", "reach-2026-01-01.log.2", "reach-2026-01-04.log.3", "reach-2026-01-05.log", "reach-2026-01-05.log.1", "reach-2026-01-09.log", "notes.txt", "reach-2026-01-01.log.bak", "other-2026-01-01.log"]) writeFileSync(path.join(dir, name), "x");
  symlinkSync(outside, path.join(dir, "reach-2026-01-02.log"));
  mkdirSync(path.join(dir, "reach-2026-01-03.log"));
  const clock = { now: at("2026-01-10T12:00:00") };
  writerFor(dir, { max_bytes: 100_000, retention_days: 5 }, clock).write("now");
  assert.deepEqual(
    readdirSync(dir).sort(),
    ["notes.txt", "other-2026-01-01.log", "reach-2026-01-01.log.bak", "reach-2026-01-02.log", "reach-2026-01-03.log", "reach-2026-01-05.log", "reach-2026-01-05.log.1", "reach-2026-01-09.log", "reach-2026-01-10.log"],
  );
  assert.equal(readFileSync(outside, "utf8"), "keep me", "a symlink target is never followed");
});

test("retention days are taken from the current settings; a failing directory never throws", () => {
  const dir = fresh();
  writeFileSync(path.join(dir, "reach-2026-01-08.log"), "x");
  const settings = { max_bytes: 100_000, retention_days: 5 };
  const clock = { now: at("2026-01-10T12:00:00") };
  const w = writerFor(dir, settings, clock);
  w.write("one");
  assert.ok(existsSync(path.join(dir, "reach-2026-01-08.log")));
  settings.retention_days = 1;
  clock.now = at("2026-01-11T12:00:00");
  w.write("two");
  assert.ok(!existsSync(path.join(dir, "reach-2026-01-08.log")));
  const blocked = path.join(dir, "reach-2026-01-11.log"); // a file where the directory should be
  assert.equal(writerFor(path.join(blocked, "sub"), settings, clock).write("x"), false);
});

test("the active file is never a followed symlink or other non-regular object, for the log and the audit", () => {
  const dir = fresh();
  const outside = path.join(fresh(), "outside.txt");
  writeFileSync(outside, "untouched");
  const clock = { now: at("2026-03-04T10:00:00") };
  const settings = { max_bytes: 100_000, retention_days: 5 };
  for (const base of ["reach", "audit"]) {
    symlinkSync(outside, path.join(dir, `${base}-2026-03-04.log`));
    assert.equal(writerFor(dir, settings, clock, base).write("must not land outside"), false, `${base}: live symlink`);
  }
  assert.equal(readFileSync(outside, "utf8"), "untouched");
  const dangling = fresh();
  symlinkSync(path.join(dangling, "missing-target"), path.join(dangling, "reach-2026-03-04.log"));
  assert.equal(writerFor(dangling, settings, clock).write("x"), false, "a dangling symlink is refused too");
  assert.ok(!existsSync(path.join(dangling, "missing-target")), "the target was never created");
  const asDir = fresh();
  mkdirSync(path.join(asDir, "reach-2026-03-04.log"));
  assert.equal(writerFor(asDir, settings, clock).write("x"), false, "a directory is refused");
  assert.deepEqual(readdirSync(dir).sort(), ["audit-2026-03-04.log", "reach-2026-03-04.log"], "nothing was renamed or removed");
});

test("a single line larger than max_bytes is refused whole: nothing is created, enlarged or rotated", () => {
  const dir = fresh();
  const clock = { now: at("2026-03-04T10:00:00") };
  const settings = { max_bytes: 1024, retention_days: 5 };
  const w = writerFor(dir, settings, clock);
  assert.equal(w.write("x".repeat(1024)), false, "the line plus its newline is 1025 bytes");
  assert.deepEqual(readdirSync(dir), [], "no file was created");
  assert.equal(w.write("y".repeat(1023)), true, "exactly the limit is allowed");
  assert.equal(w.write("z".repeat(2000)), false);
  assert.deepEqual(readdirSync(dir), ["reach-2026-03-04.log"], "no rotation was triggered by the refused line");
  assert.equal(readFileSync(path.join(dir, "reach-2026-03-04.log"), "utf8"), `${"y".repeat(1023)}\n`);
});

test("one rotation implementation serves both writers; no logging framework or global exists", () => {
  const src = path.join(import.meta.dirname, "..", "src");
  const read = (f: string) => readFileSync(path.join(src, f), "utf8");
  const shared = path.join(import.meta.dirname, "..", "..", "shared", "src", "logging");
  const readShared = (f: string) => readFileSync(path.join(shared, f), "utf8");
  for (const [f, text] of [["logging.ts", readShared("logging.ts")], ["audit.ts", read("audit.ts")]] as const) assert.ok(!/renameSync|unlinkSync|appendFileSync|readdirSync|node:fs/.test(text), `${f} holds no file mechanics`);
  assert.equal((readShared("rotating-text.ts").match(/renameSync\(/g) ?? []).length, 0, "segments are written, never renamed");
  const all = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map(read).join("\n");
  assert.ok(!/console\.(log|error|warn)|EventEmitter|winston|pino|prom-client|opentelemetry/.test(all), "no console logger, event bus or framework");
  const pkg = readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8");
  assert.ok(!/winston|pino|bunyan|prom-client|opentelemetry/.test(pkg));
});

// root ignores directory permissions, so the injected unlink failure only exists for an ordinary user
test("retention is deferred: the append is reported before cleanup runs, and a failing cleanup never falsifies it", { skip: process.getuid?.() === 0 }, () => {
  const dir = fresh();
  const settings = { max_bytes: 100_000, retention_days: 5 };
  const clock = { now: at("2026-01-10T12:00:00") };
  writeFileSync(path.join(dir, "reach-2026-01-10.log"), "");
  writeFileSync(path.join(dir, "reach-2026-01-01.log"), "x");
  const queue: (() => void)[] = [];
  const w = writerFor(dir, settings, clock, "reach", queue);
  chmodSync(dir, 0o500); // appending to the existing file works, unlinking the expired one fails
  try {
    assert.equal(w.write("one"), true);
    assert.ok(existsSync(path.join(dir, "reach-2026-01-01.log")), "nothing deleted inside write()");
    drain(queue);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.ok(readFileSync(path.join(dir, "reach-2026-01-10.log"), "utf8").includes("one"), "the line is on disk");
  assert.ok(existsSync(path.join(dir, "reach-2026-01-01.log")), "the failed cleanup left the file");
  assert.equal(w.write("two"), true);
  assert.equal(queue.length, 1, "the same day is retried by a later write");
  drain(queue);
  assert.ok(!existsSync(path.join(dir, "reach-2026-01-01.log")), "the retry removed it");
  w.write("three");
  assert.equal(queue.length, 0, "a clean day schedules no further cleanup");
});

test("retention: one cleanup in flight per writer and a large backlog is removed in bounded turns", () => {
  const dir = fresh();
  for (let i = 0; i < 120; i++) writeFileSync(path.join(dir, `reach-2026-01-01.log.${i + 1}`), "x");
  const clock = { now: at("2026-01-10T12:00:00") };
  const queue: (() => void)[] = [];
  const w = writerFor(dir, { max_bytes: 100_000, retention_days: 5 }, clock, "reach", queue);
  for (let i = 0; i < 10; i++) assert.equal(w.write(`line ${i}`), true);
  assert.equal(queue.length, 1, "writes during a pending cleanup do not queue another");
  assert.equal(readdirSync(dir).length, 121, "write returned before any deletion");
  assert.ok(drain(queue) >= 3, "120 expired files take several turns");
  assert.deepEqual(readdirSync(dir), ["reach-2026-01-10.log"]);
});
