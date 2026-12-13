# Security

## Privacy

File content, command output and other data intentionally requested through REACH may be transmitted to the AI provider as part of fulfilling the user's request. Do not authorize material you are not willing to share through that path.

## Trust boundaries

- **AI / ChatGPT → REACH Server:** MCP reaches the Server through an approved MCP path, commonly the OpenAI Secure MCP Tunnel.
- **REACH Server → REACH Client:** Clients connect outbound over an authenticated persistent WS/WSS channel. A Client accepts no inbound REACH connection.
- **REACH Client → host:** project policy is Server-owned, but filesystem and execution invariants are enforced again on the Client.
- **REACH Server → SSH host:** optional saved SSH connections originate at the Server and target only the explicitly stored host. They are independent of reverse-proxy addressing.

## What REACH protects

- Client identity uses Client-owned Ed25519 private keys; only public keys reach the Server.
- The Server proves its own persistent Ed25519 identity and signs release metadata.
- Unknown Clients are Pending and have no operational access until a human enables them.
- Project filesystem access is rooted, traversal/symlink safe, bounded and policy-controlled.
- Read, Write, Execute and Privileged Execute are independent capabilities.
- Read-only Git inspection uses typed status/diff/log/show operations; no Git mutation surface exists.
- Ordinary command execution is bounded, non-interactive and transcripted with best-effort redaction.
- Privileged Execute is separately granted and routed through the installer-owned root/SYSTEM broker.
- Saved SSH passwords are encrypted with AES-256-GCM; the master key remains in the Server private root.
- SSH Access and Sudo are independent controls, and global SSH can fail-close all SSH execution.
- Forwarded install-origin headers are accepted only from explicitly configured trusted proxy IPs/CIDRs.
- AI-proposed configuration changes require human review before activation.
- Public-source and CI checks are designed to keep credentials, private paths and secrets out of the repository and build output.

## What REACH does not guarantee

- **Execute is not a sandbox.** Once a command is authorized, it has the OS authority of the Client service account; the project root is a starting-directory boundary, not a process sandbox.
- **Privileged Execute is privileged.** A granted operation runs as root on Linux or SYSTEM on Windows.
- **SSH with Sudo is privileged.** It has the authority of the configured remote account plus sudo policy.
- **SSH host keys are not currently pinned or verified.** The current ssh2 client is used without hostVerifier, whose default is to auto-accept the presented host key. Use saved SSH connections only across a trusted network/path until host-key pinning is implemented.
- **SSH at-rest encryption is not a defense against Server/private-root compromise.** The AES key and encrypted SSH state are both operator-protected material under the same persistent private root.
- REACH cannot protect content after it has intentionally been returned to an AI provider.
- REACH does not defend a host that is already compromised.
- The Admin plane has no independent application login; network exposure must follow the documented bind/allowlist design.

## Secrets and recovery material

Never commit:

- Client private keys;
- Server trust private keys;
- MCP bearer values;
- SSH master keys or plaintext SSH passwords;
- OpenAI tunnel API keys/configuration containing credentials;
- deployment SSH private keys.

The persistent REACH private root and tunnel configuration are operator-owned backup/recovery material and must remain outside the public repository.

## Reporting a security issue

Do not open a public issue for a vulnerability. Report it privately to the maintainers through the contact channel listed on the repository project page. Include the affected version, reproduction steps and impact, and allow time for remediation before public disclosure.

For the complete architecture and trust model, see [docs/architecture.md](docs/architecture.md).
