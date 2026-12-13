# REACH MCP — Architecture

**REACH — Remote Environment Access & Context Hub**  
**Status:** implemented, deployed and actively dogfooded.  
**Authority:** this file is the canonical technical source of truth for architecture, configuration, installation, security boundaries, runtime behavior, delivery and operations.

REACH gives AI clients such as ChatGPT controlled access to explicitly authorized environments through one MCP endpoint. It combines a central Server, outbound-only machine Clients, typed filesystem/Git/command operations, optional global SSH administration, a human-facing Admin UI, signed releases, automated Client updates and a staged delivery pipeline.

---

## 1. Product boundary

### REACH owns

- MCP access to explicitly authorized remote environments;
- Server-side routing, configuration, health, audit and operational visibility;
- outbound persistent Client connectivity;
- Client identity, admission, Enable/Disable/Retire and key rotation;
- logical projects mapped to explicit filesystem roots;
- independent Read, Write, Execute and Privileged Execute capabilities;
- bounded filesystem list/find/read/search/image/PDF operations;
- controlled write/edit/delete-as-trash behavior;
- typed read-only Git inspection;
- bounded non-interactive command execution on Linux and Windows;
- separately authorized root/SYSTEM execution through an installer-owned privileged broker;
- global saved SSH connections with encrypted credentials, optional Sudo policy and MCP execution;
- Web Admin UI and Admin API;
- public Client install discovery;
- signed release metadata and Client update lifecycle;
- release validation, STAGING evidence, production promotion and rollback evidence.

### REACH deliberately does not own

- interactive shells or PTYs;
- an implicit/unscoped shell that bypasses project or SSH policy;
- Git mutation or Git workflow governance;
- project-management methodology;
- container orchestration as a general product feature;
- a general-purpose secrets-management platform;
- a database-backed control plane for REACH configuration.

### Engineering principles

- **Outbound-first Clients.** REACH Clients dial the Server; target machines expose no inbound REACH port.
- **Explicit authority.** Roots and capabilities are human-configured. Nothing is inferred from path depth or machine topology.
- **One owner per fact.** Configuration, routing, trust, update state, credentials and filesystem policy each have one canonical owner.
- **Fail closed at trust boundaries.**
- **Bounded operations.** Reads, searches, command output, timeouts and request lifetimes are limited.
- **Human approval for AI-proposed configuration.**
- **KISS / YAGNI.** No speculative event bus, generic policy engine, Vault/KMS layer or distributed scheduler.
- **Runtime independence.** REACH must not depend on Atlas, GitGate, SCOPE, NOMOS or another unrelated project to run, build or release.

---

## 2. System context

```mermaid
flowchart LR
    HUMAN["👤 Operator"]
    AI["🤖 ChatGPT / MCP Client"]
    OAI["☁️ OpenAI Secure MCP Tunnel"]
    SERVER["🔥 REACH Server"]
    CLIENTS["🖥️ REACH Clients<br/>Linux + Windows"]
    SSH["🔐 Saved SSH Targets"]
    REPOS["🌐 GitLab / GitHub"]

    AI -->|"MCP"| OAI
    OAI -->|"/mcp"| SERVER
    HUMAN -->|"Admin UI / approval"| SERVER
    CLIENTS -->|"authenticated outbound WS/WSS"| SERVER
    SERVER -->|"governed SSH command"| SSH
    REPOS -.->|"CI / release / publication"| SERVER

    classDef human fill:#ffe082,stroke:#f57f17,color:#212121,stroke-width:2px;
    classDef ai fill:#b3e5fc,stroke:#0277bd,color:#0d2740,stroke-width:2px;
    classDef core fill:#ff8a80,stroke:#b71c1c,color:#3d0000,stroke-width:3px;
    classDef host fill:#c8e6c9,stroke:#2e7d32,color:#123b17,stroke-width:2px;
    classDef infra fill:#d1c4e9,stroke:#512da8,color:#24133f,stroke-width:2px;
    classDef repo fill:#f8bbd0,stroke:#ad1457,color:#4a0b25,stroke-width:2px;

    class HUMAN human;
    class AI ai;
    class OAI infra;
    class SERVER core;
    class CLIENTS,SSH host;
    class REPOS repo;
```

REACH has two remote-execution paths:

1. **Client path** — filesystem, Git and project-scoped execution. A machine runs the REACH Client and connects outbound.
2. **SSH path** — optional global administration for saved SSH targets. The Server opens SSH directly to the configured host. It is independent of project routing and does not require a REACH Client on the target.

---

## 3. Deployable topology

```mermaid
flowchart TB
    subgraph OPENAI["OpenAI"]
        GPT["ChatGPT / MCP consumer"]
        TUNNEL["Secure MCP Tunnel endpoint"]
        GPT --> TUNNEL
    end

    subgraph PROD["REACH production stack"]
        TC["tunnel-client sidecar"]
        SVC["Service listener :8787"]
        ADM["Admin listener :8788"]
        CORE["Server owners<br/>config · connections · proposals · trust · SSH"]
        PRIV[("REACH_PRIVATE_PATH<br/>persistent private root")]
        STATUS[("deployment status<br/>read-only mount")]
        TC -->|"/mcp only"| SVC
        SVC --> CORE
        ADM --> CORE
        CORE --> PRIV
        STATUS --> CORE
    end

    subgraph HOSTS["Authorized hosts"]
        L["Linux Client"]
        W["Windows Client"]
    end

    SSHHOST["Saved SSH host"]

    TUNNEL --> TC
    L -->|"WS/WSS outbound"| SVC
    W -->|"WS/WSS outbound"| SVC
    CORE -->|"SSH"| SSHHOST

    classDef plane fill:#e3f2fd,stroke:#1565c0,color:#102a43;
    classDef core fill:#ffccbc,stroke:#bf360c,color:#3e1608;
    classDef state fill:#fff9c4,stroke:#f9a825,color:#3d3200;
    classDef host fill:#c8e6c9,stroke:#2e7d32,color:#123b17;

    class SVC,ADM,TC plane;
    class CORE core;
    class PRIV,STATUS state;
    class L,W,SSHHOST host;
```

### Network planes

| Plane | Default port | Purpose |
|---|---:|---|
| Service | 8787 | MCP, Client WS/WSS, health, release metadata/artifacts, install discovery |
| Admin | 8788 | Web UI and Admin API |
| SSH | target 22 | Server-originated SSH to saved hosts |

The OpenAI Secure MCP Tunnel routes **only /mcp** to the service plane. Admin routes are never a tunnel route.

The Admin listener has no application login of its own. It defaults to loopback. A non-loopback bind requires an explicit direct-peer IP/CIDR allowlist.

### Reverse proxy support

Public install discovery supports reverse proxies without trusting arbitrary forwarded headers.

- trusted_proxies is empty by default.
- Only explicitly listed direct socket peers may supply X-Forwarded-Host and X-Forwarded-Proto.
- X-Forwarded-For is never an authorization source.
- Untrusted forwarded headers are ignored and surfaced as an Admin warning.
- The generated install origin uses forwarded host/protocol only when the direct proxy peer is trusted.
- SSH does **not** derive its target from HTTP or proxy headers. It always connects to the hostname/IP explicitly saved in the SSH connection.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser / installer
    participant P as Reverse proxy
    participant R as REACH service plane
    participant T as Trusted-proxy policy

    B->>P: GET /
    P->>R: Host + X-Forwarded-Host/Proto
    R->>T: direct peer trusted?
    alt peer explicitly trusted
        T-->>R: yes
        R-->>B: installer command using external origin
    else not trusted
        T-->>R: no
        R-->>B: installer command from direct Host; forwarded values ignored
    end
```

---

## 4. Runtime component model

```mermaid
flowchart LR
    subgraph SERVER["packages/server"]
        HTTP["http-server.ts"]
        MCP["mcp.ts"]
        CFG["config.ts"]
        CONN["connections.ts"]
        PROP["proposals.ts"]
        TRUST["server-trust.ts"]
        SSHS["ssh-store.ts"]
        ADMIN["admin*.ts + admin-ui/"]
        UPD["update-lifecycle.ts"]
        LOG["logging / audit / transcripts"]
    end

    subgraph SHARED["packages/shared"]
        WIRE["wire contracts"]
        POLICY["filesystem policy"]
        IDENT["identity / signatures"]
        RT["runtime settings"]
    end

    subgraph CLIENT["packages/client"]
        TRAN["transport.ts"]
        DISP["dispatcher.ts"]
        FS["filesystem implementation"]
        CMD["command-runner.ts"]
        PRIV["privileged broker/executor"]
        GIT["git-inspector.ts"]
        UPR["updater.ts"]
        BOOT["bootstrap.ts"]
    end

    HTTP --> MCP
    MCP --> CONN
    MCP --> SSHS
    ADMIN --> CFG
    ADMIN --> CONN
    ADMIN --> PROP
    ADMIN --> SSHS
    CONN --> TRUST
    CONN --> UPD
    CONN --> LOG
    SERVER --> SHARED
    CLIENT --> SHARED
    TRAN --> DISP
    DISP --> FS
    DISP --> CMD
    DISP --> PRIV
    DISP --> GIT
    TRAN --> UPR
    TRAN --> BOOT

    classDef server fill:#ffccbc,stroke:#bf360c,color:#3e1608;
    classDef shared fill:#d1c4e9,stroke:#512da8,color:#24133f;
    classDef client fill:#c8e6c9,stroke:#2e7d32,color:#123b17;

    class HTTP,MCP,CFG,CONN,PROP,TRUST,SSHS,ADMIN,UPD,LOG server;
    class WIRE,POLICY,IDENT,RT shared;
    class TRAN,DISP,FS,CMD,PRIV,GIT,UPR,BOOT client;
```

### Responsibility boundaries

- ServerConfigStore is the durable owner of Clients, public keys, projects, capabilities, runtime settings and trusted proxies.
- ClientConnectionRegistry owns live sessions, request routing, request metrics and update triggers.
- ProposalStore owns the one pending AI configuration proposal and granular human review.
- ServerTrustStore owns the Server Ed25519 trust key, release epoch and trust rotation chain.
- SshStore owns global SSH state, encrypted credentials and SSH execution.
- Shared wire schemas define the typed remote-operation contract.
- Shared filesystem policy defines confinement and Access Rule precedence.
- The Client enforces host-local filesystem and command invariants even after Server authorization.

---

## 5. MCP surface

The Server creates a fresh stateless MCP server/transport per /mcp request.

### Server-local tools

| Tool | Purpose |
|---|---|
| reach_discover | Clients, projects, capabilities, online state and saved SSH connection metadata |
| reach_config_get | Read current editable configuration and pending proposal |
| reach_config_propose | Propose a configuration change for human review |
| reach_exec_log_get | Read a Server-held transcript for an authorized project command |
| ssh_exec | Execute one non-interactive command through a saved global SSH connection |

### Client-routed operations

| Capability | Operations |
|---|---|
| Read | fs_list, fs_find, fs_read, fs_search, fs_read_image, fs_read_pdf, git_read |
| Write | fs_write, fs_edit, fs_remove |
| Execute | exec_run, exec_status, exec_cancel |
| Privileged Execute | exec_run_privileged |

Capabilities are independent. Privileged Execute is not implied by Execute.

MCP annotations describe expected risk but **never authorize** an operation; authorization is enforced by Server policy and again by the Client.

---

## 6. Client identity and admission

Each Client owns its Ed25519 identity. On a new installation, the Client derives its stable client_id from the native OS Machine UUID, generates a fresh Ed25519 keypair locally and persists both in its bootstrap. Legacy Clients with an older random client_id remain supported; their reported Machine UUID is bound once for correlation and copy-detection, never used as a credential.

```mermaid
sequenceDiagram
    autonumber
    participant I as Installer
    participant C as REACH Client
    participant S as REACH Server
    actor O as Operator

    I->>C: install runtime + bootstrap location
    C->>C: Machine UUID → client_id + generate Ed25519 keypair
    S-->>C: challenge(server_nonce)
    C->>S: auth_begin(client_nonce only)
    S-->>C: server_auth(proof over both nonces)
    C->>C: verify pinned Server key / valid rotation chain
    C->>S: hello(identity + public key + proof over both nonces)
    alt unknown valid identity
        S->>S: persist Pending Client
        S-->>C: PENDING_APPROVAL
        O->>S: Enable
        C->>S: reconnect through the same authenticated handshake
    else known and Enabled
        S-->>C: welcome + Server proof + policies + runtime settings
    end
```

Rules:

- Client private keys never leave the Client.
- The current handshake proves the Server **before** the Client sends identifying material.
- Client and Server proofs are domain-separated and bind fresh client/server nonces, preventing cross-connection replay.
- Unknown valid identities register as **Pending**.
- Pending and Disabled Clients receive no operational access.
- Enable is human-controlled.
- Disable closes a live session and refuses use until re-enabled.
- Retire removes the Server record but does not uninstall the machine.
- Key rotation stages a new Client public key and promotes it only after the Client proves possession.
- client_id is immutable identity; display name is mutable operator-facing metadata.
- Wire compatibility is exact PROTOCOL_VERSION equality and is independent of opaque build identifiers. Build equality is release/update state, not protocol negotiation.

---

## 7. Server trust and signed releases

The Server owns one persistent Ed25519 trust key under the private root. One trust chain serves handshake authentication, release authenticity, trust rotation and privileged-execution authorization.

| Signed purpose | Domain label | Security property |
|---|---|---|
| Server handshake | reach-v1/server-auth | binds outcome, both nonces, Server public key and protocol context |
| Client handshake | reach-v1/client-auth | binds server nonce, client nonce and client_id |
| Release envelope | reach-v1/release-manifest | authenticates release_epoch plus the **exact** manifest bytes |
| Trust rotation | reach-v1/trust-rotation | authorizes the next Server public key/generation |
| Privileged Execute | reach-v1/privileged-exec | authorizes one bounded privileged command on one machine/project |

Every trust signature uses one deterministic length-prefixed binary layout; it is not a JSON serialization.

### First trust and pinning

The first public install is a deliberate TOFU boundary unless the operator supplies the expected Server public key out of band. The public installer fetches the published key and plain manifest over the configured HTTP/HTTPS origin, verifies artifact size/SHA-256 and pins the key; it does **not** itself verify an Ed25519 release signature. Cryptographic Server authentication begins when the installed Client performs its first current-protocol handshake.

If REACH_SERVER_TRUST_KEY is supplied out of band, the fetched key must match it.

Normal reinstall and update never silently replace an existing pin.

### Signed release freshness

The release builder owns the exact manifest bytes. The Server transports those bytes inside a signed envelope and never rewrites/re-serializes the manifest for signing.

release_epoch is a positive monotonic Server-owned counter independent of build_id:

- a lower epoch is refused;
- the same epoch is accepted only with the same exact-manifest digest;
- an intentional rollback is represented by the older artifact/manifest under a **newer** epoch.

Artifact SHA-256 and size remain required after signature verification: the signature authenticates the metadata; the hash authenticates the downloaded bytes.

### Trust rotation and recovery

A Client changes its Server pin only through an ordered rotation statement signed by the key it already trusts. Offline Clients may walk the retained rotation chain in generation order.

If the Server trust private key is lost, no valid rotation statement can be produced. Recovery is therefore an explicit per-Client operator action with the replacement public key supplied out of band; normal install/update does not auto-accept a new key.

An existing unreadable Server trust state fails closed rather than silently generating a replacement key.

---

## 8. Project routing and filesystem authority

A project maps:

```text
client_id
  └── project_id
        ├── physical_root
        ├── capabilities
        ├── writable_globs
        ├── allow_globs
        ├── deny_globs
        └── limits
```

The root may be any existing absolute directory selected by the operator, including / or a Windows drive root. Broad roots require explicit operator confirmation in installer/UI, not an arbitrary path-depth restriction.

### Filesystem request

```mermaid
sequenceDiagram
    autonumber
    actor A as MCP caller
    participant S as REACH Server
    participant C as Client
    participant P as Path policy
    participant F as Host filesystem

    A->>S: typed filesystem operation
    S->>S: Client/project/capability admission
    S->>C: exact typed operation + request_id
    C->>P: resolve root + path + rules + bounds
    alt refused
        P-->>C: closed error
        C-->>S: refusal
    else admitted
        P->>F: bounded operation
        F-->>P: data/result
        P-->>C: redacted/bounded result
        C-->>S: result
    end
    S-->>A: result + request_id
```

### Filesystem invariants

1. lexical traversal outside the root is refused;
2. symlink/reparse traversal is refused;
3. the internal .git store is an immutable safety deny for ordinary filesystem access;
4. configured limits bound reads, listings and searches;
5. write requires Write capability plus write-policy admission;
6. remove means move to the writable physical root's managed .lixeira, not blind unlink; cross-filesystem moves try rename first and use the bounded EXDEV-safe copy/remove fallback only when required;
7. atomic write/replace patterns are used where replacement is required;
8. likely-secret content/path policy is enforced before returning content.

### Access-rule precedence

```mermaid
flowchart TD
    P["Requested path"] --> A{"Immutable safety deny?"}
    A -->|yes| DENY["DENY"]
    A -->|no| B{"Explicit deny?"}
    B -->|yes| DENY
    B -->|no| C{"Explicit allow?"}
    C -->|yes| ALLOW["ALLOW"]
    C -->|no| D{"Inherited sensitive deny?"}
    D -->|yes| DENY
    D -->|no| ALLOW

    classDef ok fill:#c8e6c9,stroke:#2e7d32,color:#123b17;
    classDef bad fill:#ffcdd2,stroke:#c62828,color:#4a0b0b;
    class ALLOW ok;
    class DENY bad;
```

An explicit allow may open a sensitive inherited deny such as one specific .env when a human intentionally authorizes it. Explicit deny still wins. The internal .git safety deny remains immutable for ordinary filesystem tools.

---

## 9. Git inspection

git_read is read-only by construction.

Actions: status, diff, log, show.

There is no free-form Git command, flag list or mutation operation. The Client uses fixed subcommands with a sanitized environment, disables hooks/pagers/external diff/textconv/prompts and applies path/redaction bounds.

An optional repo selects a project-relative nested repository. It is confined like any other project path.

---

## 10. Command execution

### Ordinary Execute

exec_run runs one non-interactive command as the Client service account.

- Linux: /bin/sh -c.
- Windows: cmd.exe /d /s /c.
- Caller may provide a project-relative cwd.
- stdin is closed.
- One ordinary command per project at a time.
- Timeout and output limits are Server-owned runtime settings.
- The result carries exit code, signal, timeout and bounded stdout/stderr.
- Command/output is kept in rotating execution transcripts with redaction.
- The project root is a starting-directory boundary, **not a sandbox** for shell authority.

### Privileged Execute

exec_run_privileged is a separate capability.

```mermaid
sequenceDiagram
    autonumber
    actor A as MCP caller
    participant S as Server
    participant C as Client
    participant B as Privileged broker
    participant OS as root / SYSTEM

    A->>S: exec_run_privileged
    S->>S: capability + machine identity checks
    S->>S: sign authority-bearing claims
    S->>C: authorized privileged request
    C->>B: verify broker contract
    B->>OS: execute bounded command
    OS-->>B: outcome
    B-->>C: bounded result
    C-->>S: result
    S-->>A: outcome + request_id
```

The broker is installer-owned and privileged. The normal Client process does not gain permanent root/SYSTEM authority.

The Server-signed authorization covers request_id, client_id, bound Machine UUID, project_id, physical_root, exact command, cwd, effective timeout and expiry. The broker verifies that signature against the root/SYSTEM-owned pinned Server key, validates the target machine and cwd, rejects stale/far-future authorization, and **durably consumes request_id before spawn** in a bounded replay ledger. A replay is refused.

The writable Client state carries the request/result only as transport; it is not authority. The same bounded command runner provides timeout, output limits and process-tree cleanup.

Known operational consequence: the privileged broker's pinned Server key is installer-owned. After a Server trust-key rotation, Privileged Execute fails closed until the installer refreshes that privileged control state.

Lost command outcomes are not guessed or automatically replayed.

---

## 11. Global SSH administration

SSH is global Server functionality, separate from project/Client capabilities.

### Data model

Each saved connection contains:

- host;
- username;
- encrypted password;
- Access enabled/disabled;
- Sudo enabled/disabled.

The Admin/MCP view never returns the password or ciphertext.

### Credential protection

- A random 256-bit master key is generated automatically the first time global SSH is enabled.
- The key is stored in the Server private root .env.
- Connection credentials are encrypted with AES-256-GCM in ssh-connections.json.
- Rotation is explicit and re-encrypts saved credentials.
- Losing the master key means saved credentials must be re-entered; there is no second recovery key or external KMS layer.
- The key and encrypted SSH state live in the same operator-protected private root. Encryption protects credentials from casual/plaintext state disclosure, not from compromise of the REACH Server host/private root.

### Connection admission

**Test Connection** authenticates to the target without saving.

**Add Connection** always tests first. A failed authentication saves nothing.

Saved connections expose:

- **Access** — whether REACH may use the connection;
- **Sudo** — whether ssh_exec with sudo=true is allowed.

### SSH execution

```mermaid
sequenceDiagram
    autonumber
    actor A as MCP caller
    participant M as ssh_exec
    participant S as SshStore
    participant H as SSH host

    A->>M: host + command + sudo?
    M->>S: execute
    S->>S: global enabled?
    S->>S: exactly one enabled connection?
    S->>S: sudo policy allows request?
    S->>S: decrypt credential in memory
    S->>H: SSH password authentication
    H-->>S: stdout / stderr / exit
    S-->>M: bounded result
    M-->>A: result
```

Execution is non-interactive, time-bounded and output-bounded. sudo=true uses the saved credential and is refused unless that connection's Sudo policy is enabled.

**Current host-authentication limitation:** SshStore does not configure ssh2 hostVerifier/known-host pinning. ssh2 therefore auto-accepts the presented SSH host key. Password authentication proves the user credential to the peer but does not currently authenticate that peer to REACH. Use SSH only across a trusted network/path until host-key pinning is implemented; reverse-proxy trust does not mitigate this SSH-layer limitation.

Disabling global SSH makes every ssh_exec fail closed with DENIED.

Reverse proxies do not alter SSH routing. SSH always leaves the REACH Server and targets the saved hostname/IP directly.

---

## 12. Admin UI

The Admin UI is a self-contained vanilla web application generated by the Server. One design system owns theme, tokens and primitives; individual screens do not create parallel UI implementations.

Current navigation order:

1. Overview
2. Clients
3. Projects
4. SSH
5. System
6. API
7. Logs

### Screen ownership

| Screen | Primary truth |
|---|---|
| Overview | Server state, Client counts/status, deployment projection |
| Clients | identity, admission, online/build/update state, Auto Update, lifecycle actions |
| Projects | roots, capabilities, Access Rules, autosave, proposals |
| SSH | global SSH state, key readiness, saved connections, Access/Sudo policy |
| System | runtime knobs, logging, trusted proxies, deployment/runtime facts |
| API | endpoint catalog and request/session metrics |
| Logs | bounded operational/audit events and canonical raw log files |

Rule: if the Server does not own a fact, the UI must show it as unavailable rather than inventing a value.

The PNGs under docs/screens are visual reference material for the original six-screen UI and logo. Runtime data and behavior are owned by code; the current SSH screen is newer than that original image pack.

---

## 13. Configuration and persistence

The Server configuration is a strict JSON document activated atomically. Invalid edits never replace the last-known-good configuration.

Primary persistent state under REACH_PRIVATE_PATH:

```text
/reach-private/
├── config.json
├── proposal.json
├── server-trust.json
├── .env                    # SSH master key after SSH has been enabled
├── ssh-connections.json    # encrypted SSH credentials + policy
└── logs/
    ├── reach-...
    ├── audit-...
    └── exec-...
```

The deployment controller has a separate state/status path. Its sanitized status projection is mounted read-only into the Server.

No database is required for REACH product configuration.

### Runtime knobs

All mutable runtime defaults and bounds live in packages/shared/src/runtime-settings.ts.

| Setting | Default | Purpose |
|---|---:|---|
| heartbeat_interval_ms | 30 s | Client heartbeat |
| stale_ms | 90 s | stale-session threshold |
| handshake_timeout_ms | 10 s | handshake deadline |
| request_timeout_ms | 30 s | routed request/key-rotation wait |
| reconnect_initial_ms | 1 s | first retry delay |
| reconnect_max_ms | 60 s | retry ceiling |
| reconnect_jitter | 0.2 | retry jitter |
| admin_autosave_debounce_ms | 500 ms | Admin autosave |
| admin_refresh_interval_ms | 5 s | single Admin poller |
| auto_update_concurrency | 2 | simultaneous automatic Client updates |
| exec_default_timeout_ms | 10 min | normal command deadline |
| exec_max_timeout_ms | 60 min | hard command ceiling |
| exec_output_bytes | 200 KB | retained stdout and stderr each |
| admin_log_view_events | 500 | Admin log-window size |

No current knob requires restart.

### Trusted proxies

trusted_proxies is Server configuration, edited in System. It is intentionally excluded from AI proposals.

### AI configuration proposals

MCP can propose project/client policy changes but cannot approve them.

```mermaid
sequenceDiagram
    autonumber
    actor AI as AI agent
    participant MCP as REACH MCP
    participant P as ProposalStore
    actor H as Human
    participant C as ServerConfigStore
    participant CL as Connected Clients

    AI->>MCP: reach_config_propose
    MCP->>P: validate + create review items
    P-->>H: pending proposal
    H->>P: approve/reject individual items
    P->>C: apply approved item to current revision
    C->>C: atomic validation + activation
    C->>CL: policy sync
```

Proposal review is stale-safe. A configuration change after the proposal prevents remaining stale items from overwriting newer human state.

---

## 14. Client installation

The Server's service root / is a public install-discovery page. It advertises only installers that the current release can actually serve.

### Linux

```bash
curl -fsSL https://REACH-SERVER/install.sh | sudo sh -s -- --server-origin https://REACH-SERVER
```

Requirements: Linux x86_64, systemd, curl, tar, Node 24+ on root's PATH.

The installer:

1. reads signed release metadata;
2. selects the Linux Client artifact;
3. verifies size and SHA-256;
4. installs the runtime atomically;
5. creates/provisions bootstrap state;
6. installs service and update lifecycle;
7. starts the Client.

--run-as-user <existing-user> runs ordinary Client operations as that account. Any uid-0 account is refused as the normal Client service account.

A filesystem root / is valid only with explicit whole-disk confirmation (--allow-whole-disk).

### Windows

```powershell
$env:REACH_SERVER_ORIGIN='https://REACH-SERVER'; irm https://REACH-SERVER/install.ps1 | iex
```

Run from elevated PowerShell on Windows x64.

The Windows Client archive includes its pinned Node runtime. The ordinary Client task runs as LocalService; update and privileged-broker tasks run as SYSTEM.

A drive root such as C:\ is valid only with explicit whole-drive confirmation (REACH_ALLOW_WHOLE_DRIVE=1).

### Reverse-proxied installation

When the service plane sits behind a reverse proxy, configure that proxy's direct address/CIDR under **System → Trusted Proxies**. Install discovery can then generate the external HTTPS origin from trusted forwarded host/protocol values. Without explicit trust, forwarded headers are ignored.

### Uninstall and install ownership

The elevated installer writes an installer-owned record in the privileged control directory. That record, not Client-writable state, is the authority for what uninstall/update may touch.

Linux uninstall:

```bash
sudo sh /opt/reach-mcp-client/deploy/uninstall-linux.sh --state-dir /var/lib/reach-mcp-client --control-dir /etc/reach-mcp-client
```

Windows uninstall (elevated):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Program Files\REACH\Client\deploy\uninstall-windows.ps1"
```

Older installations that only have the legacy Client-writable install receipt are intentionally not trusted as an elevated deletion authority. Update them through the Admin **Update Client** path or remove/reinstall them manually.

---

## 15. Client update lifecycle

The Client updater derives the release origin from its own endpoint:

- ws:// → http://
- wss:// → https://

It downloads and verifies the Server-signed release envelope and platform artifact, stages the artifact, then hands replacement to the privileged platform lifecycle installed during setup.

```mermaid
stateDiagram-v2
    [*] --> requested
    requested --> staging
    staging --> restarting
    requested --> failed
    staging --> failed
    restarting --> applied
    restarting --> failed
    applied --> [*]
    failed --> [*]
```

A durable apply receipt is terminal truth. A reconnect or matching build alone is not treated as proof of update success.

Auto Update is per Client. It uses the same canonical update path as the manual **Update Client** action. New Pending registrations start with Auto Update enabled; legacy persisted records that predate the field remain manual until changed.

Identity, bootstrap and roots survive successful updates.

The public installer must not be run through that same Client's own Privileged Execute path: replacing the installation can terminate its broker mid-command. The normal Admin/Auto Update lifecycle is the self-update path.

---

## 16. Logging, audit and transcripts

Three concerns are separate:

- **operational logs** — runtime events;
- **audit log** — administrative/mutation outcomes without sensitive payloads;
- **execution transcripts** — command text/outcome/output, bounded and redacted.

Logs rotate by size/date and retain a bounded history.

The Admin Logs screen reads only canonical regular log files and follows no symlink.

Request metrics are a bounded process-local window and reset on Server restart. They are operational telemetry, not an external monitoring database.

---

## 17. Health and service contracts

GET /health is the service-plane health endpoint and is protected by the MCP bearer.

For deployment readiness, an unauthenticated active Server must answer exactly:

- HTTP 401;
- WWW-Authenticate: Bearer;
- empty body.

503 means setup mode/no active configuration.

The deploy controller treats any other result as failure.

---

## 18. Server deployment

Production runs a prebuilt Server image. Compose never compiles product source.

### Host bootstrap

A fresh deployment host prepares the persistent private root once:

```bash
sudo node deploy/prod/deploy.ts bootstrap \
  --private-path /srv/reach-private \
  --deployer-gid <docker-capable-deployer-gid>
```

The controlled deploy transaction runs on the target host:

```bash
node deploy/prod/deploy.ts deploy \
  --release release \
  --state /srv/reach-deploy/state \
  --private-path /srv/reach-private \
  --admin-bind <admin-bind-address> \
  --admin-allow-from <allowed-ip-or-cidr> \
  --tunnel off
```

For a tunnel-backed production deployment, omit --tunnel off and provide the tunnel binary/config inputs expected by the controller.

### Persistent Compose inputs

The root .env.example documents:

- REACH_IMAGE
- REACH_PRIVATE_PATH
- REACH_STATUS_PATH
- REACH_ADMIN_BIND
- REACH_ADMIN_ALLOW_FROM
- REACH_TUNNEL_BINARY
- REACH_TUNNEL_DIR
- optional service/admin bind and container-name overrides.

### OpenAI Secure MCP Tunnel

Production may add deploy/prod/compose.tunnel.yaml.

The tunnel:

- is a separate service in the same Compose stack;
- routes only /mcp to reach-server:8787;
- mounts its binary and private configuration read-only;
- can restart independently of the Server;
- is not present in STAGING.

OpenAI-side tunnel creation is an operator action, not something REACH fabricates. The current OpenAI workflow requires an OpenAI-hosted tunnel_id, a restricted runtime API key and a tunnel-client profile that can reach the private MCP server. Associate the tunnel with the intended Platform organization and ChatGPT workspace, validate it with the current tunnel-client doctor flow, then add the custom MCP server in ChatGPT using **Connection: Tunnel**. Keep tunnel credentials outside this repository.

The REACH sidecar configuration must target:

```text
http://reach-server:8787/mcp
```

and the OpenAI tunnel must never expose the Admin plane.

---

## 19. CI/CD

```mermaid
flowchart LR
    V["Validate<br/>public surface · lint · typecheck · tests · package · release checks"]
    TAG["Green tag"]
    REL["Build one release"]
    GH["Publish exact SHA + tag to GitHub"]
    STG["Deploy STAGING"]
    GATE["Staging Gate"]
    E2E["Blocking Staging E2E"]
    PROD["Deploy Production"]
    EV["Delivery Evidence"]
    RB["Manual rollback"]

    V --> TAG --> REL
    REL --> STG --> GATE --> E2E
    REL --> GH
    GH --> PROD
    E2E --> PROD --> EV
    PROD -.-> RB

    classDef validate fill:#e3f2fd,stroke:#1565c0,color:#102a43;
    classDef release fill:#fff9c4,stroke:#f9a825,color:#3d3200;
    classDef deploy fill:#c8e6c9,stroke:#2e7d32,color:#123b17;
    classDef danger fill:#ffcdd2,stroke:#c62828,color:#4a0b0b;

    class V,GATE,E2E validate;
    class TAG,REL,GH release;
    class STG,PROD,EV deploy;
    class RB danger;
```

The pipeline has eight ordered stages:

1. validate
2. tag
3. release
4. deploy_staging
5. verify_staging
6. e2e_staging
7. deploy_production
8. evidence

Heavy validation runs on main, Sprint delivery branches and explicit test/* branches. Ordinary work branches do not burn full CI by default.

A release is built once and promoted unchanged. STAGING and PROD consume the same release artifact.

Production deploy occurs only after:

- full validation;
- green tag/release;
- GitHub publication of the exact tested default-branch SHA;
- STAGING deployment;
- Staging Gate;
- blocking Staging E2E.

The deployment controller persists a monotonic deployment order so an older delayed pipeline cannot overwrite a newer deployment.

Rollback restores the controller's recorded previous known-good image and is explicit/manual.

---

## 20. Staging regression gate

STAGING is server-only and direct-access: no Secure MCP Tunnel.

The E2E harness uses real Client transport/dispatcher code with temporary Ed25519 identities, exercises the Admin API and cleans up every Client/state change it creates.

Every reproducible Linux runtime regression that reaches delivery should gain a blocking STAGING case. Native-only behavior is proven by its native test owner rather than simulated inaccurately.

---

## 21. Development and repository discipline

Requirements:

- Node.js 24+;
- npm;
- Git;
- TypeScript/ESM.

First-party source, tooling and tests are TypeScript. Generated release launchers may be .mjs; first-party source should not be.

Canonical local validation:

```bash
npm ci
npm run validate
```

Branch discipline used by the project:

1. umbrella branch from current green main;
2. focused child branches when the work merits separation;
3. ephemeral test/* branch for full CI;
4. merge retained child branches into the umbrella with --no-ff;
5. validate umbrella;
6. merge umbrella into main with --no-ff;
7. delete completed branches.

REACH is dogfooded as the default access path for its own repository.

---

## 22. Repository layout

```text
reach-mcp/
├── packages/
│   ├── shared/             # wire contracts, filesystem policy, identity, runtime settings
│   ├── client/             # transport, dispatcher, filesystem/Git/exec/update runtime
│   └── server/             # MCP, routing, config, Admin, trust, SSH, release/read models
├── deploy/
│   ├── client/             # Linux/Windows install, uninstall and update lifecycle
│   └── prod/               # image, Compose and deployment transaction
├── scripts/
│   ├── git-ci/             # staging, publication, remote deploy, delivery evidence
│   └── release/            # release/archive/manifest construction
├── tests/                  # repository, deploy, release and architecture gates
├── docs/
│   ├── architecture.md     # this canonical document
│   └── screens/            # UI visual reference images
├── SECURITY.md
└── README.md
```

---

## 23. Security model summary

REACH is designed around explicit trust boundaries, not around pretending remote execution is harmless.

### Protected by REACH

- Client authentication and Server authentication;
- explicit project/capability policy;
- filesystem confinement and path safety;
- sensitive-path defaults;
- bounded operations;
- human review of AI-proposed configuration;
- separate Privileged Execute authorization;
- encrypted saved SSH passwords;
- trusted-proxy allowlisting;
- signed release metadata;
- public-surface/secret checks in CI.

### Not guaranteed

- a shell command is not sandboxed to the project root;
- Privileged Execute has root/SYSTEM authority by design;
- SSH with Sudo has the target account's elevated authority by design;
- REACH cannot protect data after it is intentionally returned to an AI provider;
- REACH does not defend an already compromised host.

See ../SECURITY.md for the concise public security disclosure.

---

## 24. Current architecture verdict

**Implemented, deployed and actively dogfooded.**

The current system includes:

- distributed Server + Linux/Windows Clients;
- authenticated Client admission and Server trust;
- Read/Write/Execute/Privileged Execute;
- read-only Git inspection;
- Admin UI with seven screens;
- reverse-proxy-aware install discovery with explicit proxy trust;
- Linux and Windows installers;
- signed releases and Server-driven Client updates, including WSS/HTTPS origins;
- global encrypted SSH connections with Access/Sudo policy and MCP ssh_exec;
- staged CI/CD, exact-artifact promotion, GitHub publication and rollback evidence.

Future changes must be driven by a concrete requirement or defect. Do not reopen settled architecture or add generic machinery merely because a pattern exists.
