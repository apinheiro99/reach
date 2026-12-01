// The Logs view: six counters, a search with source and severity filters and an explicit Refresh, over the events /admin/api/logs reads from the
// existing operational log and audit trail. The counters describe the events the Server returned (not the filtered rows). There is no tunnel
// source because nothing logs tunnel events. Refresh is automatic on the shell's one poller; the button just asks again.
export const LOGS_CSS = `
.lg-time{white-space:nowrap;color:var(--c-muted)}
.lg-source{display:flex;align-items:center;gap:var(--sp-2);white-space:nowrap}
.lg-source .icon{width:1.1rem;height:1.1rem;color:var(--c-accent)}
.lg-details{color:var(--c-muted)}
.lg-client-id{display:block;color:var(--c-muted)}
.lg-empty{padding:var(--sp-5);text-align:center}
`;

export const LOGS_JS = `
const SEVERITY_PILL = { success: ["Success", "ok", "check"], info: ["Info", "accent", "info"], warning: ["Warning", "warn", "alert"], error: ["Error", "bad", "ban"] };
const SOURCES = [["all", "All Sources"], ["server", "Server"], ["client", "Client"], ["audit", "Audit"]];
const SOURCE_BADGE = { server: ["server", "Server"], client: ["users", "Client"], audit: ["shield", "Audit"] };
const SEVERITIES = [["all", "All Severities"], ["success", "Success"], ["info", "Info"], ["warning", "Warning"], ["error", "Error"]];

async function renderLogs(view) {
  const ui = { search: "", source: "all", severity: "all", events: null, truncated: false, window: null };
  const windowNote = UI.el("p", { className: "hint" });
  const stats = UI.el("div", {});
  const tableHost = UI.el("div", {});
  const refresh = UI.button("Refresh", { icon: "refresh", onClick: () => load() });
  const rawHost = UI.el("div", {});
  const rawButton = UI.button("Raw Logs", { icon: "file", onClick: () => openRaw() });
  view.replaceChildren(stats, windowNote, UI.toolbar(
    UI.search({ id: "log-search", placeholder: "Search logs by event, client, project or details…", onInput: (v) => { ui.search = v.trim().toLowerCase(); draw(); } }),
    UI.select(SOURCES, "all", (v) => { ui.source = v; draw(); }),
    UI.select(SEVERITIES, "all", (v) => { ui.severity = v; draw(); }),
    refresh, rawButton), tableHost, rawHost);

  const matches = (e) => (ui.source === "all" || e.source === ui.source) && (ui.severity === "all" || e.severity === ui.severity)
    && (!ui.search || [e.event, e.client_name, e.client, e.project, e.details].some((v) => (v || "").toLowerCase().includes(ui.search)));

  const row = (e) => {
    const [label, tone, icon] = SEVERITY_PILL[e.severity];
    const [sourceIcon, sourceLabel] = SOURCE_BADGE[e.source];
    const client = e.client_name
      ? UI.el("span", {}, e.client_name, UI.el("span", { className: "lg-client-id", textContent: e.client }))
      : e.client || "—";
    return [UI.el("span", { className: "lg-time", textContent: new Date(e.time).toLocaleString([], { hour12: false }) }),
      UI.el("span", { className: "lg-source" }, UI.icon(sourceIcon), sourceLabel),
      UI.pill(label, tone, icon), e.event, client, UI.el("span", { className: "lg-details", textContent: e.details })];
  };

  function draw() {
    if (!ui.events) return;
    const all = ui.events;
    const n = (f) => all.filter(f).length;
    stats.replaceChildren(UI.stats([
      UI.stat({ icon: "layers", value: all.length, label: ui.truncated ? "Latest " + all.length + " Events" : "Total Events" }),
      UI.stat({ icon: "alert", value: n((e) => e.severity === "warning"), label: "Warnings", tone: "warn" }),
      UI.stat({ icon: "ban", value: n((e) => e.severity === "error"), label: "Errors", tone: "bad" }),
      UI.stat({ icon: "users", value: n((e) => e.source === "client"), label: "Client Events" }),
      UI.stat({ icon: "server", value: n((e) => e.source === "server"), label: "Server Events" }),
      UI.stat({ icon: "shield", value: n((e) => e.source === "audit"), label: "Audit Events" })]));
    const span = ui.window && ui.window.oldest ? " from " + new Date(ui.window.oldest).toLocaleString([], { hour12: false }) + " to " + new Date(ui.window.newest).toLocaleString([], { hour12: false }) : "";
    windowNote.textContent = ui.truncated
      ? "Showing only the latest " + all.length + " events" + span + ". Every counter above describes this window, not the full log."
      : all.length ? "All " + all.length + " retained events" + span + "." : "";
    const shown = all.filter(matches);
    UI.redraw(tableHost, UI.card({ variant: "table", children: [shown.length
      ? UI.table(["Time", "Source", "Severity", "Event", "Client", "Details"], shown.map(row))
      : UI.el("div", { className: "lg-empty" }, UI.unavailable(all.length ? "No event matches these filters" : "No event has been logged yet"))] }));
  }

  // Raw Logs: read-only, on demand. The list loads when the panel opens and a file loads when it is selected; nothing here polls, and the
  // file text only ever goes through textContent.
  async function openRaw() {
    const list = UI.el("div", {});
    const content = UI.el("pre", { className: "json-view", textContent: "Select a file to read it." });
    const link = UI.el("a", { className: "hint", target: "_blank", rel: "noopener noreferrer" });
    rawHost.replaceChildren(UI.drawer({ icon: "file", title: "Raw Logs", subtitle: "Retained log files exactly as written. Read-only; a file loads only when you select it.", onClose: () => rawHost.replaceChildren(), children: [list, link, content] }));
    const r = await api("GET", "/admin/api/logs/raw");
    if (!r.ok) { list.replaceChildren(UI.unavailable("The Server did not answer")); return; }
    const select = async (f) => {
      const url = "/admin/api/logs/raw/" + encodeURIComponent(f.name);
      content.textContent = "Loading…";
      const t = await apiText(url);
      content.textContent = t.ok ? t.text : "The Server could not read this file.";
      link.href = url;
      link.textContent = "Open raw in a new tab: " + f.name + (f.size > r.json.max_bytes ? " (the last " + r.json.max_bytes + " bytes of " + f.size + ")" : "");
    };
    list.replaceChildren(...(r.json.files.length ? r.json.files.map((f) => UI.button(f.name + " · " + f.kind + " · " + f.size + " bytes · " + new Date(f.modified).toLocaleString([], { hour12: false }), { icon: "file", onClick: () => select(f) })) : [UI.unavailable("No retained log file")]));
  }

  async function load() {
    const r = await api("GET", "/admin/api/logs");
    if (!r.ok) { say("error", "The Server did not answer"); return; }
    ui.events = r.json.events;
    ui.truncated = r.json.truncated;
    ui.window = r.json.window;
    draw();
  }

  await load();
  every(load);
}
`;
