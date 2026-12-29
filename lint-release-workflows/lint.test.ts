import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_PUBLIC_TRIGGER_PATHS,
  isDockerfilePath,
  isNpmrcFilePath,
  isPackageJsonPath,
  lintAgentsMdDirectory,
  lintDockerfileContent,
  lintNpmrcContent,
  lintPackageJsonContent,
  lintWorkflowContent,
  lintWorkflowsDirectory,
  loadActionSchemas,
  parseWorkflowRunNameMetadata,
} from './lint.ts';

const actionsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('lint-release-workflows catches unknown input and missing required input dynamically from action.yml', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  assert.ok(schemas.has('notify-release'));
  assert.ok(schemas.has('publish-npm-insider'));
  assert.ok(schemas.has('promote-npm'));

  const badWorkflow = `
name: Promote
on:
  workflow_dispatch:
jobs:
  promote:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: '1.0.0'
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: success
          packages: univer-cli@0.7.3
`;

  const findings = lintWorkflowContent('.github/workflows/promote.yml', badWorkflow, schemas);
  assert.ok(
    findings.some((f) => f.rule === 'release-actions-input-contract' && /Unknown input "packages"/u.test(f.message)),
    `Expected unknown packages finding, got: ${JSON.stringify(findings)}`,
  );
  assert.ok(
    findings.some((f) => f.rule === 'release-actions-input-contract' && /Missing required input "product"/u.test(f.message)),
    `Expected missing product finding, got: ${JSON.stringify(findings)}`,
  );
});

test('lint-release-workflows enforces id-token: write, no static INSIDER_TOKEN, no wecom keys, and notify-release', async () => {
  const schemas = await loadActionSchemas(actionsRoot);

  const badWorkflow = `
name: Release
on:
  workflow_dispatch:
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/publish-npm-insider@v1
        env:
          INSIDER_TOKEN: \${{ secrets.NPM_TOKEN }}
        with:
          tarballs-dir: .release
          channel: candidate
          version: 0.7.4
`;

  const findings = lintWorkflowContent('.github/workflows/release.yml', badWorkflow, schemas);
  const rules = new Set(findings.map((f) => f.rule));
  assert.ok(rules.has('prefer-insider-oidc'));
  assert.ok(rules.has('release-actions-oidc-permission'));
  assert.ok(rules.has('release-workflow-notify-release'));
});

test('lint-release-workflows passes a compliant release workflow', async () => {
  const schemas = await loadActionSchemas(actionsRoot);

  const goodWorkflow = `
name: Release
on:
  workflow_dispatch:
jobs:
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: dream-num/release-actions/publish-npm-insider@v1
        with:
          tarballs-dir: .release
          channel: candidate
          version: 0.7.4
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: insider-publish
          status: success
          product: univer-cli
          version: 0.7.4
`;

  const findings = lintWorkflowContent('.github/workflows/release.yml', goodWorkflow, schemas);
  assert.deepEqual(findings, []);
});

test('lint-release-workflows enforces id-token: write for sync-insiders-sdk', async () => {
  const schemas = await loadActionSchemas(actionsRoot);

  const missingOidc = `
name: Sync Insiders
on:
  workflow_dispatch:
jobs:
  sync:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: dream-num/release-actions/sync-insiders-sdk@v1
        with:
          version: 1.7.0-insiders.20261214-abcdef0
          product: univer-cli-sdk
          update-command: echo update
          check-command: echo check
`;

  const findings = lintWorkflowContent('.github/workflows/sync-insiders.yml', missingOidc, schemas);
  assert.ok(
    findings.some(
      (f) =>
        f.rule === 'release-actions-oidc-permission' &&
        /sync-insiders-sdk/u.test(f.message),
    ),
    `Expected sync-insiders-sdk OIDC finding, got: ${JSON.stringify(findings)}`,
  );

  const withOidc = missingOidc.replace(
    '      pull-requests: write\n',
    '      pull-requests: write\n      id-token: write\n',
  );
  assert.deepEqual(lintWorkflowContent('.github/workflows/sync-insiders.yml', withOidc, schemas), []);
});

test('lint-release-workflows rejects legacy config/inputs/packages inputs on publish-npm-insider', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const legacyWorkflow = `
name: Legacy Release
on:
  workflow_dispatch:
jobs:
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: dream-num/release-actions/publish-npm-insider@v1
        with:
          config: .github/release-units.json
          inputs: \${{ toJSON(inputs) }}
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: insider-publish
          status: success
          product: univerkit
`;
  const findings = lintWorkflowContent('.github/workflows/release.yml', legacyWorkflow, schemas);
  assert.ok(findings.some((f) => f.rule === 'release-actions-input-contract' && /Unknown input "config"/u.test(f.message)));
  assert.ok(findings.some((f) => f.rule === 'release-actions-input-contract' && /Unknown input "inputs"/u.test(f.message)));
  assert.ok(findings.some((f) => f.rule === 'release-actions-input-contract' && /Missing required input "tarballs-dir"/u.test(f.message)));
});

test('lint-release-workflows forbids removed resolve-npm-source-run and static secrets in promote-npm token', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  assert.equal(schemas.has('resolve-npm-source-run'), false);

  const legacyPromote = `
name: Promote
on:
  workflow_dispatch:
jobs:
  promote:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      actions: read
      id-token: write
    steps:
      - uses: dream-num/release-actions/resolve-npm-source-run@v1
        with:
          repository: dream-num/example
          producer: '{}'
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: 1.0.0
          batch: '{}'
          token: \${{ secrets.GH_TOKEN }}
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: success
          product: example
`;
  const findings = lintWorkflowContent('.github/workflows/promote-public.yml', legacyPromote, schemas);
  assert.ok(
    findings.some((f) => f.rule === 'release-actions-removed-action' && /resolve-npm-source-run/u.test(f.message)),
    `Expected removed action finding, got: ${JSON.stringify(findings)}`,
  );
  assert.ok(
    findings.some((f) => f.rule === 'release-actions-input-contract' && /Unknown input "batch"/u.test(f.message)),
    `Expected unknown batch input finding, got: ${JSON.stringify(findings)}`,
  );
  assert.ok(
    findings.some((f) => f.rule === 'promote-npm-no-static-token'),
    `Expected no-static-token finding, got: ${JSON.stringify(findings)}`,
  );
});

test('lint-release-workflows forbids removed check-npm-public, upload-artifact@v4, and private actions in public repos', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  assert.equal(schemas.has('check-npm-public'), false);
  assert.equal(schemas.has('_shared'), false);

  const workflow = `
name: Public Release
on:
  workflow_dispatch:
jobs:
  release:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: dream-num/private-actions/upload-artifact@v1
      - uses: actions/upload-artifact@v4
        with:
          name: report
          path: report.json
      - uses: dream-num/release-actions/check-npm-public@v1
        with:
          package: demo
          version: 1.0.0
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: sdk-sync
          status: failure
          product: demo
          wecom-webhook-key: \${{ secrets.WECOM_KEY }}
`;
  const findings = lintWorkflowContent('.github/workflows/release.yml', workflow, schemas, { repoPrivate: false });
  const rules = new Set(findings.map((f) => f.rule));
  assert.ok(rules.has('no-private-actions-in-public-repo'));
  assert.ok(rules.has('no-deprecated-node20-actions'));
  assert.ok(rules.has('release-actions-removed-action'));
  assert.ok(rules.has('no-workflow-wecom-webhook-key'));
  assert.ok(
    findings.some((f) => f.rule === 'release-actions-input-contract' && /Unknown input "wecom-webhook-key"/u.test(f.message)),
  );
});

test('lint-release-workflows enforces promote-*.yml filename for promote-npm unless mode is explicitly validate', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const makeWorkflow = (modeLine = '') => `
name: Promote
on:
  workflow_dispatch:
jobs:
  promote:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      actions: read
      id-token: write
    steps:
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: '1.0.0'${modeLine ? `\n          mode: ${modeLine}` : ''}
          skip-retire: 'true'
      - uses: dream-num/release-actions/finalize-public-promotion@v1
        with:
          batch-result-paths: .promotion/evidence
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: success
          product: demo
`;

  // Compliant filenames pass with submit, dynamic mode, or omitted mode
  for (const file of ['.github/workflows/promote-public.yml', '.github/workflows/promote-cli-public.yml']) {
    for (const mode of ['', 'submit', "${{ inputs.dry_run && 'validate' || 'submit' }}"]) {
      assert.deepEqual(lintWorkflowContent(file, makeWorkflow(mode), schemas), []);
    }
  }

  // Non-matching filenames fail when mode is submit, dynamic, or omitted
  for (const file of ['.github/workflows/promote.yml', '.github/workflows/release.yml', '.github/workflows/promote-public.yaml']) {
    for (const mode of ['', 'submit', "${{ inputs.dry_run && 'validate' || 'submit' }}"]) {
      const findings = lintWorkflowContent(file, makeWorkflow(mode), schemas);
      assert.ok(
        findings.some((f) => f.rule === 'promote-npm-workflow-filename'),
        `Expected promote-npm-workflow-filename for ${file} (mode=${mode}), got: ${JSON.stringify(findings)}`,
      );
    }
  }

  // Non-matching filename passes when mode is explicitly validate
  for (const mode of ['validate', "'validate'", '"validate"']) {
    assert.deepEqual(lintWorkflowContent('.github/workflows/check-release.yml', makeWorkflow(mode), schemas), []);
  }
});

test('lint-release-workflows forbids removed assemble-npm-batch', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  assert.equal(schemas.has('assemble-npm-batch'), false);

  const workflow = `
name: Promote
on:
  workflow_dispatch:
jobs:
  promote:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: dream-num/release-actions/assemble-npm-batch@v1
        with:
          selection: '{}'
`;
  const findings = lintWorkflowContent('.github/workflows/promote-public.yml', workflow, schemas);
  assert.ok(
    findings.some((f) => f.rule === 'release-actions-removed-action' && /assemble-npm-batch/u.test(f.message)),
    `Expected removed assemble-npm-batch finding, got: ${JSON.stringify(findings)}`,
  );
});

test('lint-release-workflows enforces id-token: write and token-endpoint for create-github-app-token', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  assert.ok(schemas.has('create-github-app-token'));

  const missingBoth = `
name: Prepare
on:
  workflow_dispatch:
jobs:
  prepare:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - id: app-token
        uses: dream-num/release-actions/create-github-app-token@v1
`;
  const findings = lintWorkflowContent('.github/workflows/prepare.yml', missingBoth, schemas);
  assert.ok(
    findings.some((f) => f.rule === 'release-actions-oidc-permission' && /create-github-app-token/u.test(f.message)),
    `Expected OIDC permission finding, got: ${JSON.stringify(findings)}`,
  );
  assert.ok(
    findings.some((f) => f.rule === 'release-actions-input-contract' && /Missing required input "token-endpoint"/u.test(f.message)),
    `Expected missing token-endpoint finding, got: ${JSON.stringify(findings)}`,
  );

  const valid = `
name: Prepare
on:
  workflow_dispatch:
jobs:
  prepare:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - id: app-token
        uses: dream-num/release-actions/create-github-app-token@v1
        with:
          token-endpoint: https://broker.example.com/oidc/github-token
`;
  assert.deepEqual(lintWorkflowContent('.github/workflows/prepare.yml', valid, schemas), []);
});

test('lint-release-workflows enforces public-repo-pr-token for bump-npm-versions and sync-public-sdk in public repos only', async () => {
  const schemas = await loadActionSchemas(actionsRoot);

  const makeBumpWorkflow = (extraWith = '') => `
name: Bump
on:
  workflow_dispatch:
jobs:
  bump:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - id: app-token
        uses: dream-num/release-actions/create-github-app-token@v1
        with:
          token-endpoint: https://broker.example.com/oidc/github-token
      - uses: dream-num/release-actions/bump-npm-versions@v1
        with:
          version: 1.2.3${extraWith ? `\n${extraWith}` : ''}
`;

  // Omitted token, github.token, bracket notation, case-insensitive, multiline scalars, and secrets.* fail in public repos
  for (const extraWith of [
    '',
    '          token: ${{ github.token }}',
    '          token: ${{ GITHUB.TOKEN }}',
    "          token: ${{ github['token'] }}",
    '          token: ${{ github["TOKEN"] }}',
    '          token: ${{ secrets.GITHUB_TOKEN }}',
    '          token: ${{ SECRETS.CUSTOM_PAT }}',
    "          token: ${{ secrets['GH_TOKEN'] }}",
    '          token: ${{ secrets["CUSTOM_PAT"] }}',
    '          token: >-\n            ${{ github.token }}',
    '          token: |-\n            ${{ secrets.GH_TOKEN }}',
    '          token: |\n            ${{ github["token"] }}',
  ]) {
    const findings = lintWorkflowContent('.github/workflows/bump.yml', makeBumpWorkflow(extraWith), schemas, {
      repoPrivate: false,
    });
    assert.ok(
      findings.some((f) => f.rule === 'public-repo-pr-token' && f.severity === 'error'),
      `Expected public-repo-pr-token error for extraWith=${JSON.stringify(extraWith)}, got: ${JSON.stringify(findings)}`,
    );
  }

  // Allowed when create-pr is explicitly 'false'
  assert.deepEqual(
    lintWorkflowContent(
      '.github/workflows/bump.yml',
      makeBumpWorkflow("          create-pr: 'false'"),
      schemas,
      { repoPrivate: false },
    ),
    [],
  );

  // Allowed when using minted App token step output (including multiline scalar and delivery-mode: direct-push)
  for (const goodToken of [
    '          token: ${{ steps.app-token.outputs.token }}',
    '          token: >-\n            ${{ steps.app-token.outputs.token }}',
    '          delivery-mode: direct-push\n          token: ${{ steps.app-token.outputs.token }}',
  ]) {
    assert.deepEqual(
      lintWorkflowContent('.github/workflows/bump.yml', makeBumpWorkflow(goodToken), schemas, {
        repoPrivate: false,
      }),
      [],
    );
  }

  // delivery-mode: direct-push still requires a minted App token in public repos
  const directPushNoToken = lintWorkflowContent(
    '.github/workflows/bump.yml',
    makeBumpWorkflow('          delivery-mode: direct-push'),
    schemas,
    { repoPrivate: false },
  );
  assert.ok(
    directPushNoToken.some((f) => f.rule === 'public-repo-pr-token' && f.severity === 'error'),
    `Expected public-repo-pr-token error for direct-push without App token, got: ${JSON.stringify(directPushNoToken)}`,
  );

  // Private repo (true) or unknown (undefined) is NOT flagged
  for (const repoPrivate of [true, undefined]) {
    assert.deepEqual(
      lintWorkflowContent('.github/workflows/bump.yml', makeBumpWorkflow(''), schemas, { repoPrivate }),
      [],
    );
    assert.deepEqual(
      lintWorkflowContent(
        '.github/workflows/bump.yml',
        makeBumpWorkflow('          token: ${{ secrets.GH_TOKEN }}'),
        schemas,
        { repoPrivate },
      ),
      [],
    );
  }

  // sync-public-sdk in public repo
  const makeSyncWorkflow = (tokenLine: string) => `
name: Sync Public SDK
on:
  workflow_dispatch:
jobs:
  sync:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - id: app-token
        uses: dream-num/release-actions/create-github-app-token@v1
        with:
          token-endpoint: https://broker.example.com/oidc/github-token
      - uses: dream-num/release-actions/sync-public-sdk@v1
        with:
          version: 1.7.0
          token: ${tokenLine}
`;

  const badSync = lintWorkflowContent(
    '.github/workflows/sync-sdk.yml',
    makeSyncWorkflow('${{ secrets.GH_TOKEN }}'),
    schemas,
    { repoPrivate: false },
  );
  assert.equal(badSync.length, 1);
  assert.equal(badSync[0].rule, 'public-repo-pr-token');
  assert.equal(badSync[0].severity, 'error');

  const badSyncGithubToken = lintWorkflowContent(
    '.github/workflows/sync-sdk.yml',
    makeSyncWorkflow('${{ github.token }}'),
    schemas,
    { repoPrivate: false },
  );
  assert.ok(
    badSyncGithubToken.some((f) => f.rule === 'public-repo-pr-token' && f.severity === 'error'),
  );

  assert.deepEqual(
    lintWorkflowContent(
      '.github/workflows/sync-sdk.yml',
      makeSyncWorkflow('${{ steps.app-token.outputs.token }}'),
      schemas,
      { repoPrivate: false },
    ),
    [],
  );
});

test('lint-release-workflows allows legitimate cross-repo secrets.GH_TOKEN outside PR actions in public repos', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const workflow = `
name: Cross-Repo Dispatch
on:
  workflow_dispatch:
jobs:
  dispatch:
    runs-on: ubuntu-latest
    steps:
      - uses: peter-evans/repository-dispatch@v3
        with:
          token: \${{ secrets.GH_TOKEN }}
          repository: dream-num/helm-chart-private
          event-type: sync-release
`;

  assert.deepEqual(
    lintWorkflowContent('.github/workflows/dispatch.yml', workflow, schemas, { repoPrivate: false }),
    [],
  );
});

test('lint-release-workflows rejects dual reusable release calls in sync-insiders-sdk workflows', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const dualPublish = `
name: Sync Insiders SDK
on:
  repository_dispatch:
    types: [univer-sdk-insiders-ready]
  pull_request:
    types: [closed]
    branches: [main]
jobs:
  sync:
    runs-on: [spot, 8c16g]
    permissions:
      contents: write
      id-token: write
    steps:
      - uses: dream-num/release-actions/sync-insiders-sdk@v1
        with:
          token: \${{ steps.app-token.outputs.token }}
          version: 1.7.0-insiders.20261216-4c9cbbb
          product: univer-cli-sdk
          update-command: pnpm update:sdk -- "$TARGET_VERSION"
          check-command: pnpm check
  publish_after_auto_merge:
    needs: sync
    uses: ./.github/workflows/release.yml
  publish_after_manual_merge:
    needs: resolve_manual_merge
    uses: ./.github/workflows/release.yml
`;

  const findings = lintWorkflowContent('.github/workflows/sync-insiders.yml', dualPublish, schemas);
  assert.ok(
    findings.some((f) => f.rule === 'sync-insiders-single-publish-path' && f.severity === 'error'),
    `Expected sync-insiders-single-publish-path error, got: ${JSON.stringify(findings)}`,
  );

  const singlePublish = dualPublish.replace(
    /  publish_after_auto_merge:\n    needs: sync\n    uses: \.\/\.github\/workflows\/release\.yml\n/u,
    '',
  );
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/sync-insiders.yml', singlePublish, schemas),
    [],
  );
});

test('lint-release-workflows rejects reusable release workflow calls from non-sync-insiders workflows', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const ciCallingRelease = `
name: CI
on:
  push:
    branches: [main]
jobs:
  release-candidate:
    permissions:
      contents: read
      id-token: write
    uses: ./.github/workflows/release.yml
    with:
      ref: \${{ github.sha }}
`;

  const findings = lintWorkflowContent('.github/workflows/ci.yml', ciCallingRelease, schemas);
  assert.ok(
    findings.some((f) => f.rule === 'no-reusable-release-workflow-call' && f.severity === 'error'),
    `Expected no-reusable-release-workflow-call error, got: ${JSON.stringify(findings)}`,
  );
});

test('lint-release-workflows requires repository on tag-release in cross-repo promote jobs', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const makeCrossRepoPromote = (tagRepoLine = '') => `
name: Promote SDK Public NPM
on:
  workflow_dispatch:
permissions:
  contents: read
  id-token: write
jobs:
  promote-sdk:
    runs-on: [spot, io]
    steps:
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: 1.7.0
          mode: submit
          provenance: "false"
          skip-retire: "true"
          source-repo: dream-num/example-sdk
          token: \${{ steps.gh_token.outputs.token }}
      - uses: dream-num/release-actions/tag-release@v1
        with:
${tagRepoLine}          tag: v1.7.0
          commit: 0123456789abcdef0123456789abcdef01234567
          github-token: \${{ steps.gh_token.outputs.token }}
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: \${{ job.status }}
          product: example-sdk
  tag-local:
    runs-on: [spot, io]
    steps:
      - uses: dream-num/release-actions/tag-release@v1
        with:
          tag: v1.7.0
          commit: 0123456789abcdef0123456789abcdef01234567
          github-token: \${{ github.token }}
  finalize:
    needs: promote-sdk
    runs-on: [spot, io]
    steps:
      - uses: dream-num/release-actions/finalize-public-promotion@v1
        with:
          batch-result-paths: .promotion/evidence
          retire-insider: "true"
`;

  const missingRepoFindings = lintWorkflowContent(
    '.github/workflows/promote-sdk-public.yml',
    makeCrossRepoPromote(''),
    schemas,
    { repoPrivate: true },
  );
  assert.ok(
    missingRepoFindings.some(
      (f) => f.rule === 'cross-repo-tag-release-repository' && f.severity === 'error',
    ),
    `Expected cross-repo-tag-release-repository error, got: ${JSON.stringify(missingRepoFindings)}`,
  );

  const validFindings = lintWorkflowContent(
    '.github/workflows/promote-sdk-public.yml',
    makeCrossRepoPromote('          repository: dream-num/example-sdk\n'),
    schemas,
    { repoPrivate: true },
  );
  assert.deepEqual(validFindings, []);
});

test('lint-release-workflows enforces public-promote-provenance without breaking omitted provenance or multi-job workflows', async () => {
  const schemas = await loadActionSchemas(actionsRoot);

  const makePromote = ({ runsOn = 'ubuntu-latest', extraWith = '', prepJob = '' } = {}) => `
name: Promote Public NPM
on:
  workflow_dispatch:
permissions:
  actions: read
  contents: write
  id-token: write
jobs:
${prepJob}  promote:
    runs-on: ${runsOn}
    steps:
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: 1.0.0
          mode: submit
          skip-retire: "true"
${extraWith}      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: success
          product: demo
          version: 1.0.0
  finalize:
    needs: promote
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/finalize-public-promotion@v1
        with:
          batch-result-paths: .promotion/evidence
          retire-insider: "true"
`;

  // Omitted provenance is allowed (promote-npm defaults to 'true', e.g. univer-cli)
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/promote-public.yml', makePromote(), schemas, { repoPrivate: false }),
    [],
  );

  // Explicit provenance: "false" fails in public repos
  const disabledProv = lintWorkflowContent(
    '.github/workflows/promote-public.yml',
    makePromote({ extraWith: '          provenance: "false"\n' }),
    schemas,
    { repoPrivate: false },
  );
  assert.ok(
    disabledProv.some((f) => f.rule === 'public-promote-provenance' && f.severity === 'error'),
    `Expected provenance error, got: ${JSON.stringify(disabledProv)}`,
  );

  // Self-hosted/spot runner on promote job fails in public repos
  const spotPromote = lintWorkflowContent(
    '.github/workflows/promote-public.yml',
    makePromote({ runsOn: '["spot", "io"]' }),
    schemas,
    { repoPrivate: false },
  );
  assert.ok(
    spotPromote.some((f) => f.rule === 'public-promote-provenance' && f.severity === 'error'),
    `Expected hosted-runner error, got: ${JSON.stringify(spotPromote)}`,
  );

  // Multi-job workflow: spot prep job + ubuntu-latest promote job MUST pass
  const multiJobOk = lintWorkflowContent(
    '.github/workflows/promote-public.yml',
    makePromote({
      prepJob: '  prep:\n    runs-on: ["spot", "io"]\n    steps:\n      - run: echo ok\n',
      runsOn: 'ubuntu-latest',
    }),
    schemas,
    { repoPrivate: false },
  );
  assert.deepEqual(multiJobOk, []);
});

test('lint-release-workflows warns on hand-written pnpm pack and redundant single-unit release-units.json', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const handwrittenRelease = `
name: Release
on:
  workflow_dispatch:
permissions:
  contents: read
  id-token: write
jobs:
  publish:
    runs-on: ubuntu-24.04
    steps:
      - run: pnpm --dir packages/a pack --pack-destination .release
      - uses: dream-num/release-actions/publish-npm-insider@v1
        with:
          tarballs-dir: .release
          channel: candidate
          version: 1.0.0
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: insider-publish
          status: success
          product: demo
          version: 1.0.0
`;

  const warnFindings = lintWorkflowContent('.github/workflows/release.yml', handwrittenRelease, schemas, {
    hasReleaseUnits: false,
    hasPnpmWorkspace: true,
  });
  assert.ok(
    warnFindings.some((f) => f.rule === 'prefer-pack-npm-workspace' && f.severity === 'warn'),
    `Expected prefer-pack-npm-workspace warn, got: ${JSON.stringify(warnFindings)}`,
  );
  assert.equal(warnFindings.filter((f) => f.severity === 'error').length, 0);

  // Directory test with redundant single-unit .github/release-units.json
  const tmpDir = await mkdtemp(join(tmpdir(), 'lint-wf-single-unit-'));
  try {
    await mkdir(join(tmpDir, '.github', 'workflows'), { recursive: true });
    await writeFile(join(tmpDir, '.github', 'release-units.json'), JSON.stringify({ main_unit: ['packages/*'] }));
    await writeFile(join(tmpDir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n');
    const res = await lintWorkflowsDirectory({ workingDirectory: tmpDir, actionsRoot });
    assert.ok(
      res.findings.some((f) => f.rule === 'redundant-single-release-unit' && f.severity === 'warn' && f.file === '.github/release-units.json'),
      `Expected redundant-single-release-unit warn, got: ${JSON.stringify(res.findings)}`,
    );

    // Malformed JSON must not crash linter
    await writeFile(join(tmpDir, '.github', 'release-units.json'), '{not-valid-json');
    const resBad = await lintWorkflowsDirectory({ workingDirectory: tmpDir, actionsRoot });
    assert.equal(resBad.findings.length, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('lint-release-workflows enforces decoupled finalize-public-promotion and OIDC permission', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  assert.ok(schemas.has('finalize-public-promotion'));

  const syncRetirePromote = `
name: Promote Public NPM
on:
  workflow_dispatch:
permissions:
  actions: read
  contents: write
  id-token: write
jobs:
  promote:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: 1.0.0
          mode: submit
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: success
          product: demo
          version: 1.0.0
`;
  const missingSkipRetire = lintWorkflowContent('.github/workflows/promote-public.yml', syncRetirePromote, schemas);
  assert.ok(
    missingSkipRetire.some((f) => f.rule === 'promote-npm-decouple-finalize' && f.severity === 'error'),
    `Expected promote-npm-decouple-finalize error when skip-retire is omitted, got: ${JSON.stringify(missingSkipRetire)}`,
  );

  const skipWithoutFinalize = syncRetirePromote.replace(
    '          mode: submit\n',
    '          mode: submit\n          skip-retire: "true"\n',
  );
  const missingFinalize = lintWorkflowContent('.github/workflows/promote-public.yml', skipWithoutFinalize, schemas);
  assert.ok(
    missingFinalize.some(
      (f) => f.rule === 'promote-npm-decouple-finalize' && /without invoking .*finalize-public-promotion/u.test(f.message),
    ),
    `Expected missing finalize-public-promotion error, got: ${JSON.stringify(missingFinalize)}`,
  );

  const finalizeMissingOidc = `
name: Finalize
on:
  workflow_dispatch:
permissions:
  actions: read
jobs:
  finalize:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/finalize-public-promotion@v1
        with:
          batch-result-paths: .promotion/evidence
`;
  const missingOidc = lintWorkflowContent('.github/workflows/finalize.yml', finalizeMissingOidc, schemas);
  assert.ok(
    missingOidc.some(
      (f) => f.rule === 'release-actions-oidc-permission' && /finalize-public-promotion/u.test(f.message),
    ),
    `Expected OIDC permission error for finalize-public-promotion, got: ${JSON.stringify(missingOidc)}`,
  );

  // Per-job OIDC check: promote has id-token: write, finalize forgot it -> must fail
  const jobMissingOidc = `
name: Promote Public NPM
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  promote:
    runs-on: ubuntu-latest
    permissions:
      actions: read
      contents: write
      id-token: write
    steps:
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: 1.0.0
          mode: submit
          skip-retire: "true"
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: success
          product: demo
          version: 1.0.0
  finalize:
    needs: promote
    runs-on: ubuntu-latest
    permissions:
      actions: read
    steps:
      - uses: dream-num/release-actions/finalize-public-promotion@v1
        with:
          batch-result-paths: .promotion/evidence
`;
  const perJobOidcFindings = lintWorkflowContent('.github/workflows/promote-public.yml', jobMissingOidc, schemas);
  assert.ok(
    perJobOidcFindings.some(
      (f) => f.rule === 'release-actions-oidc-permission' && /finalize-public-promotion/u.test(f.message),
    ),
    `Expected per-job OIDC permission error on finalize, got: ${JSON.stringify(perJobOidcFindings)}`,
  );

  // Job-level permissions overriding workflow-level id-token: write -> must fail
  const overrideDropOidc = `
name: Promote Public NPM
on:
  workflow_dispatch:
permissions:
  actions: read
  contents: read
  id-token: write
jobs:
  promote:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: 1.0.0
          mode: submit
          skip-retire: "true"
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: success
          product: demo
          version: 1.0.0
  finalize:
    needs: promote
    runs-on: ubuntu-latest
    permissions:
      actions: read
    steps:
      - uses: dream-num/release-actions/finalize-public-promotion@v1
        with:
          batch-result-paths: .promotion/evidence
`;
  const overrideFindings = lintWorkflowContent('.github/workflows/promote-public.yml', overrideDropOidc, schemas);
  assert.ok(
    overrideFindings.some(
      (f) => f.rule === 'release-actions-oidc-permission' && /finalize-public-promotion/u.test(f.message),
    ),
    `Expected OIDC error when finalize overrides workflow permissions without id-token: write, got: ${JSON.stringify(overrideFindings)}`,
  );

  // finalize-public-promotion with retire-insider: 'false' does NOT satisfy promote-npm-decouple-finalize
  const retireDisabled = `
name: Promote Public NPM
on:
  workflow_dispatch:
permissions:
  actions: read
  contents: read
  id-token: write
jobs:
  promote:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/promote-npm@v1
        with:
          version: 1.0.0
          mode: submit
          skip-retire: "true"
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: success
          product: demo
          version: 1.0.0
  finalize:
    needs: promote
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/finalize-public-promotion@v1
        with:
          batch-result-paths: .promotion/evidence
          retire-insider: "false"
`;
  const retireDisabledFindings = lintWorkflowContent('.github/workflows/promote-public.yml', retireDisabled, schemas);
  assert.ok(
    retireDisabledFindings.some((f) => f.rule === 'promote-npm-decouple-finalize'),
    `Expected promote-npm-decouple-finalize error when retire-insider is false, got: ${JSON.stringify(retireDisabledFindings)}`,
  );

  // notify-release with status: ${{ job.status }} and unconditional static summary -> must fail
  const badSummary = `
name: Finalize
on:
  workflow_dispatch:
permissions:
  actions: read
  id-token: write
jobs:
  finalize:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: \${{ job.status }}
          product: demo
          version: 1.0.0
          summary: "Confirmed visible on public npm (\${{ steps.finalize.outputs.verified-count || '0' }} packages)"
`;
  const badSummaryFindings = lintWorkflowContent('.github/workflows/finalize.yml', badSummary, schemas);
  assert.ok(
    badSummaryFindings.some((f) => f.rule === 'notify-release-conditional-summary' && f.severity === 'error'),
    `Expected notify-release-conditional-summary error, got: ${JSON.stringify(badSummaryFindings)}`,
  );

  const goodSummary = badSummary.replace(
    'summary: "Confirmed visible on public npm (${{ steps.finalize.outputs.verified-count || \'0\' }} packages)"',
    'summary: "${{ job.status == \'success\' && format(\'Confirmed visible on public npm ({0} packages)\', steps.finalize.outputs.verified-count || \'0\') || \'\' }}"',
  );
  assert.deepEqual(lintWorkflowContent('.github/workflows/finalize.yml', goodSummary, schemas), []);

  // tag-release without token -> must fail tag-release-prefer-api-mode
  const tagWithoutToken = `
name: Tag
on:
  workflow_dispatch:
permissions:
  contents: write
jobs:
  tag:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/tag-release@v1
        with:
          tag: v1.0.0
          commit: 0123456789abcdef0123456789abcdef01234567
`;
  const missingTagToken = lintWorkflowContent('.github/workflows/tag.yml', tagWithoutToken, schemas);
  assert.ok(
    missingTagToken.some((f) => f.rule === 'tag-release-prefer-api-mode' && f.severity === 'error'),
    `Expected tag-release-prefer-api-mode error, got: ${JSON.stringify(missingTagToken)}`,
  );

  const tagWithToken = `${tagWithoutToken.trimEnd()}\n          github-token: \${{ github.token }}\n`;
  assert.deepEqual(lintWorkflowContent('.github/workflows/tag.yml', tagWithToken, schemas), []);
});

test('lint-release-workflows blocks private NPM registries in .npmrc on public repo default branch only', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'lint-wf-npmrc-'));
  try {
    await mkdir(join(tmpDir, '.github', 'workflows'), { recursive: true });
    await mkdir(join(tmpDir, 'apps', 'sub'), { recursive: true });
    await mkdir(join(tmpDir, 'config'), { recursive: true });
    await writeFile(
      join(tmpDir, '.github', 'workflows', 'ci.yml'),
      'name: CI\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
    );
    await writeFile(
      join(tmpDir, '.npmrc'),
      '# comment https://insider-npm-registry.univer.work/\nengine-strict=true\n@univerkit:registry=https://insider-npm-registry.univer.work/\n',
    );
    await writeFile(
      join(tmpDir, 'apps', 'sub', '.npmrc'),
      'install-links=true\n',
    );
    await writeFile(
      join(tmpDir, 'config', 'registry.npmrc'),
      '@univerjs:registry=https://verdaccio.univer.work/\n',
    );
    await writeFile(
      join(tmpDir, '.npmrc.example'),
      '@univerjs:registry=https://insider-npm-registry.univer.work/\n',
    );

    // Public repo PR targeting default branch -> flags both private .npmrc files, ignores pure config, comments, and .npmrc.example
    const prToMain = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'pull_request',
      baseRef: 'main',
      defaultBranch: 'main',
    });
    const npmrcErrors = prToMain.findings.filter(
      (f) => f.rule === 'no-private-npm-registry-in-public-default-branch' && f.severity === 'error',
    );
    assert.equal(npmrcErrors.length, 2, `Expected 2 private .npmrc errors, got: ${JSON.stringify(prToMain.findings)}`);
    assert.deepEqual(
      npmrcErrors.map((f) => `${f.file}:${f.line}`),
      ['.npmrc:3', 'config/registry.npmrc:1'],
    );

    // Public repo PR targeting a feature branch -> allowed
    const prToFeature = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'pull_request',
      baseRef: 'feat/insider-test',
      defaultBranch: 'main',
    });
    assert.equal(prToFeature.findings.length, 0);

    // Public repo push on a feature branch -> allowed
    const pushFeature = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'push',
      refName: 'feat/insider-test',
      defaultBranch: 'main',
    });
    assert.equal(pushFeature.findings.length, 0);

    // Public repo merge_group targeting default branch -> blocked
    const mergeGroupToMain = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'merge_group',
      baseRef: '',
      refName: 'gh-readonly-queue/main/pr-42-deadbeef',
      defaultBranch: 'main',
    });
    assert.equal(
      mergeGroupToMain.findings.filter((f) => f.rule === 'no-private-npm-registry-in-public-default-branch').length,
      2,
    );

    const mergeGroupBaseRef = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'merge_group',
      baseRef: 'refs/heads/main',
      refName: 'gh-readonly-queue/main/pr-42-deadbeef',
      defaultBranch: 'main',
    });
    assert.equal(
      mergeGroupBaseRef.findings.filter((f) => f.rule === 'no-private-npm-registry-in-public-default-branch').length,
      2,
    );

    // Private repo -> allowed even on default branch
    const privateRepo = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: true,
      eventName: 'pull_request',
      baseRef: 'main',
      defaultBranch: 'main',
    });
    assert.equal(privateRepo.findings.length, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('lint-release-workflows blocks private NPM registries in Dockerfiles on all public repo branches', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'lint-wf-dockerfile-'));
  try {
    await mkdir(join(tmpDir, '.github', 'workflows'), { recursive: true });
    await mkdir(join(tmpDir, 'apps', 'agent'), { recursive: true });
    await mkdir(join(tmpDir, 'apps', 'web'), { recursive: true });
    await writeFile(
      join(tmpDir, '.github', 'workflows', 'ci.yml'),
      'name: CI\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
    );
    await writeFile(
      join(tmpDir, 'apps', 'agent', 'Dockerfile'),
      '# comment https://insider-npm-registry.univer.work/\nFROM node:24\nARG NPM_REGISTRY=https://insider-npm-registry.univer.work/\n',
    );
    await writeFile(
      join(tmpDir, 'apps', 'web', 'Dockerfile.prod'),
      'FROM node:24\nARG NPM_REGISTRY=https://registry.npmjs.org/\n',
    );
    await writeFile(
      join(tmpDir, 'apps', 'web', 'custom.dockerfile'),
      'FROM node:24\nRUN pnpm config set registry https://verdaccio.univer.work/\n',
    );

    const prToMain = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'pull_request',
      baseRef: 'main',
      defaultBranch: 'main',
    });
    const mainErrors = prToMain.findings.filter(
      (f) => f.rule === 'no-private-npm-registry-in-public-dockerfile' && f.severity === 'error',
    );
    assert.deepEqual(
      mainErrors.map((f) => `${f.file}:${f.line}`),
      ['apps/agent/Dockerfile:3', 'apps/web/custom.dockerfile:2'],
    );

    // Also blocked on feature branches in public repos
    const prToFeature = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'pull_request',
      baseRef: 'feat/test',
      defaultBranch: 'main',
    });
    assert.equal(
      prToFeature.findings.filter((f) => f.rule === 'no-private-npm-registry-in-public-dockerfile').length,
      2,
    );

    // Private repo -> allowed
    const privateRepo = await lintWorkflowsDirectory({
      workingDirectory: tmpDir,
      actionsRoot,
      repoPrivate: true,
      eventName: 'pull_request',
      baseRef: 'main',
      defaultBranch: 'main',
    });
    assert.equal(privateRepo.findings.length, 0);

    // Path predicates normalize Windows separators, skip ignored dirs, and ignore non-URL emails
    assert.equal(isNpmrcFilePath('.npmrc'), true);
    assert.equal(isNpmrcFilePath('apps/sub/.npmrc'), true);
    assert.equal(isNpmrcFilePath('config/registry.npmrc'), true);
    assert.equal(isNpmrcFilePath('.npmrc.example'), false);
    assert.equal(isNpmrcFilePath('node_modules\\pkg\\.npmrc'), false);
    assert.equal(isNpmrcFilePath('target/debug/.npmrc'), false);
    assert.deepEqual(lintNpmrcContent('.npmrc', 'init-author-email=dev@team.univer.work\n'), []);
    assert.equal(isDockerfilePath('Dockerfile'), true);
    assert.equal(isDockerfilePath('apps/agent/Dockerfile'), true);
    assert.equal(isDockerfilePath('apps/web/Dockerfile.prod'), true);
    assert.equal(isDockerfilePath('apps/web/app.dockerfile'), true);
    assert.equal(isDockerfilePath('node_modules\\pkg\\Dockerfile'), false);
    assert.deepEqual(
      lintDockerfileContent('Dockerfile', 'FROM node:24\nARG NPM_REGISTRY=https://registry.npmjs.org/\n'),
      [],
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('release-actions-no-continue-on-error flags critical release actions and allows notify-release and opt-out', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const yaml = `
name: Promote
on: workflow_dispatch
permissions:
  contents: write
  id-token: write
jobs:
  promote:
    runs-on: ubuntu-latest
    steps:
      - name: Publish insider after uses
        uses: dream-num/release-actions/publish-npm-insider@v1
        continue-on-error: true
        with:
          tarballs-dir: .tarballs
          channel: candidate
          version: 1.0.0
      - name: Promote before uses
        continue-on-error: "true"
        uses: dream-num/release-actions/promote-npm@v1
        with:
          version: 1.0.0
          mode: submit
          skip-retire: 'true'
      - continue-on-error: true
        uses: dream-num/release-actions/finalize-public-promotion@v1
        with:
          version: 1.0.0
          source-repo: dream-num/example
      - uses: dream-num/release-actions/tag-release@v1
        with:
          tag: v1.0.0
          commit: abcdef1
          github-token: \${{ github.token }}
        continue-on-error: true
      - name: Suppressed tag-release
        continue-on-error: true # lint-release-workflows: allow-continue-on-error
        uses: dream-num/release-actions/tag-release@v1
        with:
          tag: v1.0.1
          commit: abcdef1
          github-token: \${{ github.token }}
      - name: False and dynamic allowed
        continue-on-error: false
        uses: dream-num/release-actions/tag-release@v1
        with:
          tag: v1.0.2
          commit: abcdef1
          github-token: \${{ github.token }}
      - name: Notify release allowed
        if: always()
        continue-on-error: true
        uses: dream-num/release-actions/notify-release@v1
        with:
          event: public-promote
          status: \${{ job.status }}
          product: example
  job-level-masked:
    runs-on: ubuntu-latest
    continue-on-error: true
    steps:
      - uses: dream-num/release-actions/tag-release@v1
        with:
          tag: v1.0.3
          commit: abcdef1
          github-token: \${{ github.token }}
  job-level-suppressed:
    runs-on: ubuntu-latest
    continue-on-error: true # lint-release-workflows: allow-continue-on-error
    steps:
      - uses: dream-num/release-actions/tag-release@v1
        with:
          tag: v1.0.4
          commit: abcdef1
          github-token: \${{ github.token }}
`;

  const findings = lintWorkflowContent('.github/workflows/promote-public.yml', yaml, schemas, {
    repoPrivate: false,
  });
  const coe = findings.filter((f) => f.rule === 'release-actions-no-continue-on-error');
  const errors = coe.filter((f) => f.severity === 'error');
  const warns = coe.filter((f) => f.severity === 'warn');
  assert.equal(errors.length, 4);
  assert.equal(warns.length, 1);
  assert.match(warns[0].message, /job-level "continue-on-error: true"/);
});

test('lint-release-workflows handles 4-space indentation for job permissions and continue-on-error after steps', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const yaml = `
name: Release 4-Space
on: workflow_dispatch
jobs:
    release-insiders:
        runs-on: ubuntu-latest
        permissions:
            contents: read
            id-token: write
        steps:
            - name: Notify release
              if: always()
              continue-on-error: true
              uses: dream-num/release-actions/notify-release@v1
              with:
                  event: insider-publish
                  status: \${{ job.status }}
                  product: example
    promote-after-steps:
        runs-on: ubuntu-latest
        permissions:
            contents: write
            id-token: write
        steps:
            - uses: dream-num/release-actions/tag-release@v1
              with:
                  tag: v1.0.0
                  commit: abcdef1
                  github-token: \${{ github.token }}
        continue-on-error: true
`;

  const findings = lintWorkflowContent('.github/workflows/release-insiders.yml', yaml, schemas, {
    repoPrivate: true,
  });
  const oidcFindings = findings.filter((f) => f.rule === 'release-actions-oidc-permission');
  assert.equal(oidcFindings.length, 0);
  const coeFindings = findings.filter((f) => f.rule === 'release-actions-no-continue-on-error');
  assert.equal(coeFindings.length, 1);
  assert.equal(coeFindings[0].severity, 'warn');
  assert.match(coeFindings[0].message, /job-level "continue-on-error: true"/);
});

test('flags forbidden branch/ref override inputs on managed release workflows', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const yaml = `
name: Sync Public SDK
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
      target_branch:
        required: false
        type: string
      source_ref: # lint-release-workflows: allow-branch-input
        required: false
        type: string
permissions:
  contents: read
  id-token: write
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/sync-public-sdk@v1
        with:
          version: \${{ inputs.version }}
          token: \${{ steps.app-token.outputs.token }}
`;
  const findings = lintWorkflowContent('.github/workflows/sync-public-release.yml', yaml, schemas, {
    repoPrivate: false,
  });
  const branchFindings = findings.filter((f) => f.rule === 'release-workflow-no-branch-override-input');
  assert.equal(branchFindings.length, 1);
  assert.equal(branchFindings[0].severity, 'error');
  assert.match(branchFindings[0].message, /target_branch/);
});

test('forbids insiders and first-party dev dependencies in public default branch package.json', async () => {
  assert.equal(isPackageJsonPath('package.json'), true);
  assert.equal(isPackageJsonPath('apps/cli/package.json'), true);
  assert.equal(isPackageJsonPath('node_modules/foo/package.json'), false);
  assert.equal(isPackageJsonPath('dist/package.json'), false);

  const badPkg = JSON.stringify(
    {
      name: 'demo',
      dependencies: {
        '@univerjs-pro/doc-typst-native-binding': '1.0.0-insiders.20260723-c21613b',
        '@univerjs/core': '^1.7.0-insiders.20261224-abcdef0',
        'univer-cli': '1.7.0-insiders',
        'alias-pkg': 'npm:@univerjs-pro/doc@1.0.0-insiders.20260723-c21613b',
        'bare-tag': 'insiders',
        '@univerkit/core': '0.2.0-dev.1',
        'custom-unscoped-cli': '0.1.0-dev.20261224-abcdef0',
      },
      devDependencies: {
        '@typescript/native-preview': '^7.0.0-dev.20260707.2',
        typescript: '5.9.3',
      },
      pnpm: {
        overrides: {
          '@univer-cli/daemon': '1.7.0-dev.feature-abc',
        },
      },
    },
    null,
    2,
  );

  const findings = lintPackageJsonContent('apps/cli/package.json', badPkg, { defaultBranch: 'main' });
  assert.equal(findings.length, 8);
  assert.ok(findings.every((f) => f.rule === 'no-prerelease-internal-deps-in-public-default-branch'));
  assert.ok(findings.every((f) => f.severity === 'error'));
  // Third-party @typescript/native-preview dev version must NOT be flagged
  assert.ok(!findings.some((f) => f.message.includes('@typescript/native-preview')));
  // Malformed JSON must not throw
  assert.deepEqual(lintPackageJsonContent('broken/package.json', '{not-json'), []);

  // Integration check via lintWorkflowsDirectory: blocked on default branch, allowed on feature branch
  const dir = await mkdtemp(join(tmpdir(), 'lint-pkg-json-'));
  try {
    await mkdir(join(dir, '.github', 'workflows'), { recursive: true });
    await writeFile(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n');
    await writeFile(join(dir, 'package.json'), badPkg);

    const onDefault = await lintWorkflowsDirectory({
      workingDirectory: dir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'pull_request',
      baseRef: 'main',
      defaultBranch: 'main',
    });
    assert.equal(
      onDefault.findings.filter((f) => f.rule === 'no-prerelease-internal-deps-in-public-default-branch').length,
      8,
    );

    const onFeature = await lintWorkflowsDirectory({
      workingDirectory: dir,
      actionsRoot,
      repoPrivate: false,
      eventName: 'pull_request',
      baseRef: 'feat/test',
      defaultBranch: 'main',
    });
    assert.equal(
      onFeature.findings.filter((f) => f.rule === 'no-prerelease-internal-deps-in-public-default-branch').length,
      0,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('REQUIRED_PUBLIC_TRIGGER_PATHS stays frozen and aligned with public-repo file matchers', () => {
  assert.ok(Object.isFrozen(REQUIRED_PUBLIC_TRIGGER_PATHS));
  assert.deepEqual(REQUIRED_PUBLIC_TRIGGER_PATHS, [
    '.github/workflows/**',
    '**/*npmrc*',
    '**/Dockerfile*',
    '**/*.dockerfile',
    '**/package.json',
    '**/AGENTS.md',
  ]);
  // Sanity-check representative paths covered by each file matcher
  assert.equal(isNpmrcFilePath('.npmrc'), true);
  assert.equal(isNpmrcFilePath('packages/a/custom.npmrc'), true);
  assert.equal(isDockerfilePath('Dockerfile'), true);
  assert.equal(isDockerfilePath('docker/Dockerfile.prod'), true);
  assert.equal(isDockerfilePath('docker/app.dockerfile'), true);
  assert.equal(isPackageJsonPath('package.json'), true);
  assert.equal(isPackageJsonPath('packages/a/package.json'), true);
});

test('workflow-dispatch-dry-run-default rejects default: true on dry_run / dry-run / dryRun inputs', async () => {
  const schemas = await loadActionSchemas(actionsRoot);
  const badWorkflow = `
name: Bump Versions
on:
  workflow_dispatch:
    inputs:
      dry_run:
        description: |
          Run without opening PR.
        required: false
        default: true
        type: boolean
      dry-run:
        description: "Dry run mode"
        default: "true"
        type: boolean
      dryRun:
        description: "CamelCase dry run"
        default: 'TRUE'
        type: boolean
      skip_tests:
        description: "Non dry-run boolean default true is allowed"
        default: true
        type: boolean
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;

  const findings = lintWorkflowContent('.github/workflows/bump.yml', badWorkflow, schemas).filter(
    (f) => f.rule === 'workflow-dispatch-dry-run-default',
  );
  assert.equal(findings.length, 3);
  assert.deepEqual(
    findings.map((f) => f.line),
    [10, 14, 18],
  );
  assert.ok(findings.every((f) => f.severity === 'error'));

  const goodWorkflow = `
name: Bump Versions
on:
  workflow_dispatch:
    inputs:
      dry_run:
        description: |
          Example note:
          default: true
        required: false
        default: false
        type: boolean
      dry-run:
        description: "Omitted default is unchecked by default"
        type: boolean
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const goodFindings = lintWorkflowContent('.github/workflows/bump.yml', goodWorkflow, schemas).filter(
    (f) => f.rule === 'workflow-dispatch-dry-run-default',
  );
  assert.deepEqual(goodFindings, []);

  // Quoted 'on':, quoted input names, and inline flow mappings
  const quotedAndInlineWorkflow = `
name: Quoted And Inline
'on':
  "workflow_dispatch":
    'inputs':
      "dry-run": { type: boolean, default: true }
      'dry_run':
        default: 'true'
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const quotedFindings = lintWorkflowContent(
    '.github/workflows/quoted.yml',
    quotedAndInlineWorkflow,
    schemas,
  ).filter((f) => f.rule === 'workflow-dispatch-dry-run-default');
  assert.equal(quotedFindings.length, 2);
  assert.deepEqual(
    quotedFindings.map((f) => f.line),
    [6, 8],
  );
});

test('agents-md-broken-ref catches broken links, repo paths, and package scripts across AGENTS.md files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lint-agents-md-'));
  try {
    await mkdir(join(dir, '.github', 'workflows'), { recursive: true });
    await mkdir(join(dir, 'apps', 'web'), { recursive: true });
    await mkdir(join(dir, 'docs'), { recursive: true });
    await writeFile(join(dir, 'docs', 'guide.md'), '# Guide\n', 'utf8');
    await writeFile(join(dir, 'apps', 'web', 'index.ts'), 'export {};\n', 'utf8');
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root-pkg', scripts: { build: 'echo build', test: 'echo test' } }),
      'utf8',
    );
    await writeFile(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\n', 'utf8');
    await writeFile(
      join(dir, 'apps', 'web', 'package.json'),
      JSON.stringify({ name: '@demo/web', scripts: { dev: 'echo dev' } }),
      'utf8',
    );
    await writeFile(
      join(dir, 'AGENTS.md'),
      [
        '# Root Agents',
        'Valid link: [Guide](docs/guide.md#intro) and [External](https://example.com/missing)',
        'Broken link: [Missing](docs/missing.md)',
        'Valid paths: `apps/web/index.ts:1` and `apps/web/` and `dream-num/other-repo/file.ts` and `apps/*`',
        'Broken path: `apps/space-plugin/AGENTS.md`',
        'Ignored downstream ref: `apps/downstream-only/file.ts` <!-- lint-release-workflows: ignore-agents-ref -->',
        'Valid scripts: `pnpm build`, `pnpm install`, `pnpm --filter @demo/web dev`, `npm run test`',
        'Broken scripts: `pnpm nonexistent`, `pnpm -F @demo/web missing`, `npm run nope`',
        '```bash',
        'apps/in-fenced-block/ignored.ts',
        '```',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(dir, 'apps', 'web', 'AGENTS.md'),
      [
        '# Web Agents',
        'Valid relative: [Index](./index.ts) and `./index.ts` and `npm run dev`',
        'Broken relative: `./gone.ts` and [ParentMissing](../../docs/nope.md)',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(dir, '.github', 'workflows', 'ci.yml'),
      'name: CI\non:\n  push:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
      'utf8',
    );

    const direct = await lintAgentsMdDirectory(dir);
    assert.equal(direct.length, 7, `Unexpected findings: ${JSON.stringify(direct, null, 2)}`);
    assert.ok(direct.every((f) => f.rule === 'agents-md-broken-ref' && f.severity === 'error'));
    assert.ok(direct.some((f) => f.file === 'AGENTS.md' && f.line === 3 && /docs\/missing\.md/.test(f.message)));
    assert.ok(
      direct.some((f) => f.file === 'AGENTS.md' && f.line === 5 && /apps\/space-plugin\/AGENTS\.md/.test(f.message)),
    );
    assert.ok(direct.some((f) => f.file === 'AGENTS.md' && f.line === 8 && /pnpm-script "nonexistent"/.test(f.message)));
    assert.ok(
      direct.some((f) => f.file === 'AGENTS.md' && f.line === 8 && /pnpm-script "@demo\/web missing"/.test(f.message)),
    );
    assert.ok(direct.some((f) => f.file === 'AGENTS.md' && f.line === 8 && /npm-script "nope"/.test(f.message)));
    assert.ok(direct.some((f) => f.file === 'apps/web/AGENTS.md' && f.line === 3 && /\.\/gone\.ts/.test(f.message)));
    assert.ok(
      direct.some((f) => f.file === 'apps/web/AGENTS.md' && f.line === 3 && /\.\.\/\.\.\/docs\/nope\.md/.test(f.message)),
    );

    // Also wired end-to-end via lintWorkflowsDirectory
    const viaDir = await lintWorkflowsDirectory({ workingDirectory: dir, actionsRoot });
    assert.equal(viaDir.findings.filter((f) => f.rule === 'agents-md-broken-ref').length, 7);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agents-md-broken-ref handles non-Node repos without package.json gracefully', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lint-agents-non-node-'));
  try {
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'main.rs'), 'fn main() {}\n', 'utf8');
    await writeFile(
      join(dir, 'AGENTS.md'),
      'Entry: `src/main.rs` and `pnpm build` (ignored when no package.json).\n',
      'utf8',
    );
    const findings = await lintAgentsMdDirectory(dir);
    assert.deepEqual(findings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agents-md-broken-ref handles pnpm/npm edge cases, blank lines in pnpm-workspace.yaml, 4-backtick fences, and missing .github/workflows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lint-agents-edges-'));
  try {
    await mkdir(join(dir, 'packages', 'sub'), { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', scripts: { build: 'echo build', test: 'echo test' } }),
      'utf8',
    );
    await writeFile(
      join(dir, 'pnpm-workspace.yaml'),
      'packages:\n  - "apps/*"\n\n  # Separated by blank line\n  - "packages/*"\n',
      'utf8',
    );
    await writeFile(
      join(dir, 'packages', 'sub', 'package.json'),
      JSON.stringify({ name: '@demo/sub', scripts: { dev: 'echo dev' } }),
      'utf8',
    );
    await writeFile(
      join(dir, 'AGENTS.md'),
      [
        '# Edge Cases',
        'Builtins with filter: `pnpm --filter @demo/sub install`, `pnpm -F "@demo/sub" exec node -v`, `pnpm --filter @demo/sub... dev`',
        'Valid after blank line in workspace yaml: `pnpm --filter "@demo/sub" dev;`',
        'Valid recursive workspace script: `pnpm -r dev` and `pnpm --recursive build`',
        'Valid npm flags & punctuation: `npm run --if-present build;`, `npm run --silent test`',
        '````markdown',
        '```bash',
        'packages/does-not-exist/foo.ts',
        '```',
        'packages/also-inside-4-backtick-fence.ts',
        '````',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(dir, 'packages', 'sub', 'AGENTS.md'),
      [
        '# Sub Package',
        'Valid local pnpm script: `pnpm dev` and root fallback `pnpm build`',
        'Broken path with no workflows dir: `packages/missing-file.ts`',
      ].join('\n'),
      'utf8',
    );

    // No .github/workflows directory exists — lintWorkflowsDirectory must still run AGENTS.md checks
    const viaDir = await lintWorkflowsDirectory({ workingDirectory: dir, actionsRoot });
    assert.equal(viaDir.filesChecked, 0);
    assert.equal(viaDir.findings.length, 1, `Unexpected findings: ${JSON.stringify(viaDir.findings, null, 2)}`);
    assert.equal(viaDir.findings[0].rule, 'agents-md-broken-ref');
    assert.equal(viaDir.findings[0].file, 'packages/sub/AGENTS.md');
    assert.equal(viaDir.findings[0].line, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lint-workflow-trigger-coverage flags incomplete on.pull_request.paths and paths-ignore on lint workflows', async () => {
  const schemas = await loadActionSchemas(actionsRoot);

  // Private repo lint workflow missing **/AGENTS.md in paths filter
  const privateMissingAgents = `
name: Lint Workflows
on:
  pull_request:
    paths:
      - ".github/workflows/**"
      - "**/package.json"
jobs:
  lint:
    runs-on: [spot, io]
    steps:
      - uses: dream-num/private-actions/lint-workflows@v1
`;
  const privFindings = lintWorkflowContent('.github/workflows/lint-workflows.yml', privateMissingAgents, schemas, {
    repoPrivate: true,
  }).filter((f) => f.rule === 'lint-workflow-trigger-coverage');
  assert.equal(privFindings.length, 1);
  assert.equal(privFindings[0].severity, 'error');
  assert.match(privFindings[0].message, /\*\*\/AGENTS\.md/);

  // Public repo lint workflow missing **/AGENTS.md and **/Dockerfile*
  const publicMissing = `
name: Lint Workflows
on:
  pull_request:
    paths:
      - ".github/workflows/**"
      - "**/*npmrc*"
      - "**/package.json"
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/lint-release-workflows@v1
`;
  const pubFindings = lintWorkflowContent('.github/workflows/lint-workflows.yml', publicMissing, schemas, {
    repoPrivate: false,
  }).filter((f) => f.rule === 'lint-workflow-trigger-coverage');
  assert.equal(pubFindings.length, 1);
  assert.match(pubFindings[0].message, /\*\*\/Dockerfile\*/);
  assert.match(pubFindings[0].message, /\*\*\/AGENTS\.md/);

  // paths-ignore is forbidden on lint workflows
  const withPathsIgnore = `
name: Lint Workflows
on:
  pull_request:
    paths-ignore:
      - "**/*.md"
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/lint-release-workflows@v1
`;
  const ignoreFindings = lintWorkflowContent('.github/workflows/lint-workflows.yml', withPathsIgnore, schemas, {
    repoPrivate: false,
  }).filter((f) => f.rule === 'lint-workflow-trigger-coverage');
  assert.equal(ignoreFindings.length, 1);
  assert.match(ignoreFindings[0].message, /paths-ignore/);

  // Unfiltered pull_request passes
  const unfiltered = `
name: Lint Workflows
on:
  pull_request:
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/lint-release-workflows@v1
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/lint-workflows.yml', unfiltered, schemas, {
      repoPrivate: false,
    }).filter((f) => f.rule === 'lint-workflow-trigger-coverage'),
    [],
  );

  // Complete paths filter passes
  const completePublic = `
name: Lint Workflows
on:
  pull_request:
    paths:
      - ".github/workflows/**"
      - "**/*npmrc*"
      - "**/Dockerfile*"
      - "**/*.dockerfile"
      - "**/package.json"
      - "**/AGENTS.md"
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: dream-num/release-actions/lint-release-workflows@v1
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/lint-workflows.yml', completePublic, schemas, {
      repoPrivate: false,
    }).filter((f) => f.rule === 'lint-workflow-trigger-coverage'),
    [],
  );

  // Same-indent block sequence and multiline flow array pass when complete
  const sameIndentComplete = `
name: Lint Workflows
on:
  pull_request:
    paths:
    - ".github/workflows/**"
    - "**/AGENTS.md"
jobs:
  lint:
    runs-on: [spot, io]
    steps:
      - uses: dream-num/private-actions/lint-workflows@v1
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/lint-workflows.yml', sameIndentComplete, schemas, {
      repoPrivate: true,
    }).filter((f) => f.rule === 'lint-workflow-trigger-coverage'),
    [],
  );

  const multiLineFlowComplete = `
name: Lint Workflows
on:
  pull_request:
    paths: [
      ".github/workflows/**",
      "**/AGENTS.md",
    ]
jobs:
  lint:
    runs-on: [spot, io]
    steps:
      - uses: dream-num/private-actions/lint-workflows@v1
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/lint-workflows.yml', multiLineFlowComplete, schemas, {
      repoPrivate: true,
    }).filter((f) => f.rule === 'lint-workflow-trigger-coverage'),
    [],
  );

  // Inline flow pull_request object and single-star "*" do not bypass coverage check
  const inlineFlowIncomplete = `
name: Lint Workflows
on:
  pull_request: { paths: [".github/workflows/**"] }
jobs:
  lint:
    runs-on: [spot, io]
    steps:
      - uses: dream-num/private-actions/lint-workflows@v1
`;
  assert.equal(
    lintWorkflowContent('.github/workflows/lint-workflows.yml', inlineFlowIncomplete, schemas, {
      repoPrivate: true,
    }).filter((f) => f.rule === 'lint-workflow-trigger-coverage').length,
    1,
  );

  const singleStarOnly = `
name: Lint Workflows
on:
  pull_request:
    paths: ["*"]
jobs:
  lint:
    runs-on: [spot, io]
    steps:
      - uses: dream-num/private-actions/lint-workflows@v1
`;
  assert.equal(
    lintWorkflowContent('.github/workflows/lint-workflows.yml', singleStarOnly, schemas, {
      repoPrivate: true,
    }).filter((f) => f.rule === 'lint-workflow-trigger-coverage').length,
    1,
  );
});

test('agents-md-broken-ref skips paths inside uninitialized git submodules from .gitmodules', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lint-agents-submodules-'));
  try {
    await mkdir(join(dir, 'submodules', 'univer-pro'), { recursive: true });
    await mkdir(join(dir, 'submodules', 'checked-out'), { recursive: true });
    await writeFile(join(dir, 'submodules', 'checked-out', '.git'), 'gitdir: ../../.git/modules/checked-out\n', 'utf8');
    await writeFile(
      join(dir, '.gitmodules'),
      [
        '[submodule "submodules/univer-pro"]',
        '  path = submodules/univer-pro',
        '  url = git@github.com:dream-num/univer-pro.git',
        '[submodule "submodules/checked-out"]',
        '  path = submodules/checked-out',
        '  url = git@github.com:dream-num/checked-out.git',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(dir, 'AGENTS.md'),
      [
        'Uninitialized submodule link: [Pro](submodules/univer-pro/AGENTS.md) and `submodules/univer-pro/docs/guide.md`',
        'Initialized submodule broken link: [Missing](submodules/checked-out/MISSING.md)',
      ].join('\n'),
      'utf8',
    );
    const findings = await lintAgentsMdDirectory(dir);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.match(findings[0].message, /submodules\/checked-out\/MISSING\.md/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('workflow-dispatch-version-run-name enforces versioned run-name with actionable fix guidance', async () => {
  const schemas = await loadActionSchemas(actionsRoot);

  // 1. Missing run-name with required version + boolean dry_run -> error with tailored snippet
  const missingPromote = `
name: 🚀 Promote Public FFI
on:
  workflow_dispatch:
    inputs:
      version:
        description: Target SemVer
        required: true
        type: string
      dry_run:
        description: Dry run
        required: false
        default: false
        type: boolean
jobs:
  promote:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const missingPromoteFindings = lintWorkflowContent(
    '.github/workflows/promote-ffi.yml',
    missingPromote,
    schemas,
  ).filter((f) => f.rule === 'workflow-dispatch-version-run-name');
  assert.equal(missingPromoteFindings.length, 1);
  assert.equal(missingPromoteFindings[0].severity, 'error');
  assert.equal(missingPromoteFindings[0].line, 2);
  assert.match(
    missingPromoteFindings[0].message,
    /run-name: "🚀 Promote Public FFI \(\$\{\{ inputs\.version \|\| github\.ref_name \}\}\)\$\{\{ inputs\.dry_run == true && ' \(dry-run\)' \|\| '' \}\}"/,
  );

  // 1b. Round-trip self-consistency: escaped quotes + # in name, multiline quoted run-name with #,
  // multiline block scalar name, case-insensitive expression ref, single-quoted `}}` inside ${{ }},
  // inline flow mapping with quoted `type: string` in description, and pragma anchor check
  const quotedHashWorkflow = `
name: 'Build "Core #1"'
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const quotedHashErr = lintWorkflowContent('.github/workflows/quoted-hash.yml', quotedHashWorkflow, schemas).filter(
    (f) => f.rule === 'workflow-dispatch-version-run-name',
  );
  assert.equal(quotedHashErr.length, 1);
  const suggestedLineMatch = /`(run-name: [^`]+)`/u.exec(quotedHashErr[0].message);
  assert.ok(suggestedLineMatch, `Expected suggested run-name snippet, got: ${quotedHashErr[0].message}`);
  const fixedQuotedHash = quotedHashWorkflow.replace(
    "name: 'Build \"Core #1\"'",
    `name: 'Build "Core #1"'\n${suggestedLineMatch[1]}`,
  );
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/quoted-hash.yml', fixedQuotedHash, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ),
    [],
    `Round-trip suggested run-name must pass cleanly: ${suggestedLineMatch[1]}`,
  );

  const multilineQuotedHash = `
name: Release
run-name: "Release
  #1 (\${{ inputs.Version }})"
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/multi-quoted.yml', multilineQuotedHash, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ),
    [],
  );

  const bracesInStringExpr = `
name: Braces In Expr
run-name: "\${{ format('{{{0}}}', inputs.version) }}"
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/braces.yml', bracesInStringExpr, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ),
    [],
  );

  const multilineNameWorkflow = `
name: >-
  Promote Public
on:
  workflow_dispatch:
    inputs:
      version: { required: true, type: string }
      dry_run: { description: "type: string", type: boolean, default: false }
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const multiNameFindings = lintWorkflowContent(
    '.github/workflows/multi-name.yml',
    multilineNameWorkflow,
    schemas,
  ).filter((f) => f.rule === 'workflow-dispatch-version-run-name');
  assert.equal(multiNameFindings.length, 1);
  assert.match(multiNameFindings[0].message, /run-name: "Promote Public \(/);
  assert.match(multiNameFindings[0].message, /inputs\.dry_run == true/);

  // Toolchain/runtime version selectors (node_version, runner_version, rust_version, etc.) do not trigger
  const toolchainOnly = `
name: Runner Image Build
on:
  workflow_dispatch:
    inputs:
      runner_version:
        default: "2.338.2"
        type: string
      node-version:
        default: "24"
        type: string
      rustVersion:
        default: "1.86"
        type: string
      trivy_version:
        default: "0.60"
        type: string
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/toolchain.yml', toolchainOnly, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ),
    [],
  );

  // Unanchored non-comment text mentioning pragma does not suppress
  const fakePragma = `
name: Promote
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo "lint-release-workflows: allow-static-run-name"
`;
  assert.equal(
    lintWorkflowContent('.github/workflows/fake-pragma.yml', fakePragma, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ).length,
    1,
  );

  // 2. Missing run-name with optional version + string dry_run (default GHA input type)
  const missingOptional = `
name: Build Candidate
on:
  workflow_dispatch:
    inputs:
      dev_binding_version:
        required: false
        type: string
      version:
        required: false
        type: string
      dry_run:
        default: 'false'
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const missingOptFindings = lintWorkflowContent(
    '.github/workflows/build-candidate.yml',
    missingOptional,
    schemas,
  ).filter((f) => f.rule === 'workflow-dispatch-version-run-name');
  assert.equal(missingOptFindings.length, 1);
  assert.equal(missingOptFindings[0].severity, 'error');
  assert.match(
    missingOptFindings[0].message,
    /inputs\.version \|\| inputs\.dev_binding_version \|\| github\.ref_name/,
  );
  assert.match(missingOptFindings[0].message, /inputs\.dry_run == 'true'/);

  // 3. Static run-name, literal inputs.version outside ${{ }}, ref-only, and prefix-collision inputs.version_note -> error
  for (const badRunName of [
    'run-name: Static Title',
    'run-name: "Promote inputs.version"',
    'run-name: "Promote (${{ github.ref_name }})"',
    'run-name: "Promote (${{ inputs.version_note }})"',
    'run-name: ""',
  ]) {
    const wf = `
name: Promote
${badRunName}
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
      version_note:
        required: false
        type: string
jobs:
  promote:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
    const findings = lintWorkflowContent('.github/workflows/promote.yml', wf, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    );
    assert.equal(findings.length, 1, `Expected error for ${badRunName}, got: ${JSON.stringify(findings)}`);
    assert.equal(findings[0].severity, 'error');
    assert.equal(findings[0].line, 3);
    assert.match(findings[0].message, /How to fix:/);
  }

  // 4. Valid single-line, bracket access, github.event.inputs, camelCase, multiline block scalar, and escaped single quotes
  const validCases = [
    `
name: Promote
run-name: "Promote (\${{ inputs.version }})"
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
    `
name: Hyphenated Version
run-name: "Release \${{ inputs['target-version'] }}"
on:
  workflow_dispatch:
    inputs:
      target-version:
        required: true
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
    `
name: CamelCase Version
run-name: "Sync \${{ github.event.inputs.sdkVersion }}"
on:
  workflow_dispatch:
    inputs:
      sdkVersion:
        required: true
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
    `
name: Multiline Block Scalar
run-name: >-
  Promote (\${{ inputs.version || github.ref_name }})
  \${{ inputs.dry_run == true && '(dry-run)' || '' }}
on:
  workflow_dispatch:
    inputs:
      version:
        required: false
        type: string
      dry_run:
        type: boolean
        default: false
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
    `
name: Escaped Single Quotes
run-name: 'Promote \${{ inputs.version }}\${{ inputs.dry_run == true && '' (dry-run)'' || '''' }}'
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
      dry_run:
        type: boolean
        default: false
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
  ];
  for (const wf of validCases) {
    const findings = lintWorkflowContent('.github/workflows/valid.yml', wf, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    );
    assert.deepEqual(findings, [], `Expected 0 findings, got: ${JSON.stringify(findings)}`);
  }

  // 5. Version referenced in run-name, but dry_run omitted -> warn (not error) with append guidance
  const missingDryRunInRunName = `
name: Promote
run-name: "Promote (\${{ inputs.version }})"
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
      dry_run:
        type: boolean
        default: false
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const dryRunWarn = lintWorkflowContent(
    '.github/workflows/promote.yml',
    missingDryRunInRunName,
    schemas,
  ).filter((f) => f.rule === 'workflow-dispatch-version-run-name');
  assert.equal(dryRunWarn.length, 1);
  assert.equal(dryRunWarn[0].severity, 'warn');
  assert.match(dryRunWarn[0].message, /inputs\.dry_run == true && ' \(dry-run\)' \|\| ''/);

  // 6. Escape hatch pragma suppresses both error and dry_run warning
  const suppressed = `# lint-release-workflows: allow-static-run-name\n${missingPromote}`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/suppressed.yml', suppressed, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ),
    [],
  );

  // 7. Non-version inputs (conversion, version_strategy, ref, dry_run alone) do not trigger
  const nonVersion = `
name: Maintenance
on:
  workflow_dispatch:
    inputs:
      conversion:
        type: boolean
      version_strategy:
        type: string
      ref:
        type: string
      dry_run:
        type: boolean
        default: false
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/maint.yml', nonVersion, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ),
    [],
  );

  // 8. Direct parser sanity check on multi-line block scalar with blank line & literal #
  const parsed = parseWorkflowRunNameMetadata(
    'name: "Demo #1"\nrun-name: |\n  Deploy #1\n\n  ${{ inputs.version }}\non:\n  workflow_dispatch:\n',
  );
  assert.equal(parsed.workflowName, 'Demo #1');
  assert.equal(parsed.workflowNameLine, 1);
  assert.equal(parsed.hasRunName, true);
  assert.equal(parsed.runNameLine, 2);
  assert.match(parsed.runNameValue, /Deploy #1/);
  assert.match(parsed.runNameValue, /\$\{\{ inputs\.version \}\}/);

  // 9. Plain YAML scalars with apostrophes/unpaired quotes must NOT swallow comments or break flow mappings
  const plainApostropheFlow = `
name: Developer's Release # internal note
on:
  workflow_dispatch:
    inputs:
      version: { required: true, type: string }
      dry_run: { description: Don't publish, type: boolean, default: true }
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const apostropheFindings = lintWorkflowContent(
    '.github/workflows/apostrophe.yml',
    plainApostropheFlow,
    schemas,
  );
  assert.equal(
    apostropheFindings.filter((f) => f.rule === 'workflow-dispatch-dry-run-default').length,
    1,
    'Plain apostrophe inside flow description must not break dry_run default check',
  );
  const apostropheRunName = apostropheFindings.filter(
    (f) => f.rule === 'workflow-dispatch-version-run-name',
  );
  assert.equal(apostropheRunName.length, 1);
  assert.match(apostropheRunName[0].message, /run-name: "Developer's Release \(/);
  assert.doesNotMatch(apostropheRunName[0].message, /internal note/);
  assert.match(apostropheRunName[0].message, /inputs\.dry_run == true/);

  for (const sneakyRunName of [
    "run-name: Univer's Release # TODO add ${{ inputs.version }}",
    "run-name: Don't Release\n  # ${{ inputs.version }}",
    'run-name: 24" Build # ${{ inputs.version }}',
    `run-name: "\${{ 'missing inputs.version' }}"`,
    `run-name: 'Release (\${{ inputs["version"] }})'`,
  ]) {
    const wf = `
name: Sneaky
${sneakyRunName}
on:
  workflow_dispatch:
    inputs:
      version:
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
    const sneakyFindings = lintWorkflowContent('.github/workflows/sneaky.yml', wf, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    );
    assert.equal(
      sneakyFindings.length,
      1,
      `Expected error for ${sneakyRunName}, got: ${JSON.stringify(sneakyFindings)}`,
    );
    assert.equal(sneakyFindings[0].severity, 'error');
  }

  // 10. Boolean *_version toggles (e.g. bump_version) must NOT trigger version run-name error
  const booleanToggleWorkflow = `
name: Sync SDK
on:
  workflow_dispatch:
    inputs:
      bump_version:
        description: Bump package version
        type: boolean
        default: false
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/sync.yml', booleanToggleWorkflow, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ),
    [],
  );

  // 11. Product/package version prefixes (npm_version, helm_version, docker_version) ARE enforced
  const npmVersionWorkflow = `
name: Release CLI
on:
  workflow_dispatch:
    inputs:
      npm_version:
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  assert.equal(
    lintWorkflowContent('.github/workflows/release-cli.yml', npmVersionWorkflow, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ).length,
    1,
  );

  // 12. Missing name falls back to filename; >3 version inputs include multi-component note;
  // workflow_call + workflow_dispatch order and quoted block keys ('type', 'default') work
  const multiAndQuotedKeys = `
on:
  workflow_call:
    inputs:
      ignored:
        type: string
  workflow_dispatch:
    inputs:
      a_version: { type: string }
      b_version: { type: string }
      c_version: { type: string }
      d_version: { type: string }
      dry_run:
        'type': boolean
        'default': false
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const multiFindings = lintWorkflowContent(
    '.github/workflows/promote-multi.yml',
    multiAndQuotedKeys,
    schemas,
  ).filter((f) => f.rule === 'workflow-dispatch-version-run-name');
  assert.equal(multiFindings.length, 1);
  assert.match(multiFindings[0].message, /run-name: "promote-multi \(/);
  assert.match(multiFindings[0].message, /inputs\.dry_run == true/);
  assert.match(multiFindings[0].message, /multi-component/);

  // Empty workflow_dispatch followed by workflow_call with version input must NOT trigger
  const emptyDispatchThenCall = `
name: Reusable Only
on:
  workflow_dispatch:
  workflow_call:
    inputs:
      version:
        type: string
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  assert.deepEqual(
    lintWorkflowContent('.github/workflows/reusable.yml', emptyDispatchThenCall, schemas).filter(
      (f) => f.rule === 'workflow-dispatch-version-run-name',
    ),
    [],
  );
});
