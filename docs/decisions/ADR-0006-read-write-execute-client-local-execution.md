# ADR-0006 — Project Read, Write and Execute capabilities with Client-local execution

**Status:** Accepted — implementation planned for Sprint 192.

## Context

REACH already routes typed filesystem operations from ChatGPT through the Server to an authenticated outbound Client. The Dev MCP proved that filesystem access plus bounded command execution is materially more useful for engineering work, but REACH already has its own Client transport and must not add a parallel SSH/SSHFS path.

The current production Client runs locally on the target host. On Linux the public installer defaults to a dedicated `reach-mcp` service account; on Windows the Client currently runs as SYSTEM.

## Decision

1. Project authority is expressed as three independent capabilities: **Read**, **Write** and **Execute**.
2. Read remains the default capability. Write remains policy-restricted and delete remains trash-based.
3. Execute is explicit and disabled by default. It is not inferred from `read_write`.
4. Command execution uses the existing authenticated Server → Client WebSocket. REACH does not add SSH, SSHFS, PTY, persistent shell sessions or a second credential system.
5. The first Execute implementation was Linux only. Windows Clients run the same `exec_run` through one runner (cmd.exe inside a kill-on-close Job Object); there is one tool, not a Windows variant (Task #275).
6. `exec_run` commands run with exactly the OS privileges of the account that runs the REACH Client (the service account on Linux, LocalService on Windows). `exec_run` never elevates; the only elevated path is the separate Privileged Execute capability of the amendment below.
7. The Linux installer keeps the dedicated `reach-mcp` account as the safe default, and accepts an explicit existing account through `--run-as-user <user>`. The installer must prove that account can execute the packaged runtime and access the configured root before changing the machine.
8. Windows Execute stays disabled until the Client no longer needs to run command execution as SYSTEM. Filesystem Read/Write support is unaffected. Task #224: the installer now registers the Windows Client task as LocalService (Limited) and only the update task as SYSTEM; Windows Execute is available as LocalService; its semantic parity with Linux is proven by Task #275.
9. The Execute contract is intentionally bounded: one command, project-relative cwd, optional caller timeout (normally omitted in favor of the Server default), closed stdin, bounded stdout/stderr, process-tree termination on timeout, and no concurrent Execute command for the same project. The Server clamps every effective command deadline to its configured maximum before dispatch.
10. Ordinary `exec_run` exposes typed status and exact-request cancellation: status names the current request, start time, effective timeout and running/cleanup state; cancel must match that request id and kills the same process tree as a timeout. `exec_run_privileged` remains timeout-bounded but is not cancelled by the unprivileged Client: cancelling root/SYSTEM work would require a separately authorized broker protocol.
11. No command allowlist, sandbox, background jobs, PTY or persistent sessions are added in this Sprint. If untrusted-code isolation becomes a requirement, it must be a separate architecture decision.

## Consequences

- The Server remains the policy owner; the Client remains the enforcement/execution point.
- Existing Client identity, routing, audit and request correlation are reused.
- The project policy and Admin UI must represent Read/Write/Execute truthfully and independently.
- Execute is shell-equivalent authority by design and must be visibly explicit in the UI and audit trail.
- The implementation must preserve KISS/YAGNI: no SSH layer and no generalized remote-administration framework.

## Amendment — Privileged Execute (Issue #277, Task #333)

1. **Privileged Execute** (`privileged_execute`) is a fourth, independent project capability: false by default, false for every record written before it existed and for every legacy `mode`, never implied by Execute and never implying it. It grants administrative authority: a command as root (Linux) or SYSTEM (Windows). The project root sets the starting directory only; it is not a sandbox for what a root/SYSTEM command can reach.
2. It has its own MCP operation, `exec_run_privileged`, with the same arguments and result as `exec_run`. `exec_run` is unchanged and has no privileged flag.
3. **Authorization is the Server trust key (ADR-0005), not the Client.** After admission checked `privileged_execute`, the Server pins the effective timeout into the operation and signs one domain-separated claim (`reach-v1/privileged-exec`): request_id, client_id, the Client's bound Machine UUID, project_id, physical_root, the exact command, the cwd as sent, timeout_ms and a short expiry (timeout plus 60 s). A Client with no bound Machine UUID is refused. No second key or PKI exists, and the caller can never supply the authorization: it travels in the request envelope, outside the operation.
4. **One broker owner per platform, installed by the installer**: a root systemd path/service pair (`reach-mcp-client-privileged.path/.service`) on Linux, a SYSTEM/Highest one-shot Scheduled Task (`REACH Client Privileged`, LocalService may only read and run it) on Windows. Both run the broker entry of the installed Client (`reach-client.mjs --privileged-broker`) from the root/SYSTEM-owned install directory. The update lifecycle owner stays separate.
5. The Client writes the signed request into `<state>/privileged/` and triggers the broker; those files are transport only. The broker verifies the signature against the pin in the root/SYSTEM-owned control file, refuses an expired or too-far-future authorization, one for another Machine UUID, or a cwd outside the signed root, then **commits the request_id to a replay ledger in the control domain before spawning**. The ledger keeps ids only until their signed expiry and is pruned on every run, so it stays bounded. The command runs through the same command runner as `exec_run` (timeout, output bounds, process-tree cleanup).
6. One privileged command per Client at a time: a second is BUSY, never queued. The audit trail and the exec transcript record `exec_run_privileged` (transcripts mark `privileged: true`) with request/client/project correlation; the broker logs only the request id and result class, never the command or its output.
7. Known limit: the broker trusts the key pinned at install time. After a Server trust-key rotation, privileged execution fails closed until the installer is rerun and repins it; ordinary operation is unaffected.
