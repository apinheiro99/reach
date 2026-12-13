// SSH administration: global enablement, credential test/add and per-connection Access/Sudo policy.
// SSH network traffic originates at the REACH Server and targets the configured host directly; HTTP reverse proxies only carry this Admin API.
export const SSH_CSS = `
.ssh-top{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--gap)}
.ssh-form{display:grid;grid-template-columns:minmax(12rem,1.4fr) minmax(10rem,1fr) minmax(10rem,1fr);gap:var(--sp-3)}
.ssh-result{min-height:1.4rem;color:var(--c-muted);font-size:var(--fs-sm)}
@container (max-width:60rem){.ssh-top,.ssh-form{grid-template-columns:minmax(0,1fr)}}
`;

export const SSH_JS = `
async function renderSsh(view) {
  const body = UI.el("div", { className: "stack" });
  view.replaceChildren(body);

  const sshApi = (suffix = "") => ROUTES.ssh + suffix;
  const connectionApi = (id) => sshApi("/connections/") + encodeURIComponent(id);

  async function load() {
    const r = await api("GET", sshApi());
    if (!r.ok) { body.replaceChildren(UI.unavailable("The Server did not answer")); return; }
    draw(r.json);
  }

  async function setGlobal(enabled) {
    say("saving", "Saving…");
    const r = await api("PUT", sshApi(), { enabled });
    if (!r.ok) { say("error", "SSH setting was not saved"); return; }
    say("saved", "Saved · " + clock());
    draw(r.json);
  }

  async function setConnection(id, patch) {
    say("saving", "Saving…");
    const r = await api("PUT", connectionApi(id), patch);
    if (!r.ok) { say("error", "Connection setting was not saved"); return; }
    say("saved", "Saved · " + clock());
    draw(r.json);
  }

  async function rotate() {
    if (!confirm("Rotate the SSH credential encryption key now? Saved credentials will be re-encrypted automatically.")) return;
    say("saving", "Rotating…");
    const r = await api("POST", sshApi("/rotate"));
    if (!r.ok) { say("error", "Key rotation failed"); return; }
    say("saved", "Key rotated · " + clock());
    draw(r.json);
  }

  function draw(state) {
    const rotateButton = UI.button("Rotate Key", { icon: "refresh", onClick: rotate });
    rotateButton.disabled = !state.enabled || !state.key_ready;

    const status = UI.card({ icon: "shield", title: "SSH Access", subtitle: state.enabled ? "Enabled · REACH may use saved SSH connections." : "Disabled · no SSH connection can be used.", children: [
      UI.row({ icon: "server", title: "Global SSH access", detail: "SSH originates from the REACH Server to the configured host. Reverse proxies do not change the SSH destination.", aside: UI.toggle("", state.enabled, setGlobal, "Enable SSH") })
    ] });

    const encryption = UI.card({ icon: "shield", title: "Credential Encryption", subtitle: state.key_ready ? "AES-256-GCM key stored in the REACH private state." : "A key is created automatically the first time SSH is enabled.", children: [
      UI.row({ icon: "check-circle", tone: state.key_ready ? "ok" : undefined, title: "Master key", detail: state.key_ready ? "Ready" : "Not created yet", aside: state.key_ready ? UI.pill("Ready", "ok", "check") : UI.pill("Not created") }),
      UI.el("div", { className: "actions" }, rotateButton)
    ] });

    const top = UI.el("div", { className: "ssh-top" }, status, encryption);
    if (!state.enabled) {
      body.replaceChildren(top, UI.card({ icon: "info", title: "SSH is disabled", subtitle: "Enable SSH above to add and use connections.", children: [] }));
      return;
    }

    const host = UI.input({ placeholder: "ssh.example.com" });
    const username = UI.input({ placeholder: "username" });
    const credential = UI.input({ type: "password", placeholder: "Password" });
    const result = UI.el("div", { className: "ssh-result", textContent: "Not tested" });

    const payload = () => ({ host: host.value.trim(), username: username.value.trim(), credential: credential.value });
    const valid = () => payload().host && payload().username && payload().credential;

    async function testConnection() {
      if (!valid()) { result.textContent = "Host, username and password are required."; return false; }
      result.textContent = "Testing…";
      const r = await api("POST", sshApi("/test"), payload());
      result.textContent = r.ok ? "Connection successful." : "Connection failed. Nothing was saved.";
      return r.ok;
    }

    async function addConnection() {
      if (!valid()) { result.textContent = "Host, username and password are required."; return; }
      result.textContent = "Testing before save…";
      const r = await api("POST", sshApi("/connections"), payload());
      if (!r.ok) { result.textContent = "Connection failed. Nothing was saved."; return; }
      credential.value = "";
      say("saved", "Connection added · " + clock());
      draw(r.json);
    }

    const form = UI.card({ icon: "server", title: "Add SSH Connection", subtitle: "Add Connection always tests the credentials first; a failed test is never saved.", children: [
      UI.el("div", { className: "ssh-form" }, UI.field("Host", host), UI.field("Username", username), UI.field("Password", credential)),
      result,
      UI.el("div", { className: "actions" },
        UI.button("Test Connection", { icon: "pulse", onClick: testConnection }),
        UI.button("Add Connection", { icon: "plus", variant: "primary", onClick: addConnection }))
    ] });

    const rows = state.connections.map((item) => [
      UI.identity({ icon: "server", title: item.host, subtitle: item.username }),
      UI.toggle("", item.enabled, (on) => setConnection(item.id, { enabled: on }), "Access for " + item.host),
      UI.pillToggle("Sudo", item.sudo, (on) => setConnection(item.id, { sudo: on }), "Sudo for " + item.host)
    ]);
    const saved = UI.card({ icon: "server", title: "Saved Connections", subtitle: "SSH access is implicit. Access controls whether the connection may be used; Sudo allows privileged SSH commands.", variant: "table", children: [
      state.connections.length ? UI.table(["Connection", "Access", "Policy"], rows) : UI.unavailable("No SSH connections configured")
    ] });

    body.replaceChildren(top, form, saved);
  }

  await load();
}
`;
