import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { lintWorkflowContent, loadActionSchemas } from './lint.mjs';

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
          batch: '{}'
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
