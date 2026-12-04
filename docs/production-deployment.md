# Production deployment

This file defines only the production deployment contract. Architecture and security rationale live in [architecture.md](architecture.md).

## Topology

One REACH production installation is one Compose project with exactly two services (`compose.yaml` plus `compose.tunnel.yaml`):

```text
ChatGPT
   |
OpenAI Secure MCP Tunnel
   |
reach-tunnel
   |
   v
reach-server:8787/mcp

Authorized Clients ----------> reach-server:8787/client
Installers ------------------> reach-server:8787/ , /install.sh , /install.ps1 , /release/...
Operator --------------------> reach-server:8788/admin
```

- `reach-server` owns the application, Admin UI/API and both listeners.
- `reach-tunnel` owns only the OpenAI Secure MCP Tunnel.
- The tunnel routes only `/mcp`.
- Client runtime uses direct **WS** on the controlled/local network.
- **TLS/WSS is not required in V1.**
- 8788 has no application login in the MVP, so the deployment must state its exposure explicitly: `REACH_ADMIN_BIND` (the host address Compose publishes it on) and `REACH_ADMIN_ALLOW_FROM` (the direct peers the Server admits, as addresses or CIDRs). Neither has a default; the Server refuses a non-loopback Admin listener without the allowlist. The controller takes both as `--admin-bind` and `--admin-allow-from` on `deploy` and `rollback` (an empty value is refused; `status` needs neither), and the pipeline passes them from the GitLab variables `REACH_ADMIN_BIND` and `REACH_ADMIN_ALLOW_FROM`. The values for a given environment are deployment data, not part of this repository.

## Distribution

The production Server image carries the release manifest and canonical Linux/Windows Client artifacts. Installers may retrieve only catalog-gated release routes; there is no directory listing or arbitrary artifact path.

End users do not compile REACH.

## Persistent root

The operator supplies one durable host path, `REACH_PRIVATE_PATH` (root `.env`, see `.env.example`; a GitLab variable in the pipeline), mounted into the Server as `/reach-private`. It is the single persistent/private mount for installation-specific runtime data: the Server keeps `config.json`, `proposal.json` and `logs/` there. The tunnel inputs (`REACH_TUNNEL_BINARY`, `REACH_TUNNEL_DIR`) stay separate and are never part of it.

The controller is also the only writer of a small, non-secret status projection, `<state>/status/server-status.json` (schema 1: tunnel mode `secure-mcp-tunnel` or `off`, the current build id, commit, image, release digest, deployment time and host `private_path`, the previous build, the deployment order and the check names and results that promoted it). It is written atomically after a promotion or a verified rollback, never after a failed candidate. Compose mounts only that `status` directory into the Server, read-only, at `/reach-deployment` (`REACH_STATUS_PATH`, always set by the controller; the Server gets `--deployment-status /reach-deployment/server-status.json`), never the state, lock or evidence files. The Admin screens read it through `GET /admin/api/deployment`; a missing, malformed or other-build projection is shown as unavailable or stale, never guessed, and the checks are worded "at deployment", not as a live heartbeat.

The deployment controller (`deploy.ts`, `--private-path` on `deploy` and `rollback`) is the owner of the root: an existing directory is reused, a missing one is created owner-only, and anything else stops the command before Docker. The container writes as uid 1000, so the directory must be owned by that uid: a missing root is created directly when the deployer is uid 1000, or by root which then hands only that new directory to uid 1000; any other deployer must create it first. An existing directory with another owner is refused, never chowned or widened with chmod.

A deployer that is neither uid 1000 nor root (the CI runner) prepares a fresh host once, as root, before its first deploy:

```sh
sudo node deploy/prod/deploy.ts bootstrap --private-path <dir> --deployer-gid "$(id -g gitlab-runner)"
```

It creates the missing directory (its parent must exist) owned by uid 1000, with that group and mode 0770, because the deploy itself needs group read and write access. An existing directory is only checked (owner, group, group access) and never changed; Docker is not touched. Ordinary deploy and rollback need no extra privilege.

Upgrading an installation that still has the previous layout (a state file recording separate config and proposal paths, with logs in a `logs/` directory next to their parent): the first deploy copies the config, proposal and logs into the private root before Docker starts and leaves the old files untouched. Removing them is a manual operator step, done only after verifying that the running Server uses `REACH_PRIVATE_PATH`: the deployment state does not keep the old paths, so nothing deletes them automatically. It refuses, before Docker, when the old paths are not that canonical layout, when an old file is missing, or when the private root already holds different Server data; it never starts an empty root over existing state and never overwrites a populated one. Deploy, update, automatic restore and rollback all use the same root, and the controller refuses to switch a running deployment to a different one. Never silently use ephemeral storage.

An empty persistent root is a supported first-run condition and places REACH in setup mode until valid configuration exists.

## Client authorization

A new Client registers with its Client-owned Ed25519 public key and becomes **Pending**. It has no operational access until a human selects **Enable** in the Admin UI/API.

Disable closes the active session and refuses reconnect/use. Retire permanently removes the Server record (it does not uninstall the Client). Rotate Key remains Client-generated; only the replacement public key reaches the Server.

No trusted-network auto-admission, manual key copy, TLS/WSS requirement or third reverse-proxy/TLS container is part of V1.

## CI/CD

Canonical delivery flow (Story #242):

```text
validation -> Build Release -> Deploy STAGING -> STAGING runtime gates -> promote same release -> Deploy PROD -> PROD smoke
```

STAGING gates use direct Server/Admin/API access. The Secure MCP Tunnel is a PROD-only validation path. No rebuild is allowed between the green STAGING release and PROD promotion.

GitLab shows exactly eight stages, in the real delivery order. A stage starts only after every blocking job of the previous one has passed:

| # | Stage | Jobs |
|---|---|---|
| 1 | `validate` | the nine validation jobs (parallel) |
| 2 | `tag` | `ci-tag-green` / `ci-tag-red` |
| 3 | `release` | `Build Release`, then `Publish GitHub` (default branch only) |
| 4 | `deploy_staging` | `Deploy Staging` |
| 5 | `verify_staging` | `Staging Gate` |
| 6 | `e2e_staging` | `Staging E2E` |
| 7 | `deploy_production` | `Deploy Production` (default branch), `Deploy Candidate` (Sprint branch), `Rollback Production` (manual) |
| 8 | `evidence` | `Delivery Evidence` |

`needs` only carries the `Build Release` artifact and names a job's explicit prerequisites; it never points to a later stage and never skips one.

What a push runs depends on the branch:

| Branch | Stages |
|---|---|
| Task (and any other non-delivery branch) | validate, tag |
| Sprint (receives each completed Story) | validate, tag, release, deploy_staging, verify_staging, e2e_staging, deploy_production (`Deploy Candidate`), evidence |
| default (receives each completed Sprint) | validate, tag, release (with `Publish GitHub`), deploy_staging, verify_staging, e2e_staging, deploy_production (`Deploy Production`), evidence |

### Orchestration

Deploy and rollback jobs run on the ordinary `reach` runner, which is only a transport: `scripts/git-ci/remote-deploy.ts` copies the pipeline's release and the controller to a temporary directory of the target host over SSH, runs `deploy.ts` there, returns its evidence and removes that directory. State, private root and tunnel inputs never leave the target. A target host needs Node >=24, Docker and an account allowed to use it.

The job's GitLab environment (`staging` or `production`) selects the environment-scoped variables `REACH_DEPLOY_HOST`, `REACH_DEPLOY_USER`, `REACH_DEPLOY_ROOT`, `REACH_DEPLOY_SSH_KEY_B64` (protected + masked, one distinct key per environment) and `REACH_DEPLOY_KNOWN_HOSTS` (file with the pinned host key), plus `REACH_PRIVATE_PATH`, `REACH_ADMIN_BIND` and `REACH_ADMIN_ALLOW_FROM`. Host keys are verified, never learned from the network. `<root>/state` holds the deployment state; production also reads `<root>/bin/tunnel-client` and `<root>/tunnel`. Task branches are unprotected and therefore cannot receive the protected deployment keys.

Staging gate: after `Deploy Staging`, the job `Staging Gate` runs `scripts/git-ci/staging-gate.ts` on the runner and reads the running Server over the network: `/release/manifest` must report the build id and commit of this pipeline's release, `/health` must give the data-plane challenge below, and `GET /admin/api/clients` must answer 200 with the same build. Only readiness is polled, a bounded number of times. Both production deploy jobs need the gate; its evidence is kept as an artifact. The runner must be admitted by the staging Admin allowlist.

Staging E2E: after the gate, the job `Staging E2E` runs the blocking regression suite against the same running Server (real test Clients and the direct Admin API, no tunnel); both production deploy jobs need it too. See [staging-e2e.md](staging-e2e.md).

Automatic promotion (no button, no rebuild): `Deploy Production` (default branch) and `Deploy Candidate` (Sprint branch) run only after `Build Release`, `Staging Gate` and `Staging E2E` are green. All three deploy jobs consume the one `release/` directory that `Build Release` produced for the pipeline, through the one transport (`remote-deploy.ts`), so STAGING and PRODUCTION receive the same artifact; each deploy evidence records `release_sha256` (the digest of that release's manifest) next to the candidate build id and commit, and the same digest in both is the proof of an unrebuilt promotion. Freshness is owned by the controller's persisted `deployment_order`, not by pipeline completion order: a candidate whose order is not newer than the highest one ever promoted on that host is refused before Docker is touched, and a rollback keeps the mark. Production deploy and rollback share the `reach-production` resource group.

PRODUCTION post-deploy smoke (part of the same transaction, so a failure restores the previous known-good release and names it as `previous_known_good` in the evidence): in addition to health, running identity and the data-plane challenge, a tunnel installation must pass `smoke-mcp-route` (`GET /mcp` without credential answers the Bearer challenge, the route the tunnel forwards to) and `smoke-tunnel-ready` (the tunnel client answers `/readyz` on its `health.listen_addr` `127.0.0.1:8082`, asked inside the `reach-tunnel` container). Nothing is invoked through the tunnel and no credential is used; STAGING has no tunnel and runs neither check. The smoke does not issue a request from OpenAI's side, so end-to-end ChatGPT-originated MCP traffic stays an operator acceptance item.

Manual rollback: the job `Rollback Production` (default branch pipeline, manual, never blocking, same `reach-production` group as deploys) runs `remote-deploy.ts rollback` on the production target. It takes no release and builds nothing: the controller restores its own recorded `previous` deployment (the image of that build, still present on the host), swaps `current` and `previous`, and leaves `deployment_order` untouched, so an older pipeline can still not promote afterwards. Its evidence (`deploy-evidence/evidence.json` of that job) names `from` and `to` by build id, commit, image and `release_sha256`. It does not wait for or depend on any staging gate.

Delivery evidence (stage `evidence`, the last one): it is a collector, never a gate. A green `Delivery Evidence` means the record was written, NOT that validation or deployment succeeded; read the record (or the upstream jobs) for the outcome. Every delivery-branch pipeline keeps, as artifacts for 14 days, `gate-evidence/staging.json` (Staging Gate), `e2e-evidence/staging-e2e.json` (Staging E2E), `deploy-evidence/evidence.json` (the deploy that job ran, with the PRODUCTION smoke checks, `previous_known_good` and any automatic restore) and `delivery-evidence/summary.json`, the one-page link of them made by the `Delivery Evidence` job: pipeline, commit, release build id and manifest digest, gate and E2E results, PRODUCTION result and checks, and the previous known-good. It copies identities and results by name and never a whole record, and it runs even when a gate or the deploy failed ("not-run" for what never ran). No secret, key, host or private path is read into it.

Ordering: `reach-staging` and `reach-production` are independent GitLab resource groups, and rollback shares the production one. Because a lock does not order pipelines, the job passes `--order $CI_PIPELINE_IID` and the controller refuses, before changing anything, a deploy that is not newer than the highest order already promoted on that host. A rollback keeps that mark.

Rollback remains explicit. The existing deployment controller remains the single deployment transaction owner.

### GitHub publication

`Publish GitHub` runs in the `release` stage on the `docker-prod` runner for successful default-branch push pipelines only, after `ci-tag-green` and `Build Release`, and before `Deploy Production`, which needs it. The script is `scripts/git-ci/publish-github.ts`. Publication uses operator-owned host material exactly like the RAG deployment pattern: the job sets its publication root from `REACH_PUBLICATION_PATH`, falling back to `$HOME/reach-prod/reach-private`, then reads `credentials/github/reach-mcp` and `config/github.env` (`REACH_GITHUB_OWNER`, `REACH_GITHUB_REPO`, optional `REACH_GITHUB_REPOSITORY`). The private/public key pair is generated once on the PROD host; the public key is registered on the GitHub `reach-mcp` repository as a Deploy Key with write access, while the private key remains only on the runner host with mode `0600`. Nothing from those files is tracked, logged or stored as a GitHub token. SSH uses `IdentitiesOnly` and host verification stays on. The tag is the green tag of the pipeline (`vYYYY.MM.NNNNNN`), fetched from GitLab and checked against the tested commit; `-fail` tags are never published. `CI_JOB_TOKEN` remains a GitLab-internal credential and is not used for GitHub publication.

## Data-plane promotion contract

A candidate's data plane is proven ready by one probe of the service plane, sent without any credential: `GET /health` on port 8787. The Server owns this behavior (`packages/server/src/http-server.ts`); it answers the challenge below only while a configuration is active. The probe needs no secret and never uses the Admin plane.

The smoke passes only when all of these hold:

| Property | Required value |
|---|---|
| Status | exactly `401` |
| `WWW-Authenticate` header | exactly `Bearer` |
| Body | empty |
| Redirects | not followed |

Everything else fails the smoke:

| Observed | Meaning |
|---|---|
| connection failure or no response | nothing is serving |
| `503` | no active configuration (setup mode) |
| `404` | wrong endpoint, or something else is listening |
| any `3xx` | a redirect is never readiness |
| any `2xx` | an unauthenticated request must not succeed |
| `401` without the exact `Bearer` challenge, or with a body | not the REACH authentication owner |
| any other status | not the contract |

No status range counts as success. The deployment controller (`deploy.ts`) enforces this contract in its `smoke-data-plane` check; a candidate that fails it is not promoted and the previous known-good deployment is restored.

## Staging environment

Staging is a direct-access, **server-only** installation on its own host: the same release artifact, `deploy.ts` and `compose.yaml`, with no staging-specific controller and no rebuild. It runs no Secure MCP Tunnel and holds no tunnel credential; the Server, the Admin and the API are reached directly over the controlled network. The tunnel is a production-only concern.

Deploy and rollback pass `--tunnel off`: only `compose.yaml` is loaded, no tunnel input is required and a tunnel left over in the Compose project is removed. Without the flag the tunnel inputs stay mandatory and `compose.tunnel.yaml` is added.

| Staging-owned host input | Content |
|---|---|
| `--state` | deployment records and evidence of this host |
| `--private-path` | the Server persistent root (configuration, proposal, logs, Server identity) |
| `--admin-bind`, `--admin-allow-from` | the staging Admin exposure |

Rules:

- The state and root paths are directories of the staging host, outside the container; recreating it keeps the data.
- Staging has its own MCP bearer, Server identity and Client enrolments. Nothing writable, no credential and no identity is shared with or copied from production; a host cloned from production is not reused as is: its containers and runtime directories are left alone.
- The private recovery repository is seed and backup material only. It is never mounted as the live runtime and a deployment does not need it.
- A fresh host is prepared once with `bootstrap`; the first configuration (`config.json` with the hash of the staging bearer) is placed in the private root, otherwise the data-plane smoke correctly refuses promotion (setup mode, `503`).

## Acceptance

Production is accepted when:

- Server health and build identity match the release;
- MCP responds through the OpenAI tunnel;
- an authorized Enabled Client can connect over WS;
- Pending Clients cannot perform operational work;
- canonical Linux/Windows release artifacts are retrievable and hash-verifiable;
- admin routes are not exposed through the MCP tunnel;
- restart preserves persistent state and restores Server/tunnel operation.
