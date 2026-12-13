<div align="center">

<img src="docs/screens/07_logo_reach.png" alt="REACH" width="140">

# REACH MCP

### Remote Environment Access & Context Hub

**Give ChatGPT on the web the same hands-on power a coding agent has in a terminal — on your own machines, under your own rules.**

![Node.js](https://img.shields.io/badge/Node.js-24+-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Streamable_HTTP-6C5CE7)
![Linux](https://img.shields.io/badge/Client-Linux-FCC624?logo=linux&logoColor=black)
![Windows](https://img.shields.io/badge/Client-Windows-0078D4?logo=windows&logoColor=white)
![Docker](https://img.shields.io/badge/Server-Docker-2496ED?logo=docker&logoColor=white)
![CI/CD](https://img.shields.io/badge/GitLab-CI%2FCD-FC6D26?logo=gitlab&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-green)

**Read and write code · run commands · SSH into servers · inspect Git · operate containers and config — from a ChatGPT conversation, through a private OpenAI tunnel, with every machine and every permission approved by a human.**

</div>

---

## The idea in one paragraph

Terminal coding agents such as Claude Code or Codex can read a repository, edit files, run the tests and fix what broke — because they run *on* the machine. ChatGPT on the web cannot: it lives in a browser tab, far from your servers.

**REACH closes that gap.** A small Client runs on each machine you choose, dials *out* to a REACH Server, and exposes only the projects and capabilities you approve. The Server publishes one MCP endpoint, which ChatGPT reaches through the **OpenAI Secure MCP Tunnel** — nothing is exposed to the internet, and the chat session itself works with the ChatGPT plan you already have: no per-token API billing for the work the agent does.

For example, from a single ChatGPT conversation you can edit code in a repository on a workstation, inspect containers on a Docker host, change configuration on a NAS, or run maintenance on anything you can reach with SSH — the same loop a terminal agent gives you, but from the web, and governed.

> *"Check why the backup container on the NAS keeps restarting, fix its config and restart it."*

```mermaid
sequenceDiagram
    autonumber
    actor U as You (ChatGPT web)
    participant T as OpenAI Secure<br/>MCP Tunnel
    participant S as REACH Server<br/>policy · identity · audit
    participant C as REACH Client<br/>on the NAS

    U->>T: prompt → MCP tool calls
    T->>S: /mcp
    S->>C: fs_read compose.yaml
    C-->>S: file content
    S->>C: exec_run docker logs backup
    C-->>S: bounded output
    S->>C: fs_edit compose.yaml
    S->>C: exec_run docker compose up -d
    C-->>S: exit 0
    S-->>U: fixed — every step in the transcript
```

---

## Why this is harder than it looks

Handing a model a shell is a weekend project. Handing it a shell **you can still sleep next to** is not. Real remote access has to answer:

- How does a machine join without opening an inbound port?
- How does the Client know it is talking to *your* Server and not an impostor — before it reveals anything about itself?
- Who decides what the AI may read, write or execute, and where?
- What stops `../../etc/shadow`, a symlink escape or a stray `.env` from leaking?
- How do you allow root/SYSTEM work without giving the agent permanent root?
- How do updates reach dozens of Clients without trusting whatever server answers?
- What happens when the AI wants to *change its own permissions*?
- How do you prove the build running in production is the one that passed the tests?

REACH answers each of these explicitly, in code, with tests. That is the project.

---

## What makes REACH different

### Outbound-only Clients

Clients dial the Server over WS/WSS. Target machines expose **no inbound REACH port** — a laptop behind NAT, a NAS on a home LAN and a Windows box behind a corporate firewall all join the same way.

### Mutual authentication, Server first

Every Client owns an Ed25519 key that never leaves it. The handshake proves the **Server** before the Client sends any identifying material, and both proofs bind fresh nonces from both sides, so a captured exchange cannot be replayed on another connection.

```mermaid
sequenceDiagram
    autonumber
    participant C as REACH Client
    participant S as REACH Server
    actor O as Operator

    S-->>C: challenge(server_nonce)
    C->>S: auth_begin(client_nonce)
    S-->>C: server_auth — signature over both nonces
    C->>C: verify pinned Server key (or valid rotation chain)
    C->>S: hello — identity + public key + proof over both nonces
    alt unknown identity
        S->>S: register as Pending
        S-->>C: PENDING_APPROVAL
        O->>S: Enable (human decision)
    else known and Enabled
        S-->>C: welcome + policies + runtime settings
    end
```

A brand-new machine is **Pending** and can do nothing until a human enables it.

### Capabilities are explicit, independent grants

A *project* maps a Client to one root directory and a set of capabilities:

| Capability | Grants |
|---|---|
| **Read** | list, find, read, search, images, PDFs, read-only Git |
| **Write** | write, edit, remove-to-trash, under writable globs only |
| **Execute** | bounded, non-interactive commands as the Client account |
| **Privileged Execute** | root/SYSTEM commands through a separate signed broker |

Nothing is inferred from path depth or machine topology. A read-only project is read-only, period.

### Filesystem access that fails closed

Every path goes through one policy on the Client, not the Server:

```mermaid
flowchart TD
    P["Requested path"] --> T{"Escapes root?<br/>traversal · symlink · reparse point"}
    T -->|yes| DENY["DENY"]
    T -->|no| A{"Immutable safety deny?<br/>(.git internals)"}
    A -->|yes| DENY
    A -->|no| B{"Explicit deny?"}
    B -->|yes| DENY
    B -->|no| C{"Explicit allow?"}
    C -->|yes| ALLOW["ALLOW"]
    C -->|no| D{"Sensitive by default?<br/>(.env, keys, credentials)"}
    D -->|yes| DENY
    D -->|no| ALLOW

    classDef ok fill:#c8e6c9,stroke:#2e7d32,color:#123b17;
    classDef bad fill:#ffcdd2,stroke:#c62828,color:#4a0b0b;
    class ALLOW ok;
    class DENY bad;
```

Reads, listings, searches and command output are all bounded. *Delete* means "move to a managed trash folder", never a blind unlink. Writes are atomic.

### Root without permanent root

Privileged Execute does not make the Client process privileged. The Server **signs** one bounded authorization — request id, machine, project, exact command, working directory, timeout and expiry — and an installer-owned broker running as root/SYSTEM verifies it against its own pinned key, **durably consumes the request id before spawning**, and refuses any replay.

```mermaid
sequenceDiagram
    autonumber
    actor A as ChatGPT
    participant S as Server
    participant C as Client (unprivileged)
    participant B as Privileged broker
    participant OS as root / SYSTEM

    A->>S: exec_run_privileged
    S->>S: capability + machine identity checks
    S->>S: sign exact command, cwd, timeout, expiry
    S->>C: signed authorization
    C->>B: hand over (transport only, not authority)
    B->>B: verify signature · check expiry · consume request_id
    B->>OS: run bounded command
    OS-->>B: exit code + bounded output
    B-->>A: result via Client and Server
```

### The AI cannot grant itself permissions

The agent can *propose* configuration — a new project, a wider root, an extra capability — through `reach_config_propose`. A human approves or rejects each item in the Admin UI. Review is stale-safe: if the configuration changed after the proposal, outdated items cannot overwrite newer human decisions.

### SSH for hosts that cannot run a Client

Appliances and servers where installing a Client is not wanted are reached through **saved SSH connections** on the Server: passwords encrypted with AES-256-GCM, a master key that never leaves the private root, independent **Access** and **Sudo** switches per connection, and a global kill switch that fails every `ssh_exec` closed instantly.

### Signed, monotonic updates

Release metadata is signed by the Server's persistent trust key with a monotonic epoch: older releases are refused, same-epoch tampering is detected, and artifact SHA-256 is still checked after the signature. Clients update manually or automatically, and success is proven by a durable apply receipt — not by "it reconnected".

---

## Architecture

```mermaid
flowchart LR
    GPT["ChatGPT (web)"]
    T["OpenAI Secure<br/>MCP Tunnel"]
    subgraph SRV["REACH Server (Docker)"]
        MCP["Service plane :8787<br/>/mcp · Client WS · installers"]
        ADM["Admin plane :8788<br/>Web UI · Admin API"]
        CORE["Routing · policy · identity<br/>trust · proposals · SSH vault"]
    end
    H["Operator"]
    L["Linux Client<br/>workstation · NAS · Docker host"]
    W["Windows Client"]
    X["SSH-only host<br/>e.g. bare-metal server"]

    GPT --> T -->|"/mcp only"| MCP --> CORE
    H --> ADM --> CORE
    L -->|"outbound WSS"| MCP
    W -->|"outbound WSS"| MCP
    CORE -->|"saved SSH"| X

    classDef core fill:#ffccbc,stroke:#bf360c,color:#3e1608;
    classDef host fill:#c8e6c9,stroke:#2e7d32,color:#123b17;
    classDef ext fill:#d1c4e9,stroke:#512da8,color:#24133f;
    class MCP,ADM,CORE core;
    class L,W,X host;
    class GPT,T ext;
```

Two separate network planes: the **service plane** carries MCP and Client traffic; the **admin plane** is loopback by default and never routed through the tunnel. The Server owns routing and policy; the Client still enforces filesystem and execution limits locally, so a compromised Server request cannot walk out of a project root.

The full, code-audited contract — 24 sections, from wire protocol to rollback — lives in **[docs/architecture.md](docs/architecture.md)**.

---

## Admin UI

A dependency-free Web UI with autosave, live Client state, runtime controls, logs and deployment facts:

**Overview · Clients · Projects · SSH · System · API · Logs**

### Overview — seven machines online, OpenAI tunnel ready

![Overview](docs/screens/01_overview.png)

### Projects — the AI asked for root; nothing applies until a human approves

![Projects with a pending MCP proposal](docs/screens/03_projects.png)

### SSH — encrypted saved hosts with independent Access and Sudo

![SSH](docs/screens/04_ssh.png)

### Logs — every ChatGPT action audited as `actor=chatgpt`

![Logs](docs/screens/07_logs.png)

<table>
<tr>
<td width="50%"><img src="docs/screens/02_clients.png" alt="Clients"><br><b>Clients</b> — Ed25519 identity, access, auto-update, key rotation</td>
<td width="50%"><img src="docs/screens/05_system.png" alt="System"><br><b>System</b> — version, commit, tunnel, deploy verification</td>
</tr>
<tr>
<td colspan="2"><img src="docs/screens/06_api.png" alt="API"><br><b>API</b> — every endpoint, its purpose and live health</td>
</tr>
</table>

*Screenshots from the live production deployment.*

---

## MCP tools

| Tool | Where it runs | Purpose |
|---|---|---|
| `reach_discover` | Server | Clients, projects, capabilities and SSH connections available to the caller |
| `reach_config_get` / `reach_config_propose` | Server | Read configuration; propose changes for human review |
| `reach_exec_log_get` | Server | Read an authorized command transcript |
| `ssh_exec` | Server → host | Run a command over an enabled saved SSH connection |
| `fs_list` `fs_find` `fs_read` `fs_search` `fs_read_image` `fs_read_pdf` | Client | Bounded, policy-checked reads |
| `fs_write` `fs_edit` `fs_remove` | Client | Atomic writes, exact edits, remove-to-trash |
| `git_read` | Client | `status` · `diff` · `log` · `show` — read-only by construction |
| `exec_run` `exec_status` `exec_cancel` | Client | Non-interactive commands with timeout and output limits |
| `exec_run_privileged` | Client broker | Signed, single-use root/SYSTEM command |

Every result carries a `request_id`; every command lands in a rotating, redacted transcript.

---

## Engineering, not vibe coding

REACH is built *with* AI agents and *for* AI agents — and held to the standards of production infrastructure:

- **TypeScript strict** across three workspaces (`shared`, `client`, `server`) with a shared wire contract.
- **Tests at every boundary:** unit, protocol, filesystem-policy, installer, release, deployment and end-to-end suites.
- **Public-surface secret scan** in CI blocks keys, tokens and private hostnames before anything reaches GitHub.
- **Build once, promote unchanged:** the exact artifact validated in STAGING is the one deployed to production.
- **Monotonic deploy ordering:** a delayed old pipeline cannot overwrite a newer deployment.
- **Explicit rollback** to the recorded last known-good release.
- **One owner per fact:** configuration, trust, credentials, routing and update state each have exactly one canonical owner.
- **Documented non-goals:** no PTYs, no Git mutation, no database, no generic policy engine — scope is a feature.

### Delivery pipeline

```mermaid
flowchart LR
    V["Validate<br/>secret scan · lint · typecheck<br/>tests · package · release"] --> T["Green tag"]
    T --> R["Build one release"]
    R --> S["Deploy STAGING"] --> G["Staging gate"] --> E["Staging E2E"]
    R --> H["Publish exact SHA<br/>to GitHub"]
    E --> P["Deploy PROD"]
    H --> P
    P --> D["Delivery evidence"]
    P -.-> B["Manual rollback"]

    classDef v fill:#e3f2fd,stroke:#1565c0,color:#102a43;
    classDef r fill:#fff9c4,stroke:#f9a825,color:#3d3200;
    classDef d fill:#c8e6c9,stroke:#2e7d32,color:#123b17;
    classDef x fill:#ffcdd2,stroke:#c62828,color:#4a0b0b;
    class V,G,E v;
    class T,R,H r;
    class S,P,D d;
    class B x;
```

---

## Security model — stated honestly

**REACH protects:** mutual Client/Server authentication · explicit project and capability policy · filesystem confinement and sensitive-path defaults · bounded operations · human review of AI-proposed configuration · signed single-use privileged execution · encrypted SSH credentials · trusted-proxy allowlisting · signed release metadata · secret-free public repository.

**REACH does not pretend:**

- `exec_run` is **not a sandbox** — a command has the full OS authority of the Client account; the project root is a starting directory, not a jail.
- Privileged Execute and SSH with Sudo are root by design — grant them deliberately.
- SSH host keys are not yet pinned; use saved SSH only across a trusted network path.
- Data returned to an AI provider is outside REACH's control.

See **[SECURITY.md](SECURITY.md)**.

---

## Quick start

### 1. Run the Server

```bash
git clone https://github.com/apinheiro99/reach-mcp.git
cd reach-mcp
npm ci
npm run validate          # secret scan, lint, typecheck, tests, package check

node scripts/release.ts build --build-id local --repository-commit "$(git rev-parse HEAD)" --out release
node scripts/release.ts verify --out release
node deploy/prod/build-image.ts --release release --tag reach-server:local

sudo node deploy/prod/deploy.ts bootstrap --private-path /srv/reach-private --deployer-gid <gid>
node deploy/prod/deploy.ts deploy --release release --state /srv/reach-deploy/state \
  --private-path /srv/reach-private --admin-bind <addr> --admin-allow-from <cidr> --tunnel off
```

Node.js 24+ and Docker are required. The private root holds keys, credentials and state, and never enters the repository or the image.

### 2. Add a machine

The Server publishes its own installer commands at its root.

```bash
# Linux (systemd)
curl -fsSL https://REACH-SERVER/install.sh | sudo sh -s -- --server-origin https://REACH-SERVER
```

```powershell
# Windows (elevated PowerShell)
$env:REACH_SERVER_ORIGIN='https://REACH-SERVER'
irm https://REACH-SERVER/install.ps1 | iex
```

The machine appears as **Pending** under **Clients**. Enable it, then create a project under **Projects** with the root and capabilities you want to grant.

### 3. Connect ChatGPT

1. In the OpenAI Platform, create a **Secure MCP Tunnel** and associate it with your ChatGPT workspace.
2. Install `tunnel-client` on the Server host, target `http://reach-server:8787/mcp`, and deploy with the tunnel enabled.
3. In ChatGPT → *Add custom MCP server*, choose **Connection: Tunnel** and select it.
4. Ask ChatGPT to run `reach_discover`.

The tunnel routes **`/mcp` only** — the Admin plane is never exposed. Setup details: [OpenAI Secure MCP Tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels).

Any other MCP client that can reach the service plane (for example Claude Code on the same network) can use the same endpoint over Streamable HTTP with the MCP bearer token.

<details>
<summary><b>Install it with a coding agent</b></summary>

Paste into Claude Code, Codex or another agent with terminal access:

```text
Install and validate REACH MCP from https://github.com/apinheiro99/reach-mcp

- Read README.md, SECURITY.md and docs/architecture.md before changing anything.
- Verify Node.js 24+, npm, Git and Docker.
- Run npm ci and npm run validate. Do not disable tests, TLS or security checks.
- Build and verify a release, build the image, prepare a private root outside the repo,
  and deploy with the repository's own controller and --tunnel off.
- Verify Server health and that the Admin UI loads.
- Install a Client with the Server's own /install.sh or /install.ps1. Confirm it is
  Pending and tell me to Enable it — never bypass that approval.
- Do not create or guess OpenAI tunnel credentials; give me the official steps instead.
- Finish only after a safe read-only REACH tool call succeeds, and report every command run.
```

</details>

---

## Repository layout

```text
reach-mcp/
├── packages/
│   ├── shared/      wire contract, policy, identity, runtime settings
│   ├── client/      outbound Client runtime and path policy
│   └── server/      MCP, routing, Admin UI/API, trust, SSH vault
├── deploy/
│   ├── client/      Linux/Windows install, update, uninstall
│   └── prod/        image, Compose, deploy and rollback controller
├── scripts/         CI orchestration, release builder, public-surface scan
├── tests/           release, install, deploy, staging and E2E suites
└── docs/            architecture contract and screenshots
```

---

## Design principles

- **Outbound-first.** Machines dial out; nothing listens for REACH.
- **Explicit authority.** Every root and capability is a human decision.
- **Humans approve, AI proposes.**
- **Fail closed** when identity, policy, trust or outcome is uncertain.
- **Typed operations before shells.** Git is read-only by construction.
- **Bounded everything.** Reads, output, time and lifetimes have limits.
- **One owner per fact.**
- **KISS / YAGNI.** No database, event bus or policy engine until a real requirement needs one.

---

## Why I built it

REACH is part of a broader platform for **agentic software delivery and self-hosted AI infrastructure**, alongside retrieval ([RAG MCP](https://github.com/apinheiro99/rag-mcp)) and workflow governance ([NOMOS](https://github.com/apinheiro99/nomos)).

It started from a simple question:

> If an AI can do real work on a machine, what does it take to let it — safely, auditably, and without giving away the keys?

The answer turned out to be identity, policy, cryptography, bounded execution, honest security boundaries and a delivery pipeline that proves what it ships. AI agents helped write the code; the architecture, the invariants and the trade-offs are engineered.

---

## Author

Built and maintained by **André Pinheiro**.

## License

[MIT](LICENSE)
