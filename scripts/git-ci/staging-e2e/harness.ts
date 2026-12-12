// The STAGING E2E harness: the one owner of how a regression case reaches the deployed Server (direct Admin API, no tunnel), how it waits (polling with a
// deadline, never a fixed sleep), what it must leave behind (nothing: every case registers cleanups that run even on failure) and the evidence it writes.
// A case is {id, regression, run(ctx)}; it throws on the first deviation. New regressions plug in by adding one entry to cases.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Untrusted } from "../../release/manifest.ts";
import type { TestClient } from "./test-client.ts";

export type Reply = { status: number; json: Untrusted; text: string };
export type Admin = { get(route: string): Promise<Reply>; put(route: string, body: unknown): Promise<Reply>; post(route: string, body?: unknown): Promise<Reply> };

/** The Admin API of one origin. Redirects are never followed; a transport failure is a thrown error, not a status. */
export function adminApi(origin: string, fetcher: typeof fetch = fetch): Admin {
  const call = async (method: string, route: string, body?: unknown): Promise<Reply> => {
    const res = await fetcher(`${origin}${route}`, { method, redirect: "manual", signal: AbortSignal.timeout(20_000), ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    const text = await res.text();
    let json: Untrusted = null;
    try {
      json = JSON.parse(text);
    } catch {
      // a non-JSON answer (the Admin page, a raw log) is read through `text`
    }
    return { status: res.status, json, text };
  };
  return { get: (route) => call("GET", route), put: (route, body) => call("PUT", route, body), post: (route, body) => call("POST", route, body) };
}

export type Waits = { timeoutMs: number; intervalMs: number };

/** Polls `check` until it returns a truthy value or the deadline passes; the failure names what was awaited and the last value seen. */
export async function until<T>(what: string, check: () => Promise<T> | T, waits: Waits = { timeoutMs: 30_000, intervalMs: 250 }): Promise<NonNullable<T>> {
  const deadline = Date.now() + waits.timeoutMs;
  let last: T | undefined;
  for (;;) {
    last = await check();
    if (last) return last as NonNullable<T>;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last) ?? "undefined"})`);
    await new Promise((resolve) => setTimeout(resolve, waits.intervalMs));
  }
}

export type Ctx = {
  admin: Admin;
  adminUrl: string;
  serviceUrl: string;
  /** The running release's build id: the identity a compatible Client must present. */
  build: string;
  /** Unique per run: every Client and every Admin-visible name a case creates carries it, so a leftover is attributable. */
  runId: string;
  /** Starts a real Client transport with a fresh identity against the service plane; it is stopped and retired by the cleanup. */
  startClient(options: { name: string; build?: string; protocolVersion?: number | null; identity?: { privateKey: string } }): Promise<TestClient>;
  /** Registers undo work that runs after the suite whether the case passed or not, newest first. */
  onCleanup(undo: () => Promise<void>): void;
  until: typeof until;
};

export type Case = { id: string; regression: string; run(ctx: Ctx): Promise<void> };
export type CaseResult = { id: string; regression: string; result: "passed" | "failed"; ms: number; error?: string };
export type Evidence = { result: "passed" | "failed"; run_id: string; target: { admin_url: string; service_url: string; build_id: string }; cases: CaseResult[]; cleanup: { problems: string[] }; windows_native: string };

/** Reference only: the native Windows root-policy proof is owned by its own Task and is never simulated here. */
export const WINDOWS_NATIVE_OWNER = "Windows-only root-policy proof is owned by Task #270 and is not exercised or simulated by this suite";

/** What the suite must find unchanged after cleanup: the Client list (no leftover of this run) and the editable runtime settings. */
async function leftovers(admin: Admin, runId: string, runtimeBefore: string): Promise<string[]> {
  const problems: string[] = [];
  const clients = await admin.get("/admin/api/clients");
  const stale = ((clients.json?.clients ?? []) as { client_id: string }[]).filter((c) => c.client_id.includes(runId));
  if (stale.length > 0) problems.push(`leftover Clients: ${stale.map((c) => c.client_id).join(", ")}`);
  const config = await admin.get("/admin/api/config");
  if (JSON.stringify({ runtime: config.json?.runtime, logging: config.json?.logging, client_logging: config.json?.client_logging, trusted_proxies: config.json?.trusted_proxies }) !== runtimeBefore) problems.push("runtime, logging or trusted proxy settings differ from the start of the run");
  return problems;
}

/** The settings a case may change and must restore, as one comparable string. */
export async function settingsSnapshot(admin: Admin): Promise<string> {
  const config = await admin.get("/admin/api/config");
  return JSON.stringify({ runtime: config.json?.runtime, logging: config.json?.logging, client_logging: config.json?.client_logging, trusted_proxies: config.json?.trusted_proxies });
}

export type SuiteDeps = { admin: Admin; adminUrl: string; serviceUrl: string; build: string; runId: string; startClient: Ctx["startClient"]; evidence?: string };

/** Runs every case once, in order, no retry-to-green. Cleanup always runs; a leftover after cleanup fails the suite. */
export async function runSuite(cases: Case[], deps: SuiteDeps): Promise<Evidence> {
  const cleanups: (() => Promise<void>)[] = [];
  const ctx: Ctx = { admin: deps.admin, adminUrl: deps.adminUrl, serviceUrl: deps.serviceUrl, build: deps.build, runId: deps.runId, startClient: deps.startClient, onCleanup: (undo) => void cleanups.push(undo), until };
  const before = await settingsSnapshot(deps.admin);
  const results: CaseResult[] = [];
  for (const c of cases) {
    const started = Date.now();
    try {
      await c.run(ctx);
      results.push({ id: c.id, regression: c.regression, result: "passed", ms: Date.now() - started });
    } catch (error) {
      results.push({ id: c.id, regression: c.regression, result: "failed", ms: Date.now() - started, error: (error as Error).message });
    }
  }
  const problems: string[] = [];
  for (const undo of cleanups.reverse()) await undo().catch((error: Error) => problems.push(`cleanup failed: ${error.message}`));
  problems.push(...(await leftovers(deps.admin, deps.runId, before).catch((error: Error) => [`cleanup check failed: ${error.message}`])));
  const evidence: Evidence = { result: results.every((r) => r.result === "passed") && problems.length === 0 ? "passed" : "failed", run_id: deps.runId, target: { admin_url: deps.adminUrl, service_url: deps.serviceUrl, build_id: deps.build }, cases: results, cleanup: { problems }, windows_native: WINDOWS_NATIVE_OWNER };
  if (deps.evidence) {
    mkdirSync(path.dirname(path.resolve(deps.evidence)), { recursive: true });
    writeFileSync(deps.evidence, `${JSON.stringify(evidence, null, 2)}\n`);
  }
  return evidence;
}
