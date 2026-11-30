// Task #240: the Projects view is executed against a minimal DOM, so the draft lifecycle is proven by behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PROJECTS_JS } from "../src/admin-ui/projects.ts";

type Handler = (value?: string) => unknown;
interface Config { clients: { client_id: string; enabled: boolean; projects: Record<string, unknown>[] }[] }

async function openProjects(stored: Config) {
  const puts: Config[] = [];
  const buttons = new Map<string, Handler>();
  const inputs = new Map<string, Handler>();
  let refresh: () => Promise<void> = async () => {};
  let saveTimer: (() => Promise<unknown>) | undefined;
  const node = () => ({ dataset: {}, append() {}, replaceChildren() {}, contains: () => false });
  const kit: Record<string, unknown> = {
    button: (label: string, o: { onClick: Handler }) => { buttons.set(label, o.onClick); return node(); },
    iconButton: (_icon: string, title: string, onClick: Handler) => { buttons.set(title, onClick); return node(); },
    input: (o: { placeholder: string; onInput: Handler }) => { inputs.set(o.placeholder, o.onInput); return node(); },
    // Rows are rebuilt on every draw, so the controls of removed rows are forgotten.
    redraw: () => {},
  };
  const UI = new Proxy(kit, { get: (target, name: string) => target[name] ?? node });
  const api = async (method: string, _path: string, body?: Config): Promise<{ ok: boolean; json: Config }> => {
    if (method === "PUT") { const sent: Config = structuredClone(body!); puts.push(sent); stored = sent; }
    return { ok: true, json: structuredClone(stored) };
  };
  const scope = {
    UI, api, say: () => {}, clock: () => "", autosaveDebounceMs: 0, confirm: () => true,
    every: (fn: () => Promise<void>) => { refresh = fn; },
    renderProposals: () => ({ refresh: () => {} }),
    document: { body: node(), activeElement: null },
    setTimeout: (fn: () => Promise<unknown>) => { saveTimer = fn; return 1; },
    clearTimeout: () => { saveTimer = undefined; },
  };
  const render = new Function(...Object.keys(scope), `${PROJECTS_JS}; return renderProjects;`)(...Object.values(scope)) as (view: unknown) => Promise<void>;
  await render(node());
  const click = (label: string) => { const handler = buttons.get(label); assert.ok(handler, `control ${label}`); return handler(); };
  const type = (placeholder: string, value: string) => { const handler = inputs.get(placeholder); assert.ok(handler, `field ${placeholder}`); handler(value); };
  return {
    puts, click, type, refresh: () => refresh(),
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
  assert.deepEqual(view.puts.at(-1)!.clients[0]!.projects, [{ project_id: "docs", physical_root: "C:/work/docs", capabilities: { read: true, write: false, execute: false } }]);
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
