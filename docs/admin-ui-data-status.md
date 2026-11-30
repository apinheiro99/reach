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
| System | Server build/commit/uptime/config state, configured storage usage, HTTP/WebSocket health, connected Clients, Node/platform/CPU/memory, logging/runtime settings |
| API | Endpoint catalog/status, HTTP/WS counts, request completed/failed/timed-out/in-flight, connected sessions |
| Logs | Existing operational/audit log events (Source: Server, forwarded Client with display name and id, Audit), filters and bounded reads |

## Mock backlog

| ID | Screen | Final visual element | Temporary mock | Future owner/API |
| --- | --- | --- | --- | --- |
| UI-M01 | Overview | OpenAI Tunnel card | Connected / transport / heartbeat | Deployment/tunnel status read model |
| UI-M02 | Overview | Private Mount card | Mounted / path / mode | Deployment/private-root status read model |
| UI-M03 | Overview | Latest Actions card | Representative recent admin actions | Server audit/action-history read model |
| UI-M04 | System | OpenAI Tunnel card | Connected/healthy details | Deployment/tunnel status read model |
| UI-M05 | System | Automatic Update card | Current/canonical release state | Deployment/release status read model |
| UI-M06 | API | Avg latency stat | Representative latency | Server request timing metrics |
| UI-M07 | API | Request rate / p95 metrics | Representative rate and p95 | Server request timing/rate metrics |

## Mock presentation contract

Mock content uses the same final cards, rows, icons, spacing and hierarchy as the approved screenshots, but its value text is muted and carries a small `MOCK` marker. Real and mock values must never be visually indistinguishable.

When a mock owner API lands, remove its entry from this table in the same change that wires the real value.
