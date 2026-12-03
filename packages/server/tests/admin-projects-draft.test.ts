// Task #240: the Projects view is executed against a minimal DOM, so the draft lifecycle is proven by behaviour.
import { test } from "node:test";
import { ROUTES_JS } from "../src/admin-routes.ts";
import assert from "node:assert/strict";
import { PROJECTS_JS } from "../src/admin-ui/projects.ts";

type Handler = (value?: string) => unknown;
interface Config { clients: { client_id: string; enabled: boolean; projects: Record<string, unknown>[] }[] }

async function openProjects(stored: Config) {
  const puts: Config[] = [];
  const buttons = new Map<string, Handler>();
  const inputs = new Map<string, Handler>();
  const pressed = new Map<string, boolean>();
  let refusal = false;
  let staleNext = false;
  const sentRevisions: unknown[] = [];
  let revision = 1;
  let refresh: () => Promise<void> = async () => {};
  let saveTimer: (() => Promise<unknown>) | undefined;
  const node = () => ({ dataset: {}, append() {}, replaceChildren() {}, contains: () => false });
  const kit: Record<string, unknown> = {
    button: (label: string, o: { onClick: Handler }) => { buttons.set(label, o.onClick); return node(); },
    iconButton: (_icon: string, title: string, onClick: Handler) => { buttons.set(title, onClick); return node(); },
    input: (o: { placeholder: string; onInput: Handler }) => { inputs.set(o.placeholder, o.onInput); return node(); },
    toggle: (label: string, _on: boolean, onChange: Handler) => { if (label) buttons.set(label, (v) => onChange(v)); return node(); },
    drawer: (o: { onClose: Handler }) => { buttons.set("Close", o.onClose); return node(); },
    pillToggle: (label: string, on: boolean, onClick: (next: boolean) => void) => { pressed.set(label, on); buttons.set(label, () => onClick(!on)); return node(); },
    // Rows are rebuilt on every draw, so the controls of removed rows are forgotten.
    redraw: () => {},
  };
  const UI = new Proxy(kit, { get: (target, name: string) => target[name] ?? node });
  // The Server's answer shapes: a GET is the view, a successful PUT echoes it under `config` (with its new revision).
  const api = async (method: string, _path: string, body?: Config): Promise<{ ok: boolean; status: number; json: unknown }> => {
    if (method === "PUT") sentRevisions.push((body as { revision?: unknown }).revision);
    if (method === "PUT" && staleNext) { staleNext = false; return { ok: false, status: 409, json: { ok: false, stale: true, problems: ["the configuration changed since it was read: reload it and edit again"] } }; }
    if (method === "PUT" && refusal) return { ok: false, status: 422, json: structuredClone(stored) };
    if (method === "PUT") { revision++; const sent = structuredClone(body!) as Config & { revision?: string }; delete sent.revision; puts.push(sent); stored = sent; return { ok: true, status: 200, json: { config: { ...structuredClone(stored), revision: `r${revision}` } } }; }
    return { ok: true, status: 200, json: { ...structuredClone(stored), revision: `r${revision}` } };
  };
  const scope = {
    UI, api, say: () => {}, clock: () => "", autosaveDebounceMs: 0, confirm: () => true,
    every: (fn: () => Promise<void>) => { refresh = fn; },
    renderProposals: () => ({ refresh: () => {} }),
    document: { body: node(), activeElement: null },
    setTimeout: (fn: () => Promise<unknown>) => { saveTimer = fn; return 1; },
    clearTimeout: () => { saveTimer = undefined; },
  };
  const render = new Function(...Object.keys(scope), `${ROUTES_JS}${PROJECTS_JS}; return renderProjects;`)(...Object.values(scope)) as (view: unknown) => Promise<void>;
  await render(node());
  const click = (label: string, value?: boolean) => { const handler = buttons.get(label); assert.ok(handler, `control ${label}`); return handler(value as unknown as string); };
  const type = (placeholder: string, value: string) => { const handler = inputs.get(placeholder); assert.ok(handler, `field ${placeholder}`); handler(value); };
  return {
    puts, click, type, refresh: () => refresh(), pressed,
    refuse: () => { refusal = true; },
    staleOnce: () => { staleNext = true; },
    sentRevisions,
    autosave: async () => { const run = saveTimer; saveTimer = undefined; await run?.(); },
    pending: () => saveTimer !== undefined,
    // A redraw of the table reveals whether the draft row still exists.
    redrawnFields: () => { inputs.clear(); buttons.clear(); },
    external: (next: Config) => { stored = next; },
  };
}

const empty = (): Config => ({ clients: [{ client_id: "windows", enabled: true, projects: [] }] });

test("a first-project draft survives the periodic refresh, is withheld while incomplete and is saved once complete", async () => {
  const view = await openProjects(empty());
  view.click("Add project");
  await view.refresh();
  view.type("project-id", "docs");
  await view.autosave();
  assert.deepEqual(view.puts.map((p) => p.clients[0]!.projects), [[]], "the incomplete draft is never sent");
  await view.refresh();
  view.type("/absolute/path/on/the/client", "C:/work/docs");
  await view.autosave();
  assert.deepEqual(view.puts.at(-1)!.clients[0]!.projects, [{ project_id: "docs", physical_root: "C:/work/docs", capabilities: { read: true, write: false, execute: false, privileged_execute: false } }]);
});

test("removing a draft sends nothing and lets the refresh show the Server state again", async () => {
  const view = await openProjects(empty());
  view.click("Add project");
  view.click("Remove this project");
  assert.equal(view.pending(), false);
  assert.equal(view.puts.length, 0);
  view.external({ clients: [{ client_id: "windows", enabled: true, projects: [{ project_id: "other", physical_root: "/srv", capabilities: { read: true } }] }] });
  view.redrawnFields();
  await view.refresh();
  view.click("Remove this project");
  await view.autosave();
  assert.deepEqual(view.puts.at(-1)!.clients[0]!.projects, [], "removing a stored project is saved");
});

const stored = (): Config => ({ clients: [{ client_id: "windows", enabled: true, projects: [{ project_id: "docs", physical_root: "C:/work", capabilities: { read: true, write: false, execute: false } }] }] });

test("policy pills: each click changes only its own capability, autosaves and survives a refresh", async () => {
  const view = await openProjects(stored());
  assert.deepEqual([...view.pressed], [["Read", true], ["Write", false], ["Execute", false], ["Privileged", false]], "all four are always shown; a stored policy without Privileged shows it off");
  const expected: Record<string, boolean> = { read: true, write: false, execute: false };
  for (const [label, name] of [["Write", "write"], ["Execute", "execute"], ["Privileged", "privileged_execute"], ["Read", "read"]] as const) {
    expected[name] = !expected[name];
    view.click(label);
    await view.autosave();
    assert.deepEqual(view.puts.at(-1)!.clients[0]!.projects[0]!["capabilities"], expected);
    await view.refresh();
    assert.equal(view.pressed.get(label), expected[name]);
  }
});

test("policy pills: a refused save goes back to the Server state", async () => {
  const view = await openProjects(stored());
  view.refuse();
  view.click("Execute");
  assert.equal(view.pressed.get("Execute"), true);
  await view.autosave();
  assert.equal(view.pressed.get("Execute"), false);
});

test("drawer: a refresh while it is open cannot replace the project being edited", async () => {
  const fresh = await openProjects(stored());
  fresh.click("Edit access and permissions");
  const other = stored();
  other.clients[0]!.projects[0]!["physical_root"] = "C:/elsewhere";
  fresh.external(other);
  await fresh.refresh();
  fresh.type("project-id", "papers");
  assert.equal(fresh.puts.length, 0, "nothing is sent before the debounce");
  await fresh.autosave();
  assert.equal(fresh.puts.at(-1)!.clients[0]!.projects[0]!["physical_root"], "C:/work");
  await fresh.refresh();
  fresh.type("project-id", "notes");
  await fresh.autosave();
  assert.equal(fresh.puts.at(-1)!.clients[0]!.projects[0]!["project_id"], "notes", "a later edit still reaches the same project");
});

test("drawer: name, root and rules autosave; closing keeps a pending edit and the refresh resumes afterwards", async () => {
  const view = await openProjects(stored());
  view.click("Edit access and permissions");
  view.type("project-id", "papers");
  view.type("/absolute/path/on/the/client", "C:/papers");
  view.click("Add rule");
  view.type("temp/** or docs/readme.md", "secret/**");
  view.click("Close");
  await view.autosave();
  assert.deepEqual(view.puts.at(-1)!.clients[0]!.projects, [{ project_id: "papers", physical_root: "C:/papers", capabilities: { read: true, write: false, execute: false }, deny_globs: ["secret/**"] }]);
  view.external(stored());
  view.redrawnFields();
  await view.refresh();
  view.click("Remove this project");
  await view.autosave();
  assert.deepEqual(view.puts.at(-1)!.clients[0]!.projects, []);
});

// Issue #287: each autosave carries the revision its snapshot was read at; a 409 reloads the Server state and never replays the stale snapshot.
test("revision: an autosave sends the snapshot's revision, adopts the new one, and a stale 409 reloads without replaying", async () => {
  const view = await openProjects(stored());
  view.click("Write");
  await view.autosave();
  view.click("Execute");
  await view.autosave();
  assert.deepEqual(view.sentRevisions, ["r1", "r2"], "the first save sends the loaded revision, the next one the revision the Server returned");
  const newer = stored();
  (newer.clients[0] as { display_name?: string }).display_name = "Renamed elsewhere";
  view.external(newer);
  view.staleOnce();
  view.click("Read");
  await view.autosave();
  assert.equal(view.sentRevisions.length, 3, "the stale save was sent once");
  assert.equal(view.pending(), false, "and no retry of the stale snapshot is scheduled");
  assert.equal(view.pressed.get("Read"), true, "the table shows the Server's state again, not the refused edit");
  assert.equal(view.puts.length, 2, "nothing stale was stored");
});
