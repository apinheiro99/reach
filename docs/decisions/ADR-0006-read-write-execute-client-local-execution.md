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
5. The first Execute implementation is **Linux only**.
6. Linux commands run with exactly the OS privileges of the account that runs the REACH Client. REACH adds no sudo/elevation path.
7. The Linux installer keeps the dedicated `reach-mcp` account as the safe default, and accepts an explicit existing account through `--run-as-user <user>`. The installer must prove that account can execute the packaged runtime and access the configured root before changing the machine.
8. Windows Execute stays disabled until the Client no longer needs to run command execution as SYSTEM. Filesystem Read/Write support is unaffected. Task #224: the installer now registers the Windows Client task as LocalService (Limited) and only the update task as SYSTEM; Execute stays disabled until the native proof (Task #225).
9. The first Execute contract is intentionally bounded: one command, project-relative cwd, timeout, closed stdin, bounded stdout/stderr, process-group termination on timeout, and no concurrent Execute command for the same project.
10. No command allowlist, sandbox, background jobs, PTY or persistent sessions are added in this Sprint. If untrusted-code isolation becomes a requirement, it must be a separate architecture decision.

## Consequences

- The Server remains the policy owner; the Client remains the enforcement/execution point.
- Existing Client identity, routing, audit and request correlation are reused.
- The project policy and Admin UI must represent Read/Write/Execute truthfully and independently.
- Execute is shell-equivalent authority by design and must be visibly explicit in the UI and audit trail.
- The implementation must preserve KISS/YAGNI: no SSH layer and no generalized remote-administration framework.
