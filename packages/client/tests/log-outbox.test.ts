import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { LogOutbox, logTail } from "../src/client-log.ts";
import { createClientLog } from "../src/runtime.ts";

test("the outbox is bounded, keeps one batch in flight and replays what was not acknowledged", () => {
  const outbox = new LogOutbox();
  for (let i = 0; i < 260; i++) outbox.push(`line ${i}`);
  const first = outbox.take()!;
  assert.deepEqual([first.length, first[0]], [50, "line 60"]);
  assert.equal(outbox.take(), null);
  outbox.reset();
  assert.deepEqual(outbox.take(), first);
  outbox.push("line 260");
  outbox.acknowledge();
  assert.equal(outbox.take()![0], "line 111", "the acknowledged batch is gone; overflow evicted the oldest unsent line, never the batch in flight");
});

// Issue #294: an overflow that displaces the whole batch in flight must not let a second batch go out, nor let the delayed ACK drop it.
test("a delayed acknowledgement under full overflow discards only the batch that was sent", () => {
  const outbox = new LogOutbox();
  for (let i = 0; i < 200; i++) outbox.push(`old ${i}`);
  const a = outbox.take()!;
  assert.deepEqual([a.length, a[0], a.at(-1)], [50, "old 0", "old 49"]);
  for (let i = 0; i < 50; i++) {
    outbox.push(`new ${i}`);
    assert.equal(outbox.take(), null, "no second batch before the acknowledgement");
  }
  assert.deepEqual(a, Array.from({ length: 50 }, (_, i) => `old ${i}`), "the batch in flight is never changed by overflow");
  outbox.acknowledge();
  const b = outbox.take()!;
  assert.deepEqual([b.length, b[0], b.at(-1)], [50, "old 100", "old 149"], "after A only the oldest surviving unsent lines follow; nothing else was removed by A's ACK");
  outbox.acknowledge();
  const rest: string[] = [];
  for (let next = outbox.take(); next; next = outbox.take()) {
    rest.push(...next);
    outbox.acknowledge();
  }
  assert.deepEqual([rest[0], rest.at(-1), rest.length], ["old 150", "new 49", 100]);
});

test("a reset under overflow replays the unacknowledged batch first, once, and the outbox stays bounded", () => {
  const outbox = new LogOutbox();
  for (let i = 0; i < 200; i++) outbox.push(`l ${i}`);
  const a = outbox.take()!;
  for (let i = 0; i < 120; i++) outbox.push(`m ${i}`);
  outbox.reset();
  outbox.reset();
  assert.deepEqual(outbox.take(), a, "A again, byte for byte, before any later line");
  outbox.acknowledge();
  let total = 0;
  for (let next = outbox.take(); next; next = outbox.take()) {
    assert.ok(next.length <= 50);
    total += next.length;
    outbox.acknowledge();
  }
  assert.equal(total, 150, "200 lines in memory at most: A plus 150 unsent; A is never duplicated");
});

test("sustained production with take/ack cycles never has two batches out nor more than 200 lines held", () => {
  const outbox = new LogOutbox();
  let out: string[] | null = null;
  const sent: string[] = [];
  for (let i = 0; i < 2000; i++) {
    outbox.push(`s ${i}`);
    if (i % 7 === 0 && out) {
      sent.push(...out);
      outbox.acknowledge();
      out = null;
    }
    const next = outbox.take();
    if (next) {
      assert.equal(out, null, "a second batch while one is unacknowledged");
      assert.ok(next.length <= 50);
      out = next;
    }
  }
  assert.equal(new Set(sent).size, sent.length, "no line was sent twice");
});

test("an earlier run's tail is replayed after a restart, and what is forwarded is already redacted", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "reach-outbox-"));
  writeFileSync(path.join(dir, "reach-client-2000-01-01.log"), "2000-01-01T00:00:00.000Z CRITICAL main boom\n");
  assert.equal(logTail(dir).length, 1);
  const log = createClientLog(dir);
  const fake = "abc123secret";
  log.log("ERROR", "main", `token=${fake}`);
  const batch = log.outbox.take()!;
  assert.match(batch[0]!, /boom/);
  assert.match(batch[1]!, /REDACTED/);
  assert.ok(!batch.join().includes(fake));
  assert.deepEqual(logTail(path.join(dir, "missing")), []);
});
