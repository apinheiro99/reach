# STAGING E2E regression suite

The blocking regression gate of the delivery pipeline. It runs as the CI job `Staging E2E` right after `Staging Gate`, against the same running STAGING Server, through its direct interfaces: the Admin API and the service plane (Client WebSocket). STAGING has no OpenAI Secure MCP Tunnel; tunnel behavior is validated only after promotion to PROD. A failing case fails the job and both production deploys (`Deploy Production`, `Deploy Candidate`) need it, so a failure blocks promotion. Task branches never run it.

```sh
node scripts/git-ci/staging-e2e.ts --service-url http://<staging>:8787 --admin-url http://<staging>:8788 --evidence e2e-evidence/staging-e2e.json
```

Exit 0 only if every case passed and the run left nothing behind. The evidence file lists each case (id, the regression it guards, result, duration, first deviation) and the cleanup check.

## How it works

- `scripts/git-ci/staging-e2e/harness.ts`: one Admin client, `until` (polling with a deadline, never a fixed sleep), the suite runner (one run per case, no retry), cleanup and evidence.
- `scripts/git-ci/staging-e2e/test-client.ts`: a dedicated test Client = the real Client transport and dispatcher with a fresh Ed25519 identity and a private temporary directory. It registers as Pending, a case enables it through the Admin API, and the cleanup retires it.
- `scripts/git-ci/staging-e2e/cases.ts`: the cases. Each is one regression that reached production once.
- State discipline: every client created carries the run id (`e2e-<run>-<name>`); cases register undo work with `ctx.onCleanup`, which runs even when a case fails; after cleanup the suite checks that no Client of the run is left and that runtime and logging settings equal their values at the start of the run. A leftover fails the suite.
- Evidence kinds: *runtime* (Admin API/Client behavior on the deployed Server) and *deployed UI source* (the served `/admin` bundle contains the guard that fixed a browser-only regression). The suite has no browser, so a UI-source case proves what the release ships, never how a browser renders it.

## Cases

| Case | Regression |
|---|---|
| `projects-capability-pills` | Task #255: Read/Write/Execute toggle only their own capability, persist across reload; the drawer holds no capability controls (UI source) |
| `projects-drawer-save-once` | Task #254: Write+Execute save persists once; a stale no-op save changes nothing; drawer guard (UI source) |
| `logs-client-source-reconciliation` | Tasks #250/#251: a Server/Audit event that only references client_id is not Client-source; Client Events equals Source=Client |
| `logs-window-and-raw-logs` | Story #263: bounded window labels, live window-limit change, Raw Logs canonical-only and refusals, no polling and scroll preservation (UI source) |
| `auto-update-preserved-and-default` | Issue #252: Projects/System saves keep auto_update; a new Client defaults to true |
| `incompatible-build-lifecycle` | Task #221: a real incompatible Client is refused with both exact builds (unknown) or stays live management-only (known enabled); Admin shows the same builds. The process stderr text itself is proven by the Client process test, not the harness |
| `exact-filename-find` | Task #222: find with an exact filename returns that file, an exact no-match is empty, glob and substring unchanged, never INTERNAL |
| `clients-summary-partition` | Task #261: Enabled/Incompatible/Online/Offline partition with a live build-incompatible Client |
| `linux-root-policy` | Task #258 (Linux): root outside REACH_ROOTS applied, `/` accepted by the Server, invalid roots refused with the last-known-good root still serving; broad-root confirmation gate (UI source) |
| `narrow-allow-write-rule` | PO 2026-12-01: one Allow-write rule opens only its path and never changes the capability toggles |

Windows-only root-policy proof (drive roots, Windows paths) is owned by Task #270 and is not exercised or simulated here.

## Adding a regression

**Coverage rule.** Every runtime regression fixed in a Sprint that is reproducible on Linux STAGING must gain a blocking case here before the Sprint is ready. Native-only (for example Windows), docs-only and inventory-only work gets no case: it is classified with a concrete reason and its proof owner instead, never covered by a synthetic test.

1. Append `{ id, regression, run(ctx) }` to `cases` in `scripts/git-ci/staging-e2e/cases.ts`; it throws on the first deviation.
2. Create state only through `enrol(ctx, name)` (a real test Client) and `editConfig`/`setProject` (the Admin API exactly as the UI uses it); register undo work with `ctx.onCleanup`.
3. For a browser-only regression, assert the served Admin bundle with `mustHave`/`between` and say so in the case's `regression` text.
4. Run `node --test tests/staging-e2e.test.ts`: it starts a real Server composition on loopback, requires the whole suite to pass and requires named cases to fail when their behavior is regressed. Add a regressed-response check for a new case there.

## Environment

The runner must reach the STAGING service port (8787, Client WebSocket) and Admin port (8788, on the admin allowlist), the same reachability `Staging Gate` already needs. No credential is used: the Admin API has no login and the suite never calls `/mcp`. Test Clients run on the runner, so Linux behavior is proven by the real Client code on Linux; native Windows behavior is Task #270.
