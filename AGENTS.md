# Release Actions: engineering contract

> [!CAUTION]
> **`v1` tag is currently frozen at `v1.8.3` (`9d174f1`).** Do NOT move or force-push the floating `v1` tag until all L4 business repositories complete migration to the converged single-path contracts on `main`.

## Responsibility and identity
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
- **Cross-border large-tarball pull fallback (`enable-pull-fallback`, default
  `'true'`)**: when a package exhausts transient `PUT` retries (e.g. network
  timeout) without committing, remaining unpublished tarballs are staged to a
  temporary GitHub Artifact (`insider-fallback-<run_id>-<attempt>[-<unit>]`),
  and `ingest-fallback.mjs` mints a fresh OIDC token via `_shared/oidc.mjs`
  (never static `INSIDER_TOKEN`) to invoke `POST /-/insider/v1/ingest-artifact`,
  then writes the full `insider-receipt.json` + `package-footprint.observation.json`
  (`transport: 'artifact-pull-fallback'`).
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
     latest attempt (`completed/success`, `workflow_dispatch`, matching workflow
     path and allowed ref), downloads and SHA-256-verifies the receipt ZIP once,
     and confirms `version` and optional `anchor-package`.
  3. Verifies the unique successful `publish-job` in the exact attempt
     (paginated `/jobs`) and confirms `artifact.created_at` falls within
     `[job.started_at, job.completed_at]`.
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
     (`--provenance=true` by default; `provenance: 'false'` for private repos),
     then calls Insider `/-/insider/v1/retire-promoted` (non-fatal warning if
     retirement fails after public publish succeeds).
  4. Persists `.promotion/batch/batch-result.json` with full provenance
     (`sourceRepo`, `sourcePrivate`, `runId`, `attempt`, `commit`, `ref`,
     `version`, `distTag`) on both success and failure so the uploaded evidence
     artifact (`public-promotion-<run_id>-<attempt>-<scope>`, scoped by
     `source-repo` / `unit` / `anchor-package` / `version` to prevent HTTP 409
     collisions across multi-unit or multi-repo runs) matches `outputs.report`.
     Job Summary redacts source repository links whenever `sourcePrivate` is
     true or `ACTION_REPO_PRIVATE === 'true'`.
  5. On mid-batch failure, stop immediately: accepted prior packages remain
     accepted, the failing package may be uncertain, and later packages are not
     attempted. Never assume npm batch atomicity or blindly retry.

## Other Actions & Shared Internals
- `_shared/`: internal pure-logic modules (`oidc.mjs`, `semver.mjs`, `git-pr.mjs`) shared by Actions to avoid duplicating GitHub OIDC token exchange, SemVer/dist-tag rules, and bot PR management.
- `tag-release`: creates and pushes an immutable annotated Git tag at a
  verified 40-hex commit SHA.
- `bump-npm-versions`: bumps `package.json` versions either by selected units in
  `.github/release-units.json` (`config` + `inputs`) or across all non-private
  workspace packages to a fixed target SemVer (`version`, auto-discovered from
  `pnpm-workspace.yaml`), and optionally opens/updates an auto-merge PR.
- `notify-release`: OIDC-only release notification (`prepare-release`,
  `insider-publish`, `public-promote`, `sdk-sync`) routed centrally (no static
  webhook keys).
- `lint-release-workflows`: enforces release workflow contracts (OIDC, no static
  tokens or webhook keys, valid action inputs, no removed actions such as
  `resolve-npm-source-run` or `check-npm-public`, no `actions/upload-artifact@v4`,
  and no private actions in public repositories).

## Test and review
Run all unit tests locally with:
```bash
node --test _shared/*.test.mjs assemble-npm-batch/*.test.mjs promote-npm/*.test.mjs publish-npm-insider/*.test.mjs bump-npm-versions/*.test.mjs tag-release/*.test.mjs sync-public-sdk/*.test.mjs sync-insiders-sdk/*.test.mjs notify-release/*.test.mjs detect-changed-targets/*.test.mjs lint-release-workflows/*.test.mjs
```
Do not call a live registry to validate npm behavior. Never move released tags
without an explicit request.
