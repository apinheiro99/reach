// The staging acceptance gate against an in-process stand-in of the running Server: no network, no deployment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseGate, stagingGate } from "../scripts/git-ci/staging-gate.ts";

const base = mkdtempSync(path.join(tmpdir(), "reach-gate-"));
const expected = { build_id: "v-test", repository_commit: "a".repeat(40) };
mkdirSync(path.join(base, "release", "artifacts"), { recursive: true });
writeFileSync(path.join(base, "release", "artifacts", "manifest.json"), JSON.stringify({ release: expected }));

type Answer = { status: number; body: string; challenge?: string | null };
const json = (value: unknown): Answer => ({ status: 200, body: JSON.stringify(value) });
const healthy: Record<string, Answer> = {
  "/release/manifest": json({ release: expected }),
  "/health": { status: 401, body: "", challenge: "Bearer" },
  "/admin/api/clients": json({ server_build: expected.build_id, clients: [] }),
};

async function run(answers: Record<string, Answer | null> = {}, notReady = 0) {
  const urls: string[] = [];
  let sleeps = 0;
  const evidence = path.join(base, "evidence", "gate.json");
  const result = await stagingGate(
    { release: path.join(base, "release"), serviceUrl: "http://service.example", adminUrl: "http://admin.example", evidence, retries: 4, intervalMs: 1 },
    {
      http: async (url) => {
        urls.push(url);
        const route = new URL(url).pathname;
        const answer = route in answers ? answers[route]! : healthy[route]!;
        if (answer === null || (route === "/release/manifest" && urls.length <= notReady)) throw new Error("connection refused");
        return answer;
      },
      sleep: async () => {
        sleeps += 1;
      },
    },
  );
  assert.deepEqual(JSON.parse(readFileSync(evidence, "utf8")), result, "the evidence file is the result");
  return { result, urls, sleeps, failed: result.checks.filter((c) => !c.ok).map((c) => c.name) };
}

test("the gate passes for the exact release, the exact challenge and a matching Admin read, reading only those three routes", async () => {
  const { result, urls, failed } = await run();
  assert.equal(result.result, "passed");
  assert.deepEqual(failed, []);
  assert.deepEqual(result.expected, expected);
  assert.deepEqual(urls, ["http://service.example/release/manifest", "http://service.example/health", "http://admin.example/admin/api/clients"]);
});

test("every deviation fails the gate on its own check", async () => {
  const cases: [string, Record<string, Answer | null>, string[]][] = [
    ["wrong build", { "/release/manifest": json({ release: { ...expected, build_id: "other" } }) }, ["build-id"]],
    ["wrong commit", { "/release/manifest": json({ release: { ...expected, repository_commit: "b".repeat(40) } }) }, ["repository-commit"]],
    ["redirect", { "/health": { status: 302, body: "", challenge: "Bearer" } }, ["unauthenticated-challenge"]],
    ["2xx", { "/health": { status: 200, body: "" } }, ["unauthenticated-challenge"]],
    ["404", { "/health": { status: 404, body: "" } }, ["unauthenticated-challenge"]],
    ["setup mode", { "/health": { status: 503, body: "" } }, ["unauthenticated-challenge"]],
    ["wrong challenge", { "/health": { status: 401, body: "", challenge: "Basic" } }, ["unauthenticated-challenge"]],
    ["body", { "/health": { status: 401, body: "x", challenge: "Bearer" } }, ["unauthenticated-challenge"]],
    ["admin down", { "/admin/api/clients": null }, ["admin-read"]],
    ["admin forbidden", { "/admin/api/clients": { status: 403, body: "" } }, ["admin-read"]],
    ["admin other build", { "/admin/api/clients": json({ server_build: "other" }) }, ["admin-read"]],
    ["manifest not JSON", { "/release/manifest": { status: 200, body: "<html>" } }, ["release-manifest", "build-id", "repository-commit"]],
  ];
  for (const [label, answers, checks] of cases) {
    const { result, failed } = await run(answers);
    assert.equal(result.result, "failed", label);
    assert.deepEqual(failed, checks, label);
  }
});

test("readiness is polled a bounded number of times: late readiness passes, none fails after the last attempt", async () => {
  const late = await run({}, 2);
  assert.deepEqual([late.result.result, late.result.attempts, late.sleeps], ["passed", 3, 2]);
  const never = await run({ "/release/manifest": null });
  assert.deepEqual([never.result.result, never.result.attempts, never.sleeps], ["failed", 4, 3]);
});

test("arguments are required and the counts are positive integers", () => {
  const flags = ["--release", "r", "--service-url", "s", "--admin-url", "a", "--evidence", "e"];
  assert.equal(parseGate(flags).retries, 30);
  assert.throws(() => parseGate(flags.slice(2)), /missing --release/);
  assert.throws(() => parseGate([...flags, "--retries", "0"]), /positive integer/);
});
