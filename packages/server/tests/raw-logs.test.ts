// Raw Logs: only canonical retained files under the log directory can be listed or read, always as inert text, and the viewer loads on demand.
import { test } from "node:test";
import { ROUTES_JS } from "../src/admin-routes.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClientConnectionRegistry, createAdminHandler, ProposalStore, ServerConfigStore } from "../src/index.ts";
import { listRawLogs, readRawLog } from "../src/raw-logs.ts";
import { API_JS } from "../src/admin-ui/api-client.ts";
import { LOGS_JS } from "../src/admin-ui/logs.ts";

const HTML = "<script>alert(1)</script><img src=x onerror=alert(2)>\n";
const CANONICAL = ["reach.log", "reach-2026-11-20.log", "reach-2026-11-19.log.1", "audit.log", "exec-2026-11-20.log", "exec-2026-11-20.log.2"];

function logDir() {
  const base = mkdtempSync(path.join(tmpdir(), "reach-rawlogs-"));
  const dir = path.join(base, "logs");
  mkdirSync(dir);
  for (const name of CANONICAL) writeFileSync(path.join(dir, name), name === "reach.log" ? HTML : `${name}\n`);
  writeFileSync(path.join(dir, "notes.txt"), "stray");
  writeFileSync(path.join(dir, "reach.log.bak"), "stray");
  mkdirSync(path.join(dir, "audit-2026-11-01.log"));
  writeFileSync(path.join(base, "secret"), "outside the log directory");
  symlinkSync(path.join(base, "secret"), path.join(dir, "audit-2026-11-18.log"));
  return { base, dir };
}

test("Raw Logs list: exactly the canonical regular files of the three families, never a stray file, a directory or a symlink", () => {
  const { dir } = logDir();
  assert.deepEqual(listRawLogs(dir).map((f) => f.name).sort(), [...CANONICAL].sort());
  assert.deepEqual(Object.fromEntries(listRawLogs(dir).map((f) => [f.name, f.kind])), { "reach.log": "server", "reach-2026-11-20.log": "server", "reach-2026-11-19.log.1": "server", "audit.log": "audit", "exec-2026-11-20.log": "exec", "exec-2026-11-20.log.2": "exec" });
  assert.deepEqual(listRawLogs(path.join(dir, "missing")), []);
});

test("Raw Logs read: a canonical file returns its exact text, and every other identifier is refused", () => {
  const { dir } = logDir();
  assert.equal(readRawLog(dir, "reach.log"), HTML, "HTML-looking content comes back verbatim");
  for (const name of CANONICAL.slice(1)) assert.equal(readRawLog(dir, name), `${name}\n`);
  for (const bad of ["../secret", "/etc/passwd", "C:\\Windows\\win.ini", "..\\x", "a/reach.log", "./reach.log", "reach.log/", "notes.txt", "reach.log.bak", "", "exec-2026-11-20.log\0", "audit-2026-11-18.log", "audit-2026-11-01.log"]) {
    assert.equal(readRawLog(dir, bad), null, JSON.stringify(bad));
  }
});

async function start() {
  const { dir } = logDir();
  const config = new ServerConfigStore(path.join(path.dirname(dir), "config.json"));
  const connections = new ClientConnectionRegistry({ config, serverBuild: "v1" });
  const proposals = new ProposalStore({ path: path.join(path.dirname(dir), "proposal.json"), config, connections });
  const server = createServer(createAdminHandler({ config, connections, proposals, serverBuild: "v1", repositoryCommit: "abc", uptimeSeconds: () => 1, logsDir: dir }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => { server.closeAllConnections(); connections.stop(); return new Promise<void>((r) => server.close(() => r())); } };
}

test("Raw Logs API: text/plain with nosniff for a canonical file; traversal, separators, bad encoding, symlinks and strays never read a file", async () => {
  const rt = await start();
  const list = (await (await fetch(`${rt.url}/admin/api/logs/raw`)).json()) as { files: { name: string }[]; max_bytes: number };
  assert.deepEqual(list.files.map((f) => f.name).sort(), [...CANONICAL].sort());
  assert.ok(list.max_bytes > 0);
  const ok = await fetch(`${rt.url}/admin/api/logs/raw/reach.log`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await ok.text(), HTML);
  for (const bad of ["..%2Fsecret", "%2Fetc%2Fpasswd", "..%5Cx", "a%2Freach.log", "notes.txt", "audit-2026-11-18.log", "audit-2026-11-01.log"]) {
    assert.equal((await fetch(`${rt.url}/admin/api/logs/raw/${bad}`)).status, 404, bad);
  }
  assert.equal((await fetch(`${rt.url}/admin/api/logs/raw/%E0%A4%A`)).status, 400, "malformed percent-encoding");
  assert.equal((await fetch(`${rt.url}/admin/api/logs/raw/reach.log`, { method: "POST" })).status, 405, "read-only");
  await rt.close();
});

test("Raw Logs viewer: nothing loads until it is opened, a file loads only when selected, its text goes through textContent, and nothing polls", async () => {
  const src = readFileSync(path.join(import.meta.dirname, "..", "src", "admin-ui", "logs.ts"), "utf8");
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src) && !/setInterval|setTimeout/.test(src));
  assert.equal(src.match(/every\(/g)?.length, 1, "the one shell poller of the normalized table, none for the raw viewer");

  const calls: string[] = [];
  const clicks = new Map<string, () => void>();
  const nodes: { tag: string; textContent?: string; href?: string }[] = [];
  const node = () => ({ replaceChildren: () => {} });
  const UI = {
    el: (tag: string, props: Record<string, string> = {}) => { const n = { tag, ...props, replaceChildren: () => {} }; nodes.push(n); return n; },
    icon: node, pill: node, search: node, toolbar: node, card: node, unavailable: node, select: node, table: node, stats: node, stat: node, redraw: node,
    button: (label: string, o: { onClick: () => void }) => { clicks.set(label, o.onClick); return node(); },
    drawer: (d: { children: unknown[] }) => d,
  };
  const api = async (_m: string, p: string) => { calls.push(p); return { ok: true, json: p.endsWith("/raw") ? { files: [{ name: "reach.log", kind: "server", size: 40, modified: "2026-11-20T10:00:00Z" }], max_bytes: 1000 } : { events: [], truncated: false, window: null } }; };
  const apiText = async (p: string) => { calls.push(p); return { ok: true, status: 200, text: HTML }; };
  const render = new Function("UI", "api", "apiText", "say", "every", `${ROUTES_JS}${LOGS_JS}; return renderLogs;`)(UI, api, apiText, () => {}, () => {});
  await render(node());
  assert.deepEqual(calls, ["/admin/api/logs"], "the raw list is not requested before Raw Logs is opened");
  await clicks.get("Raw Logs")?.();
  assert.deepEqual(calls, ["/admin/api/logs", "/admin/api/logs/raw"], "opening loads the list only, no file");
  const file = [...clicks.keys()].find((k) => k.startsWith("reach.log"));
  assert.ok(file, "one entry per listed file");
  await clicks.get(file as string)?.();
  assert.deepEqual(calls.slice(2), ["/admin/api/logs/raw/reach.log"], "selecting loads exactly that file");
  assert.equal(nodes.find((n) => n.tag === "pre")?.textContent, HTML, "the text is assigned as text, verbatim");
  assert.equal(nodes.find((n) => n.tag === "a")?.href, "/admin/api/logs/raw/reach.log", "the new-tab link points only at the selected canonical name");
});

test("the browser API client has a text-only helper beside the JSON one", () => {
  assert.ok(API_JS.includes("const apiText = async (path)") && API_JS.includes("res.text()"));
});
