// SSH view mock: visual contract only. No credential persistence, validation call or SSH execution is wired yet.
export const SSH_CSS = `
.ssh-top{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--gap)}
.ssh-form{display:grid;grid-template-columns:minmax(12rem,1.4fr) minmax(10rem,1fr) minmax(10rem,1fr);gap:var(--sp-3)}
.ssh-checks{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--sp-3)}
@container (max-width:60rem){.ssh-top,.ssh-form,.ssh-checks{grid-template-columns:minmax(0,1fr)}}
`;

export const SSH_JS = `
async function renderSsh(view) {
  let enabled = false;
  const body = UI.el("div", { className: "stack" });

  function draw() {
    const rotate = UI.button("Rotate Key", { icon: "refresh", onClick: () => say("saved", "Mock only · rotation is not wired yet") });
    rotate.disabled = !enabled;

    const status = UI.card({ icon: "shield", title: "SSH Access", subtitle: enabled ? "Enabled · credentials can be added and validated." : "Disabled · no SSH credentials are available to REACH.", children: [
      UI.row({ icon: "server", title: "Global SSH access", detail: "Available to REACH as a platform capability, not tied to a project.", aside: UI.toggle("", enabled, (next) => { enabled = next; draw(); }, "Enable SSH") })
    ] });

    const encryption = UI.card({ icon: "shield", title: "Credential Encryption", subtitle: enabled ? "Encryption key created automatically when SSH is enabled." : "The encryption key will be created automatically on first enable.", children: [
      UI.row({ icon: "check-circle", tone: enabled ? "ok" : undefined, title: "Master key", detail: enabled ? "Stored outside the database in reach-private." : "Not created yet.", aside: enabled ? UI.pill("Ready", "ok", "check") : UI.pill("Not created") }),
      UI.el("div", { className: "actions" }, rotate)
    ] });

    const cards = UI.el("div", { className: "ssh-top" }, status, encryption);
    if (!enabled) {
      body.replaceChildren(cards, UI.card({ icon: "info", title: "SSH is disabled", subtitle: "Enable SSH above to add and validate a connection.", children: [] }));
      return;
    }

    const host = UI.input({ placeholder: "192.168.1.100 or host.lab" });
    const user = UI.input({ placeholder: "username" });
    const password = UI.input({ type: "password", placeholder: "Password" });
    const add = UI.button("Add Connection", { icon: "check", onClick: () => {} });
    add.disabled = true;
    const testConnection = UI.button("Test Connection", { icon: "pulse", variant: "primary", onClick: () => say("saved", "Mock only · validation is not wired yet") });

    const form = UI.card({ icon: "server", title: "Add SSH Connection", subtitle: "Credentials are tested before they can be saved.", children: [
      UI.el("div", { className: "ssh-form" },
        UI.field("Host", host),
        UI.field("Username", user),
        UI.field("Password", password)),
      UI.el("div", { className: "ssh-checks" },
        UI.row({ icon: "wifi", title: "SSH login", detail: "Normal SSH session must succeed.", aside: UI.pill("Not tested") }),
        UI.row({ icon: "shield", title: "sudo access", detail: "sudo must succeed before the connection is accepted.", aside: UI.pill("Not tested") })),
      UI.el("div", { className: "actions" }, testConnection, add)
    ] });

    const saved = UI.card({ icon: "server", title: "Saved Connections", subtitle: "Only validated connections will appear here.", children: [
      UI.unavailable("No SSH connections configured")
    ] });
    body.replaceChildren(cards, form, saved);
  }

  view.replaceChildren(body);
  draw();
}
`;
