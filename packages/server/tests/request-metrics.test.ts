import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_METRIC_SAMPLES, summarizeRequests } from "../src/request-metrics.ts";

const at = (...pairs: [number, number][]) => pairs.map(([t, ms]) => ({ at: t, ms }));

test("request metrics: nothing recorded means null values, never zero, NaN or Infinity", () => {
  assert.deepEqual(summarizeRequests([], MAX_METRIC_SAMPLES), { sample_count: 0, max_samples: MAX_METRIC_SAMPLES, avg_ms: null, p95_ms: null, rate_per_second: null, window_start: null, window_span_ms: null });
});

test("request metrics: one sample has a latency but no rate (zero span is not an infinite req/s)", () => {
  const m = summarizeRequests(at([1000, 40]), 500);
  assert.deepEqual([m.sample_count, m.avg_ms, m.p95_ms, m.rate_per_second, m.window_span_ms], [1, 40, 40, null, 0]);
});

test("request metrics: average, nearest-rank p95 and rate follow the retained samples exactly", () => {
  const durations = Array.from({ length: 20 }, (_, i) => 10 * (i + 1));
  const m = summarizeRequests(durations.map((ms, i) => ({ at: 1000 + i * 500, ms })), 500);
  assert.equal(m.avg_ms, 105);
  assert.equal(m.p95_ms, 190, "ceil(0.95 * 20) = 19th smallest");
  assert.equal(m.rate_per_second, 2, "19 intervals over 9.5 s");
  assert.deepEqual([m.window_start, m.window_span_ms], [1000, 9500]);
  assert.equal(summarizeRequests(at([0, 5], [0, 7]), 500).rate_per_second, null, "same completion instant: span zero");
});
