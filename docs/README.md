# Documentation

This directory contains the public product and engineering documentation for REACH MCP.

## Start here

- [Architecture](architecture.md) — canonical product architecture and ownership boundaries.
- [Configuration](configuration.md) — Server, Client, policy and runtime configuration.
- [Install](install.md) — development, Server and Client installation.
- [Production deployment](production-deployment.md) — CI/CD, release, STAGING and production deployment.
- [Development environment](development-environment.md) — local/DEV toolchain and runtime layout.
- [STAGING E2E](staging-e2e.md) — blocking deployed regression suite.
- [Admin UI data contract](admin-ui-data-status.md) — source-of-truth mapping for data shown by the Admin UI.
- [Architecture decisions](decisions/) — durable ADRs that constrain the design.

## Visual contract

The canonical Admin UI reference images live in [screens/](screens/). Only the numbered product screens and logo belong there; task-specific or temporary screenshots must not be committed as permanent documentation.

## Documentation rules

- Keep durable architecture decisions in ADRs, not in task notes.
- Keep current product behavior in the canonical architecture/configuration/install/deployment documents.
- Do not add transient Sprint/Task evidence here; Taiga/SCOPE owns execution evidence.
- Do not duplicate the same contract across several documents. Link to the canonical owner instead.
- Public documentation must not contain private environment topology, credentials or operator-only memory.
- Operational agent memory belongs in the private repository, not here.
