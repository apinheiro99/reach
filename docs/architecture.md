# REACH MCP — Architecture

**Status:** approved architecture with a working production implementation. Sprint 191 completed the SCOPE cutover/stabilization; REACH remains pre-alpha while Sprint 192 adds explicit Read/Write/Execute capabilities and the remaining bounded hardening backlog is completed. Implemented and approved-but-pending behavior is called out explicitly.
**Product:** REACH MCP — Remote Environment Access & Context Hub.
**Purpose:** the canonical architecture authority, for design, implementation, review and future AI context. The other documents link here instead of restating it: [development-environment.md](development-environment.md) (develop and rebuild the environment), [configuration.md](configuration.md) (configure and operate), [install.md](install.md) (install, distribution and current state).

---

## 1. Product purpose and boundary

REACH gives **ChatGPT Web** controlled access to explicitly authorized files and project environments through one MCP endpoint. Linux and Windows Clients also run governed, Client-local commands for explicitly Execute-enabled projects.

### REACH owns

- ChatGPT Web-facing MCP access;
- REACH Server and REACH Clients;
- authenticated client registration and routing;
- logical project/root routing;
- project capability discovery;
- controlled filesystem list/find/read/search;
- bounded image reads;
- policy-restricted write/edit/delete-as-trash;
- explicitly authorized Client-local command execution for Execute-enabled projects (ADR-0006; Linux and Windows Clients);
- separately granted root/SYSTEM execution (`exec_run_privileged`) for projects with Privileged Execute, authorized per request by a Server trust-key signature and run only by the installer-owned broker (ADR-0006 amendment);
- filesystem confinement and safety invariants;
- Web UI configuration and operational visibility;
- health/status;
- operational logs and audit;
- Client installation/update flow.

### REACH does not own

- generic SSH command execution;
- implicit/unscoped shell authority;
- Git workflow governance;
- Taiga workflow;
- generic remote administration;
- container orchestration;
- unrelated deployment orchestration;
- database control planes;
- a general-purpose secrets-management platform.

### Engineering principle

REACH is autonomous. Build, runtime, CI, tagging and release must not functionally depend on GitGate, Atlas, SCOPE or another unrelated project.

KISS and YAGNI are binding: protect against realistic failures; do not build speculative defensive machinery.

### Design principles

- **Outbound only.** Clients dial the Server; target machines expose no inbound REACH port.
- **Zero-touch onboarding.** Normal installation starts from one operator instruction to an authorized agent: access the target machine and install the Client. Artifact retrieval, identity creation, enrollment, bootstrap creation, service installation and first connection are automatic.
- **One owner per responsibility.** Client identity key generation belongs to the Client; public-key admission and routing belong to the Server; private environment defaults belong to deployment/private configuration; filesystem safety belongs to the Client safety engine. No duplicated owner or parallel credential system.
- **Explicit roots after onboarding.** The onboarding path may propose the agent's current project directory as the initial project root, and the Server must persist the resulting logical project mapping. The operator may explicitly authorize any valid absolute root, including a filesystem root such as `/` or a Windows drive root such as `C:\\`. REACH must not invent path-depth or topology restrictions as safety proxies. When the selected root exposes an entire filesystem/drive, the product must warn clearly that the whole filesystem/drive is being shared and require explicit operator confirmation before activation. There is no source-code hardcoded project root.
- **Read-only by default outside the controlled writable surface.** Initial controlled write access is limited to `temp/**` with delete-as-trash unless later changed through Server configuration/UI.
- **Bounded behavior.** Reads, search and listing operate under configurable limits.

---

## 2. Proven foundation to reuse

The current Dev MCP is a working prototype and provides proven implementation patterns that should be selectively ported rather than casually rewritten.

### Proven stack

- Node.js >= 24;
- TypeScript;
- ESM;
- `@modelcontextprotocol/server` and its Node adapter `@modelcontextprotocol/node` (MCP SDK v2);
- Zod;
- ChatGPT-facing MCP using Streamable HTTP.

Implemented runtime composition (Server): one Node HTTP listener exposes `/mcp` (stateless Streamable HTTP, dedicated bearer, a fresh MCP server and transport per request) and one WebSocket upgrade path for Clients, which is handed to the connection registry. `GET /health` is the single service-plane health contract and stays behind the same bearer: missing/wrong bearer returns 401; while no configuration is active it returns 503; with active configuration it returns the minimal operational snapshot (`status`, `server_build`, `repository_commit`, `uptime_seconds`, `config_active`, Client online/build/last-seen state and request totals). It never includes roots, private keys, bearer values, credentials or paths. There is no second readiness route. `GET /`, `GET /install.sh` and `GET /install.ps1` are the public install-discovery routes (`install-discovery.ts`): a minimal page with the canonical Client install commands for the request's own safe `Host` (never a forwarded header), and the two fixed installer scripts, whose bytes come only from the injected `ArtifactSource` by those two exact names; a command is advertised only while its installer exists, any other method is 405 and the page never depends on Admin or on an active configuration. Every other non-release, non-install path answers 404; there is no admin UI or MCP session state on this listener. Each MCP tool result carries the `request_id` that travelled on the wire to the Client. The MCP tools are one discovery tool, two configuration tools, the Server-local transcript reader `reach_exec_log_get` and one tool per shared operation; operations and the reader are addressed by `client_id` and `project_id`.

REACH is Node/TypeScript. **All first-party source, tooling and tests are TypeScript.** `.mjs` is not an accepted project source format. The repository has no first-party `.mjs` file: release, deployment, tooling and tests are `.ts` and run directly on Node >=24 (native type stripping, `tsc` for checking). The only `.mjs` names are generated release output: the packaged launchers `reach-client.mjs` and `reach-server.mjs` are produced from `scripts/release/launcher.ts` by stripping types at release build time, because the installers and the service unit reference those external filenames. Do not add `.mjs` source files. An exception is allowed only when a concrete runtime or packaging constraint makes TypeScript impossible, with explicit Product Owner approval and documentation of that constraint.

### Proven capabilities/primitives to port

- lexical path normalization;
- path confinement;
- secret-bearing path deny rules;
- additive deny patterns;
- likely-secret content redaction where appropriate;
- bounded file reads;
- bounded search;
- bounded directory listing;
- image type/size/dimension checks;
- restricted writes;
- atomic writes;
- delete-as-trash;
- trash retention/purge behavior;
- no SSH/SSHFS transport layer in REACH; Execute reuses the authenticated Client channel and remains explicit per project;
- focused security, confinement, portability, write and execution tests;
- MCP tool annotations/hints where useful.

Read-only Git inspection is one MCP tool, `git_read`, authorized by Read (never Execute). Its `git.action` is `status`, `diff`, `log` or `show` with typed arguments only: no command string, flag or argument list, so nothing can change a repository. The Client owns the only implementation (`packages/client/src/git-inspector.ts`): `execFile` without a shell, fixed subcommands, sanitized config and environment (hooks, pager, external diff and textconv off, no prompts, no optional locks), path policy, redaction, revision/path validation and timeout/output/count bounds. An optional `repo` selects a project-relative nested repository when a project root holds several (`/reach` with `reach-mcp/` and `reach-private/`); it is confined like any path (no absolute, `..` or symlink). Without `repo` the root itself must be a repository; a root that is not one is refused with the sorted immediate-child repositories it holds, and none is chosen for the caller. Git workflow governance is not a REACH responsibility, and REACH has no runtime dependency on GitGate.

---

## 3. Core topology

```text
ChatGPT Web
    |
    | MCP through OpenAI Secure MCP Tunnel
    v
REACH Server
    |
    +-- MCP API
    +-- Web UI
    +-- central configuration authority
    +-- routing / health / audit / logs
    |
    +====== authenticated persistent WS ======+
    |                                         |
    v                                         v
REACH Client                              REACH Client
Host / VM / Container A                  Host / VM / Container B
    |                                         |
    +-- authorized roots                       +-- authorized roots
```

Target machines do not expose an inbound REACH port.

Each Client initiates one authenticated outbound WS connection to the Server.

Clients may be on different hosts, networks, clouds or countries. They only need outbound reachability to the Server.

### Server network endpoints

The Server exposes **two listeners** with separate responsibilities. **8787** is the service plane: `/mcp` for ChatGPT-facing MCP, `/client` for persistent Client WebSocket sessions, `/health`, read-only release routes under `/release/...`, and the minimal Client enrollment exchange needed for zero-touch installation. **8788** is the administrative plane: `/` and `/admin/...` only.

The OpenAI Secure MCP Tunnel routes only `/mcp` on 8787. Client machines reach the Server directly on the local/private network; Client↔Server traffic does not depend on the OpenAI tunnel.

Administrative reachability is not hardcoded in public source. Port 8788 has no application login in the MVP, so its protection is the network boundary: the Server defaults to loopback and the production deployment must state its exposure explicitly (`REACH_ADMIN_BIND` for host publication, `REACH_ADMIN_ALLOW_FROM` for the allowlist, no defaults, supplied as deployment configuration outside the repository). A non-loopback bind is supported only with an explicit source IP/CIDR allowlist and the network boundary around it. The allowlist is checked against the direct peer address, never `X-Forwarded-For`; proxying the admin plane is out of scope for now. The Web UI may later change Clients, projects, roots, modes and key rotation, but it is not required for first installation.

Admin UI structure (implemented, `packages/server/src/admin-ui/`). The page is one self-contained vanilla document with one owner per responsibility, so a change is made once and reaches every screen: `theme.ts` owns every color (dark is the polished theme; light only fills the same semantic slots), `design.ts` owns spacing, radii, type scale and shell geometry, `components.ts` owns the canonical primitives (Card, Pill, Row, Toggle, Input/Field/Select, Button, Table, Unavailable state, Autosave indicator; a view calls `UI.pill(text, tone)` and never styles a pill itself, so reshaping the pill token reshapes every pill), `nav.ts` owns the single menu list (Overview, Clients, Projects, System, API, Logs) that both the sidebar and the router are built from, `shell.ts` owns the full-viewport frame, the whole-viewport network background and the hash router, and each view has its own module. The Overview reads only `/admin/api/state` and `/admin/api/clients`: the Server classes each Client once as pending, enabled or disabled and joins the live-session facts (online/offline, last seen), so the counters and the donut always add up. The OpenAI tunnel, private mount and latest actions cards come from `GET /admin/api/deployment` (`deployment-status.ts` and `deploymentView` in `system-info.ts`): the deployment controller's read-only status projection, the Server's own private directory and the newest audit events; the controller stays the only authority, the browser probes nothing, and unavailable or other-build state is shown as such. Structural tests (`packages/server/tests/admin-ui.test.ts`) fail on a duplicated or reordered menu, a second implementation of a primitive, or a color outside `theme.ts`. The Clients screen (`clients.ts`) is a view over `/admin/api/clients` and the Enable, Disable, Update Client and Rotate Key actions. Its one Status column is operational and comes only from Server facts: no live session is Offline, a live session the Server marked `compatible=false` is Incompatible (connected, never Offline, with the two protocol versions and builds the Server reported; the browser compares no versions), any other live session is Online. Enabled/Disabled is the semantic toggle (green on, red off, with a text label), not a status pill, and Pending stays a visible onboarding note. Update Client is offered only for an online, `update_capable` Client with no update in flight and calls the Server's update endpoint, whose refusal is shown as is; Rotate Key needs a compatible online Client. The table header is sticky once, in the shared table primitive, inside the table card's own scroll area. It reuses the same shell, tokens and components, refreshes on the shell's one poller and holds no policy. The Projects screen (`projects.ts`) edits the Client/project/root/mode mappings through the one `/admin/api/config` owner with ~500 ms autosave (Access reuses the Clients enable/disable endpoint). The System screen reads `/admin/api/system` (Server identity, free space of the configured log and artifact directories, runtime and process facts; its tunnel and release cards read the same `/admin/api/deployment` read model as the Overview). The API screen reads `/admin/api/endpoints`, the one endpoint catalog (`endpoint-catalog.ts`: only routes that exist, status from owner facts) plus the Server's request counters; average latency, p95 and request rate come from the one bounded, process-local sample of the newest 500 terminal requests that `ClientConnectionRegistry` owns (`request-metrics.ts`), exposed as `metrics` by the same endpoint; they reset on restart and the screen says so. The Logs screen reads `/admin/api/logs`, a bounded read-only view (`log-reader.ts`) over the existing operational and audit files: only canonical regular files in the configured log directory, no symlinks, capped files, bytes and events. The footer shows the Server's `server_build`, which the release pipeline sets to the Git tag version. The approved visual contract for the six screens is the image pack `docs/screens/01_overview.png` to `06_logs.png` (logo: `07_logo_reach.png`): structure, proportions and hierarchy follow it, while every value comes from an owner read model and an unavailable one is shown as unavailable; the footer version also refreshes on the shell's one poller, whose cadence is the Server-owned runtime setting `admin_refresh_interval_ms` (default 5 s, 1 s to 60 s, Server only, never sent to Clients): the shell reads it from `/admin/api/state` and re-arms that single timer when an operator changes it, with no restart and no per-screen interval. Where each displayed value comes from is recorded in [admin-ui-data-status.md](admin-ui-data-status.md).

Release download and first enrollment require only service-plane network reachability. No admin tunnel, manual credential relay or manual bootstrap editing is part of the normal onboarding path.

Shared storage, NFS, SMB or centralized filesystems may be used by an operator but are **not** REACH architecture requirements.

---


## 3A. Architecture diagrams — C4 model

The diagrams below are normative visual views of the approved architecture. Text in this baseline remains the source of truth if a rendering tool does not support a Mermaid feature.

### C1 — System Context

```mermaid
flowchart LR
    U["👤 Operator / Product Owner"]
    GPT["🤖 ChatGPT Web"]
    OAI["☁️ OpenAI Secure MCP Tunnel"]
    REACH["🔥 REACH MCP\nRemote Environment Access & Context Hub"]
    HOSTS["🖥️ Authorized Hosts / VMs / Containers\nLinux + Windows"]
    GIT["🌐 GitLab / GitHub\nEngineering + Public Distribution"]

    GPT -->|"MCP requests"| OAI
    OAI -->|"Streamable HTTP / MCP"| REACH
    U -->|"Admin / Setup / HITL approval"| REACH
    HOSTS -->|"Clients initiate authenticated outbound WS"| REACH
    GIT -.->|"Build / release artifacts"| REACH

    classDef human fill:#ffe082,stroke:#f57f17,color:#212121,stroke-width:2px;
    classDef ai fill:#b3e5fc,stroke:#0277bd,color:#0d2740,stroke-width:2px;
    classDef core fill:#ff8a80,stroke:#b71c1c,color:#3d0000,stroke-width:3px;
    classDef infra fill:#d1c4e9,stroke:#512da8,color:#24133f,stroke-width:2px;
    classDef host fill:#c8e6c9,stroke:#2e7d32,color:#123b17,stroke-width:2px;
    classDef repo fill:#f8bbd0,stroke:#ad1457,color:#4a0b25,stroke-width:2px;

    class U human;
    class GPT ai;
    class OAI infra;
    class REACH core;
    class HOSTS host;
    class GIT repo;
```

### C2 — Container / deployable view

```mermaid
flowchart TB
    GPT["🤖 ChatGPT Web"]

    subgraph SERVER["🔥 REACH Server deployment"]
        MCP["MCP Endpoint\nStreamable HTTP"]
        ROUTER["Routing + Client Registry"]
        CFG["Configuration Service\nFile-backed + last-known-good"]
        UI["Web UI / Admin API\nSeparate exposure boundary"]
        HITL["Pending Proposal + HITL Approval"]
        LOG["Operational Log"]
        AUDIT["Audit Log"]
        PRIV["Deployment-owned persistent configuration"]
    end

    subgraph CLIENTA["🟢 REACH Client — Host A"]
        CA["Persistent WebSocket Client\nEd25519 challenge auth"]
        DA["Typed Operation Dispatcher"]
        FSA["Filesystem Safety Engine"]
        RA["Confined Project Roots"]
        QA["Per-project Mutation Queue"]
    end

    subgraph CLIENTB["🟢 REACH Client — Host B"]
        CB["Persistent WebSocket Client\nEd25519 challenge auth"]
        DB["Typed Operation Dispatcher"]
        FSB["Filesystem Safety Engine"]
        RB["Confined Project Roots"]
        QB["Per-project Mutation Queue"]
    end

    GPT --> MCP
    MCP --> ROUTER
    UI --> CFG
    UI --> HITL
    HITL --> CFG
    CFG --> ROUTER
    CFG --> PRIV
    ROUTER <==>|"Authenticated persistent WS"| CA
    ROUTER <==>|"Authenticated persistent WS"| CB
    CA --> DA --> FSA --> RA
    DA --> QA --> FSA
    CB --> DB --> FSB --> RB
    DB --> QB --> FSB
    ROUTER --> LOG
    ROUTER --> AUDIT
    CFG --> AUDIT

    classDef api fill:#90caf9,stroke:#1565c0,color:#0d2b45,stroke-width:2px;
    classDef core fill:#ffab91,stroke:#d84315,color:#4e1806,stroke-width:2px;
    classDef ui fill:#fff59d,stroke:#f9a825,color:#3e3100,stroke-width:2px;
    classDef safe fill:#a5d6a7,stroke:#2e7d32,color:#103414,stroke-width:2px;
    classDef store fill:#ce93d8,stroke:#7b1fa2,color:#35103f,stroke-width:2px;
    classDef obs fill:#b0bec5,stroke:#455a64,color:#172126,stroke-width:2px;

    class MCP api;
    class ROUTER,CFG core;
    class UI,HITL ui;
    class CA,DA,FSA,RA,QA,CB,DB,FSB,RB,QB safe;
    class PRIV store;
    class LOG,AUDIT obs;
```

### C3 — Component view

```mermaid
flowchart LR
    subgraph SERVER["packages/server"]
        SMCP["MCP Adapter"]
        SADMIN["Admin / Web UI API"]
        SROUTE["Request Router"]
        SREG["Client Registry"]
        SCONF["Config Manager"]
        SHITL["Proposal / HITL Manager"]
        SOBS["Health / Logs / Audit"]
        SWS["WS Session Manager"]
    end

    subgraph SHARED["packages/shared"]
        SCHEMA["Typed Schemas / Zod"]
        TYPES["Shared Types"]
        ERR["Error Contract"]
        SAFETY["Filesystem Safety Primitives"]
        REDACT["Deny / Redaction Rules"]
        BOUNDS["Bounds / Limits"]
    end

    subgraph CLIENT["packages/client"]
        CWS["WS Connector"]
        CAUTH["Ed25519 Identity + Challenge Auth"]
        CDISPATCH["Operation Dispatcher"]
        CQUEUE["Per-project Mutation Queue"]
        CROOT["Project Root Check"]
        CFS["Filesystem Adapter"]
    end

    SMCP --> SROUTE
    SMCP --> SHITL
    SADMIN --> SCONF
    SADMIN --> SHITL --> SCONF
    SROUTE --> SREG --> SWS
    SCONF --> SROUTE
    SROUTE --> SOBS

    SWS <==> CWS
    CWS --> CAUTH
    CWS --> CDISPATCH
    CDISPATCH --> CQUEUE
    CDISPATCH --> CFS
    CQUEUE --> CFS
    CROOT --> CFS

    SMCP -.-> SCHEMA
    SWS -.-> SCHEMA
    CWS -.-> SCHEMA
    CDISPATCH -.-> SCHEMA
    CFS -.-> SAFETY
    CFS -.-> REDACT
    CFS -.-> BOUNDS
    SROUTE -.-> TYPES
    CFS -.-> ERR

    classDef server fill:#ffccbc,stroke:#bf360c,color:#421400,stroke-width:2px;
    classDef shared fill:#b39ddb,stroke:#4527a0,color:#21104b,stroke-width:2px;
    classDef client fill:#c5e1a5,stroke:#558b2f,color:#1d3510,stroke-width:2px;

    class SMCP,SADMIN,SROUTE,SREG,SCONF,SHITL,SOBS,SWS server;
    class SCHEMA,TYPES,ERR,SAFETY,REDACT,BOUNDS shared;
    class CWS,CAUTH,CDISPATCH,CQUEUE,CROOT,CFS client;
```

### C4 — Code / module responsibility view

```mermaid
flowchart TB
    subgraph SRC["reach-mcp source repository"]
        subgraph SERVER["packages/server"]
            ENTRY_S["server/main.ts"]
            MCP_S["mcp/*"]
            ROUTING_S["routing/*"]
            CONFIG_S["config/*"]
            ADMIN_S["admin/*"]
            OBS_S["observability/*"]
            TRANS_S["transport/ws/*"]
        end

        subgraph CLIENT["packages/client"]
            ENTRY_C["client/main.ts"]
            SESSION_C["session/*"]
            DISPATCH_C["dispatcher/*"]
            ROOTS_C["roots/*"]
            FS_C["filesystem/*"]
            QUEUE_C["mutation-queue/*"]
        end

        subgraph SHARED["packages/shared"]
            SCHEMAS["schemas/*"]
            PATHS["filesystem/path-policy/*"]
            SECRETS["filesystem/secret-policy/*"]
            LIMITS["filesystem/limits/*"]
            MUTATION["filesystem/mutation-guards/*"]
            ERRORS["errors/*"]
        end
    end

    ENTRY_S --> MCP_S --> ROUTING_S --> TRANS_S
    ENTRY_S --> CONFIG_S
    ENTRY_S --> ADMIN_S --> CONFIG_S
    ENTRY_S --> OBS_S

    ENTRY_C --> SESSION_C --> DISPATCH_C
    DISPATCH_C --> QUEUE_C --> FS_C
    DISPATCH_C --> FS_C
    ROOTS_C --> FS_C

    TRANS_S --> SCHEMAS
    SESSION_C --> SCHEMAS
    DISPATCH_C --> SCHEMAS
    FS_C --> PATHS
    FS_C --> SECRETS
    FS_C --> LIMITS
    FS_C --> MUTATION
    ROUTING_S --> ERRORS
    FS_C --> ERRORS

    classDef entry fill:#fff176,stroke:#f57f17,color:#403000,stroke-width:2px;
    classDef server fill:#ffab91,stroke:#d84315,color:#4e1806;
    classDef client fill:#aed581,stroke:#558b2f,color:#1d3510;
    classDef shared fill:#b39ddb,stroke:#4527a0,color:#21104b;

    class ENTRY_S,ENTRY_C entry;
    class MCP_S,ROUTING_S,CONFIG_S,ADMIN_S,OBS_S,TRANS_S server;
    class SESSION_C,DISPATCH_C,ROOTS_C,FS_C,QUEUE_C client;
    class SCHEMAS,PATHS,SECRETS,LIMITS,MUTATION,ERRORS shared;
```

---

## 3B. Critical sequence diagrams

### Sequence — zero-touch Client enrollment and first connection

```mermaid
sequenceDiagram
    actor O as 👤 Operator
    participant A as 🤖 Authorized install agent
    participant C as 🟢 REACH Client
    participant S as 🔥 REACH Server

    O->>A: Access machine X and install the Client
    A->>S: GET release manifest + platform artifact
    A->>A: Verify hash/size and install runtime
    A->>C: Start first-run enrollment
    C->>C: Generate client_id + Ed25519 keypair locally
    C->>C: Keep private key local only
    C->>S: Enrollment(public key + non-secret metadata)
    S->>S: Verify proof of private-key possession
    S->>S: Register Client as Pending with public key only
    S-->>C: Pending; no operational access
    O->>S: Enable Client through Admin UI/API
    S->>S: Mark Client Enabled
    C->>C: Persist private key + local bootstrap with restrictive permissions
    C->>S: Open persistent WebSocket
    S-->>C: Random challenge
    C-->>S: Ed25519 signature(challenge)
    S->>S: Verify signature with stored public key and Enabled state
    S-->>C: Connection accepted
    S->>S: Mark Client ONLINE
    A-->>O: Connected
```

The Server never receives or stores the Client private key. The public key is the Server-side identity material and may be mirrored in the owner's private recovery/configuration repository. Authentication happens when a WebSocket connection is opened; ordinary messages on that established connection are not re-signed individually. Reconnection performs a fresh challenge/response.

### Sequence — Normal filesystem read/write request

```mermaid
sequenceDiagram
    participant G as 🤖 ChatGPT Web
    participant M as 🔵 MCP Endpoint
    participant R as 🔥 Router
    participant C as 🟢 REACH Client
    participant F as 🛡️ Filesystem Safety
    participant D as 📁 Authorized Root

    G->>M: operation(client, project, relative path)
    M->>R: Typed request + request_id
    R->>R: Resolve logical Client/project
    R->>C: Request over existing WS
    C->>F: Validate operation

    alt Read-only operation
        F->>F: Confinement + deny + symlink/reparse + bounds
        F->>D: Read/list/search
        D-->>F: Result
    else Mutation
        F->>F: Confinement + write policy
        F->>F: Serialize through project mutation queue
        F->>F: Re-evaluate overwrite guard at execution time
        F->>D: Atomic edit/write or delete-as-trash
        D-->>F: Result
    end

    F-->>C: Typed result/error
    C-->>R: response(request_id)
    R-->>M: Correlated response
    M-->>G: Result
```

### Sequence — AI configuration proposal + HITL

```mermaid
sequenceDiagram
    actor O as 👤 Operator
    participant G as 🤖 ChatGPT
    participant M as 🔵 Admin MCP Tool
    participant S as 🔥 REACH Server
    participant UI as 🟡 Web UI
    participant C as 🟢 REACH Client

    G->>M: Propose configuration change
    M->>S: Create pending proposal
    S->>S: Validate candidate config
    S-->>M: Proposal ID / pending
    M-->>G: Awaiting human approval

    S-->>UI: Show pending diff
    UI-->>O: Display effective changes

    alt Operator approves
        O->>UI: Approve
        UI->>S: Activate proposal
        S->>S: Atomic config activation
        S->>C: New effective configuration
        S-->>UI: Active
    else Operator rejects
        O->>UI: Reject
        UI->>S: Discard proposal
        S-->>UI: Rejected
    end
```

### Sequence — Heartbeat, failure and reconnect

```mermaid
sequenceDiagram
    participant C as 🟢 REACH Client
    participant S as 🔥 REACH Server
    participant UI as 🟡 Web UI

    C->>S: WS connect + authenticate
    S-->>C: Accepted
    loop While healthy
        C->>S: heartbeat / keepalive
        S-->>C: alive
    end

    rect rgb(255, 235, 238)
        Note over C,S: Client/container/network becomes unavailable
        S->>S: Heartbeat timeout / stale session
        S->>S: Mark Client OFFLINE
        S-->>UI: Offline / last-seen
    end

    rect rgb(232, 245, 233)
        Note over C: Client becomes available again
        C->>C: Bounded reconnect backoff
        C->>S: New WS connection with same identity
        S->>S: Confirm old session is not healthy
        S-->>C: Accepted
        S-->>UI: ONLINE
    end
```

### Sequence — First boot / setup mode

```mermaid
sequenceDiagram
    actor O as 👤 Operator
    participant S as 🔥 REACH Server
    participant UI as 🟡 Setup UI
    participant M as 🔵 MCP Endpoint

    S->>S: Start and inspect private configuration

    alt Configuration missing/incomplete
        S->>S: Enter SETUP MODE
        M-->>M: /mcp and /client refuse normal operation
        M-->>O: /health remains protected and reports 503; canonical /release files remain read-only
        M-->>O: Setup required + operator-facing setup location
        O->>UI: Open the administrative Web UI over HTTP
        UI->>S: Valid initial configuration
        S->>S: Validate + atomic activation
        S->>S: Exit SETUP MODE
    else Configuration valid
        S->>S: Load last-known-good configuration
        S->>S: Start normal operation
    end
```


## 4. Server authority and Client role

### REACH Server

The Server is the central control plane and source of truth for operational configuration.

It owns:

- ChatGPT-facing MCP endpoint;
- Web UI;
- client registration;
- client/project mapping;
- project roots;
- Read/Write/Execute capability configuration: each project stores explicit `capabilities { read, write, execute }`, Read, Write and Execute are enforced at Server admission and Client execution (Linux and Windows Clients run `exec_run` as described in [configuration.md](configuration.md)), and a legacy `mode` record is normalized one way, never granting Execute ([configuration.md](configuration.md)); Execute follows ADR-0006 and is implemented for Linux and Windows Clients;
- routing;
- safe limits;
- observability;
- audit;
- persistence of private configuration.

### REACH Client

The Client is intentionally thin.

It:

- generates and owns its unique Ed25519 private/public keypair;
- keeps the private key local and never transmits it;
- establishes/re-establishes the persistent outbound WebSocket connection;
- proves identity once per connection by signing a Server challenge with Ed25519;
- receives typed project operations;
- executes filesystem operations locally and, when explicitly authorized, bounded Linux command execution;
- enforces non-negotiable code-level safety invariants.

The Client is an execution/enforcement point and identity-key owner, not an independent operational policy authority.

### Project root authority

The Server is the only authority over which directory a project exposes. Any valid absolute path is allowed; a filesystem or drive root requires explicit confirmation in the Admin UI. There is no Client-local root list that can veto it.

The host-level boundary is the OS account the Client runs as, with its permissions and ACLs.

When Server configuration changes, the effective project/root policy is sent to the Client. The Client accepts it when each root resolves to an existing directory, otherwise it refuses the whole snapshot and keeps the last good one. Every operation stays confined to the accepted real root; REACH imposes no path-depth or topology rule.

---

## 5. Logical routing model

A single Client may expose multiple explicitly configured roots.

Example:

```text
client: scope-dev
  project: scope       -> /scope
  project: etc         -> /etc
  project: gitlab-mcp  -> /some/physical/path
```

Normal MCP operations use logical identities only:

- `client`;
- logical `project`/root name;
- path relative to that root.

Example target:

```text
client=scope-dev
project=scope
path=docs/example.md
```

ChatGPT does not need to know the Client IP, host name, transport port or physical filesystem root during normal operation.

The Server resolves logical identities to physical configuration and routes the request.

Cross-client and cross-project routing must be explicit and unambiguous.

---

## 6. Filesystem safety model

Requests operate inside an explicitly configured project root.

### Non-negotiable invariants

- reject lexical traversal such as `../`;
- reject absolute-path escape from the requested root;
- never permit deletion of the configured project root itself;
- Execute is explicit per project and disabled by default; there is no SSH, PTY, persistent shell session or implicit command authority;
- Privileged Execute is a separate grant, disabled by default and never implied by Execute; each elevated command needs a short-lived, single-use Server signature bound to the Client's Machine UUID, verified by the root/SYSTEM broker against the installer's pinned key;
- typed operations only;
- bounded reads/writes/search/results;
- delete uses trash behavior rather than immediate unlink where applicable.

### Symlinks

REACH does **not follow symlinks** for filesystem operations.

If an operation encounters a symlink:

- refuse the operation;
- return an explicit error saying the target is a symlink and access through it is not permitted;
- tell the caller/operator that the real target must be exposed deliberately as another configured project root if access is desired.

This applies to read, search, write, edit and delete.

Explicit mount/bind points inside an authorized root are allowed because they are intentional filesystem topology rather than path redirection by symlink.

### Default project posture

New project/root configuration defaults to **read-only**.

If controlled-write is explicitly enabled, the initial writable surface is restricted to `temp/**` with delete-as-trash unless the operator deliberately expands it.

Secret-bearing files such as `.env`, keys and credentials are denied by default.

CI/CD definition files such as `.gitlab-ci.yml`, workflow files and equivalent execution-control files are **not writable by default**. An operator may explicitly allow them, but that is a deliberate trust decision because changing CI/CD definitions can become shell-equivalent execution through the runner.

All ordinary policy values are centrally configurable through Server/Web UI. Non-negotiable safety invariants remain code-level constraints.

The project access model is one canonical policy object, not an ACL hierarchy and not one project per permission level. `physical_root` defines the readable base scope; `writable_globs` narrows the mutation surface when controlled write is enabled; `deny_globs` are additive restrictions that win over writable allowlists; limits travel with the same effective policy. Server persistence, wire policy sync, Client enforcement and Admin UI all consume that same contract. The Dev MCP's proven `PROJECT_ROOT` + restricted write paths + additive deny rules + trash-delete behavior is the behavioral reference, adapted to REACH's distributed Server-owned policy model rather than copied as a parallel implementation.

The approved Admin interaction is a right-side Project Access drawer over the Projects page, visually matching `docs/screens/REACH 08_MCP Project Access Dashboard.png`. It edits the full project access policy as one draft with explicit Save changes/Cancel (the scoped exception to autosave, see Configuration editing); its tabs are Access & Permissions (the rules), Configuration (JSON) (the canonical policy object, read-only) and Details (identity and rule counts); the row-level UI must not imply that adding another logical project is the way to express a narrower writable path.

### Symlink discovery behavior

Direct operations on a symlink target remain refused. Directory listing and search do not fail merely because a directory contains symlinks; they skip symlink entries and continue safely without traversal.

### Protected overwrite guard

A full-file overwrite is refused when the existing target contains content that the read policy would deny or redact. This prevents a redacted read from later being written back over the original and destroying protected content.

Targeted `edit_file`-style mutation remains the preferred mechanism when safe matching is possible.

---

## 7. Client identity, enrollment and keys

Each Client has:

- a unique `client_id`, which on first run is the **Machine UUID** of its OS machine (below);
- one Ed25519 keypair generated locally by that Client;
- one private key that never leaves the Client machine;
- one public key stored by the Server as the Client authentication identity.

### Access Rules and granular approval

The path evaluator is the one owner of Access Rule precedence (immutable safety deny, explicit deny, explicit allow, inherited sensitive deny, inherited allow); sensitive defaults such as `.env` are inherited denies a human can override with an explicit allow, only the internal `.git` store is immutable. MCP-proposed changes are reviewed item by item through the Server (`ProposalStore`); direct Admin edits are already human-authorized. See `docs/configuration.md`.

### Runtime configuration ownership

Mutable runtime behavior (heartbeat, stale, handshake and request timeouts, reconnect backoff, Admin autosave debounce) is owned by the `runtime` section of the Server config, with its defaults, bounds and live-apply behavior declared once in `packages/shared/src/runtime-settings.ts`. The Server reads it at the moment of use, pushes the Client-side values with the welcome and every policy snapshot, and the Admin UI reads the debounce from the state API. A repository guard (`tests/runtime-guard.test.ts`) fails when a declared default is written as a literal elsewhere. Details and the knob table: `docs/configuration.md`.

### Machine UUID, identity versus authentication

The Machine UUID is one stable, **non-secret, application-neutral** identifier of an OS machine, so REACH, GitGate, RAG, Bridge and any future orchestrator derive the same value for the same machine. The specification carries no application label or salt:

1. native id: Linux `/etc/machine-id`, or Windows SMBIOS `Win32_ComputerSystemProduct.UUID`;
2. canonical form: the id trimmed, surrounding `{ }` and every `-` removed, lowercased; it must be exactly 32 hex digits, otherwise the derivation fails closed;
3. digest: SHA-256 of the 32 ASCII bytes of the canonical form; keep the first 16 bytes;
4. representation: those 16 bytes as lowercase hex in `8-4-4-4-12` groups; no UUID version or variant bits are set.

Test vector: `0123456789abcdef0123456789abcdef` (also `01234567-89AB-CDEF-0123-456789ABCDEF` and `{01234567-89ab-cdef-0123-456789abcdef}`) gives `3eb1bd43-9947-eb76-2998-e566ccc2e099`. The owner is `machineUuid` in `packages/shared/src/identity.ts`; only `packages/client/src/machine-identity.ts` touches the OS, with no hostname, MAC or random fallback.

It identifies and never authenticates: Ed25519 challenge-response stays the only proof, on every connection. The Client sends `machine_uuid` in the hello (unsigned, correlation only). A first-run Client takes its `client_id` from it, so a reinstall of a registered machine cannot create a second logical Client: the Server refuses a new `client_id` that reports an already registered Machine UUID (`AUTH_FAILED`, no record written). The Server stores `machine_uuid` on the Client record as a server-owned field, unique across Clients, never part of the human edit.

Compatibility for Clients registered before this change (random `client_id`, no `machine_uuid`): the record keeps its `client_id`, status and projects. The first connection that proves its existing key and reports a Machine UUID binds it once to that record; from then on a reinstall of that machine is reconciled to the same logical Client, and the same `client_id` reported from another machine is refused. Because the Machine UUID is not secret it never replaces a key: a fresh key under a known `client_id`, or under a registered Machine UUID, is refused until the governed Rotate Key flow (proven with the current key) changes it, and rotation preserves Pending/Enabled. A different Machine UUID is a different Client and follows normal Pending admission. Known limit: a legacy record that has never reconnected since this change has no bound Machine UUID, so a reinstall before its first reconnect enrolls as a second Pending Client; recovery of a machine whose key was lost is an operator action (Story #110 lifecycle).

The hostname is only the suggested friendly name: the Server keeps the first free of `name`, `name-1`, `name-2`, ...; it is never identity. The Client build from the hello is retained by the Server after the session ends and shown in health.

### Zero-touch enrollment

Normal enrollment is zero-touch up to registration when an authorized agent can access the target machine and the machine can reach the Server service plane:

1. the agent downloads the correct platform Client artifact from the Server and verifies the release manifest/hash;
2. the Client derives its `client_id` (the Machine UUID) from the native OS machine identifier and generates its Ed25519 keypair locally;
3. the Client keeps the private key in protected local state and sends only its public key plus non-secret enrollment metadata and proof of private-key possession to the Server;
4. the Server stores the Client identity/public key as **Pending**; Pending Clients have no operational access;
5. a human explicitly selects **Enable** in the Admin UI/API;
6. the Server marks the Client **Enabled** and returns effective logical project/policy defaults;
7. the Client stores the Server endpoint, local private key and install-time root in protected local state;
8. the Client opens a persistent outbound WebSocket;
9. the Server sends a fresh random challenge and the Client signs it with Ed25519;
10. the Server verifies the signature and Enabled state before accepting the connection.

The normal operator interaction is one instruction to install the Client plus the explicit human Enable gate. No credential copy/paste, admin-port tunnel or hand-written bootstrap is part of first enrollment. Disabled Clients are disconnected and refused until re-enabled.

There is no hardcoded/default project root. The installer may propose the install agent's current working directory, but that root exists only after an unambiguous choice or explicit confirmation is persisted at install and mapped logically by the Server. Any normal question is about that root choice only, never identity or credentials. Controlled write access starts at `temp/**` unless private deployment configuration says otherwise.

### Key rotation

KISS flow:

1. the operator requests rotation through the administrative UI;
2. the Server asks the connected Client to generate a fresh Ed25519 keypair locally;
3. the Client keeps the candidate private key in memory and sends only the new public key; its valid key is not touched;
4. the Server durably stages that public key NEXT to the valid one and only then tells the Client to commit (`rotate_committed`);
5. the Client writes the candidate as its identity and reconnects with it; either key authenticates until then;
6. the first reconnect that proves the new key promotes it, and only then is the old keypair no longer accepted.

Failure matrix: if the Server cannot persist the staged key, no commit is sent and the old key keeps working; if the commit is lost or the Client cannot write its file, the Client keeps the old key, which the Server still accepts; if the Client crashes after writing, the Server already holds the new key; if promotion cannot be persisted, the staged key still authenticates and the next proof retries. No single failure leaves the two sides without a common key.

There is no Server-generated Client secret to display, copy or recover.

### Server trust and signed release metadata

Decision: [ADR-0005](decisions/ADR-0005-server-trust-identity-and-signed-release-metadata.md). Until this contract only the Client proved its identity; the Client never authenticated the Server, and the release manifest was unsigned, so SHA-256 protected only against corruption. One chain now covers the control channel and the release metadata:

- **One Server trust key.** One persistent Ed25519 key owned by the Server (private half only in `/reach-private`). Its public half is pinned in the Client Bootstrap, the only owner of persistent Client configuration. The same key authenticates the WebSocket handshake and signs the release manifest; there is no second signing key, certificate hierarchy or crypto family.
- **First trust is TOFU, stated plainly.** The installer pins the key it fetches from the Server it was pointed at, which is trust on first use under the V1 premise of a local/controlled network. It is not authentication of the first HTTP fetch; an operator can supply `REACH_SERVER_TRUST_KEY` out of band instead. After pinning the Client never accepts another key because of a hostname or address.
- **Server authenticates before the Client identifies itself.** After the Server's challenge a current Client sends only a fresh nonce; the Server answers with a signature over a protocol label, both nonces and the Server key; the Client verifies it with the pinned key and closes on failure, so no `client_id`, key or signature has left it, and only then does it send its hello. The welcome and any refusal carry the proof again. A pre-change Client keeps the old two-frame flow only as an incompatible, management-only session used to update it; a compatible build cannot use it.
- **Signed envelope.** Manifest v2 stays byte-for-byte as produced by the release builder, which remains its only owner; the Server never rewrites it. It is served inside a Server-signed envelope `{ release_epoch, manifest, signature }`, where the signature covers a domain label, the canonical `release_epoch` and the exact manifest bytes. The Client verifies the envelope and epoch before parsing the manifest and before trusting any `build_id`, `download_path`, hash or size; SHA-256 and size stay mandatory for the artifact itself.
- **Freshness by epoch, not by clock or build id.** A Server-owned, persisted, monotonic `release_epoch` lives in the signed envelope, outside the manifest; the Client persists the highest accepted epoch and refuses a lower one, and refuses the same epoch when the digest of the exact manifest bytes differs. An intentional rollback is published with a greater epoch. `build_id` stays opaque with exact-equality compatibility.
- **Rotation.** A new Server key is accepted only through a statement signed by the currently pinned key with a greater `rotation_generation`. If the old private key is lost, recovery is a recorded operator re-bootstrap of the fleet, never an automatic acceptance.
- **Clients installed before pinning** pin once, on their first connection with a valid signed handshake, then run strictly.

Not covered in V1: an attacker active during first install or the one-time pin, compromise of the Server host or key, traffic confidentiality and denial of service. Ownership: the Server owns the key, the epoch and the signatures; the Client Bootstrap owns the pin, the highest accepted epoch and the rotation generation; the browser/Admin UI owns none of it.

---

## 8. Server-Client connection lifecycle

Exactly one active connection is allowed per `client_id`.

- Client opens one persistent outbound WebSocket to the Server;
- the Client first authenticates the Server with the pinned Server trust key, then authentication of the Client occurs once per connection with a fresh Server challenge and Ed25519 signature (see "Server trust and signed release metadata");
- ordinary messages on an authenticated connection are not individually re-signed;
- second simultaneous connection for the same `client_id` is rejected explicitly;
- heartbeat/keepalive determines healthy vs stale;
- stale/closed connection marks Client offline;
- while running, Client retries with bounded backoff;
- if Client/container is stopped, Server simply shows it offline;
- when Client starts again, it reconnects with the same identity and performs a new challenge/response;
- exact heartbeat/retry intervals are configuration/implementation details, not architecture constants.

The Client owns its private identity key. The Server owns admission, the Client public-key registry, routing, heartbeat state and lifecycle policy.

The Client initiates transport because the Server may not be able to open an inbound connection through NAT/firewall.

### Policy outcome diagnostics

The Client answers every `policy_sync` with one `policy_result`, in order on the same socket: `applied`, or `refused` with a closed reason (`OUTSIDE_ROOT`, `NOT_FOUND`, `NOT_DIRECTORY`, `BAD_REQUEST`, `INTERNAL` for anything unclassified) and, when one policy failed, its `project_id`. No message, path, root or exception text travels. A refusal stays fail-closed: the Client keeps its last good snapshot, reads nothing more from that socket, closes it once the outcome is written and reconnects with the ordinary backoff.

The Server connection registry owns the last refusal of each Client, in memory only: it survives disconnects and reconnects, a newer refusal replaces it, and only an `applied` outcome clears it (a Server restart forgets it). It is a diagnostic and grants no access; delivery is best effort, and a lost outcome is sent again by the next refused snapshot.

Operators see it in the Clients screen Status cell (`policy_refusal` in `GET /admin/api/clients`: reason, project, time of the latest report and `occurrences`). The operational log follows the condition, not its retries: one WARNING for a new reason or project, nothing for an identical repeat (nor for the disconnect that follows it, nor for the connect of a Client whose refusal stands), and one RUNNING `policy recovered` line with the final count. The reconnect itself is never delayed or suppressed.

### Concurrent ChatGPT conversations

The Server does not need to know which ChatGPT conversation originated a request.

Multiple conversations may issue concurrent requests through the same MCP endpoint and same Client WS connection.

Every operation has a unique request/correlation identifier. Responses must correlate to the correct request and never mix.

Reads may execute concurrently. Mutations are serialized per logical project/root through a simple queue so two concurrent conversations cannot silently overwrite each other's changes. Any overwrite/read-safety guard that depends on current file contents is re-evaluated when the queued mutation actually executes, not only when it is first accepted.

Timed-out mutation operations are **not automatically replayed** because execution state may be unknown. No ETag, transaction or generalized idempotency framework is required for MVP.

---

## 9. Runtime layout

The source repository, private operator material and installed Client runtime are separate concerns. The Product Owner's DEV environment currently uses the `/reach` umbrella for source/private material, but those paths are environment-specific rather than public product defaults.

### Server

Production runs from a built Server artifact/image and does not require Git metadata or a working source checkout. Server configuration, proposal state, operational logs and tunnel material are explicit deployment inputs/mounts derived from an operator-selected persistent root; no source repository path is part of the product contract.

### Private configuration

Private configuration, credentials, keys/certificates and environment-specific recovery/provisioning material are operator-owned and never part of a public artifact. In the Product Owner environment, live Server/Client private runtime files are grouped under `reach-private/runtime/server` and `reach-private/runtime/client`, while provisioning remains separate under `reach-private/provisioning`. That private layout is not a product default.

### Client

The Client is installed **once per machine**, never once per logical project. Canonical install defaults are:

- Linux: `/opt/reach-mcp-client`;
- Windows: `C:\\Program Files\\REACH\\Client`.

Both are explicitly overridable by the operator. The bootstrap file is separate from the install directory and is the only local owner of endpoint, Client identity and credential. A machine may run Server, Client or both.

### Persistence

Persistence is explicit and deployment-owned. Production accepts an operator-selected persistent root as an installation input, then mounts only the concrete files/directories each service needs. The root may be empty on first boot (setup mode) or pre-seeded from operator backup/recovery material. The Client bootstrap remains a separate protected operator file. REACH does not require any particular storage backend or private repository.

---

## 10. First boot and setup mode

If required private configuration is missing/incomplete:

- REACH enters **setup mode**;
- normal filesystem/data-plane capabilities remain disabled;
- MCP endpoint remains reachable enough to report that setup is required and provide the setup location/instructions;
- project operations remain unavailable until setup completes.

The administrative Web UI/API is served over HTTP under `/admin/...` of the private 8788 listener and is not published through the ChatGPT tunnel path, which routes only `/mcp`.

Web UI is the canonical production configuration path.

No manually created production `.env` is required for Server setup.

The Web UI may persist structured configuration in a simple file-backed format (for example YAML or JSON). Exact representation is implementation detail as long as it is simple, inspectable and safely written.

---

## 11. Web UI behavior

The Web UI is operational, configuration-oriented and intentionally small.

### Dashboard should expose

- Server health;
- build/repository version;
- uptime;
- connected/disconnected Clients;
- last-seen/heartbeat;
- Client version;
- exposed logical roots/projects;
- effective access mode;
- recent errors;
- config validity;
- useful request/failure/timeout counters where they materially help operations.

### Configuration editing

Normal configuration uses **autosave**.

Changing an ordinary field, select/combo, toggle or checkbox persists automatically after a short debounce/validation interval.

There is **no generic Save button** for inline fields.

Ordinary inline Projects fields (project id, root, default policy) remain autosave. The one scoped exception is the Project Access drawer: it is a transactional draft over one project's whole access policy, so it has explicit Save changes / Cancel. Cancel discards the draft; Save changes writes the complete policy back to the project and the same ~500 ms autosave then persists it through the one config endpoint, atomically.

Explicit action buttons are reserved only for actions that are inherently actions rather than field edits, such as:

- approve/reject an AI-generated configuration proposal;
- rotate/revoke a credential;
- destructive operations that are not ordinary configuration edits.

There is no generic Save/Confirm button for ordinary inline configuration changes; the Project Access drawer's Save/Cancel is the single, scoped exception described above.

---

## 12. AI-assisted configuration and HITL

REACH may expose only the small typed administrative surface needed for the MVP: inspect current configuration, create/replace the single pending proposal, and inspect proposal status. No generic administrative CRUD layer is required.

All AI/MCP-originated configuration mutations are proposal-based, regardless of whether a field is classified as security-sensitive:

1. ChatGPT creates/edits a pending configuration proposal;
2. proposal remains inactive;
3. Web UI shows the effective diff;
4. human operator explicitly approves/rejects;
5. only after approval does Server atomically activate the change.

Human-originated ordinary Web UI edits continue to use autosave. The MVP keeps at most one active pending AI proposal; a newly accepted proposal replaces the previous pending candidate rather than creating a workflow system. Approval always revalidates the candidate against the current configuration before atomic activation.

This is explicit **human-in-the-loop (HITL)** governance.

Read-only inspection of current configuration may be exposed directly.

Autosave must never bypass the HITL approval gate.

---

## 13. Configuration integrity

- approved configuration changes activate atomically;
- invalid configuration must never replace the last-known-good active configuration;
- configuration must remain file-backed for MVP;
- no database-backed control plane is required.

---

## 14. Logging and diagnostics

Logs exist to diagnose and reconstruct what happened. They are not decorative.

### Operational log

Primary persisted log is human-readable plain text.

Useful fields include:

- timestamp;
- severity;
- component/module/function;
- request/correlation identifier when applicable;
- concise message.

Standard levels:

- DEBUG;
- INFO;
- WARNING;
- ERROR;
- CRITICAL;
- optional RUNNING-style operational level if it materially improves live visibility.

Console may use colors. Persisted files must not contain ANSI color escapes.

Heartbeat/connection lifecycle should be visible without becoming noisy.

A human, GPT or Claude with authorized access should be able to diagnose failures from logs rather than guess.

Never log secrets/credentials/file contents by default.

### Rotation

Operational logs use one rotation mechanism with two triggers:

- midnight;
- configurable maximum file size.

Default retention: **5 days**.

Retention/size settings are configurable in Web UI.

Implemented (Task #138): the six levels are DEBUG, INFO, RUNNING, WARNING, ERROR, CRITICAL, in that order, with RUNNING the default threshold; the threshold lives in the `logging` section of the Server config with the size and retention, and a change applies to the next line without a restart. Lifecycle events (server started, Client connected/disconnected, key promoted, configuration and proposal decisions) are RUNNING; per-request completions are INFO. Files are named by date, `reach-YYYY-MM-DD.log` and `audit-YYYY-MM-DD.log`; a line that would pass the size limit goes to the next same-day segment (`.1`, `.2`, ...), and all segments of a date older than the retention are deleted together. Every operational and audit text passes one redaction function (`packages/server/src/redact.ts`) immediately before it is written, at every level, which replaces passwords, bearer/basic credentials, URL credentials, API keys, token and secret assignments (including `.env` style) and private-key blocks with `[REDACTED]` and keeps the rest of the text. The audit trail is never filtered by the operational level. Connection lines carry `machine_uuid`, `display_name` and `client_build` when known. Command transcripts are a third, separate record (`exec-transcripts.ts`, `exec-YYYY-MM-DD.log`), the only one that holds a command and its output, redacted; `exec_run` waits its command timeout plus `request_timeout_ms` and a lost answer is `EXEC_INDETERMINATE` (details in [configuration.md](configuration.md)).

---

## 15. Audit trail

Audit is separate from operational logging.

Purpose: answer **who did what, where, when and with what result** without creating banking-grade compliance infrastructure.

Default audit scope is broad/enabled. Web UI may allow categories to be disabled later.

Compact records should include the minimum useful context:

- timestamp;
- actor/source (`operator-ui`, `mcp-proposal`, `client-enrollment` or `system`);
- client;
- project/root;
- operation/action;
- target/path when applicable;
- request/correlation identifier;
- result.

Do not record file contents, credentials or secrets.

Audit uses the same single rotation mechanism:

- midnight trigger;
- earlier trigger by size;
- default 5-day retention;
- Web UI configurable.

Audit must not become a duplicate of full application logs.

---

## 16. Process lifecycle and upgrades

Server and Client are independent services/processes.

They may run in containers, VMs or physical hosts.

### Runtime

- services may start automatically with their local supervisor;
- failed processes may be restarted by that supervisor;
- no Client-local or hidden self-update; automatic Client update exists only when the Server-owned per-Client `auto_update` policy is explicitly enabled.

### Upgrade

Upgrade is governed:

1. deploy/download new artifact;
2. restart;
3. verify health.

The product must not silently mutate itself to a new version.

---

## 17. Client packaging and platform support

REACH uses **one npm workspace source repository** with explicit package ownership:

```text
reach-mcp/
  packages/
    server/
    client/
    shared/
```

Server and Client are distributed as independent runtime artifacts, while security-critical filesystem primitives and shared wire schemas remain single-owned in `packages/shared`.

One release build produces, from the same opaque build identity and repository commit:

- a Linux x64 Server runtime artifact;
- a Linux x64 Client `.tgz`;
- a Windows x64 Client `.zip`;
- one release manifest carrying final-byte SHA-256 hashes/sizes and the exact compatibility declaration.

Client installation is machine-level. Linux uses the installed release artifact plus systemd; Windows uses the installed release artifact plus a native Scheduled Task/startup mechanism. No native `.exe`/ELF compilation is required for MVP. Direct `git clone` remains valid for development only and is not the installation contract.

The installer/onboarding remains simple and explicit: binaries are installed to the machine-level install directory, while the Client's protected local state is created on that machine and stores the Server endpoint, `client_id`, Ed25519 private key and install-time root. Only the public key is Server-side identity material. The normal production path has no hand-written bootstrap or Server-issued Client secret; any manual bootstrap file retained in DEV is migration compatibility, not the target contract. REACH never silently updates itself.

### Windows filesystem safety

Windows support must include platform-specific confinement tests and guards:

- case-insensitive normalization for confinement/deny checks;
- normalize drive-letter, UNC and backslash forms;
- treat junctions/reparse points as symlink-equivalent and refuse traversal;
- reject NTFS alternate data stream syntax;
- reject reserved device names;
- validate trash/rename semantics on Windows.

Windows CI must exercise traversal case variants, ADS, junction/reparse-point handling and UNC/path normalization.

---

## 18. Versioning and compatibility

The single REACH source repository retains the existing repository/tag versioning scheme generated by the project's CI process. Server and Client artifacts report that actual build/tag version.

Do **not** introduce SemVer as a second versioning system.

At connection time, Server and Client report their actual running opaque build identifier for observability, troubleshooting and update targeting.

**Wire compatibility is one protocol version, not the build (Task #334, Issue #268).** The shared wire contract owns one integer `PROTOCOL_VERSION` (`packages/shared/src/wire/messages.ts`); the Client declares it as `protocol_version` in its hello and the Server's runtime gate is exact equality with its own: same protocol, compatible, whatever the two builds; different or missing protocol, incompatible. The build stays exact, opaque release/update identity: `update_available` and Auto Update still compare `client_build` with `server_build`, so a compatible Client on another build is still offered an update. The welcome is unchanged (pre-protocol Clients parse a strict frame), so the protocol version travels only in the hello; refusals keep the code `INCOMPATIBLE_BUILD` (the code pre-protocol Clients treat as terminal) and name both protocol versions (`client_protocol`, `"missing"` for a pre-protocol hello, and `server_protocol`) and both builds. The release manifest keeps recording the build it ships (`compatibility.strategy = "exact"` is release identity, not the runtime gate).

Rollout/rollback boundary: builds that implement the same `PROTOCOL_VERSION` are compatible peers and may roll forward and back freely in any mix. `PROTOCOL_VERSION` is bumped only when a frame changes incompatibly, and every bump is a migration boundary handled like an upgrade today: older-protocol Clients become management-only until they are updated. Builds from before this change send no protocol version: they are legacy recovery targets (management-only when known and Enabled, so Update Client still reaches them), never protocol-compatible peers. Introducing `protocol_version` is a one-way migration boundary across pre-protocol Servers: a pre-protocol Server parses the hello with a strict schema that rejects the unknown `protocol_version` field before admission, so a protocol-aware Client is refused by it outright (not even management-only). Rolling the Server back below this change is therefore not supported once Clients are protocol-aware; those Clients reconnect only after the Server rolls forward again (regression: `packages/shared/tests/wire.test.ts`).

No negotiation framework, compatibility range, SemVer layer or version parser is introduced. Protocol 2 is the migration boundary that adds the typed `exec_status` and `exec_cancel` operations; a Protocol 1 Client remains management-only until it receives the current Client build.

Installation/update has two governed modes, both owned by the Server. Manual mode remains the default: an operator explicitly requests an update for one Client. Auto Update is an explicit per-Client opt-in stored in Server-owned configuration; a newly registered Client starts with it `on`, while a record persisted before the field existed reads as `off`; when it is `on`, the Server may automatically request that Client's update when a newer canonical Server build is available. A Client never decides to self-update and never polls or schedules updates locally.

RAG-backed design guidance for Client lifecycle work: upgrades should remain staged and reversible; compatibility, administrative authorization and live connectivity are separate concerns and must not be collapsed into one status; an incompatible authenticated Client should fail closed for normal project operations while preserving only the minimum management channel needed for truthful diagnostics and recovery/update. Manual update remains explicitly operator-triggered; Auto Update is permitted only for Clients whose Server-owned `auto_update` policy is enabled. Remote update in either mode must reuse the canonical release/manifest ownership, verify the replacement before activation, preserve identity and local authorization state, and leave a recoverable previous installation until the new Client is proven healthy. These principles guide Client lifecycle work and must be revalidated against the canonical RAG MCP endpoint before code changes.

**Management-only session (Task #146).** Five things are decided separately, each by one owner on the Server: authentication (the Ed25519 proof), administrative authorization (Pending / Enabled / Disabled in the config), wire compatibility (exact `protocol_version` equality, Task #334; the build is not an input), management connectivity (the live session) and operational readiness (normal project operations). A known, Enabled Client that proves its key but speaks another or no protocol version keeps its socket and its heartbeat. The compatibility decision lives only in the Server's session (`compatible=false`) and is never encoded on the wire: the Server sends the same welcome (`compatible=true`) that every build, including those deployed before this change, already parses, because their handshake schema is strict and drops the socket on any other shape. Such a session is never sent a policy snapshot, a request or a key rotation: `route()` refuses it with `INCOMPATIBLE_BUILD` before any dispatch, so safety never depends on the Client restricting itself. An unknown, Pending or Disabled incompatible Client is still refused with `INCOMPATIBLE_BUILD` and never registered. Health and the Clients API expose `compatible` (null when the Client never connected) next to the Client build; the Clients API also exposes each live Client's `protocol_version` and the Server's `server_protocol`, so the screen shows Server facts and compares nothing.

**What this does and does not give the current fleet (migration bootstrap for Story #145).** A pre-change Client binary stays connected, visible as Incompatible with its build, and heartbeating, which ends the "generic Offline" blind spot. It cannot be updated remotely: it implements no update command, and its only remote operations are project file operations that exact compatibility deliberately forbids for an incompatible build, so no REACH message can replace its binary and none will be added for that purpose (granting an incompatible Client project or filesystem access to overwrite itself would break the binding rule). The one-time bootstrap is therefore explicit: the operator runs the release installer once on each host that still has a pre-change Client, from the Server's download page, which installs a build that understands the update command. From that build on, updates are centralized and Server-governed (Task #147/#149, extended by Story #155): the Server asks, manually or through permitted Auto Update policy, and the Client downloads and verifies the release from the Server's own manifest, activates it and keeps the previous installation until the new one is healthy. Until a host has had the one-time install it stays visible but not manageable.

**Canonical Client update trigger (Task #147; extended by Story #155).** Manual update continues to use the Admin API `POST /admin/api/clients/<id>/update` and is audited. Auto Update uses the same Server-side trigger path and the same Client wire command; it is not a second updater. An Enabled Client with persisted `auto_update=true` is eligible for automatic triggering when the Server observes that its reported `client_build` differs from the canonical `server_build`, provided it is connected, `update_capable=true` and has no update already in flight. In both modes the Server mints one opaque `update_id` and sends one `update` frame carrying only that id on that Client's session; the frame carries no URL, path, command or build. A Client says in its hello that it can handle it (`update_capable`, optional, so a pre-change hello still parses); the Server refuses to send it to any other Client (`unsupported`) because a pre-change binary has no handler and would drop the socket. It is allowed on an incompatible (management-only) session, which is exactly the Client that needs it, while `route()`, policy sync and key rotation stay blocked. One update per Client is in flight (`busy`), whichever trigger asked and across reconnects; only a terminal state (`failed` or `applied`) frees the slot, and every retry is a new attempt with a fresh `update_id`. A Client already on the canonical build is `current` and is never updated.

The Client does only what an unprivileged process can and should: it derives the release origin from its own bootstrap endpoint (plain `ws://` only), reads the release manifest v2, selects its artifact by role/os/arch, downloads it (size-bounded, no redirect), verifies size and SHA-256, and stages the archive in `update/` next to its bootstrap. Only after that does it ask the platform lifecycle owner to apply it; a failure earlier changes nothing and is reported with a closed reason (`unsupported`, `current`, `manifest`, `artifact`, `verification`, `staging`, `handoff`), never a path or text. Before the handoff the Client reports `staging`, `restarting` and `failed`, each with the `update_id` it was given; `restarting` only means the replacement was handed over, because the Client cannot wait for its own replacement, and it is never success.

**Update attempt lifecycle and the durable apply receipt (Task #166).** The pre-handoff states cannot say how the privileged apply ended, so the contract separates intent, progress and result, and gives each one owner. The Server alone mints the `update_id` (the existing request-id grammar) and keeps one record per Client in `update-lifecycle.ts`, across reconnects. The Client runtime hands over the apply request, `update/apply-request.json` in its state directory (written by Task #167): `{schema_version: 1, update_id, from_build, target_build, artifact_sha256}`, correlation metadata only and never an authority, because the installer still re-verifies the staged bytes, the manifest and the trust. The privileged apply wrapper (Linux and Windows, same logical schema) is the only author of the terminal result, `update/apply-result.json`: the same fields plus `state` (`applied`, or `failed` with the closed reason `apply`), no path, origin, secret or timestamp, written atomically after the installer returns. The Client never fabricates `applied`: after every welcome it reads the latest result and reports it as an `update_receipt` frame, and the Server accepts it from any authenticated session, so it survives a reconnect and a Server restart. File I/O on each platform belongs to Task #167; this Task fixes the schemas (`UpdateApplyRequest`, `UpdateApplyResult`), the wire frames and the Server state machine.

State machine per Client: `requested -> staging -> restarting -> applied | failed`, and `failed` may also end an attempt before the handoff with a pre-handoff reason. Rules the Server enforces: a state counts only for the attempt on the session that was asked, and only as a forward move (`requested -> staging -> restarting`, `failed` until a receipt; never `restarting -> staging`, a duplicate changes nothing); an attempt that never reached `restarting` dies with its session, while `restarting` survives a reconnect, keeps the Client `busy` and stays `restarting` until a matching receipt arrives, so reconnecting, being online or reporting the target build is never proof of success; a repeated identical receipt is idempotent, a receipt for the same `update_id` with another build, hash or state is refused and changes nothing, an attempt in flight must match the builds it was asked with, and an older receipt never overrides a newer attempt in flight; after a Server restart the first authenticated receipt restores the last terminal result without creating an attempt in flight. A `failed` result never retries by itself. Manual mode requires the operator to ask again. Auto Update marks that Client's automatic rollout as failed and does not retry it until a later operator action or a later canonical build creates a new rollout opportunity according to the Auto Update controller. Every new attempt gets a fresh `update_id`. `current` remains a trigger outcome, not a terminal result.

The replacement is the installer's job, not a second updater. Linux: `install-linux.sh` registers a path unit that fires on the Client's marker file and a root one-shot service that runs `apply-update-linux.sh`, which reruns the public `install.sh` on the staged archive (`--staged`). The staged file is written by the Client's account, so it is trusted for nothing: `install.sh` checks its size and SHA-256 against a fresh manifest before anything changes, then the unchanged low-level installer swaps the tree atomically (the old one is removed only after the new one is in place), keeps the bootstrap, receipt and unit, and restarts the Client. Windows: `install-windows.ps1` registers a trigger-less one-shot SYSTEM task, `REACH Client Update`, whose script lives in the state directory; the Client runs it by name, and it reruns `install.ps1` (copied out of the install first, since the install directory is moved aside) with the staged archive. A running Client cannot stop its own installer because the update runs in a separate task. The Linux runtime account is `reach-mcp` unless `--run-as-user <existing-user>` chose another; an explicit flag switches it in place, otherwise a rerun or update keeps the root-owned unit's `User=` (the Client-writable receipt never overrides it), root is refused, and only an account REACH created is ever removed.

Preserved by construction: the Client id, Machine UUID, Ed25519 key, install-time root and project assignments live in the bootstrap or the Server config, which no update step reads or rewrites (the installers' rerun keeps the bootstrap and only follows the endpoint). Auto Update is Server-owned and per-Client (new registrations start `on`, legacy records without the field read `off`, and an edit that omits it preserves the stored value); it never creates a Client-local scheduler or second updater. The Server rolls eligible Auto Update Clients progressively, one Client at a time, and advances only after the current attempt reaches durable `applied` and the Client reconnects healthy on the canonical build; any terminal failure pauses further automatic rollout until an operator intervenes. Turning `auto_update` off prevents new automatic attempts and does not cancel an attempt already in flight. Not provided: a new credential system, a downgrade or rollback command (a failed update before the swap leaves the previous install running; after a successful swap, rollback is another update to the Server's canonical build), or updating a pre-change Client remotely: those builds need the one-time per-host installer run described above, after which later updates may be manual or Auto Update according to the Server-owned policy. Linux and Windows are both covered by the same contract; native Windows execution is proven structurally here and by the live proof Task, not by this repository's tests.

---

## 19. Server packaging / public deployment

The Server is intended to have a portable containerized deployment path.

Production/public deployment should use a built image/artifact rather than requiring a Git working tree inside the running container.

Docker/Compose may be used for public/production deployment.

Development may use Incus/systemd where that is the real environment, but those are not public product requirements.

---

## 20. CI/CD principles

CI starts early and remains self-contained.

Initial quality gate should cover:

- public-release/public-surface check;
- lint;
- typecheck;
- focused automated tests;
- build/package.

REACH CI/runtime/release must not require GitGate, Atlas, SCOPE or another external project.

Tag/release jobs are self-contained in the REACH repository and may use direct `git tag` + push through the GitLab CI job token or equivalent repository-native mechanism. SCOPE/GitGate governance may guide development process, but it is not a runtime/build/tagging dependency.

Public GitHub publication is also CI-owned. After a green default-branch pipeline, the `Publish GitHub` job (stage `publish`, between `release` and `deploy`) pushes exactly `CI_COMMIT_SHA` to GitHub `main` and the same green pipeline tag, using operator-owned publication material on the `docker-prod` host. The publication root is `REACH_PUBLICATION_PATH` when supplied, otherwise `$HOME/reach-prod/reach-private`; it contains `credentials/github/reach-mcp` plus `config/github.env`. The corresponding public key is registered on the GitHub `reach-mcp` repository as a write-enabled Deploy Key; the private key remains host-local and mode `0600`. `main` is updated with `--force-with-lease` bound to the remote `main` observed just before the push (an empty expectation on first publication), so an unexpected remote advance fails the job instead of being overwritten. Tag, Task-branch and failed pipelines never publish, and a failed publication blocks `Deploy Production`. GitGate is governance-only for REACH (branches, commits, merges, CI gate): `.gitgate.json` declares no mirror or publication.

Deployment orchestration is centralized on the dedicated GitLab runner `gitlab-runner-prod-01` (runner #7, logical tag `reach`). Application hosts are deployment targets, not generic CI executors. The runner transports the exact release plus the existing deployment controller over pinned SSH with environment-scoped, protected credentials; `deploy/prod/deploy.ts` still executes on the target and remains the single deployment/rollback transaction owner. STAGING is server-only and direct-access: no OpenAI Secure MCP Tunnel exists there. PROD keeps the Server + Secure MCP Tunnel stack. STAGING and PROD have distinct credentials, persistent roots and GitLab resource groups (`reach-staging`, `reach-production`). Because resource-group serialization alone does not prevent an older delayed pipeline from running after a newer one, the target deployment state persists a monotonic `deployment_order`; a candidate that is not newer is refused before Docker mutation, while rollback keeps the high-water mark. Task branches never deploy; Sprint/default delivery branches may deploy according to the Story #242 gate sequence.

Do not introduce cosmetic lint bureaucracy.

CD should mature alongside deployable product slices rather than being postponed until the application is "finished".

Deployment target details must come from configuration/environment, not source hardcoding.

Rollback should restore a known-good artifact/configuration where deployment automation exists.

---

## 21. Migration from Dev MCP

This project's own engineering workflow is REACH-first: REACH is the default path for its supported operations, and the live boundary (what is proven, what awaits deployment) is kept in [development-environment.md](development-environment.md#reach-first-dogfooding). Dev MCP is a separate system that stays active and unchanged for other projects; REACH does not depend on it, and moving this workflow to REACH implies no Dev MCP retirement.

Historical migration principles (they guided the move to REACH-first; they are not current obligations):

1. do not break the current working ChatGPT access path;
2. selectively port proven primitives/tests rather than importing old history blindly;
3. deploy REACH alongside Dev MCP;
4. connect ChatGPT Web to REACH while Dev MCP remains available;
5. dogfood REACH against a safe REACH root;
6. prove read/search/write/security/restart/reconnect;
7. install Client on SCOPE and expose `scope -> /scope`;
8. perform controlled comparison where useful;
9. move normal access to REACH only after evidence;
10. retire Dev MCP only after explicit Product Owner decision.

Public GitHub publication and Dev MCP retirement are independent decisions.

---

## 22. Public GitHub publication vs usable release

Public publication may happen **before** REACH is generally usable.

The repository should truthfully state:

- pre-alpha / active development;
- a production deployment exists and is being actively dogfooded, but general-use readiness is not yet declared;
- canonical Client installation is implemented for Linux and Windows and remains under hardening validation;
- the distributed Server + Client architecture is implemented; the SCOPE cutover is complete and bounded production hardening is still in progress.

Early publication exists to expose real engineering work, architecture, roadmap, CI evolution, security model, HITL governance and implementation progress.

Do not hide limitations and do not overstate maturity.

### Minimum gate for changing status to generally usable

1. **Security baseline**
   - authenticated WS;
   - unique Client Ed25519 identities with Client-held private keys;
   - root confinement;
   - symlink refusal;
   - default secret protection;
   - Execute, when enabled, is explicit per project, Client-local and audited; no SSH/PTY/persistent-shell side channel.

2. **Reliability baseline**
   - reconnect behavior;
   - last-known-good configuration preservation;
   - no automatic replay of timed-out mutations.

3. **Portability baseline**
   - Client works on Windows and Linux;
   - Server has containerized deployment;
   - no functional dependency on SCOPE/GitGate/Atlas.

4. **Operability baseline**
   - functional Web UI;
   - setup mode;
   - useful logs/audit;
   - health visibility;
   - autosave.

5. **Release-quality baseline**
   - green CI;
   - focused tests;
   - clean install from scratch validated;
   - explicit/manual upgrade path validated.

Until these are met, public status remains development/pre-alpha.

---

## 23. Public documentation/security disclosure

Public documentation should clearly state that content explicitly requested through REACH may be transmitted to ChatGPT/OpenAI as part of fulfilling the user's request.

A concise `SECURITY.md` should describe:

- trust boundaries;
- what REACH protects;
- what REACH does not guarantee;
- how to report a security issue.

Do not build an elaborate threat-model bureaucracy for MVP.

Public repository/history must contain no real secrets, credentials, private keys or private-only configuration.

---

## 24. Private operator recovery boundary

The public product has no dependency on an operator's private repository. An operator may maintain separate private recovery/configuration material and use it to seed or restore the deployment-owned persistent root.

It may contain:

- real REACH environment/configuration;
- keys/certificates;
- private topology/mappings;
- provisioning/bootstrap material;
- private deployment configuration;
- backup/restore procedures.

This is an explicit Product Owner risk decision.

Do not force Vault/KMS/SOPS or another secret subsystem unless later requested.

Rules:

- never publish operator-private recovery/configuration material to public GitHub;
- public `reach-mcp` must not contain real secrets;
- normal GPT/Claude workflows should not print secret values;
- logs/CI must not echo secrets.

---

## 25. Engineering operating model

Use established software-engineering practices pragmatically:

- separation of concerns;
- high cohesion / low coupling;
- explicit module boundaries;
- small interfaces;
- single responsibility at module level;
- behavior/boundary tests;
- KISS;
- YAGNI;
- no speculative abstractions.

Clean Code, SOLID, Ports-and-Adapters and Strangler-style migration are tools, not religions.

Do not add factories, repositories, event buses, plugin frameworks or generic adapters merely because such patterns exist.

A pattern is useful only when it reduces coupling, improves replaceability or improves testability.

---

## 26. Self-deployment / control-plane safety

Because REACH may eventually access its own source/configuration, implementation must avoid creating a trivial self-destruction loop.

At minimum:

- deployed runtime must not require writable access to its own active executable/build files for ordinary operation;
- configuration changes follow validation + atomic activation;
- deleting the active configured root itself is impossible;
- destructive self-management is never an accidental side effect of ordinary file tools.

Do not build a generalized self-management framework unless a real need appears.

---

## 27. Current architecture verdict

**IMPLEMENTED AND RUNNING; HARDENING IN PROGRESS.**

The core distributed architecture is no longer a design-only target. The production Server is deployed behind the OpenAI Secure MCP Tunnel; the service and admin planes are separate; the Admin UI/API is implemented; Clients use Client-owned Ed25519 identity with Pending → Enabled admission; Server-owned project policy and project-root confinement are implemented; coordinated release artifacts and Linux/Windows installers exist; and ChatGPT Web → tunnel → PROD Server → authorized Client/project routing has been proven with read, controlled write, read-back, trash and denied-path evidence.

Current execution state:

1. Sprint 191 is closed: SCOPE cutover/stabilization, production private-root cleanup and governed Client retirement are complete; Dev MCP remains available only until its separate retirement decision (Issue #48);
2. Sprint 192: Read/Write/Execute project capabilities, bounded Linux `exec_run` and Linux `--run-as-user` run on build `v2026.11.000093`; both real Linux Clients run as `dev` with Read/Write/Execute (live evidence in [install.md](install.md)). The Admin UI visual surface, with every value read from its owner (Story #211), remains;
3. Windows Execute: delivered with the Client as LocalService and only the update task as SYSTEM (Issue #190; native proof in Task #225, evidence in [install.md](install.md));
4. public status remains pre-alpha until the remaining hardening/release gates are complete and the Product Owner changes it.

Architecture decisions that materially restrict valid operator behavior are Product Owner decisions. Implementation must not invent structural rules such as arbitrary path-depth requirements, fixed topology assumptions or new lifecycle constraints merely as safety proxies. Security guards must protect a concrete invariant and should be expressed directly in terms of that invariant.

Any future architecture change must identify a concrete requirement or defect; do not reopen settled decisions for cosmetic redesign.
