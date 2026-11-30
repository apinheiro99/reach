// The Projects view: six counters, a search and Client filter, and one row per Client project (Client, Project, Root Path, Policy,
// Access), built only from UI.* components. The Server owns validity: every table edit is autosaved (~500 ms) and the access drawer saves on Save changes, through the one
// config endpoint and the Server's refusal is shown as it is. Access reuses the Clients lifecycle endpoint; the view never touches a key.
export const PROJECTS_CSS = `
.pj-root{position:relative;display:flex;align-items:center;min-width:14rem}
.pj-root .icon{position:absolute;left:var(--sp-3);width:1.1rem;height:1.1rem;color:var(--c-accent);pointer-events:none}
.pj-root .input{padding-left:2.4rem;border-radius:var(--radius-control)}
.pj-actions{display:flex;align-items:center;gap:var(--sp-2)}
.pj-empty{padding:var(--sp-5);text-align:center}
`;

// The pure mapping between the one canonical policy object and the drawer's draft. No second policy model: capabilities are edited
// as they are stored, and a rule is a view of writable_globs (Writable), deny_globs (Deny) or allow_globs (Allow).
// `restricted` keeps a stored allowlist an allowlist, so removing its last rule never widens writing to the whole root.
export const ACCESS_RULES_JS = `
const rulesOf = (p) => ({
  capabilities: { ...p.capabilities },
  restricted: p.writable_globs !== undefined,
  rules: [...(p.writable_globs || []).map((path) => ({ path, perm: "write" })), ...(p.deny_globs || []).map((path) => ({ path, perm: "deny" })), ...(p.allow_globs || []).map((path) => ({ path, perm: "allow" }))],
});
// Turning Write off discards the writable paths: turning it on again never revives them.
const setCapability = (draft, name, on) => {
  draft.capabilities[name] = on;
  if (name === "write" && !on) { draft.restricted = false; draft.rules = draft.rules.filter((r) => r.perm !== "write"); }
};
const globsOf = (rules, perm) => [...new Set(rules.filter((r) => r.perm === perm).map((r) => r.path.trim()).filter(Boolean))];
const policyOf = (p, name, root, { capabilities, restricted, rules }) => {
  const { writable_globs, deny_globs, allow_globs, ...rest } = p;
  const writes = globsOf(rules, "write"), denies = globsOf(rules, "deny"), allows = globsOf(rules, "allow");
  return { ...rest, project_id: name.trim(), physical_root: root.trim(), capabilities: { ...capabilities },
    ...(capabilities.write && (restricted || writes.length) ? { writable_globs: writes } : {}),
    ...(denies.length ? { deny_globs: denies } : {}),
    ...(allows.length ? { allow_globs: allows } : {}) };
};
const newPolicy = () => ({ project_id: "", physical_root: "", capabilities: { read: true, write: false, execute: false } });
const CAPABILITIES = [["read", "Read"], ["write", "Write"], ["execute", "Execute"]];
const grantedOf = (p) => CAPABILITIES.filter(([name]) => p.capabilities[name]).map(([name, label]) => (name === "write" && p.writable_globs ? "Write (listed paths)" : label));
// A UX warning only: the POSIX root or a Windows drive root. The Server stays the authority on whether a root is valid.
const isBroadRoot = (root) => /^(\\/+|[A-Za-z]:[\\\\/]*)$/.test(String(root).trim());
`;

export const PROJECTS_JS = ACCESS_RULES_JS + `
const RULE_PERMS = [["write", "Writable"], ["allow", "Allow"], ["deny", "Deny"]];
const statusOfClient = (c) => (c.enabled ? "enabled" : c.pending ? "pending" : "disabled");
// Only a brand-new draft that is still empty is held back. A persisted project is always sent, even with a cleared id or root, so the
// Server's canonical schema refuses it atomically instead of the replacement silently deleting it.
const filledProject = (p) => p.project_id.trim() !== "" && p.physical_root.trim() !== "";
const sendable = (p) => !p._draft || filledProject(p);

async function renderProjects(view) {
  let candidate = null;
  const ui = { data: null, search: "", client: "all", dirty: false, rev: 0, timer: null, confirmed: new Set() };
  const proposalHost = UI.el("div", {});
  const proposals = renderProposals(proposalHost, () => load(true));
  // While the drawer saves, its candidate stands in for the live project in what is checked and sent; nothing is applied until the Server accepts it.
  const live = (p) => (candidate && p === candidate.p ? candidate.next : p);
  const rootKey = (c, p) => c.client_id + "/" + p.project_id + "@" + p.physical_root.trim();
  const stats = UI.el("div", {});
  const tableHost = UI.el("div", {});
  const clientFilter = UI.el("div", {});
  const toolbar = UI.toolbar(
    UI.search({ id: "project-search", placeholder: "Search by client, project or root path…", onInput: (v) => { ui.search = v.trim().toLowerCase(); drawTable(); } }),
    clientFilter,
    UI.button("Add project", { icon: "plus", onClick: () => { const c = ui.data.clients.find((x) => x.client_id === ui.client) || ui.data.clients[0]; if (c) newProject(c); } }));
  view.replaceChildren(stats, proposalHost, toolbar, tableHost);

  const rows = () => ui.data.clients.flatMap((c) => (ui.client === "all" || ui.client === c.client_id ? (c.projects.length ? c.projects.map((p) => ({ c, p })) : [{ c, p: null }]) : []));
  const matches = ({ c, p }) => !ui.search || [c.display_name, c.client_id, p && p.project_id, p && p.physical_root].some((v) => (v || "").toLowerCase().includes(ui.search));

  function change() {
    ui.dirty = true; ui.rev++;
    say("editing", "Editing…");
    clearTimeout(ui.timer);
    ui.timer = setTimeout(save, autosaveDebounceMs);
  }

  async function save() {
    const rev = ui.rev;
    // A broad root is confirmed once, before anything is sent; cancelling reloads the Server state and emits no request. While a root field is
    // still being typed the check waits, because "/" is the first character of every absolute path.
    const broad = ui.data.clients.flatMap((c) => c.projects.map(live).filter(sendable).filter((p) => isBroadRoot(p.physical_root) && !ui.confirmed.has(rootKey(c, p))).map((p) => ({ c, p })));
    if (broad.length) {
      if (document.activeElement && document.activeElement.dataset && document.activeElement.dataset.root) { ui.timer = setTimeout(save, autosaveDebounceMs); return false; }
      if (!confirm("This grants the whole root (" + broad.map(({ p }) => p.physical_root.trim()).join(", ") + ") to the project. Every file under it becomes reachable, subject to the Access Rules. Continue?")) { if (!candidate) await load(true); say("saved", "Not applied · " + clock()); return false; }
      for (const { c, p } of broad) ui.confirmed.add(rootKey(c, p));
    }
    const clients = ui.data.clients.map((c) => ({ client_id: c.client_id, ...(c.display_name ? { display_name: c.display_name } : {}), enabled: c.enabled,
      projects: c.projects.map(live).filter(sendable).map(({ _draft, ...p }) => p) }));
    say("saving", "Saving…");
    const r = await api("PUT", "/admin/api/config", { clients });
    if (!r.ok) { say("error", "Not saved: " + (r.json.problems || ["unexpected error"]).join("; ")); return false; }
    if (rev === ui.rev) ui.dirty = false;
    for (const c of ui.data.clients) for (const p of c.projects) if (filledProject(p)) delete p._draft;
    say("saved", "Autosaved · " + clock());
    drawStats();
    return true;
  }

  async function setAccess(c, on) {
    if (ui.dirty) { clearTimeout(ui.timer); await save(); }
    say("saving", "Saving…");
    const r = await api("POST", "/admin/api/clients/" + encodeURIComponent(c.client_id) + (on ? "/enable" : "/disable"));
    if (r.ok) say("saved", (on ? "Enabled" : "Disabled") + " · " + clock());
    else say("error", "Not done: " + (r.json.problems || ["unexpected error"]).join("; "));
    await load(true);
  }

  const newProject = (c) => { c.projects.push({ ...newPolicy(), _draft: true }); drawTable(); };
  // A draft was never stored, so removing it sends nothing.
  const removeProject = (c, p) => { c.projects.splice(c.projects.indexOf(p), 1); drawTable(); if (!p._draft) change(); };
  const host = UI.el("div", {});
  document.body.append(host);

  // The access drawer edits an isolated draft of the one canonical policy (the explicit exception to autosave): nothing touches the project or the Server until Save changes.
  function openAccess(c, p) {
    const draft = { name: p.project_id, root: p.physical_root, tab: "access", ...rulesOf(p) };
    const close = () => { host.replaceChildren(); drawTable(); };
    const body = UI.el("div", { className: "stack" });
    const current = () => policyOf(p, draft.name, draft.root, draft);
    const tone = (perm) => (perm === "deny" ? "bad" : "ok");
    const commit = async () => {
      const { _draft, ...next } = current();
      candidate = { p, next };
      const saved = await save();
      candidate = null;
      if (!saved) return;
      for (const k of ["_draft", "writable_globs", "deny_globs", "allow_globs"]) delete p[k];
      Object.assign(p, next);
      close();
    };
    const pathBox = (value, onInput) => { const input = UI.input({ kind: "path", value, placeholder: "/absolute/path/on/the/client", onInput }); input.dataset.root = "1"; return UI.el("div", { className: "pj-root" }, UI.icon("folder"), input); };
    function accessTab() {
      const perms = draft.capabilities.write ? RULE_PERMS : RULE_PERMS.filter(([v]) => v !== "write");
      const switches = CAPABILITIES.map(([name, label]) => UI.toggle(label, draft.capabilities[name], (on) => { setCapability(draft, name, on); redraw(); }));
      const ruleRows = draft.rules.map((r, i) => {
        const perm = UI.select(perms, r.perm, (v) => { r.perm = v; perm.dataset.tone = tone(v); });
        perm.dataset.tone = tone(r.perm);
        const path = UI.el("div", { className: "rule-path" }, UI.icon("folder"), UI.input({ kind: "path", value: r.path, placeholder: "temp/** or docs/readme.md", onInput: (v) => { r.path = v; } }));
        return [String(i + 1), path, perm, UI.iconButton("trash", "Remove this rule", () => { draft.rules.splice(i, 1); redraw(); })];
      });
      return [
        UI.card({ title: "Project configuration", children: [UI.el("div", { className: "form-grid" }, UI.field("Project name", UI.input({ value: draft.name, placeholder: "project-id", onInput: (v) => { draft.name = v; } })), UI.field("Root (base path on the client)", pathBox(draft.root, (v) => { draft.root = v; }))), UI.el("div", { className: "actions" }, ...switches),
          UI.el("p", { className: "hint", textContent: "Each capability is granted on its own. Execute is stored only: command execution is not available yet." })] }),
        UI.card({ title: "Access rules", subtitle: "Exact files or globs relative to the root. The order of rules does not matter; the Server decides which rule applies (Deny, then Allow, then the built-in protections).", children: [
          UI.el("div", { className: "actions" }, UI.button("Add rule", { variant: "accent", icon: "plus", onClick: () => { draft.rules.push({ path: "", perm: "deny" }); redraw(); } })),
          ruleRows.length ? UI.table(["#", "Path (relative to root)", "Permission", "Actions"], ruleRows) : UI.unavailable("No rules: the capabilities apply to the whole project"),
          draft.restricted && !draft.rules.some((r) => r.perm === "write") ? UI.el("p", { className: "hint", textContent: "No writable path left: nothing can be written. Turn Write off and on to open the whole root." }) : ""] }),
        UI.card({ variant: "inset", icon: "info", title: "How it works", children: [UI.el("ul", { className: "info-list" },
          UI.el("li", { textContent: "Read covers the whole project root except Deny paths." }),
          UI.el("li", { textContent: "With Write on and no Writable rule the whole root is writable; Writable rules (temp/**, docs/**, .gitlab-ci.yml) limit writing to those paths." }),
          UI.el("li", { textContent: "Globs: ** crosses folders, * stays in one folder. An Allow rule explicitly opens a path the built-in protections would deny (for example .env); the .git store always stays closed." }),
          UI.el("li", { textContent: "Write actions (create, edit, delete) work inside the root; delete moves the file to .lixeira and never unlinks." }))] })];
    }
    const configTab = () => [UI.card({ title: "Canonical policy", subtitle: "The exact object the Client enforces (read-only view of what Save changes writes).", children: [UI.el("pre", { className: "json-view", textContent: JSON.stringify(current(), null, 2) })] })];
    const detailsTab = () => [UI.card({ title: "Details", children: [
      UI.row({ icon: "user", title: "Client", detail: c.display_name || c.client_id, aside: c.client_id }),
      UI.row({ icon: "box", title: "Project", detail: draft.name || "(new)" }),
      UI.row({ icon: "folder", title: "Root", detail: draft.root || "(not set)" }),
      UI.row({ icon: "shield", title: "Capabilities", detail: grantedOf(current()).join(", ") || "None" }),
      UI.row({ icon: "check-circle", title: "Rules", detail: draft.rules.filter((r) => r.perm === "write").length + " Writable, " + draft.rules.filter((r) => r.perm === "allow").length + " Allow, " + draft.rules.filter((r) => r.perm === "deny").length + " Deny" })] })];
    const TABS = [["access", "Access & Permissions", "shield"], ["config", "Configuration (JSON)", "code"], ["details", "Details", "info"]];
    function redraw() {
      body.replaceChildren(UI.tabs(TABS, draft.tab, (id) => { draft.tab = id; redraw(); }), ...(draft.tab === "config" ? configTab() : draft.tab === "details" ? detailsTab() : accessTab()));
    }
    redraw();
    host.replaceChildren(UI.drawer({ icon: "folder", title: "Project: " + (p.project_id || "new"), subtitle: "Client: " + (c.display_name || c.client_id), onClose: close, children: [body],
      footer: [UI.button("Cancel", { onClick: close }), UI.button("Save changes", { variant: "accent", onClick: commit })] }));
  }

  const row = ({ c, p }) => {
    const status = statusOfClient(c);
    const who = UI.identity({ badgeImageSrc: "/admin/assets/reach-logo.png", title: c.display_name || c.client_id, subtitle: c.client_id });
    const toggle = UI.toggle("", c.enabled, (on) => setAccess(c, on), "Client access: " + (c.display_name || c.client_id));
    toggle.title = c.enabled ? "Disable this client" : "Enable this client";
    const access = UI.el("div", { className: "pj-actions" }, toggle, status === "pending" ? UI.pill("Pending", "warn") : "");
    if (!p) return { tone: status === "pending" ? "warn" : undefined, cells: [who, UI.unavailable("No project yet"), "", "", access, UI.el("div", { className: "pj-actions" }, UI.iconButton("plus", "Add a project", () => newProject(c)))] };
    const id = UI.input({ value: p.project_id, placeholder: "project-id", onInput: (v) => { p.project_id = v.trim(); change(); } });
    const rootInput = UI.input({ kind: "path", value: p.physical_root, placeholder: "/absolute/path/on/the/client", onInput: (v) => { p.physical_root = v.trim(); change(); } });
    rootInput.dataset.root = "1";
    const root = UI.el("div", { className: "pj-root" }, UI.icon("folder"), rootInput);
    const granted = grantedOf(p);
    const policy = UI.el("div", { className: "pj-actions" }, ...(granted.length ? granted.map((label) => UI.pill(label)) : [UI.unavailable("No access")]));
    return {
      tone: status === "pending" ? "warn" : undefined,
      cells: [who, id, root, policy, access, UI.el("div", { className: "pj-actions" }, UI.iconButton("shield", "Edit access and permissions", () => openAccess(c, p)), UI.iconButton("trash", "Remove this project", () => removeProject(c, p)))],
    };
  };

  function drawStats() {
    const all = ui.data.clients.flatMap((c) => c.projects.filter(sendable).map((p) => ({ c, p })));
    const of = (status) => all.filter(({ c }) => statusOfClient(c) === status).length;
    stats.replaceChildren(UI.stats([
      UI.stat({ icon: "box", value: all.length, label: "Projects" }),
      UI.stat({ icon: "users", value: ui.data.clients.filter((c) => c.projects.length).length, label: "Mapped Clients" }),
      UI.stat({ icon: "database", value: new Set(all.map(({ p }) => p.physical_root)).size, label: "Roots", tone: "accent" }),
      UI.stat({ icon: "shield", value: all.filter(({ p }) => p.capabilities.write).length, label: "Read / Write", tone: "accent" }),
      UI.stat({ icon: "check-circle", value: of("enabled"), label: "Active", tone: "ok" }),
      UI.stat({ icon: "clock", value: of("pending"), label: "Pending Review", tone: "warn" })]));
  }

  function drawTable() {
    const shown = rows().filter(matches);
    UI.redraw(tableHost, UI.card({ variant: "table", children: [shown.length
      ? UI.table(["Client", "Project", "Root Path", "Policy", "Access", "Actions"], shown.map(row))
      : UI.el("div", { className: "pj-empty" }, UI.unavailable(ui.data.clients.length ? "No project matches this search" : "No client has registered yet"))] }));
  }

  function drawFilter() {
    clientFilter.replaceChildren(UI.select([["all", "All clients"], ...ui.data.clients.map((c) => [c.client_id, c.display_name || c.client_id])], ui.client, (v) => { ui.client = v; drawTable(); }));
  }

  // A refresh never replaces unsaved work: a pending edit, a draft not yet stored, or a field being typed in.
  const holdsUnsaved = () => ui.dirty || tableHost.contains(document.activeElement) || Boolean(ui.data && ui.data.clients.some((c) => c.projects.some((p) => p._draft)));

  async function load(force) {
    proposals.refresh();
    if (!force && holdsUnsaved()) return;
    const r = await api("GET", "/admin/api/config");
    if (!r.ok) { say("error", "The Server did not answer"); return; }
    // Checked again: a draft or an edit may have started while the request was in flight.
    if (!force && holdsUnsaved()) return;
    ui.data = r.json;
    ui.dirty = false;
    for (const c of ui.data.clients) for (const p of c.projects) if (isBroadRoot(p.physical_root)) ui.confirmed.add(rootKey(c, p));
    if (ui.client !== "all" && !ui.data.clients.some((c) => c.client_id === ui.client)) ui.client = "all";
    drawStats(); drawFilter(); drawTable();
  }

  await load(true);
  every(load);
}
`;
