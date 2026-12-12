import { test } from "node:test";
import assert from "node:assert/strict";
import { clientRuntimeOf, RUNTIME_DEFAULTS, RUNTIME_KNOBS, RuntimeSettings } from "../src/runtime-settings.ts";

test("canonical defaults: heartbeat 30s, stale 90s, handshake 10s, request 30s, reconnect 1s..60s with 0.2 jitter, autosave 500ms", () => {
  assert.deepEqual(RUNTIME_DEFAULTS, { heartbeat_interval_ms: 30_000, stale_ms: 90_000, handshake_timeout_ms: 10_000, request_timeout_ms: 30_000, reconnect_initial_ms: 1_000, reconnect_max_ms: 60_000, reconnect_jitter: 0.2, admin_autosave_debounce_ms: 500, admin_refresh_interval_ms: 5_000, auto_update_concurrency: 2, exec_default_timeout_ms: 600_000, exec_max_timeout_ms: 3_600_000, exec_output_bytes: 200_000, admin_log_view_events: 500 });
  assert.deepEqual(RuntimeSettings.parse({}), RUNTIME_DEFAULTS, "an absent override is the canonical default, never a component fallback");
});

test("the knob table is the schema: every knob has a default inside its own bounds, no knob needs a restart, and the bounds are enforced", () => {
  assert.deepEqual(Object.keys(RUNTIME_KNOBS).sort(), Object.keys(RUNTIME_DEFAULTS).sort());
  for (const [key, knob] of Object.entries(RUNTIME_KNOBS)) {
    assert.ok(knob.default >= knob.min && knob.default <= knob.max, key);
    assert.equal(knob.restart_required, false, `${key} applies live`);
    assert.equal(RuntimeSettings.safeParse({ [key]: knob.min - 1 }).success, false, `${key} below min`);
    assert.equal(RuntimeSettings.safeParse({ [key]: knob.max + 1 }).success, false, `${key} above max`);
  }
});

test("invalid combinations and unknown fields are refused without echoing the input", () => {
  assert.equal(RuntimeSettings.safeParse({ heartbeat_interval_ms: 30_000, stale_ms: 30_000 }).success, false, "stale must exceed the heartbeat");
  assert.equal(RuntimeSettings.safeParse({ reconnect_initial_ms: 5_000, reconnect_max_ms: 1_000 }).success, false);
  assert.equal(RuntimeSettings.safeParse({ exec_default_timeout_ms: 120_000, exec_max_timeout_ms: 60_000 }).success, false, "exec default cannot exceed its hard ceiling");
  assert.equal(RuntimeSettings.safeParse({ heartbeat_interval_ms: 1.5 }).success, false, "whole milliseconds");
  const leak = RuntimeSettings.safeParse({ unknown_knob: "leak-marker-Zq41" });
  assert.equal(leak.success, false);
  assert.ok(!JSON.stringify(leak.error?.issues.map((i) => i.message)).includes("leak-marker-Zq41"));
});

test("clientRuntimeOf carries exactly the seven Client-side knobs", () => {
  assert.deepEqual(Object.keys(clientRuntimeOf(RUNTIME_DEFAULTS)).sort(), ["exec_default_timeout_ms", "exec_output_bytes", "heartbeat_interval_ms", "reconnect_initial_ms", "reconnect_jitter", "reconnect_max_ms", "stale_ms"]);
});

test("admin_log_view_events: a Server-only knob, default 500, whole numbers 50 to 5000, never part of the Client runtime", () => {
  assert.deepEqual([RUNTIME_KNOBS.admin_log_view_events.default, RUNTIME_KNOBS.admin_log_view_events.min, RUNTIME_KNOBS.admin_log_view_events.max], [500, 50, 5_000]);
  assert.equal(RuntimeSettings.safeParse({ admin_log_view_events: 1_000 }).success, true);
  assert.equal(RuntimeSettings.safeParse({ admin_log_view_events: 100.5 }).success, false, "whole events");
  assert.ok(!("admin_log_view_events" in clientRuntimeOf(RuntimeSettings.parse({ admin_log_view_events: 1_000 }))));
});

test("admin_refresh_interval_ms: a Server-only knob, default 5000 (today's cadence), whole milliseconds 1000 to 60000, never part of the Client runtime", () => {
  const k = RUNTIME_KNOBS.admin_refresh_interval_ms;
  assert.deepEqual([k.default, k.min, k.max, k.restart_required], [5_000, 1_000, 60_000, false]);
  assert.equal(RuntimeSettings.parse({}).admin_refresh_interval_ms, 5_000);
  for (const ok of [1_000, 60_000]) assert.equal(RuntimeSettings.safeParse({ admin_refresh_interval_ms: ok }).success, true, String(ok));
  for (const bad of [999, 60_001, 2_500.5]) assert.equal(RuntimeSettings.safeParse({ admin_refresh_interval_ms: bad }).success, false, String(bad));
  assert.ok(!("admin_refresh_interval_ms" in clientRuntimeOf(RuntimeSettings.parse({ admin_refresh_interval_ms: 10_000 }))));
});
