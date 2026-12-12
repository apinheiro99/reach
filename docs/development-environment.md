# Development environment

This file documents only the REACH development environment. Architecture lives in [architecture.md](architecture.md); runtime configuration in [configuration.md](configuration.md); installation in [install.md](install.md).

## Toolchain

- Node.js >=24;
- TypeScript + ESM;
- **TypeScript-only first-party policy:** source, tooling and tests use `.ts`. The repository has no first-party `.mjs` file (release/deploy/tooling/tests run as `.ts` directly on Node >=24, checked by `tsc -p tsconfig.json` as part of `npm run typecheck`); new `.mjs` source files are not allowed unless TypeScript is technically impossible and the Product Owner explicitly approves the exception;
- npm + Git;
- Debian 13 is the reference DEV target.

## Source layout

```text
/reach/
  reach-mcp/       product source
  reach-private/   private runtime/provisioning data
```

The source tree is an npm workspace under `packages/server`, `packages/client`, `packages/shared` and isolated compatibility code. Runtime/domain code, repository tooling and tests are TypeScript. The only `.mjs` files that exist are generated inside release archives (`reach-client.mjs`, `reach-server.mjs`), built from `scripts/release/launcher.ts`.

## DEV runtime

The former dedicated REACH DEV Server runtime is retired and is no longer part of the active operating topology. PROD is the canonical runtime for current integration and dogfooding. Development still occurs from the source workspace and CI/tests/disposable targets remain valid engineering surfaces, but no always-on REACH DEV Server is required. If an isolated DEV runtime is ever needed again, it must be created deliberately rather than treated as an implicit dependency.

When an isolated development Server is intentionally started, it uses the same V1 architecture as production:

- service plane on 8787;
- admin plane on 8788;
- direct Client **WS** runtime;
- Client-owned Ed25519 identity;
- unknown valid Clients register as **Pending**;
- a human must **Enable** before operational access;
- no trusted-network auto-admission;
- no TLS/WSS requirement in V1.

The DEV unit starts the canonical Server with `Restart=always`; after a source change the operator restarts the unit and refreshes the browser (there is no automatic source or browser reload). The unit keeps the Admin listener on loopback. To review the UI from the operator workstation, the private drop-in `reach-private/runtime/server/reach-mcp-server.lan-admin.conf` binds it to the LAN with `--admin-host` and `--admin-allow-from`, and the runtime refuses a non-loopback admin host without that peer list; no network address of the deployment is in public source.

DEV may use an explicit insecure-WS switch because the V1 transport itself is WS. Manual DEV bootstrap compatibility may remain temporarily while migration work is incomplete, but it is not the canonical production installation path.

## Engineering branch discipline

Substantial work starts from a dedicated umbrella branch created from the current green `main`. Implementation, experiments and validation happen on child branches. Any child branch that produces a retained change is committed and pushed independently; `test/*` branches are used for CI validation without turning ordinary work branches into delivery branches. Completed child branches are merged back into the umbrella with `--no-ff`, preserving the logical history, then deleted locally and remotely. Only after the umbrella is complete and green is it merged into `main` with `--no-ff`; the umbrella is then deleted. Direct development on `main` and fast-forward integration into `main` are not part of this workflow.

## REACH-first dogfooding

REACH is the default tool path for this project's filesystem (read, write, edit, remove, find, search, image, PDF) and Execute operations, all live-proven below. Dev MCP stays active and unchanged for other projects; it is not a dependency of this workflow and not a fallback for REACH, and this is not a Dev MCP retirement. The matrix records the live dogfood of 2026-12-02 against Client `reach-mcp-dev`, project `reach`. Dev MCP was not used as proof.

| Operation | Result | E2E coverage |
|---|---|---|
| discover / project routing | PASS | Existing enrollment/policy STAGING cases exercise routing |
| `fs_list` | PASS | Existing STAGING cases use a real Client list |
| `fs_find` | PASS | Existing `exact-filename-find` STAGING case |
| `fs_read` | PASS | No dedicated case; no regression found, live dogfood evidence only |
| `fs_search` | PASS | No dedicated case; no regression found, live dogfood evidence only |
| `fs_read_image` | PASS | No dedicated case; no regression found, live dogfood evidence only |
| `fs_read_pdf` | PASS | No dedicated case; no regression found, live dogfood evidence only |
| `fs_write` | PASS | Existing STAGING write-policy cases |
| `fs_edit` | PASS | No dedicated case; no regression found, live dogfood evidence only |
| `fs_remove` (trash) | PASS | No dedicated case; no regression found, live dogfood evidence only |
| `exec_run` + transcript (`reach_exec_log_get`) | PASS | Existing Execute implementation coverage |
| Git read visibility | FAIL | Owned by Task #269, which adds the blocking multi-repo STAGING regression |

Git inspection is the only open item: the project root `/reach` holds the nested repositories `reach-mcp/` and `reach-private/`, and the deployed tool answers `NOT_FOUND: project is not a Git repository`. Until Task #269 is green, the migration of this workflow is not complete. Task #269 implemented and validated the `git_read` `repo` selector ([architecture.md](architecture.md)) and added the blocking `multi-repo-git-read` STAGING case. It becomes live for this workflow only when the integrated Story/Sprint build reaches the connected REACH instance and that case is green on deployed STAGING; until then the deployed connector does not expose `repo`, the row stays FAIL as deployment lag rather than a product defect, and Dev MCP is not used as proof.

## Runtime paths

Reference private runtime state belongs under `/reach/reach-private/runtime/`. Source logs remain under the repository log path during development.

Do not copy Client private keys into Server or recovery state.

## Rebuilding DEV

Private Incus/cloud-init provisioning remains under `reach-private/provisioning/`.

After the container is rebuilt:

```sh
cd /reach/reach-mcp
npm install
npm run validate
```

Verify that `/reach` exposes both `reach-mcp` and `reach-private`.

## Disposable targets

Disposable Linux/Windows targets are test infrastructure only. They must start clean, contain no pre-existing REACH identity, and be reversible. Canonical installation behavior is defined by the installers and [install.md](install.md), not by test-target mechanics.

## CI

Branch pushes run the repository validation pipeline and release checks. Production deployment behavior is documented only in [production-deployment.md](production-deployment.md).
