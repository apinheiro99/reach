// The blocking STAGING regression cases (Task #246). Each case is a regression that reached production once: it exercises the deployed Server through its direct Admin API,
// with a real test Client where behavior depends on one, and it asserts the exact behavior that broke. Where the regression lives in the browser UI and the suite has no
// browser, the case asserts the served Admin bundle ("deployed UI source"), which proves what the release ships, never how a browser renders it; the case names say which.
// Add a regression: append one {id, regression, run} to `cases`, create state only through `enrol`/`editConfig`, and let the suite's cleanup remove it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Untrusted } from "../../release/manifest.ts";
import type { Case, Ctx } from "./harness.ts";
import type { TestClient } from "./test-client.ts";

type Project = { project_id: string; physical_root: string; capabilities: { read: boolean; write: boolean; execute: boolean; privileged_execute: boolean }; [k: string]: unknown };

const clientRow = async (ctx: Ctx, id: string): Promise<Untrusted> => ((await ctx.admin.get("/admin/api/clients")).json.clients as Untrusted[]).find((c) => c.client_id === id);
const clientsView = async (ctx: Ctx): Promise<Untrusted> => (await ctx.admin.get("/admin/api/clients")).json;

/** A one-commit Git repository at `dir`, its commit subject naming it. */
function commitRepo(dir: string, subject: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "f.txt"), `${subject}\n`);
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", ...args]);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", subject);
}

/** Starts a real test Client, waits until the Server lists it as Pending, enables it through the Admin API and waits until it is Online. Retired by the cleanup. */
async function enrol(ctx: Ctx, name: string): Promise<TestClient> {
  const client = await ctx.startClient({ name });
  ctx.onCleanup(() => client.retire(ctx.admin));
  await ctx.until(`${client.id} listed as Pending`, async () => (await clientRow(ctx, client.id))?.status === "pending");
  const enabled = await ctx.admin.post(`/admin/api/clients/${encodeURIComponent(client.id)}/enable`);
  assert.equal(enabled.status, 200, "enable is accepted");
  await ctx.until(`${client.id} Enabled and Online`, async () => {
    const row = await clientRow(ctx, client.id);
    return row?.status === "enabled" && row.online === true;
  });
  return client;
}

/**
 * Applies a change to the editable config exactly as the Admin UI does: read the editable view, change it, send it back WITHOUT any per-Client auto_update (an edit never
 * carries the persisted default). `runtime` replaces the runtime settings when given.
 */
async function editConfig(ctx: Ctx, change: (clients: Untrusted[]) => void, runtime?: Untrusted, trustedProxies?: string[]): Promise<Untrusted> {
  const view = (await ctx.admin.get("/admin/api/config")).json;
  const clients = (view.clients as Untrusted[]).map((client) => {
    const edit = { ...client };
    for (const server of ["has_public_key", "pending", "auto_update"]) delete edit[server];
    return edit;
  });
  change(clients);
  const res = await ctx.admin.put("/admin/api/config", { revision: view.revision, clients, ...(runtime ? { runtime } : {}), ...(trustedProxies ? { trusted_proxies: trustedProxies } : {}) });
  assert.equal(res.status, 200, `config edit accepted: ${res.text.slice(0, 300)}`);
  return res.json.config;
}

/** Sets one project on one Client (replacing any project of the same id) and returns the stored project read back. */
async function setProject(ctx: Ctx, clientId: string, project: Project): Promise<Project> {
  const config = await editConfig(ctx, (clients) => {
    const c = clients.find((x) => x.client_id === clientId);
    c.projects = [...c.projects.filter((p: Project) => p.project_id !== project.project_id), project];
  });
  return config.clients.find((c: Untrusted) => c.client_id === clientId).projects.find((p: Project) => p.project_id === project.project_id);
}

const storedProject = async (ctx: Ctx, clientId: string, projectId: string): Promise<Project> => (await ctx.admin.get("/admin/api/config")).json.clients.find((c: Untrusted) => c.client_id === clientId).projects.find((p: Project) => p.project_id === projectId);

const adminPage = async (ctx: Ctx): Promise<string> => {
  const page = await ctx.admin.get("/admin");
  assert.equal(page.status, 200, "the Admin page is served");
  return page.text;
};

/** The part of the served page between two markers; a missing marker fails with its name, so a moved or deleted piece of UI is a named regression. */
function between(page: string, from: string, to: string): string {
  const start = page.indexOf(from);
  assert.ok(start >= 0, `deployed UI source lost: ${from}`);
  const end = page.indexOf(to, start);
  assert.ok(end > start, `deployed UI source lost: ${to}`);
  return page.slice(start, end);
}

const mustHave = (page: string, marker: string) => assert.ok(page.includes(marker), `deployed UI source lost: ${marker}`);
const newestAudit = (events: Untrusted[], action: string): string => events.filter((e) => e.source === "audit" && e.event === action).map((e) => e.time as string).sort().at(-1) ?? "";

export const cases: Case[] = [
  {
    id: "public-ingress-installer",
    regression: "The reverse-proxy ingress serves the canonical Linux installer and release manifest on the same origin as Admin",
    async run(ctx) {
      const root = await fetch(`${ctx.adminUrl}/`, { redirect: "manual" });
      assert.equal(root.status, 302, "the ingress root still points operators to Admin");
      assert.equal(root.headers.get("location"), "/admin");
      const installer = await fetch(`${ctx.adminUrl}/install.sh`);
      assert.equal(installer.status, 200, "the canonical Linux installer is served by the ingress");
      assert.match(await installer.text(), /--server-origin/, "the served installer is the real REACH installer");
      const manifest = await fetch(`${ctx.adminUrl}/release/manifest`);
      assert.equal(manifest.status, 200, "the release manifest is served by the same ingress");
      assert.ok((await manifest.text()).length > 0, "the release manifest is not empty");
    },
  },
  {
    id: "reverse-proxy-warning-lifecycle",
    regression: "Reverse-proxy warning: forwarded traffic on either real listener raises the Overview warning, trusting the direct peer clears it, and trusted traffic does not recreate it",
    async run(ctx) {
      const config = (await ctx.admin.get("/admin/api/config")).json;
      const original = [...(config.trusted_proxies ?? [])];
      ctx.onCleanup(async () => void (await editConfig(ctx, () => undefined, undefined, original)));
      await editConfig(ctx, () => undefined, undefined, []);
      assert.equal((await ctx.admin.get("/admin/api/state")).json.reverse_proxy_warning, null, "the warning starts clear with no observed forwarded traffic");

      const service = await fetch(`${ctx.serviceUrl}/`, { headers: { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "reach.example" }, redirect: "manual" });
      assert.equal(service.status, 200, "the real service listener receives forwarded traffic");
      const observed = (await ctx.admin.get("/admin/api/state")).json.reverse_proxy_warning;
      assert.ok(observed, "forwarded service traffic raises the warning");
      assert.ok(typeof observed.peer === "string" && observed.peer.length > 0, "the warning names the direct peer that must be trusted");

      await editConfig(ctx, () => undefined, undefined, [observed.peer]);
      assert.equal((await ctx.admin.get("/admin/api/state")).json.reverse_proxy_warning, null, "trusting the observed direct peer clears the warning");
      await fetch(`${ctx.adminUrl}/admin`, { headers: { "X-Forwarded-For": "203.0.113.20", "X-Forwarded-Proto": "https" }, redirect: "manual" });
      assert.equal((await ctx.admin.get("/admin/api/state")).json.reverse_proxy_warning, null, "forwarded Admin traffic from the trusted direct peer does not recreate it");

      await editConfig(ctx, () => undefined, undefined, []);
      await fetch(`${ctx.adminUrl}/admin`, { headers: { "X-Forwarded-For": "203.0.113.20", "X-Forwarded-Proto": "https" }, redirect: "manual" });
      assert.ok((await ctx.admin.get("/admin/api/state")).json.reverse_proxy_warning, "forwarded Admin traffic from an untrusted peer raises the warning too");
      const page = await adminPage(ctx);
      mustHave(page, "Reverse proxy detected but not trusted");
      mustHave(page, "Configure Trusted Proxies");
    },
  },
  {
    id: "projects-capability-pills",
    regression: "Task #255: Read/Write/Execute pills toggle only their own capability, persist across reload, and the drawer no longer duplicates the controls",
    async run(ctx) {
      const client = await enrol(ctx, "pills");
      await setProject(ctx, client.id, { project_id: "p", physical_root: client.anchor, capabilities: { read: true, write: false, execute: false, privileged_execute: false } });
      for (const [capability, value] of [["write", true], ["execute", true], ["write", false], ["execute", false], ["read", false], ["read", true]] as const) {
        const before = await storedProject(ctx, client.id, "p");
        await setProject(ctx, client.id, { ...before, capabilities: { ...before.capabilities, [capability]: value } });
        const after = await storedProject(ctx, client.id, "p");
        assert.deepEqual(after.capabilities, { ...before.capabilities, [capability]: value }, `toggling ${capability} changes only ${capability}, and the reload reads it back`);
        assert.equal(after.physical_root, before.physical_root, "the root is untouched");
      }
      const page = await adminPage(ctx);
      mustHave(page, "CAPABILITIES.map(([name, label]) => UI.pillToggle(label, p.capabilities[name]");
      const drawer = between(page, "drawerOpen = true;", 'UI.drawer({ icon: "folder"');
      for (const forbidden of ["pillToggle", "toggleCapability(", "setCapability("]) assert.ok(!drawer.includes(forbidden), `the drawer must not duplicate the capability controls (${forbidden})`);
    },
  },
  {
    id: "projects-drawer-save-once",
    regression: "Task #254: changing Write and Execute and saving persists the draft exactly once, and a stale no-op save neither changes it nor closes the drawer",
    async run(ctx) {
      const client = await enrol(ctx, "drawer");
      const base = await setProject(ctx, client.id, { project_id: "p", physical_root: client.anchor, capabilities: { read: true, write: false, execute: false, privileged_execute: false } });
      const startedAfter = newestAudit((await ctx.admin.get("/admin/api/logs")).json.events, "config_edit");
      const saved = { ...base, capabilities: { read: true, write: true, execute: true, privileged_execute: false } };
      await setProject(ctx, client.id, saved);
      const saves = await ctx.until("the save audited", async () => {
        const events = (await ctx.admin.get("/admin/api/logs")).json.events as Untrusted[];
        const fresh = events.filter((e) => e.source === "audit" && e.event === "config_edit" && e.time > startedAfter);
        return fresh.length > 0 ? fresh : null;
      });
      assert.equal(saves.length, 1, "the draft is persisted by exactly one save");
      assert.deepEqual((await storedProject(ctx, client.id, "p")).capabilities, saved.capabilities);
      await setProject(ctx, client.id, saved);
      assert.deepEqual((await storedProject(ctx, client.id, "p")).capabilities, saved.capabilities, "a repeated (stale) save changes nothing");
      const page = await adminPage(ctx);
      mustHave(page, "if (ui.toggled && !drawerOpen) await load(true);");
      mustHave(page, "const holdsUnsaved = () => drawerOpen ||");
    },
  },
  {
    id: "logs-client-source-reconciliation",
    regression: "Tasks #250/#251: a Server or Audit event that only references client_id is not a Client-source event, and Client Events equals the Source=Client rows",
    async run(ctx) {
      const client = await enrol(ctx, "logs");
      const events = await ctx.until("a forwarded Client event and an Audit event for the Client", async () => {
        const list = (await ctx.admin.get("/admin/api/logs")).json.events as Untrusted[];
        return list.some((e) => e.source === "client" && e.client === client.id) && list.some((e) => e.source === "audit" && e.client === client.id) ? list : null;
      });
      const referencing = events.filter((e) => e.client === client.id);
      assert.ok(referencing.some((e) => e.source !== "client"), "Server/Audit events that reference the client_id exist and keep their own source");
      for (const e of events.filter((x) => x.source === "client")) assert.ok(String(e.event).startsWith("client:"), `a Client-source event is a forwarded Client line, not a mention (${e.event})`);
      for (const e of events.filter((x) => x.source !== "client")) assert.ok(!String(e.event).startsWith("client:"), `a forwarded Client line is never counted as ${e.source} (${e.event})`);
      const bySource = (source: string) => events.filter((e) => e.source === source).length;
      assert.equal(bySource("client") + bySource("server") + bySource("audit"), events.length, "every row has exactly one of the three sources");
      mustHave(await adminPage(ctx), 'value: n((e) => e.source === "client"), label: "Client Events"');
    },
  },
  {
    id: "logs-window-and-raw-logs",
    regression: "Story #263: scroll position survives a refresh, a truncated Logs view names its latest-event window, the window limit changes live, and Raw Logs is a canonical-files-only read that never polls",
    async run(ctx) {
      const view = (await ctx.admin.get("/admin/api/config")).json;
      const limitOf = async () => (await ctx.admin.get("/admin/api/logs")).json;
      const first = await limitOf();
      assert.equal(first.window.limit, view.runtime.admin_log_view_events, "the window states the configured limit");
      if (first.truncated) {
        assert.equal(first.events.length, first.window.limit, "a truncated view holds exactly the limit");
        assert.equal(first.window.newest, first.events[0].time);
        assert.equal(first.window.oldest, first.events.at(-1).time);
      }
      ctx.onCleanup(async () => void (await editConfig(ctx, () => undefined, view.runtime)));
      const smaller = Math.max(50, Math.min(view.runtime.admin_log_view_events, 50));
      const changed = smaller === view.runtime.admin_log_view_events ? 60 : smaller;
      await editConfig(ctx, () => undefined, { ...view.runtime, admin_log_view_events: changed });
      const live = await limitOf();
      assert.equal(live.window.limit, changed, "the new window limit applies to the very next read, without a restart");
      assert.ok(live.events.length <= changed, "the view never exceeds its window");
      await editConfig(ctx, () => undefined, view.runtime);
      assert.equal((await limitOf()).window.limit, view.runtime.admin_log_view_events, "the limit is restored");

      const list = await ctx.admin.get("/admin/api/logs/raw");
      assert.equal(list.status, 200);
      assert.ok(list.json.files.length > 0 && list.json.files.every((f: Untrusted) => /^(reach|audit)(?:-|\.log)/.test(f.name)), "Raw Logs lists only canonical reach/audit files");
      const one = await ctx.admin.get(`/admin/api/logs/raw/${encodeURIComponent(list.json.files[0].name)}`);
      assert.equal(one.status, 200, "a listed file reads");
      for (const bad of ["..%2Fconfig.json", "config.json", "server-trust.json", "..%2F..%2Fetc%2Fpasswd", "%2e%2e%2fconfig.json", "reach.log%00.json", "sub%2Freach.log"]) {
        const refused = await ctx.admin.get(`/admin/api/logs/raw/${bad}`);
        assert.ok(refused.status === 404 || refused.status === 400, `Raw Logs refuses ${bad} (got ${refused.status})`);
      }
      assert.equal((await ctx.admin.post(`/admin/api/logs/raw/${encodeURIComponent(list.json.files[0].name)}`)).status, 405, "Raw Logs is read-only");

      const page = await adminPage(ctx);
      mustHave(page, "fresh.scrollTop = top; fresh.scrollLeft = left;");
      mustHave(page, 'UI.redraw(tableHost, UI.card({ variant: "table"');
      mustHave(page, '"Showing only the latest " + all.length + " events"');
      const raw = between(page, "async function openRaw()", "ui.truncated = r.json.truncated");
      for (const polling of ["setInterval", "setTimeout"]) assert.ok(!raw.includes(polling), `the raw viewer must not poll (${polling})`);
    },
  },
  {
    id: "auto-update-preserved-and-default",
    regression: "Issue #252: saving Projects or System keeps every Client's stored auto_update, and a newly registered Client defaults to true",
    async run(ctx) {
      const client = await enrol(ctx, "auto");
      assert.equal((await clientRow(ctx, client.id)).auto_update, true, "a newly registered Client defaults to auto_update=true");
      const runtime = (await ctx.admin.get("/admin/api/config")).json.runtime;
      for (const stored of [false, true]) {
        const set = await ctx.admin.put(`/admin/api/clients/${encodeURIComponent(client.id)}/auto-update`, { auto_update: stored });
        assert.equal(set.status, 200);
        await setProject(ctx, client.id, { project_id: "p", physical_root: client.anchor, capabilities: { read: true, write: stored, execute: false, privileged_execute: false } });
        assert.equal((await clientRow(ctx, client.id)).auto_update, stored, `a Projects save keeps auto_update=${stored}`);
        await editConfig(ctx, () => undefined, { ...runtime, admin_autosave_debounce_ms: runtime.admin_autosave_debounce_ms === 500 ? 600 : 500 });
        await editConfig(ctx, () => undefined, runtime);
        assert.equal((await clientRow(ctx, client.id)).auto_update, stored, `a System save keeps auto_update=${stored}`);
      }
    },
  },
  {
    id: "clients-summary-partition",
    regression: "Task #261: a live protocol-incompatible Client is Incompatible, not Enabled or Online, while its Access stays ON; an offline enabled Client still counts Enabled; the browser never recomputes",
    async run(ctx) {
      const client = await enrol(ctx, "summary");
      const compatible = await clientsView(ctx);
      const partition = (v: Untrusted) => {
        const c = v.counts;
        assert.equal(c.enabled + c.pending + c.disabled + c.incompatible, c.total, "Access partition: enabled + pending + disabled + incompatible = total");
        assert.equal(c.online + c.incompatible + c.offline, c.total, "Operational partition: online + incompatible + offline = total");
      };
      partition(compatible);
      client.stop();
      await ctx.until("the stopped Client Offline", async () => (await clientRow(ctx, client.id))?.online === false);
      const offline = await clientsView(ctx);
      partition(offline);
      assert.equal(offline.counts.enabled, compatible.counts.enabled, "an offline enabled Client still counts Enabled");
      assert.equal(offline.counts.offline, compatible.counts.offline + 1, "and separately counts Offline");
      const old = await ctx.startClient({ name: "summary", build: `e2e-old-${ctx.runId}`, protocolVersion: null, identity: client.identity });
      ctx.onCleanup(async () => old.stop());
      const incompatible = await ctx.until("the same Client live with a pre-protocol hello", async () => {
        const row = await clientRow(ctx, client.id);
        return row?.online === true && row.compatible === false ? await clientsView(ctx) : null;
      });
      partition(incompatible);
      assert.equal((await clientRow(ctx, client.id)).status, "enabled", "the row's Access stays ON");
      assert.equal(incompatible.counts.incompatible, offline.counts.incompatible + 1);
      assert.equal(incompatible.counts.enabled, offline.counts.enabled - 1, "an Incompatible Client is left out of Enabled");
      assert.equal(incompatible.counts.online, offline.counts.online, "and is not Online");
      mustHave(await adminPage(ctx), "const n = ui.data.counts;");
    },
  },
  {
    id: "incompatible-build-lifecycle",
    regression: "Task #221 / #334: a pre-protocol Client is refused with INCOMPATIBLE_BUILD naming both protocol versions and both exact builds when unknown, and a known enabled one stays live management-only; a different build on the same protocol is compatible and still updatable; Admin reports the Server's facts, never a browser inference",
    async run(ctx) {
      const oldBuild = `e2e-old-${ctx.runId}`;
      const refused = await ctx.startClient({ name: "refused", build: oldBuild, protocolVersion: null });
      ctx.onCleanup(() => refused.retire(ctx.admin));
      await ctx.until("the unknown incompatible Client terminally refused", async () => refused.refusal()?.code === "INCOMPATIBLE_BUILD");
      const serverProtocol = (await clientsView(ctx)).server_protocol;
      assert.deepEqual(refused.refusal()?.details, { client_protocol: "missing", server_protocol: serverProtocol, client_build: oldBuild, server_build: ctx.build }, "the refusal names both protocol versions and both builds");
      assert.equal(await clientRow(ctx, refused.id), undefined, "a refused unknown Client is never enrolled");

      const client = await enrol(ctx, "lifecycle");
      client.stop();
      await ctx.until("the stopped Client Offline", async () => (await clientRow(ctx, client.id))?.online === false);
      const mixed = await ctx.startClient({ name: "lifecycle", build: `e2e-mixed-${ctx.runId}`, identity: client.identity });
      const compatibleRow = await ctx.until("a different build on the same protocol live and compatible", async () => {
        const row = await clientRow(ctx, client.id);
        return row?.online === true && row.compatible === true ? row : null;
      });
      assert.deepEqual([compatibleRow.protocol_version, compatibleRow.update_available], [serverProtocol, true], "mixed builds on one protocol are compatible and the build difference still offers Update");
      mixed.stop();
      await ctx.until("the mixed-build Client Offline", async () => (await clientRow(ctx, client.id))?.online === false);
      const old = await ctx.startClient({ name: "lifecycle", build: oldBuild, protocolVersion: null, identity: client.identity });
      ctx.onCleanup(async () => old.stop());
      const view = await ctx.until("the enabled Client live and incompatible", async () => {
        const row = await clientRow(ctx, client.id);
        return row?.online === true && row.compatible === false ? await clientsView(ctx) : null;
      });
      const row = view.clients.find((c: Untrusted) => c.client_id === client.id);
      assert.equal(row.client_build, oldBuild, "Admin reports the exact Client build");
      assert.equal(view.server_build, ctx.build, "and the exact Server build");
      assert.equal(row.status, "enabled", "Access stays ON: management-only, not disabled");
      assert.equal(old.refusal(), null, "a known enabled incompatible Client is not terminally refused");
    },
  },
  {
    id: "linux-root-policy",
    regression: "Task #258 (Linux): a project root outside the Client's REACH_ROOTS is applied, broad roots are accepted by the Server and gated in the UI, an invalid root is refused and the last-known-good root keeps serving",
    async run(ctx) {
      const client = await enrol(ctx, "root");
      const apply = (root: string) => setProject(ctx, client.id, { project_id: "p", physical_root: root, capabilities: { read: true, write: false, execute: false, privileged_execute: false } });
      const row = async () => clientRow(ctx, client.id);
      const applied = (what: string) => ctx.until(what, async () => (await row())?.policy_refusal === null && (await row())?.online === true);

      mkdirSync(path.join(client.anchor, "nested", "deep"), { recursive: true });
      writeFileSync(path.join(client.parent, "file"), "x");
      const outside = ["child", "file"];
      await apply(path.join(client.anchor, "nested", "deep"));
      await applied("the nested root applied");
      assert.deepEqual(await client.list("p"), []);

      await apply(client.parent);
      await applied("the root moved to a parent outside the Client's REACH_ROOTS");
      assert.deepEqual(await client.list("p"), outside, "the Client now serves the new root");
      const online = await row();
      assert.equal(online.status, "enabled", "the Client stays Enabled");
      assert.equal(online.online, true, "and Online");

      for (const [what, root] of [["a missing root", path.join(client.parent, "missing")], ["a file as root", path.join(client.parent, "file")]] as const) {
        await apply(root);
        const refusal = await ctx.until(`${what} refused`, async () => (await row())?.policy_refusal);
        assert.equal(refusal.project_id, "p", `${what} is refused for its project`);
        assert.ok(["NOT_FOUND", "NOT_DIRECTORY"].includes(refusal.reason), `${what} refusal reason is closed (${refusal.reason})`);
        assert.equal((await row()).status, "enabled", `${what} leaves the Client Enabled`);
        assert.deepEqual(await client.list("p"), outside, `${what}: the last-known-good root keeps serving`);
      }

      await apply("/");
      await applied("a drive/filesystem root accepted by the Server");
      assert.ok(Array.isArray(await client.list("p")), "the broad root is served once accepted");
      const page = await adminPage(ctx);
      mustHave(page, "const isBroadRoot = (root) =>");
      mustHave(page, 'if (!confirm("This grants the whole root (" +');
      assert.ok(page.indexOf("isBroadRoot(p.physical_root) && !ui.confirmed.has") < page.indexOf("This grants the whole root"), "the confirmation is evaluated before anything is sent");
    },
  },
  {
    id: "narrow-allow-write-rule",
    regression: "PO 2026-12-01: a single narrow Allow-write rule opens only the dedicated .env path, never changes the Read/Write/Execute toggles and never broadens write scope after reload",
    async run(ctx) {
      const client = await enrol(ctx, "allow");
      const root = path.join(client.anchor, "project");
      mkdirSync(root, { recursive: true });
      const readOnly = { project_id: "p", physical_root: root, capabilities: { read: true, write: false, execute: false, privileged_execute: false } };
      await setProject(ctx, client.id, readOnly);
      await ctx.until("the read-only project applied", async () => (await clientRow(ctx, client.id))?.policy_refusal === null && Array.isArray(await client.list("p")));
      const write = (relative: string, content: string) => client.dispatcher.handle({ kind: "request", request_id: `req-${ctx.runId}-${relative.replace(/\W/g, "")}`, project_id: "p", operation: { op: "fs_write", path: relative, content } as Untrusted });
      assert.equal((await write("anything.txt", "x")).ok, false, "with Write off every write is denied");

      const stored = await setProject(ctx, client.id, { ...readOnly, allow_globs: ["e2e/test.env"], writable_globs: ["e2e/test.env"], capabilities: { read: true, write: true, execute: false, privileged_execute: false } });
      assert.deepEqual(stored.allow_globs, ["e2e/test.env"]);
      mkdirSync(path.join(root, "e2e"), { recursive: true });
      await ctx.until("the narrow write policy applied", async () => (await clientRow(ctx, client.id))?.policy_refusal === null && (await write("e2e/test.env", "A=1\n")).ok);
      assert.equal((await write("e2e/other.env", "B=2\n")).ok, false, "a path outside the rule stays read-only");
      assert.equal((await write("elsewhere.txt", "C=3\n")).ok, false, "an unrelated path stays read-only");

      for (const stage of ["after saving the rules", "after reload"]) {
        const reread = await storedProject(ctx, client.id, "p");
        assert.deepEqual(reread.capabilities, { read: true, write: true, execute: false, privileged_execute: false }, `the toggles are unchanged ${stage}`);
        assert.deepEqual(reread.writable_globs, ["e2e/test.env"], `write scope is not broadened ${stage}`);
        assert.deepEqual(reread.allow_globs, ["e2e/test.env"]);
        await setProject(ctx, client.id, reread);
      }
      await setProject(ctx, client.id, readOnly);
      assert.deepEqual((await storedProject(ctx, client.id, "p")).capabilities, readOnly.capabilities, "the test policy is restored");
    },
  },
  {
    id: "exact-filename-find",
    regression: "Task #222: find with an exact filename returns that file, an exact no-match is an empty result, and glob and substring lookups are unchanged; none answers INTERNAL",
    async run(ctx) {
      const client = await enrol(ctx, "find");
      const root = path.join(client.anchor, "project");
      mkdirSync(path.join(root, "docs"), { recursive: true });
      writeFileSync(path.join(root, "README.md"), "# readme\n");
      writeFileSync(path.join(root, "docs", "Guide.md"), "# guide\n");
      await setProject(ctx, client.id, { project_id: "p", physical_root: root, capabilities: { read: true, write: false, execute: false, privileged_execute: false } });
      await ctx.until("the project applied", async () => (await clientRow(ctx, client.id))?.policy_refusal === null && Array.isArray(await client.list("p")));
      assert.deepEqual(await client.find("p", "README.md"), ["README.md"], "an exact existing filename finds that file");
      assert.deepEqual(await client.find("p", "NOT-HERE.md"), [], "an exact no-match is an empty result, not an error");
      assert.deepEqual(await client.find("p", "*.md"), ["docs/Guide.md", "README.md"], "glob behavior is unchanged");
      assert.deepEqual(await client.find("p", "guide"), ["docs/Guide.md"], "substring lookup stays case-insensitive");
    },
  },
  {
    id: "multi-repo-git-read",
    regression: "Task #269: a project root holding two nested repositories answered git_read with NOT_FOUND; repo now targets each one, an omitted repo names the targets and picks none, and a root repository needs no repo",
    async run(ctx) {
      const client = await enrol(ctx, "gitrepos");
      const multi = path.join(client.anchor, "multi");
      commitRepo(path.join(multi, "repo-b"), "in repo-b");
      commitRepo(path.join(multi, "repo-a"), "in repo-a");
      const single = path.join(client.anchor, "single");
      commitRepo(single, "in root");
      const read = { read: true, write: false, execute: false, privileged_execute: false };
      await setProject(ctx, client.id, { project_id: "multi", physical_root: multi, capabilities: read });
      await setProject(ctx, client.id, { project_id: "single", physical_root: single, capabilities: read });
      await ctx.until("both projects applied", async () => (await clientRow(ctx, client.id))?.policy_refusal === null && Array.isArray(await client.list("multi")) && Array.isArray(await client.list("single")));
      const subject = (r: Untrusted): unknown => (r.action === "log" ? r.commits[0]?.subject : r);
      for (const repo of ["repo-a", "repo-b"]) {
        assert.equal(subject(await client.gitRead("multi", { action: "log" }, repo)), `in ${repo}`, `repo selects ${repo}`);
        for (const git of [{ action: "status" }, { action: "diff" }, { action: "show", rev: "HEAD" }] as const) assert.equal(((await client.gitRead("multi", git, repo)) as Untrusted).action, git.action, `${repo} ${git.action}`);
      }
      const ambiguous = await client.gitRead("multi", { action: "status" });
      assert.equal((ambiguous as { code?: string }).code, "INVALID_ARGUMENT", "an omitted repo on a multi-repository root picks none");
      assert.match((ambiguous as { message: string }).message, /choose one with repo: repo-a, repo-b$/, "the refusal names the targets, sorted");
      assert.equal(subject(await client.gitRead("single", { action: "log" })), "in root", "a root repository needs no repo");
    },
  },
];
