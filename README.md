# Release Actions

Shared, credential-free composite GitHub Actions for `dream-num` two-stage NPM releases (**Insider NPM -> Public NPM Promote -> Immutable Git Tag**).
Caller repositories reference actions via the floating major tag `@v1` (exact releases such as `v1.1.0` remain immutable).

## Available Actions

- `create-github-app-token`: pure Node 24 Action that exchanges a GitHub Actions OIDC JWT for a short-lived, single-repository GitHub App installation token (`token`, `expires-at`, `repository`), automatically masks the token, and revokes it post-job (`DELETE /installation/token`).
- `publish-npm-insider`: single-path Insider publisher that accepts pre-packed tarballs (`tarballs-dir`, `channel`, `version`, optional `unit`), validates manifests and candidate public runtime dependencies, runs lightweight metadata preflight (`PUT /<package>?dryRun=true`), publishes topologically package-by-package via standard npm `PUT /<package>` using GitHub Actions OIDC, and uploads Schema 1 `insider-receipt.json` + `package-footprint.observation.json` (`insider-release-v1-<version>[-<unit>]`).
- `bump-npm-versions`: bumps `package.json` versions either for selected units in `.github/release-units.json` (`unchanged | patch | minor | major | custom`) or across all non-private workspace packages to a fixed target SemVer (`version`, auto-discovered via `pnpm-workspace.yaml`), writes a Job Summary, and optionally opens/updates an auto-merge PR (`delivery-mode: pr`) or fast-forward pushes directly to `base` (`delivery-mode: direct-push`, outputting `commit`).
- `pack-npm-workspace`: native Node 24 TypeScript Action (zero runtime dependencies, zero build step) that auto-discovers non-private packages from `pnpm-workspace.yaml`, verifies fixed-version alignment, npm OIDC provenance `repository` metadata, `files` whitelist, `exports` targets, and resolved `workspace:*` dependencies (`mode: check` for PR CI), and derives/overrides snapshot versions + runs `pnpm pack` into `tarballs-dir` (`mode: pack` for `release.yml`).
- `promote-npm`: single-path public npm promoter that verifies the trusted Insider build receipt (`insider-release-v1-<version>[-<unit>]`), auto-derives `dist-tag` with public `latest` anti-regression guardrails, verifies exact SHA-512 tarballs, publishes topologically via native `npm` with OIDC (`--provenance`), retires promoted Insider artifacts, archives `batch-result.json`, and outputs verified `version` / `commit` / `run-id` / `attempt` / `dist-tag`.
- `tag-release`: creates and pushes an immutable annotated Git tag at a verified 40-hex `commit` SHA (idempotent if already pointing to the same commit; fails closed if pointing elsewhere).
- `detect-changed-targets`: deterministically computes which release targets changed between per-target or shared base commits and `HEAD` using a declarative JSON path map with fail-safe and coupled-group semantics.
- `sync-insiders-sdk`: syncs upstream Univer `-insiders` SDK dependencies onto the target trunk branch (default `main`) via a reusable PR, auto-merging when checks pass or notifying WeCom when adaptation fixes are needed.

See [AGENTS.md](AGENTS.md) for detailed inputs, caller permissions, failure handling, and the no-publish test contract.
