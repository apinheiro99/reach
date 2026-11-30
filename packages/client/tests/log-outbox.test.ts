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
  assert.equal(outbox.take()![0], "line 110", "only the batch's surviving lines were removed");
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
