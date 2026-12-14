# Release Actions

Shared, credential-free composite GitHub Actions for `dream-num` two-stage NPM releases (**Insider NPM -> Public NPM Promote -> Immutable Git Tag**).
Caller repositories reference actions via the floating major tag `@v1` (exact releases such as `v1.1.0` remain immutable).

## Available Actions

- `publish-npm-insider`: reads `.github/release-units.json` + `${{ toJSON(inputs) }}` (or legacy `packages` + `version`), enforces that every non-`private` package under `packages/` is assigned to a unit, packs with `pnpm pack` to resolve `workspace:` dependencies and compute local SHA-512 digests, publishes to Insider NPM via native `npm publish`, and uploads a merged Schema 1 `insider-receipt.json` artifact (`insider-release-v1-<attempt>`).
- `bump-npm-versions`: bumps `package.json` versions for selected units in `.github/release-units.json` (`unchanged | patch | minor | major | custom`, blocking ambiguous auto-bumps from prereleases), writes a Job Summary, and opens/updates an auto-merge PR.
- `prepare-sdk-release`: validates formal/prerelease SemVer, aligns upstream Univer SDK dependencies, bumps non-`private` Release Cohort manifests across configured workspace directories, runs verification gates, and opens/updates a release preparation PR.
- `resolve-npm-source-run`: resolves a trusted producer's newest successful run attempt (by tagless `allowedRefs` + `version`, `tag`, or `run-id`, from inline `producer` JSON or a default-branch `producer-file` such as `.github/promote-policy.json`) into an exact Batch v1 JSON and verified `commit` SHA without registry access.
- `promote-npm`: downloads exact Insider tarballs, verifies SHA-512 integrity against the receipt, and publishes them to public `registry.npmjs.org` via native `npm` with OIDC Provenance (`--provenance`).
- `check-npm-public`: read-only verification of public npm metadata against an exact version and SHA-512 digest.
- `tag-release`: creates and pushes an immutable annotated Git tag at a verified 40-hex `commit` SHA (idempotent if already pointing to the same commit; fails closed if pointing elsewhere).
- `assemble-npm-batch`: assembles a Batch v1 promotion plan from a verified selection payload.
- `detect-changed-targets`: deterministically computes which release targets changed between per-target or shared base commits and `HEAD` using a declarative JSON path map with fail-safe and coupled-group semantics.
- `sync-insiders-sdk`: syncs upstream Univer `-insiders` SDK dependencies onto the target trunk branch (default `main`) via a reusable PR, auto-merging when checks pass or notifying WeCom when adaptation fixes are needed.

See [AGENTS.md](AGENTS.md) for detailed inputs, caller permissions, failure handling, and the no-publish test contract.
