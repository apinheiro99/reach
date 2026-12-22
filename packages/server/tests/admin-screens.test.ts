// The four screens of Task 80 (Projects, System, API, Logs): the Server read models behind them and the structure of each view.
import { test } from "node:test";
import { ROUTES_JS } from "../src/admin-routes.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { endpointCatalog } from "../src/endpoint-catalog.ts";
import { ClientConnectionRegistry, createAdminHandler, ProposalStore, ServerConfigStore } from "../src/index.ts";
import { newIdentity } from "./identity-fixture.ts";
import { ACCESS_RULES_JS } from "../src/admin-ui/projects.ts";
import { putConfig } from "./config-put.ts";

const UI_DIR = path.join(import.meta.dirname, "..", "src", "admin-ui");
const ui = (name: string) => readFileSync(path.join(UI_DIR, name), "utf8");
const BEARER = "mcp-bearer-" + "Vt29Qw71";
const statusFile = (dir: string, value: unknown) => {
  const file = path.join(dir, "server-status.json");
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
};

async function start(options: { artifacts?: boolean; deploymentStatus?: unknown } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "reach-screens-"));
  const logs = path.join(base, "logs");
  const file = path.join(base, "config.json");
  const config = new ServerConfigStore(file);
  const connections = new ClientConnectionRegistry({ config, serverBuild: "v2026.11.000042" });
  const proposals = new ProposalStore({ path: path.join(base, "proposal.json"), config, connections });
  const server = createServer(createAdminHandler({ config, connections, proposals, serverBuild: "v2026.11.000042", repositoryCommit: "abcdef1234567890", uptimeSeconds: () => 90, logsDir: logs, privateDir: base, ...(options.deploymentStatus === undefined ? {} : { deploymentStatusFile: statusFile(base, options.deploymentStatus) }), ...(options.artifacts ? { artifactsDir: base } : {}) }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests read untyped JSON answers
  return { url, base, logs, config, get: async (p: string) => (await fetch(`${url}${p}`)).json() as Promise<any>, close: () => { server.closeAllConnections(); connections.stop(); return new Promise<void>((r) => server.close(() => r())); } };
}

test("Projects: the config view carries policies and status facts but never a key, and an edit autosaves through the one owner", async () => {
  const rt = await start();
  const key = newIdentity();
  const put = (body: object) => putConfig(`${rt.url}`, body);
  assert.equal((await put({ mcp_bearer: BEARER, clients: [{ client_id: "laptop", enabled: false, projects: [{ project_id: "web", physical_root: "/srv/web", capabilities: { read: true, write: false, execute: false } }] }] })).status, 200);
  rt.config.registerPendingClient("newbox", key.publicKey);
  const view = JSON.stringify(await rt.get("/admin/api/config"));
  assert.ok(!view.includes(key.publicKey) && !view.includes(BEARER), "no key or bearer in the Projects data");
  assert.ok(view.includes('"pending":true'), "a pending Client reads as pending");
  const edit = await put({ clients: [{ client_id: "laptop", enabled: false, projects: [{ project_id: "web", physical_root: "/srv/web2", capabilities: { read: true, write: true, execute: false } }] }, { client_id: "newbox", enabled: false, projects: [] }] });
  assert.equal(edit.status, 200);
  assert.equal(rt.config.snapshot().clients[0]?.projects[0]?.physical_root, "/srv/web2");
  assert.equal(rt.config.admissionOf("newbox")?.status, "pending", "an edit never promotes a pending Client");
  assert.equal((await put({ clients: [{ client_id: "laptop", enabled: false, projects: [{ project_id: "web", physical_root: "relative", capabilities: { read: true, write: false, execute: false } }] }, { client_id: "newbox", enabled: false, projects: [] }] })).status, 422, "the Server refuses an invalid root");
  assert.equal(rt.config.snapshot().clients[0]?.projects[0]?.physical_root, "/srv/web2", "and keeps the last good value");
  await rt.close();
});

test("System: only facts the Server knows; storage is the configured directories; nothing is invented", async () => {
  const rt = await start({ artifacts: true });
  const system = await rt.get("/admin/api/system");
  assert.deepEqual(system.server, { build: "v2026.11.000042", version: "v2026.11.000042", commit: "abcdef1234567890", uptime_seconds: 90, config_active: false });
  assert.deepEqual(system.storage.map((s: { name: string }) => s.name), ["Release artifacts"], "a directory that does not exist is not reported (logs are created on first write)");
  assert.ok(system.storage[0].total_bytes > 0 && system.storage[0].free_bytes <= system.storage[0].total_bytes);
  assert.ok(!("tunnel" in system) && !("update" in system), "no tunnel or update telemetry is fabricated");
  assert.deepEqual(Object.keys(system.environment).sort(), ["cpus", "memory_bytes", "node", "platform"]);
  assert.equal((await fetch(`${rt.url}/admin/api/system`, { method: "POST" })).status, 405);
  await rt.close();
});

test("API: the catalog lists only implemented routes; status comes from owner facts, never from calling the routes", async () => {
  const active = endpointCatalog({ configActive: true, artifactsConfigured: true, installers: { sh: true, ps1: true } });
  assert.deepEqual(active.map((e) => `${e.method} ${e.path}`), ["GET /", "GET /install.sh", "GET /install.ps1", "GET /health", "POST /mcp", "GET /release/manifest", "GET /release/artifacts/:name", "WS /client"]);
  assert.deepEqual(new Set(active.map((e) => e.status)), new Set(["healthy"]));
  assert.deepEqual(endpointCatalog({ configActive: false, artifactsConfigured: false, installers: { sh: false, ps1: false } }).map((e) => e.status), ["healthy", "not_configured", "not_configured", "unavailable", "unavailable", "not_configured", "not_configured", "unavailable"]);
  const rt = await start();
  const api = await rt.get("/admin/api/endpoints");
  assert.deepEqual(api.counts, { http: 7, websocket: 1, healthy: 1, errors: 3, connected_clients: 0 });
  assert.deepEqual(Object.keys(api.requests).sort(), ["completed", "failed", "in_flight", "timed_out"], "only the counters the Server really keeps");
  assert.deepEqual(api.metrics, { sample_count: 0, max_samples: 500, avg_ms: null, p95_ms: null, rate_per_second: null, window_start: null, window_span_ms: null }, "the same endpoint carries the bounded request metrics; with no request yet every value is null, never invented");
  await rt.close();
});

test("Logs: the endpoint returns the bounded normalized events of the existing files, and nothing when there are none", async () => {
  const rt = await start();
  assert.deepEqual(await rt.get("/admin/api/logs"), { events: [], truncated: false, window: { limit: 500, oldest: null, newest: null } });
  const { mkdirSync } = await import("node:fs");
  mkdirSync(rt.logs, { recursive: true });
  writeFileSync(path.join(rt.logs, "reach.log"), "2026-11-20T10:00:00Z INFO runtime server started build=x\n");
  writeFileSync(path.join(rt.logs, "audit.log"), "2026-11-20T10:01:00Z\tactor=admin\taction=client_enable\tclient_id=laptop\tresult=ok\n");
  const logs = await rt.get("/admin/api/logs");
  assert.deepEqual(logs.events.map((e: { source: string; client: string | null }) => [e.source, e.client]), [["audit", "laptop"], ["server", null]]);
  await rt.close();
});

const stat = (src: string) => [...src.matchAll(/UI\.stat\(\{ icon: "[a-z-]+", value: [^,]+, label: (?:ui\.truncated \? .*? : )?"([^"]+)"/g)].map((m) => m[1]);

test("Logs: the configured view limit applies to the next request without restart, and the window metadata describes exactly the returned events", async () => {
  const rt = await start();
  const { mkdirSync } = await import("node:fs");
  mkdirSync(rt.logs, { recursive: true });
  const line = (i: number) => `2026-11-20T10:${String(i).padStart(2, "0")}:00Z INFO runtime event-${i}\n`;
  writeFileSync(path.join(rt.logs, "reach.log"), Array.from({ length: 60 }, (_, i) => line(i)).join(""));
  const edit = (admin_log_view_events: number) => putConfig(`${rt.url}`, { mcp_bearer: BEARER, clients: [], runtime: { ...rt.config.runtimeSettings(), admin_log_view_events } });
  assert.equal((await edit(50)).status, 200);
  const cut = await rt.get("/admin/api/logs");
  assert.equal(cut.events.length, 50);
  assert.equal(cut.truncated, true);
  assert.deepEqual(cut.window, { limit: 50, oldest: "2026-11-20T10:10:00Z", newest: "2026-11-20T10:59:00Z" }, "the span is that of the returned 50, not of the 60 retained");
  assert.equal((await edit(100)).status, 200);
  const whole = await rt.get("/admin/api/logs");
  assert.equal(whole.events.length, 60);
  assert.equal(whole.truncated, false);
  assert.deepEqual(whole.window, { limit: 100, oldest: "2026-11-20T10:00:00Z", newest: "2026-11-20T10:59:00Z" });
  await rt.close();
});

test("Logs: a forwarded Client line carries the current display name beside its id; an unknown id stays as it is", async () => {
  const rt = await start();
  const { mkdirSync } = await import("node:fs");
  mkdirSync(rt.logs, { recursive: true });
  await putConfig(`${rt.url}`, { mcp_bearer: BEARER, clients: [{ client_id: "laptop", enabled: false, projects: [] }] });
  rt.config.setClientDisplayName("laptop", "Office Laptop");
  writeFileSync(path.join(rt.logs, "reach.log"), "2026-11-20T10:00:00Z INFO client client_id=laptop line\n2026-11-20T09:00:00Z INFO client client_id=retired line\n");
  const { events } = await rt.get("/admin/api/logs");
  assert.deepEqual(events.map((e: { source: string; client: string; client_name?: string }) => [e.source, e.client, e.client_name]), [["client", "laptop", "Office Laptop"], ["client", "retired", undefined]]);
  await rt.close();
});

test("Projects view: six counters, one search, one Client filter, exec control, boxed path control, autosave and no Save button", () => {
  const src = ui("projects.ts");
  assert.deepEqual(stat(src), ["Projects", "Mapped Clients", "Roots", "Read / Write", "Active", "Pending Review"]);
  assert.equal(src.match(/UI\.search\(/g)?.length, 1);
  assert.equal(src.match(/UI\.select\(\[\["all", "All clients"\]/g)?.length, 1, "one Client filter");
  assert.ok(src.includes('"Client", "Project", "Root Path", "Policy", "Access", "Exec", "Actions"'));
  assert.ok(src.includes('clientRoute(c.client_id, "exec-status")') && src.includes('clientRoute(c.client_id, "exec-cancel")') && src.includes('"Cancel"'), "execute-enabled projects expose live status and explicit cancellation");
  assert.ok(/className: "pj-root"/.test(src) && /UI\.icon\("folder"\)/.test(src) && /kind: "path"/.test(src), "the stronger boxed root-path treatment");
  assert.ok(/setTimeout\(save, autosaveDebounceMs\)/.test(src) && /api\("PUT", ROUTES\.config/.test(src), "autosave with the configured debounce through the config owner");
  assert.ok(!/Save["']|"Save/.test(src.replace(/Autosaved|Saving…|Not saved/g, "")), "no Save button");
  assert.ok(!/rotate-key/.test(src), "no project-scoped rotation: Rotate Key stays on the Clients screen");
  assert.ok(!/public_key|has_public_key/.test(src), "the view never touches key material");
  assert.equal(src.match(/every\(load\)/g)?.length, 1);
});

test("System view: the reference regions, live values from /admin/api/system and the deployment cards from /admin/api/deployment, none of it mock", () => {
  const src = ui("system.ts");
  for (const title of ["REACH MCP Server", "Storage", "Runtime (Services)", "Environment", "Trusted Proxies"]) assert.ok(src.includes(title), title);
  assert.ok(src.includes("trusted_proxies") && src.includes("Proxy IPs or CIDRs") && src.includes("forwarded public-origin headers"), "Trusted Proxies is editable in System and explains its trust boundary");
  for (const title of ["OpenAI Tunnel", "Automatic Update"]) assert.ok(ui("deployment.ts").includes(`title: "${title}"`), title);
  assert.ok(src.includes("tunnelCard(dep") && src.includes("releaseCard(dep"), "the System cards are the shared deployment cards");
  assert.ok(/api\("GET", ROUTES\.system\)/.test(src) && /api\("GET", ROUTES\.deployment\)/.test(src) && src.match(/every\(load\)/g)?.length === 1);
  assert.ok(!/UI\.mock\(/.test(src), "System has no mock value left");
});

test("API view: six counters, the endpoint table, runtime metrics and notes; latency and rates are measured, with their window and reset stated", () => {
  const src = ui("api.ts");
  assert.deepEqual(stat(src), ["HTTP Endpoints", "WebSocket", "Healthy", "Errors", "Avg Latency", "Connected Clients"]);
  assert.ok(src.includes('"Method", "Path", "Purpose", "Status"') && /Integration Notes/.test(src) && /Runtime Metrics/.test(src));
  assert.ok(/api\("GET", ROUTES\.endpoints\)/.test(src) && !/fetch\(/.test(src), "no route is polled from the page");
  assert.ok(/m\.avg_ms/.test(src) && /m\.p95_ms/.test(src) && /m\.rate_per_second/.test(src), "values come from the metrics the Server returned");
  assert.ok(/resets when the Server restarts/.test(src) && /Not enough requests yet/.test(src), "window, reset and not-enough-data are stated");
});

test("Logs view: six counters, one search, source and severity filters, an explicit Refresh and one poller", () => {
  const src = ui("logs.ts");
  assert.deepEqual(stat(src), ["Total Events", "Warnings", "Errors", "Client Events", "Server Events", "Audit Events"]);
  assert.equal(src.match(/UI\.search\(/g)?.length, 1);
  assert.equal(src.match(/UI\.select\(/g)?.length, 2, "source and severity");
  assert.ok(/UI\.button\("Refresh"/.test(src) && src.match(/every\(load\)/g)?.length === 1 && !/setInterval|setTimeout/.test(src));
  assert.ok(src.includes('"Time", "Source", "Severity", "Event", "Client", "Details"') && !/value: "tunnel"|"Tunnel/i.test(src), "no tunnel source");
  assert.ok(src.includes('["client", "Client"]') && src.includes("e.client_name"), "Client source filter and name beside the id");
  assert.ok(/api\("GET", ROUTES\.logs\)/.test(src));
});

test("Logs view: each source counter equals what its Source filter shows; a client_id alone is not a Client event", async () => {
  const { LOGS_JS } = await import("../src/admin-ui/logs.ts");
  const event = (source: string) => ({ time: "2026-11-20T10:00:00Z", source, severity: "info", event: source, client: "laptop", details: "" });
  const counts = new Map<string, number>();
  let rows: unknown[];
  let pickSource: (value: string) => void = () => {};
  const node = () => ({ replaceChildren: () => {} });
  const UI = {
    el: node, icon: node, pill: node, button: node, search: node, toolbar: node, card: node, unavailable: node, redraw: node,
    select: (options: string[][], ...rest: [string, (v: string) => void]) => { if (options[0]?.[0] === "all" && options[1]?.[0] === "server") pickSource = rest[1]; },
    stat: (s: { label: string; value: number }) => counts.set(s.label, s.value), stats: node,
    table: (_head: string[], shown: unknown[]) => { rows = shown; },
  };
  UI.card = ((c: unknown) => c) as typeof node;
  const events = [event("server"), event("server"), event("audit")];
  const api = async () => ({ ok: true, json: { events, truncated: false } });
  const render = new Function("UI", "api", "say", "every", `${ROUTES_JS}${LOGS_JS}; return renderLogs;`)(UI, api, () => {}, () => {});
  for (const forwarded of [0, 1]) {
    if (forwarded) events.push(event("client"));
    await render(node());
    for (const [source, label] of [["server", "Server Events"], ["client", "Client Events"], ["audit", "Audit Events"]] as const) {
      rows = []; // an empty filter result draws no table
      pickSource(source);
      assert.equal(counts.get(label), rows.length, label);
    }
    assert.equal(counts.get("Client Events"), forwarded);
  }
});

test("all six screens are real: no placeholder remains, one poller owner, and the Overview contract names its real endpoints", () => {
  const page = readFileSync(path.join(UI_DIR, "..", "admin-page.ts"), "utf8");
  assert.ok(!/built in a later task/.test(page), "no placeholder screen is left");
  for (const view of ["overview", "clients", "projects", "system", "api", "logs"]) assert.ok(new RegExp(`VIEWS\\.${view} =`).test(page), view);
  for (const f of readdirSync(UI_DIR).filter((n) => n.endsWith(".ts") && n !== "shell.ts")) assert.ok(!/setInterval/.test(ui(f)), `${f} declares its own interval`);
  assert.ok(!/setInterval/.test(page), "the page composition declares no timer; the footer version rides the shell's one poller");
  assert.ok(/refreshVersion\(\); }, refreshMs\)/.test(ui("shell.ts")) && !/\b5_?000\b/.test(ui("shell.ts")), "the footer version refreshes on the shell poller, at the Server-owned cadence, with no literal");
  const shell = ui("shell.ts");
  assert.equal(shell.match(/setInterval\(/g)?.length, 1, "exactly one timer in the whole Admin UI, owned by the shell");
  assert.ok(/function arm\(\) \{\n {2}clearInterval\(poller\);\n {2}poller = pollFn && refreshMs !== undefined \? setInterval/.test(shell), "arming always clears the one existing timer first and never arms without a Server value");
  assert.ok(/const every = \(fn\) => \{ pollFn = fn; arm\(\); \};/.test(shell) && /pollFn = null;\n {2}arm\(\);/.test(shell), "views only hand over a function; a route change disarms");
  assert.ok(/runtime\.admin_refresh_interval_ms !== refreshMs\) \{ refreshMs = r\.json\.runtime\.admin_refresh_interval_ms; arm\(\); \}/.test(shell), "a changed Server value re-arms the same timer from the state the shell already reads");
  const overview = ui("overview.ts");
  assert.match(overview.split("\n").slice(0, 3).join(" "), /\/admin\/api\/state, \/admin\/api\/clients and \/admin\/api\/deployment/);
  assert.ok(overview.includes("Reverse proxy detected but not trusted") && overview.includes("Detected direct peer:") && overview.includes("Configure Trusted Proxies") && overview.includes('location.hash = "#/system"'), "Overview surfaces the runtime reverse-proxy warning, names the direct peer and links to System");
  assert.ok(overview.includes('view.dataset.overviewWarning = proxyWarning ? "true" : "false"') && overview.includes('.view[data-overview-warning="true"] .ov-mid,.view[data-overview-warning="true"] .ov-bottom{flex:none}'), "a warning expands the Overview instead of shrinking and overlapping its card rows");
});

type Capabilities = { read: boolean; write: boolean; execute: boolean };
type Draft = { capabilities: Capabilities; restricted: boolean; rules: { path: string; perm: string }[] };
const accessRules = new Function(`${ACCESS_RULES_JS}; return { rulesOf, policyOf, setCapability, newPolicy, grantedOf };`)() as {
  rulesOf: (p: object) => Draft;
  policyOf: (p: object, name: string, root: string, draft: Draft) => Record<string, unknown>;
  setCapability: (draft: Draft, name: keyof Capabilities, on: boolean) => void;
  newPolicy: () => object;
  grantedOf: (p: object) => string[];
};
const policyBase = { project_id: "scope", physical_root: "/scope" };

test("access rules: every capability combination, path rules and limits round-trip without loss", () => {
  const { rulesOf, policyOf, grantedOf } = accessRules;
  for (let bits = 0; bits < 8; bits++) {
    const capabilities = { read: !!(bits & 1), write: !!(bits & 2), execute: !!(bits & 4) };
    const stored = { ...policyBase, capabilities, ...(capabilities.write ? { writable_globs: ["temp/**"] } : {}), deny_globs: ["*.key"], allow_globs: [".env"], limits: { maxReadLines: 10 } };
    assert.deepEqual(policyOf(stored, "scope", "/scope", rulesOf(stored)), stored);
  }
  assert.deepEqual(grantedOf({ capabilities: { read: false, write: true, execute: true }, writable_globs: ["a"] }), ["Write (listed paths)", "Execute"]);
});

test("access rules: each switch changes only its capability; Write off drops the writable paths and never revives them", () => {
  const { rulesOf, policyOf, setCapability, newPolicy } = accessRules;
  assert.deepEqual(newPolicy(), { project_id: "", physical_root: "", capabilities: { read: true, write: false, execute: false, privileged_execute: false } });
  const stored = { ...policyBase, capabilities: { read: true, write: true, execute: false }, writable_globs: ["temp/**"], deny_globs: ["*.key"] };
  const draft = rulesOf(stored);
  setCapability(draft, "read", false);
  setCapability(draft, "execute", true);
  assert.deepEqual(policyOf(stored, "scope", "/scope", draft), { ...stored, capabilities: { read: false, write: true, execute: true } });
  setCapability(draft, "write", false);
  const off = { ...policyBase, capabilities: { read: false, write: false, execute: true }, deny_globs: ["*.key"] };
  assert.deepEqual(policyOf(stored, "scope", "/scope", draft), off);
  setCapability(draft, "write", true);
  assert.deepEqual(policyOf(stored, "scope", "/scope", draft), { ...off, capabilities: { read: false, write: true, execute: true } });
  assert.deepEqual(stored.capabilities, { read: true, write: true, execute: false }, "the draft never edits the stored policy");
});

test("access rules: removing the last writable path keeps writing closed; blank and duplicate paths are dropped", () => {
  const { rulesOf, policyOf } = accessRules;
  const stored = { ...policyBase, capabilities: { read: true, write: true, execute: false }, writable_globs: ["temp/**"] };
  const draft = rulesOf(stored);
  draft.rules = [{ path: " ", perm: "deny" }, { path: "x", perm: "deny" }, { path: "x", perm: "deny" }];
  assert.deepEqual(policyOf(stored, " scope ", " /scope ", draft), { ...stored, writable_globs: [], deny_globs: ["x"] });
});

test("Projects drawer: right-side panel with project configuration, access rules and explanation, no Save or Cancel, and the row action is not a new-project plus", () => {
  const src = ui("projects.ts");
  const components = ui("components.ts");
  assert.ok(/UI\.drawer\(/.test(src) && /drawer\(\{ icon, title, subtitle, children, footer, onClose \}\)/.test(components), "one drawer primitive in components.ts");
  for (const text of ["Project configuration", "Access rules", "How it works", "Add rule", "Edit access and permissions", "Access & Permissions", "Configuration (JSON)", "Details"]) assert.ok(src.includes(text), text);
  const drawer = src.slice(src.indexOf("function openAccess"), src.indexOf("const row = "));
  assert.ok(!drawer.includes("Save changes") && !drawer.includes('"Cancel"') && !drawer.includes("footer:"), "the drawer has no Save or Cancel control; operational Exec cancellation lives outside the drawer");
  assert.ok(!/iconButton\("plus", "Add a project", \(\) => newProject\(c\)\), UI\.iconButton\("trash"/.test(src), "a project row has no plus that implies a new project");
  assert.equal(drawer.match(/\bsave\(\)/g), null, "the drawer persists only through the shared debounced autosave");
  assert.ok(/for \(const k of \["writable_globs", "deny_globs", "allow_globs"\]\) delete p\[k\]/.test(src), "an edit replaces the canonical fields instead of merging stale ones");
  assert.ok(!/UI\.toggle\(|pillToggle|setCapability\(/.test(drawer), "capabilities are controlled only by the Policy pills");
});

test("Admin serialization: no UI-local root syntax decides membership, so POSIX, drive and UNC roots all reach the Server and a malformed one is refused atomically", async () => {
  const src = ui("projects.ts");
  assert.ok(!/startsWith\("\/"\)/.test(src), "no POSIX-only predicate in the Projects view");
  assert.ok(/const sendable = \(p\) => !p\._draft \|\| filledProject\(p\)/.test(src) && /projects\.filter\(sendable\)/.test(src), "only a brand-new empty draft is held back; a persisted project is always sent");
  const rt = await start();
  const put = (body: object) => putConfig(`${rt.url}`, body);
  const project = (project_id: string, physical_root: string) => ({ project_id, physical_root, capabilities: { read: true, write: false, execute: false } });
  const roots = [["posix", "/srv/web"], ["whole", "/"], ["drive", "C:\\"], ["path", "C:\\work\\api"], ["unc", "\\\\host\\share"]] as const;
  assert.equal((await put({ mcp_bearer: BEARER, clients: [{ client_id: "box", enabled: false, projects: roots.map(([id, root]) => project(id, root)) }] })).status, 200);
  assert.deepEqual(rt.config.snapshot().clients[0]?.projects.map((p) => p.physical_root), roots.map(([, root]) => root), "every valid root form is kept");
  assert.equal((await put({ clients: [{ client_id: "box", enabled: false, projects: [project("posix", "/srv/web"), project("bad", "relative/path")] }] })).status, 422, "a malformed root is refused");
  assert.equal(rt.config.snapshot().clients[0]?.projects.length, roots.length, "and the last good configuration keeps every project");
  const all = roots.map(([id, root]) => project(id, root));
  assert.equal((await put({ clients: [{ client_id: "box", enabled: false, projects: [{ ...all[0], physical_root: "" }, ...all.slice(1)] }] })).status, 422, "an existing project with a cleared root is refused, not dropped");
  assert.equal((await put({ clients: [{ client_id: "box", enabled: false, projects: [{ ...all[0], project_id: "" }, ...all.slice(1)] }] })).status, 422, "an existing project with a cleared id is refused, not dropped");
  assert.deepEqual(rt.config.snapshot().clients[0]?.projects.map((p) => p.project_id), roots.map(([id]) => id), "the persisted projects are untouched");
  await rt.close();
});

test("Logs view: a truncated window is labeled Latest N with its real span, a complete one reads Total, and every counter comes from the same events", async () => {
  const { LOGS_JS } = await import("../src/admin-ui/logs.ts");
  const event = (source: string, severity: string, time: string) => ({ time, source, severity, event: source, client: null, details: "" });
  const events = [event("server", "warning", "2026-11-20T10:02:00Z"), event("client", "error", "2026-11-20T10:01:00Z"), event("audit", "success", "2026-11-20T10:00:00Z")];
  const run = async (truncated: boolean) => {
    const counts = new Map<string, number>();
    const nodes: { textContent?: string }[] = [];
    const node = () => ({ replaceChildren: () => {} });
    const UI = {
      el: (_tag: string, props: { className?: string }) => { const n = { ...props, replaceChildren: () => {} } as { textContent?: string }; nodes.push(n); return n; },
      icon: node, pill: node, button: node, search: node, toolbar: node, card: node, unavailable: node, select: node, table: node, stats: node, redraw: node,
      stat: (s: { label: string; value: number }) => counts.set(s.label, s.value),
    };
    const api = async () => ({ ok: true, json: { events, truncated, window: { limit: 3, oldest: events[2]?.time, newest: events[0]?.time } } });
    await new Function("UI", "api", "say", "every", `${ROUTES_JS}${LOGS_JS}; return renderLogs;`)(UI, api, () => {}, () => {})(node());
    return { counts, note: nodes.map((n) => n.textContent).find((t) => t) ?? "" };
  };
  const cut = await run(true);
  assert.equal(cut.counts.get("Latest 3 Events"), 3);
  assert.ok(!cut.counts.has("Total Events"));
  assert.match(cut.note, /only the latest 3 events from .* to .*\. Every counter above describes this window/);
  const whole = await run(false);
  assert.equal(whole.counts.get("Total Events"), 3);
  assert.match(whole.note, /^All 3 retained events from /);
  for (const run of [cut, whole]) assert.deepEqual([run.counts.get("Warnings"), run.counts.get("Errors"), run.counts.get("Server Events"), run.counts.get("Client Events"), run.counts.get("Audit Events")], [1, 1, 1, 1, 1]);
});

test("System view: the Logs window limit sits under Server Logging from the runtime knob and is not repeated in the generic Runtime list", () => {
  const src = ui("system.ts");
  assert.ok(/knobField\(LOG_VIEW_KNOB\)/.test(src) && src.includes('const LOG_VIEW_KNOB = "admin_log_view_events"'));
  assert.ok(/filter\(\(\[name\]\) => name !== LOG_VIEW_KNOB\)/.test(src), "excluded from the generic Runtime fields");
  assert.ok(src.indexOf("knobField(LOG_VIEW_KNOB)") < src.indexOf('const clientLogging'), "on the Server Logging card, not the Client one");
});

test("Deployment: the one read-only endpoint answers the controller projection, the private directory and audit actions; unavailable owner state is explicit", async () => {
  const projection = { schema_version: 1, tunnel: "off", current: { build_id: "v2026.11.000042", repository_commit: "a".repeat(40), image: "reach-server:v2026.11.000042", deployed_at: "2026-12-01T10:00:00.000Z", private_path: "/srv/reach-private" }, previous: null, verification: { at: "2026-12-01T10:00:00.000Z", ok: true, checks: [{ name: "health", ok: true }] } };
  const rt = await start({ deploymentStatus: projection });
  const view = await rt.get("/admin/api/deployment");
  assert.deepEqual([view.status.available, view.status.tunnel, view.status.matches_running_build, view.status.current.private_path], [true, "off", true, "/srv/reach-private"]);
  assert.deepEqual([view.private_mount.available, view.private_mount.writable], [true, true]);
  assert.deepEqual(view.recent_actions, [], "no audit file yet: an empty list, nothing invented");
  assert.equal((await fetch(`${rt.url}/admin/api/deployment`, { method: "POST" })).status, 405);
  await rt.close();
  const broken = await start({ deploymentStatus: "{not json" });
  assert.deepEqual((await broken.get("/admin/api/deployment")).status, { available: false, reason: "invalid" });
  await broken.close();
  const none = await start();
  assert.deepEqual((await none.get("/admin/api/deployment")).status, { available: false, reason: "not_configured" });
  await none.close();
});
