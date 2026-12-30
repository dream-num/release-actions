# Release Actions: engineering contract

## Responsibility and identity
- See [README.md](./README.md) for the Action overview catalog (exact I/O parameters live in each `<action>/action.yml`).
- Shared Actions hold implementation, not product workflow dispatch, allowlists,
  GitHub permissions, or npm Trusted Publisher identity.
- Canonical public promotion entry is `promote-public.yml` on the repository's
  default branch (`promote-office-sdk-public.yml` is a temporary `npm/cli#9969`
  cross-repo OIDC bridge exemption). `mode: submit` requires manual
  `workflow_dispatch` on the default branch with GitHub Actions OIDC
  (`id-token: write`). `mode: validate` (default) performs no public writes;
  upstream Insider POST with `dryRun=true` is a read-only plan.
- Authentication to `insider-npm-registry.univer.work` uses **GitHub Actions OIDC
  (`id-token: write`)** only — never pass static secrets (`INSIDER_TOKEN`,
  `NPM_TOKEN`, etc.) in workflows.
- GitHub CI in this repository must not have release credentials or OIDC write.
  Unit fixtures are synthetic; `.github/workflows/test.yml` uses an offline
  fetch adapter and actual tar archives to exercise the composite entrypoints.
  Never publish, stage, change public tags, or unpublish as a test.

## Stage 1: `publish-npm-insider` (single-path Insider publisher)
- Accepts pre-packed `.tgz` tarballs in `tarballs-dir` alongside `channel`
  (`candidate`, `insiders`, `dev`), exact SemVer `version`, and optional `unit`
  (for multi-unit repositories sharing a `run_id` and `version`, e.g. reusable
  workflows in `univer-rs`).
- **Branch & dist-tag isolation**:
  - `candidate` + stable `X.Y.Z` on `refs/heads/main` -> Insider dist-tag `latest`.
  - `candidate` + stable `X.Y.Z` on `refs/heads/release/<x>` (including nested
    paths such as `refs/heads/release/core/0.15`, `/` normalized to `-`) ->
    Insider dist-tag `release-<x>` (never overwrites Insider `latest`).
  - `candidate` + prerelease `X.Y.Z-(alpha|beta|rc).<n>` -> `alpha` / `beta` / `rc`.
  - `insiders` (from `refs/heads/main`) -> `insiders`; `dev` (non-`main`) -> `dev`.
- Validates every tarball's `package/package.json` (version match, non-private,
  no duplicates), checks public npm runtime dependencies for `candidate`, runs
  lightweight metadata preflight (`PUT /<package>?dryRun=true`), publishes
  topologically via standard npm `PUT /<package>` using OIDC, and emits
  Schema 1 `insider-receipt.json` + `package-footprint.observation.json`.
- Automatically uploads the receipt artifact named
  `insider-release-v1-<version>` (or `insider-release-v1-<version>-<unit>` when
  `unit` is set) with `overwrite: ${{ github.run_attempt != '1' }}`:
  - On `attempt == 1`, `overwrite: false` fails fast with HTTP 409 if two jobs
    in the same `run_id` accidentally collide without distinct `unit` values.
  - On `attempt >= 2`, `overwrite: true` cleanly replaces only that exact
    version/unit artifact without requiring `promote-npm` to guess `attempt`.

## Stage 2: `promote-npm` (single-path public npm promoter)
- `resolve-npm-source-run` has been removed; callers invoke `promote-npm`
  directly with `version` (leading `v` stripped automatically), `mode`
  (`validate` or `submit`), static `source-workflow` (default `release.yml`),
  `publish-job` (default `publish`; for reusable workflows use GitHub's
  `<caller-job> / <callee-job>` name), `allowed-refs` (default
  `refs/heads/main,refs/heads/release/*`), optional `unit`, and optional
  `anchor-package`.
- **Receipt discovery & verification (zero `display_title` guessing)**:
  1. Queries `GET /repos/{owner}/{repo}/actions/artifacts?name=insider-release-v1-<version>[-<unit>]&per_page=30`
     (paginated, deduplicating repeated IDs across pages).
  2. Verifies repository/owner/workflow identity, checks the candidate run's
     latest attempt (`completed/success` — or `completed/failure` only when both
     `unit` is set and `publish-job` uses `<caller> / <callee>` reusable-workflow
     naming — `workflow_dispatch`, matching workflow path and allowed ref),
     downloads and SHA-256-verifies the receipt ZIP once, and confirms `version`
     and optional `anchor-package`.
  3. Verifies the unique successful `publish-job` in the exact attempt
     (paginated `/jobs`) and confirms `artifact.created_at` falls within
     `[job.started_at, job.completed_at]`. When a multi-unit reusable-workflow
     aggregate run has `conclusion === 'failure'`, also verifies that every job
     record belongs to the exact attempt with a non-empty name, every job under
     `<caller> / ` and every top-level non-reusable job (no `<prefix> / <suffix>`)
     completed as `success` or `skipped`, and at least one sibling reusable-workflow
     job completed as `failure` or `timed_out`. Caller contract: in multi-unit
     orchestrators, neither non-reusable `publish-job` names nor top-level shared
     gate job names may include ` / `, and required unit/shared gates must live
     inside `<caller> / ` or as non-` / ` upstream top-level jobs (not as a
     top-level fan-in job skipped on sibling failure or a separate reusable job).
  4. Anti-regression & Anti-TOCTOU: blocks if a newer non-cancelled run for the
     same commit (`head_sha`) failed or is in progress, or if a newer matching
     receipt artifact or identity change appeared during verification.
- **Dist-tag derivation & Insider check**:
  - Prereleases (`alpha` / `beta` / `rc`) target their prerelease dist-tag.
  - Stable `X.Y.Z` checks current public `latest` (abbreviated packuments with
    bounded concurrency): targets `latest` if `>= public latest`, or
    `release-<x>` if lower and sourced from `refs/heads/release/<x>`; otherwise
    fails closed to block `latest` regression.
  - Insider metadata check verifies the expected **Insider** dist-tag derived
    from the source `ref` (`latest` for `main`, `release-<x>` for `release/*`,
    or prerelease tag), independent of the public target dist-tag.
- **Ordering, failures, retirement & evidence**:
  1. Runs one Insider batch dry-run plan; its dependency order controls
     submission.
  2. Downloads and SHA-512-verifies every original `.tgz` before the first
     public write — zero rebuild or repack.
  3. In `submit` mode, publishes each package via native `npm` with OIDC
     (`--provenance=true` by default; `provenance: 'false'` for private repos).
     Production `promote-*.yml` workflows must set `skip-retire: 'true'` and
     delegate Insider `/-/insider/v1/retire-promoted` to a downstream
     `finalize-public-promotion` job: delivering tarballs to public npmjs is
     distinct from promotion completion (public npmjs review/processing and
     edge visibility have non-deterministic latency), and internal Insider
     packages must only be retired once packages are externally visible on
     `registry.npmjs.org` with matching SHA-512 integrity.
  4. Persists `$RUNNER_TEMP/promotion-batch/batch-result*.json` with full provenance
     (`sourceRepo`, `sourcePrivate`, `runId`, `attempt`, `commit`, `ref`,
     `version`, `distTag`) on both success and failure so the uploaded evidence
     artifact matches `outputs.report`. Job Summary redacts source repository
     links whenever `sourcePrivate` is true or `ACTION_REPO_PRIVATE === 'true'`.
  5. On mid-batch failure, stop immediately: accepted prior packages remain
     accepted, the failing package may be uncertain, and later packages are not
     attempted. Never assume npm batch atomicity or blindly retry.

## Other Actions & Shared Internals
- `_shared/`: internal pure-logic modules (`oidc.mjs`, `semver.mjs`, `git-pr.mjs`, `promote-context.mjs`) shared by Actions to avoid duplicating GitHub OIDC token exchange, SemVer/dist-tag rules, bot PR management, and promote workflow naming contracts.
- `create-github-app-token`: pure Node 24 (`node24` main + `post-if: always()`)
  OIDC-to-GitHub-App-installation-token exchanger; validates HTTPS `token-endpoint`,
  mints a GitHub OIDC JWT (default audience `spot-runner-public-token-broker`),
  retries transient 502/503/504 and network/timeout errors (bounded to 3
  attempts, failing fast on 4xx/500/redirects), masks and outputs `token` /
  `expires-at` / `repository`, and revokes the minted token post-job via
  `DELETE /installation/token` (non-fatal warning on failure).
- `tag-release`: pure Node 24 native `.ts` action that creates and pushes an
  immutable annotated Git tag at a verified 40-hex commit SHA via GitHub REST
  API (with symmetric `.github/workflows` Git Tree 403 root-cause diagnostics
  and concurrent `422` idempotency).
- `bump-npm-versions`: bumps `package.json` versions either by selected units in
  `.github/release-units.json` (`config` + `inputs`) or across all non-private <!-- lint-release-workflows: ignore-agents-ref -->
  workspace packages to a fixed target SemVer (`version`, auto-discovered from
  `pnpm-workspace.yaml`), and optionally delivers the bump via `delivery-mode`
  (`pr` opens/updates an auto-merge PR; `direct-push` fast-forward pushes
  directly to `base` and outputs `commit`).
- `emit-release-event`: pure Node 24 native `.ts` OIDC release-fact emitter
  (default audience `spot-runner-release-events`); derives sibling
  `/release-events` from `token-endpoint` (or accepts explicit `endpoint`),
  retries only transient pre-delivery / 502/503/504 errors (bounded to 3
  attempts, failing fast on 4xx/500/`retryable: false`/post-send timeouts),
  and outputs Layer-1 relay handoff status (`results-json` is `[]` for public
  callers).
- `pack-npm-workspace`: `composite` action executing Node 24 native `.ts` to
  pack and validate tarballs across `pnpm-workspace.yaml` workspaces.
- `notify-release`: OIDC-only release notification (`prepare-release`,
  `insider-publish`, `public-promote`, `sdk-sync`) routed centrally (no static
  webhook keys).
- `finalize-public-promotion`: polls `registry.npmjs.org` edge packuments until
  all packages in `batch-result*.json` are publicly visible with matching
  SHA-512 integrity, then executes Insider `retire-promoted` via OIDC
  (`id-token: write`) and optionally dispatches `sdk-public-promoted` to
  downstream repositories.
- `lint-release-workflows`: enforces release workflow contracts (OIDC including
  `create-github-app-token` and `finalize-public-promotion`, no static tokens or
  webhook keys, valid action inputs, no removed actions such as
  `resolve-npm-source-run` or `check-npm-public`, no `actions/upload-artifact@v4`,
  no private actions in public repositories, `promote-npm-decouple-finalize`
  enforcing `skip-retire: "true"` + `finalize-public-promotion` for submit-mode
  promotions, `tag-release-prefer-api-mode` enforcing zero-checkout REST API
  mode (`github-token:`) on `tag-release`, `notify-release-conditional-summary`
  forbidding unconditional static summaries on `status: ${{ job.status }}`,
  and `public-repo-pr-token` enforcing a minted App token for
  `bump-npm-versions` (when `create-pr != "false"`) and `sync-public-sdk`
  (`mode: sync`) in public repos while allowing built-in `github.token` (still
  forbidding static secrets) for `sync-public-sdk` `mode: cleanup-next`,
  `workflow-dispatch-dry-run-default` forbidding `default: true` on `dry_run` /
  `dry-run` / `dryRun` inputs, `agents-md-broken-ref` validating Markdown
  links, repo paths, and package scripts across all `AGENTS.md` files,
  `lint-workflow-trigger-coverage` self-checking that lint workflows cover all
  required trigger paths when using `on.pull_request.paths`, and
  `no-unauthenticated-github-api` warning on unauthenticated `curl`/`wget`/`fetch`
  calls to the GitHub REST API inside workflow `run:`/`script:` blocks).

## Test and review
Run all unit tests locally with:
```bash
node --test _shared/*.test.mjs create-github-app-token/*.test.mjs emit-release-event/*.test.ts pack-npm-workspace/*.test.ts promote-npm/*.test.mjs finalize-public-promotion/*.test.mjs publish-npm-insider/*.test.mjs bump-npm-versions/*.test.mjs tag-release/*.test.ts sync-public-sdk/*.test.mjs sync-insiders-sdk/*.test.mjs notify-release/*.test.mjs detect-changed-targets/*.test.mjs lint-release-workflows/*.test.ts scripts/*.test.ts
```
Do not call a live registry to validate npm behavior. The floating `v1` tag is
automatically moved to `main` by `.github/workflows/test.yml` (`update-v1-tag`)
after all `main` CI checks pass; never move immutable versioned release tags
without an explicit request.
