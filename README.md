<div align="center">

<img src="docs/screens/07_logo_reach.png" alt="REACH" width="150">

# REACH MCP

**Remote Environment Access & Context Hub**

A governed MCP control plane for AI access to real Linux and Windows environments — filesystem, Git, command execution, privileged operations and encrypted SSH — with human-owned policy and deployment evidence.

[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable_HTTP-7C3AED)](https://modelcontextprotocol.io/)
[![Linux](https://img.shields.io/badge/Client-Linux-FCC624?logo=linux&logoColor=black)](#install-a-client)
[![Windows](https://img.shields.io/badge/Client-Windows-0078D4?logo=windows&logoColor=white)](#install-a-client)
[![Docker](https://img.shields.io/badge/Server-Docker-2496ED?logo=docker&logoColor=white)](#server-deployment)
[![GitLab CI](https://img.shields.io/badge/CI%2FCD-GitLab-FC6D26?logo=gitlab&logoColor=white)](#delivery-pipeline)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## Why REACH exists

AI agents are useful only when they can reach the environments where the work actually lives. Giving a model a generic shell or an unconstrained network path is easy; making that access **explicit, reviewable, bounded and operable** is the hard part.

REACH provides one MCP endpoint and two governed execution paths:

- **REACH Clients** connect outbound from Linux and Windows machines and expose only operator-approved projects/capabilities.
- **Saved SSH connections** let the Server reach selected hosts directly with encrypted credentials and an independent Access/Sudo policy.

The Server owns routing and policy. The Client still enforces host-local filesystem and execution invariants. AI can propose configuration changes, but a human approves them.

---

## What it can do

| Area | Capability |
|---|---|
| Filesystem | list, find, read, search, images, PDFs, controlled write/edit/remove |
| Git | typed read-only status, diff, log and show |
| Execute | bounded non-interactive commands on Linux and Windows |
| Privileged Execute | separately granted root/SYSTEM execution through an installer-owned broker |
| SSH | encrypted saved connections, Access toggle, optional Sudo and MCP ssh_exec |
| Identity | Client-owned Ed25519 keys, Pending → Enable, Disable, Retire, key rotation |
| Trust | Server Ed25519 identity and signed release metadata |
| Updates | manual or per-Client Auto Update, including WS/HTTP and WSS/HTTPS origins |
| Admin | seven-screen Web UI with autosave, runtime controls, logs and deployment facts |
| Reverse proxy | explicit trusted-proxy CIDRs for public install discovery |
| Delivery | STAGING gate + E2E + exact-artifact promotion + rollback evidence |

---

## Architecture

```mermaid
flowchart LR
    AI["🤖 ChatGPT / MCP client"]
    T["☁️ OpenAI Secure MCP Tunnel"]
    S["🔥 REACH Server"]
    A["👤 Admin UI"]
    L["🐧 Linux Client"]
    W["🪟 Windows Client"]
    H["🔐 SSH host"]

    AI -->|"MCP"| T -->|"/mcp"| S
    A -->|"human policy"| S
    L -->|"outbound WS/WSS"| S
    W -->|"outbound WS/WSS"| S
    S -->|"saved SSH"| H

    classDef core fill:#ff8a80,stroke:#b71c1c,color:#3d0000,stroke-width:3px;
    classDef client fill:#c8e6c9,stroke:#2e7d32,color:#123b17,stroke-width:2px;
    classDef cloud fill:#d1c4e9,stroke:#512da8,color:#24133f,stroke-width:2px;
    classDef human fill:#ffe082,stroke:#f57f17,color:#212121,stroke-width:2px;

    class S core;
    class L,W,H client;
    class AI,T cloud;
    class A human;
```

The complete, code-audited technical contract is in **[docs/architecture.md](docs/architecture.md)**.

---

## Admin UI

The Server ships its own dependency-free Admin UI:

**Overview · Clients · Projects · SSH · System · API · Logs**

<table>
<tr>
<td width="50%"><img src="docs/screens/01_overview.png" alt="Overview"></td>
<td width="50%"><img src="docs/screens/02_clients.png" alt="Clients"></td>
</tr>
<tr>
<td width="50%"><img src="docs/screens/03_projects.png" alt="Projects"></td>
<td width="50%"><img src="docs/screens/04_system.png" alt="System"></td>
</tr>
<tr>
<td width="50%"><img src="docs/screens/05_api.png" alt="API"></td>
<td width="50%"><img src="docs/screens/06_logs.png" alt="Logs"></td>
</tr>
</table>

> These images are the original six-screen visual reference set. The current product also includes the newer **SSH** screen.

---

## Security model

REACH treats remote execution as authority, not as a harmless convenience.

- Clients accept no inbound REACH connection.
- Client private keys never leave the Client.
- Unknown Clients are Pending and have no operational access until a human enables them.
- Filesystem access is rooted, traversal/symlink safe and bounded.
- Read, Write, Execute and Privileged Execute are independent grants.
- Ordinary Execute is not a sandbox: commands have the OS authority of the Client account.
- Privileged Execute is separate and explicit.
- SSH passwords are encrypted with AES-256-GCM; the master key stays in the private Server root.
- SSH Access and Sudo are separate controls; current SSH host keys are not pinned, so saved SSH should be used only across a trusted network/path.
- Forwarded HTTP headers are trusted only from explicitly configured proxy IPs/CIDRs.
- AI-proposed policy changes require human review.
- Release metadata is signed by the persistent Server trust key.
- Secrets are excluded from the public repository, ordinary logs and CI output.

See **[SECURITY.md](SECURITY.md)** for the public security disclosure.

---

## MCP tools

### Server-local

| Tool | Purpose |
|---|---|
| reach_discover | Discover Clients, projects, capabilities and saved SSH metadata |
| reach_config_get | Read editable Server configuration |
| reach_config_propose | Propose configuration for human review |
| reach_exec_log_get | Read an authorized command transcript |
| ssh_exec | Execute through an enabled saved SSH connection |

### Client-routed

Read: fs_list, fs_find, fs_read, fs_search, fs_read_image, fs_read_pdf, git_read  
Write: fs_write, fs_edit, fs_remove  
Execute: exec_run, exec_status, exec_cancel  
Privileged: exec_run_privileged

---

## Install a Client

A running REACH Server publishes its own canonical installer commands at the service root.

### Linux

```bash
curl -fsSL https://REACH-SERVER/install.sh | sudo sh -s -- --server-origin https://REACH-SERVER
```

Requirements: Linux x86_64, systemd, curl, tar and Node.js 24+ on root's PATH.

To run ordinary Client work as a chosen existing user:

```bash
curl -fsSL https://REACH-SERVER/install.sh | \
  sudo sh -s -- --server-origin https://REACH-SERVER --run-as-user andre
```

### Windows

Run from elevated PowerShell:

```powershell
$env:REACH_SERVER_ORIGIN='https://REACH-SERVER'
irm https://REACH-SERVER/install.ps1 | iex
```

Windows x64 Client releases include their pinned Node runtime. The ordinary Client task runs as LocalService; update/privileged tasks run as SYSTEM.

After first connection, the new Client appears as **Pending** in Admin → Clients. A human must enable it before it can do operational work.

---

## Reverse proxy

REACH can sit behind a reverse proxy for the service/install surface.

1. Open **System → Trusted Proxies**.
2. Add only the proxy's **direct IP or CIDR**.
3. Configure the proxy to send a single X-Forwarded-Host and X-Forwarded-Proto.
4. Visit the Server install root through the external hostname and confirm the generated command uses that HTTPS origin.

Forwarded headers from any other peer are ignored.

SSH is unrelated to this mechanism: the REACH Server always opens SSH to the host saved in the SSH connection.

---

## Server deployment

### Development checkout

```bash
git clone https://github.com/apinheiro99/reach-mcp.git
cd reach-mcp
npm ci
npm run validate
```

Node.js 24+ is required.

### Build a release and image

```bash
node scripts/release.ts build \
  --build-id local-dev \
  --repository-commit "$(git rev-parse HEAD)" \
  --out release

node scripts/release.ts verify --out release

node deploy/prod/build-image.ts \
  --release release \
  --tag reach-server:local
```

### Production host

The recommended production path is the repository's deployment controller/CI, not ad-hoc container replacement.

Bootstrap a fresh private root once:

```bash
sudo node deploy/prod/deploy.ts bootstrap \
  --private-path /srv/reach-private \
  --deployer-gid <docker-capable-deployer-gid>
```

A direct-access deployment uses the canonical release and disables the tunnel:

```bash
node deploy/prod/deploy.ts deploy \
  --release release \
  --state /srv/reach-deploy/state \
  --private-path /srv/reach-private \
  --admin-bind <admin-bind-address> \
  --admin-allow-from <allowed-ip-or-cidr> \
  --tunnel off
```

For tunnel-backed production, provide the tunnel binary/config inputs instead of --tunnel off.

The private root is persistent and must never be committed.

---

## OpenAI Secure MCP Tunnel

REACH production supports the **OpenAI Secure MCP Tunnel** as a sidecar. The tunnel keeps the MCP Server private and opens an outbound HTTPS path to OpenAI.

The repository owns the REACH-side integration; **tunnel identity, API credentials and workspace association are operator-owned OpenAI configuration**.

Current setup flow:

1. In OpenAI Platform tunnel settings, create/select a tunnel and associate the intended Platform organization and ChatGPT workspace.
2. Create a restricted runtime key with the permissions required to use that tunnel.
3. Install the current OpenAI tunnel-client on the REACH deployment host.
4. Configure its MCP target as:
   ```text
   http://reach-server:8787/mcp
   ```
5. Validate the profile with the current tunnel-client doctor command.
6. Set REACH_TUNNEL_BINARY and REACH_TUNNEL_DIR for the production stack.
7. Start/deploy the REACH stack with deploy/prod/compose.tunnel.yaml enabled.
8. In ChatGPT Plugins → Add custom MCP server, choose **Connection: Tunnel**, select the same tunnel and configure MCP authentication.
9. Make a safe REACH tool call and verify end-to-end operation.

The tunnel must route **/mcp only**. Never expose the Admin plane through it.

OpenAI documentation:  
https://developers.openai.com/api/docs/guides/secure-mcp-tunnels

---

## Install with an AI coding agent

Paste this into **Claude Code, Codex, ChatGPT Work or another coding agent with terminal access**:

```text
Install and validate REACH MCP from:
https://github.com/apinheiro99/reach-mcp

Goal:
- clone the repository;
- read README.md, SECURITY.md and docs/architecture.md before changing anything;
- verify Node.js 24+, npm, Git and Docker prerequisites;
- run npm ci and npm run validate;
- do not disable tests, TLS verification or security checks;
- do not invent credentials or commit secrets;
- build and verify a local release using the repository's scripts;
- build the REACH Server image;
- prepare a persistent private root outside the repository;
- use the repository's deployment controller/Compose files instead of creating a parallel deployment;
- bring up a direct-access Server first (no OpenAI tunnel) and verify health/Admin surfaces;
- report the exact commands used, checks passed and any manual input still required.

Then help me install a REACH Client on the target machine using the Server's own
/install.sh or /install.ps1 discovery command. Confirm that the Client appears
Pending, explain that I must Enable it in the Admin UI, and do not bypass that
human approval.

Do NOT create or guess OpenAI Secure MCP Tunnel credentials. After the direct
REACH installation is healthy, stop and give me the current official OpenAI
Secure MCP Tunnel steps. The tunnel target must be:
http://reach-server:8787/mcp
and the Admin plane must never be tunneled.

Call the installation complete only after:
1) repository validation is green;
2) Server health is correct;
3) Admin UI loads;
4) the Client is connected and explicitly Enabled;
5) a safe read-only REACH tool call succeeds.
```

---

## SSH

SSH is optional and global.

1. Enable SSH in the Admin **SSH** screen.
2. The Server creates a 256-bit credential-encryption key in its private root.
3. Enter Host, Username and Password.
4. **Test Connection** validates without saving.
5. **Add Connection** tests automatically and saves only on success.
6. Use **Access** to permit/deny the connection.
7. Enable **Sudo** only when elevated commands are intentionally allowed.
8. Disable global SSH to fail-close every ssh_exec call immediately.

Passwords are never returned through the Admin API or MCP.

---

## Delivery pipeline

```mermaid
flowchart LR
    V["Validate"] --> T["Green tag"]
    T --> R["Build release"]
    R --> S["Deploy STAGING"]
    S --> G["Staging Gate"]
    G --> E["Staging E2E"]
    R --> H["Publish GitHub"]
    H --> P["Deploy PROD"]
    E --> P
    P --> D["Delivery evidence"]
    P -.-> B["Manual rollback"]

    classDef blue fill:#e3f2fd,stroke:#1565c0,color:#102a43;
    classDef yellow fill:#fff9c4,stroke:#f9a825,color:#3d3200;
    classDef green fill:#c8e6c9,stroke:#2e7d32,color:#123b17;
    classDef red fill:#ffcdd2,stroke:#c62828,color:#4a0b0b;
    class V,G,E blue;
    class T,R,H yellow;
    class S,P,D green;
    class B red;
```

The same verified release artifact moves through STAGING and production. Older delayed pipelines cannot overwrite newer deployments. Rollback is explicit and uses the controller's recorded previous known-good release.

---

## Repository layout

```text
reach-mcp/
├── packages/
│   ├── shared/          wire contracts, policy, identity, runtime settings
│   ├── client/          outbound Client runtime
│   └── server/          MCP, routing, Admin, trust, SSH
├── deploy/
│   ├── client/          Linux/Windows install/update/uninstall
│   └── prod/            Docker image, Compose, deploy/rollback
├── scripts/
│   ├── git-ci/          CI/CD orchestration and evidence
│   └── release/         release construction
├── tests/
├── docs/
│   ├── architecture.md  canonical technical documentation
│   └── screens/         UI visual references
├── SECURITY.md
└── README.md
```

---

## Design rules

- Explicit capabilities beat implicit trust.
- Human approval beats silent AI configuration changes.
- One owner per state transition.
- Fail closed when identity, policy, trust or outcome is uncertain.
- No generic shell surface where a typed operation can exist.
- No secret in source, CI output or public docs.
- No database until a real requirement needs one.
- No architecture added for hypothetical future consumers.

---

## Documentation

**[Architecture](docs/architecture.md)** — complete technical contract, installation, runtime, SSH, security and delivery.  
**[Security](SECURITY.md)** — concise public security model and reporting guidance.

---

## License

MIT
