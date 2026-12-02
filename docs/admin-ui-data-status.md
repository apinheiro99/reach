# Admin UI — real vs mocked data contract

**Purpose:** keep the production Admin UI at the approved final visual shape from `docs/screens/01_overview.png` through `06_logs.png` while making it obvious which values are live and which are temporary mock data.

## Rule

- If the Server already owns the fact, the UI renders the **real value** from the existing Admin API.
- If the approved screen contains a fact the Server does not expose yet, the UI renders the **final component/layout with representative mock data**, visually muted/gray and explicitly marked `MOCK`.
- Mock values never drive actions, health decisions, policy, alerts or persistence.
- Each mock below must disappear only when its owner API is implemented; wiring the API replaces the value without redesigning the screen.
- `docs/screens/*` is the visual authority. There is no separate prototype design authority.

## Current real data

| Screen | Real data already available |
| --- | --- |
| Overview | Client totals/status/online state, recent Client activity, Server/API/config/request health |
| Clients | Client identity/display name, admission state, online/offline/incompatible state, build/update state, auto-update, lifecycle actions; the Enabled counter leaves out live Incompatible Clients (their row Access stays on; offline enabled Clients still count) |
| Projects | Clients, projects, roots, filesystem policy, access rules, enable/disable, autosave/proposal state |
| System | Server build/commit/uptime/config state, configured storage usage, HTTP/WebSocket health, connected Clients, Node/platform/CPU/memory, logging/runtime settings, tunnel mode and release identity from the deployment controller |
| API | Endpoint catalog/status, HTTP/WS counts, request completed/failed/timed-out/in-flight, connected sessions |
| Logs | Existing operational/audit log events (Source: Server, forwarded Client with display name and id, Audit), filters and bounded reads |

## Per-screen data-source inventory (audited from `packages/server/src/admin-ui/*.ts`)

Classes: **Static** label/copy, **Live** value read from the named Server read model, **Action** control whose state is the Server's answer to a request, **MOCK** representative value inside `UI.mock`. UI presentation computed from a Server-returned fact (percentages, "ago", pill tone, donut arcs, window text) is Live, not a separate owner. Two `UI.mock` call sites remain in `packages/server/src/admin-ui` (api 2), mapping one-to-one to UI-M06 and UI-M07 below; UI-M01..UI-M05 were replaced by the deployment read model (Task #218), and Overview, System, Clients, Projects and Logs contain none.

| Screen | Element | Class | Owner (endpoint / read model) |
| --- | --- | --- | --- |
| Overview | Six counters Total, Enabled, Pending, Disabled, Online, Offline; Client Status donut and legend (Online / Incompatible / Offline) | Live | `GET /admin/api/clients` `counts` (Enabled leaves out live Incompatible Clients; Online + Incompatible + Offline = Total) |
| Overview | Recent Client Activity | Live | `GET /admin/api/clients` (`last_seen`, `online`, `display_name`) |
| Overview | Server Health (API, Configuration, Client connections, Requests) | Live | `GET /admin/api/state` `health` |
| Overview | OpenAI Tunnel (configured transport; "Ready at deployment" and "Last verified" are the controller's deployment-time verification, never a live heartbeat), Private Mount (container path and writability from the Server, host path from the controller), Latest Actions (the three newest audit events) | Live | `GET /admin/api/deployment` (`status`, `private_mount`, `recent_actions`): controller projection `status/server-status.json` mounted read-only, the Server's private directory, the existing audit files |
| Clients | Seven counters (Total, Enabled, Pending, Disabled, Online, Incompatible, Offline) | Live | `GET /admin/api/clients` `counts` |
| Clients | Name, Machine UUID, Status pill, connected-since / last-seen, build, update state, policy refusal, fingerprint | Live | `GET /admin/api/clients` (`display_name`, `machine_uuid`, `online`, `compatible`, `connected_since`, `last_seen`, `client_build`, `current_update`, `last_update_result`, `policy_refusal`, `fingerprint`); `server_build` |
| Clients | Access, Auto Update, display-name edit, Update Client, Rotate Key, Retire | Action | `POST .../enable\|disable\|update\|rotate-key\|retire`, `PUT .../auto-update`, `PUT .../display-name`; the canonical value is reloaded after each call |
| Projects | Six counters (Projects, Mapped Clients, Roots, Read / Write, Active, Pending Review) | Live | `GET /admin/api/config` |
| Projects | Project rows, drawer (root, capabilities, rules, canonical policy), autosave state, Access toggle | Live / Action | `GET`/`PUT /admin/api/config`, `POST .../enable\|disable` |
| Projects | Proposals list and item decisions | Live / Action | `GET /admin/api/proposal`, `POST` decisions |
| System | Version, Commit, Uptime, Configuration, Storage, Runtime (Services), Environment | Live | `GET /admin/api/system` |
| System | Server Logging, Client Logging, Runtime knobs | Live / Action | `GET`/`PUT /admin/api/config` |
| System | OpenAI Tunnel card, Automatic Update card (current build, commit, deployed time, previous build, verification) | Live | `GET /admin/api/deployment` (same read model as Overview); unavailable or stale owner state is shown as such |
| API | HTTP Endpoints, WebSocket, Healthy, Errors, Connected Clients; Core Endpoints table; Requests completed / failed / timed out / in flight; WebSocket sessions | Live | `GET /admin/api/endpoints` (`counts`, `endpoints`, `requests`) |
| API | Avg Latency, Request rate, p95 latency | MOCK | UI-M06, UI-M07 |
| API | Integration Notes | Static | none |
| Logs | Six counters, event table, window note, Raw Logs list and file | Live | `GET /admin/api/logs` (counters describe only the returned window), `GET /admin/api/logs/raw[/<name>]` |
| Shell | Footer version | Live | `GET /admin/api/state` `health.server_build` |

## Mock backlog

| ID | Screen | Final visual element | Temporary mock | Future owner/API |
| --- | --- | --- | --- | --- |
| UI-M06 | API | Avg latency stat | Representative latency | Server request timing metrics |
| UI-M07 | API | Request rate / p95 metrics | Representative rate and p95 | Server request timing/rate metrics |

## Mock presentation contract

Mock content uses the same final cards, rows, icons, spacing and hierarchy as the approved screenshots, but its value text is muted and carries a small `MOCK` marker. Real and mock values must never be visually indistinguishable.

When a mock owner API lands, remove its entry from this table in the same change that wires the real value.
