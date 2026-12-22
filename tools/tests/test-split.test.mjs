import assert from "node:assert/strict";
import { test } from "node:test";
import { buildShards, childPipeline, runShard, shardCount } from "../ci/test-split.mjs";

const items = ["a", "b", "c", "d"];
const config = { default: { tags: ["x"] }, groups: { unit: { job: {} } } };

test("without a measured time everything runs on one shard", () => {
  assert.equal(shardCount(undefined), 1);
  assert.deepEqual(buildShards(items, [], 1), [items]);
});

test("the wall time of the last run decides the shards", () => {
  assert.equal(shardCount(50_000), 1);
  assert.equal(shardCount(200_000), 3);
  assert.equal(shardCount(10_000_000), 16);
});

test("item times only balance the shards, longest first, and every item runs once", () => {
  const times = [{ path: "a", duration_ms: 100 }, { path: "b", duration_ms: 40 }, { path: "c", duration_ms: 40 }];
  assert.deepEqual(buildShards(items, times, 3), [["a"], ["b", "d"], ["c"]]);
});

test("a reused validation runs no test and republishes the timings", () => {
  assert.equal(childPipeline(config, { unit: 2 }, false)["Tests: unit"].parallel, 2);
  const reused = childPipeline(config, { unit: 1 }, true);
  assert.equal(reused["Tests: unit"], undefined);
  assert.ok(reused["test-history"]);
});

test("a failing item fails the shard and is still timed", async () => {
  const group = { command: (code) => ({ cmd: process.execPath, args: ["-e", `process.exit(${code})`] }) };
  const result = await runShard(group, ["0", "1"]);
  assert.equal(result.failed, true);
  assert.equal(result.tests.length, 2);
});
