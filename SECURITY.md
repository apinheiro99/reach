# Security

## Privacy

File content requested through REACH may be transmitted to ChatGPT and OpenAI as part of fulfilling the user's request. Do not authorize files you are not willing to share this way.

## Trust boundaries

- **ChatGPT to REACH Server:** reaches the Server over the OpenAI Secure MCP Tunnel using Streamable HTTP.
- **REACH Server to REACH Client:** Clients connect outbound to the Server over an authenticated persistent channel. A Client does not accept inbound connections for REACH.
- **Client to host:** the Server is the operational configuration authority, but project roots are chosen there, and what a Client can reach on its host is bounded by the OS account and ACLs it runs under. The Client always applies the security invariants and refuses any root that is not an existing directory.

## What REACH protects

- Access is limited to explicitly configured project roots; paths outside them are refused.
- Clients are outbound-only: they open the connection to the Server and accept no inbound REACH connections.
- Secret-bearing files are not exposed through ordinary reads.
- Read-only Git inspection (`git_read`: status, diff, log, show) needs only Read: typed actions, no command string or arguments, no repository change, and the same path and secret rules as reads.
- Commands run only where a project explicitly grants Execute, which is disabled by default, and only on a Linux Client: one bounded command at a time per project, as the Client's own account ([ADR-0006](docs/decisions/ADR-0006-read-write-execute-client-local-execution.md)). The project root and path rules do not confine what a command can reach. The Server keeps each command and its output in rotating transcript files with best-effort redaction, readable through MCP by anyone holding the MCP bearer for an Execute-enabled project; the audit trail never holds them.
- No real secret is stored in this repository, and logs and CI output must not echo secrets.

## What REACH does not guarantee

- It does not protect content once it has been delivered to ChatGPT or OpenAI.
- It is not a sandbox: Execute is shell-equivalent authority with the OS privileges of the Client's account. REACH does not defend a host that is already compromised.
- It is pre-release software: the behavior above describes the design, and features land in later versions.

## Reporting a security issue

Do not open a public issue. Report privately to the maintainers through the contact channel listed on the repository's project page. Include the affected version, steps to reproduce and the impact. Please allow time for a fix before any public disclosure.
