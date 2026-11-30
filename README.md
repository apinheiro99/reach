# REACH MCP

**Remote Environment Access & Context Hub.** REACH gives ChatGPT Web controlled access to explicitly authorized files and project environments through one MCP endpoint.

> Status: **pre-alpha / active development.** REACH is evolving from an earlier working prototype into a distributed Server + Client architecture. That implementation is still in progress and is not ready for general installation.

## Privacy disclosure

**File content that ChatGPT requests through REACH may be transmitted to ChatGPT and OpenAI as part of fulfilling your request.** Only expose projects and files you are willing to share this way. See [SECURITY.md](SECURITY.md).

## How it fits together

```
ChatGPT Web
    |
OpenAI Secure MCP Tunnel
    |
REACH Server
    |
authenticated persistent outbound client channels
    |
REACH Clients
    |
explicitly configured project roots
```

The Server is the operational configuration authority. Each Client executes requests on its host and enforces the security invariants; it accepts any existing absolute project root the Server sets and rejects any request that escapes it. What it can reach on the host is bounded by the OS account it runs as. Details: [docs/architecture.md](docs/architecture.md).

## What REACH is not

Not SSH, not an implicit or unscoped shell (bounded command execution is approved only as an explicit per-project capability, [ADR-0006](docs/decisions/ADR-0006-read-write-execute-client-local-execution.md), not implemented yet), not a secrets manager, not generic remote administration, not a container orchestrator and not a database-backed control plane.

## Requirements

Node.js 24 or newer. See [docs/install.md](docs/install.md).

## Development

```sh
npm install
npm run lint
npm run typecheck
```

Real configuration and secrets are never committed to this repository. See [docs/configuration.md](docs/configuration.md).

## License

MIT. See [LICENSE](LICENSE).
