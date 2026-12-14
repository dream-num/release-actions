import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSyncPrCopy, configurePrivateScopes, validateInsidersVersion } from './sync.mjs';

test('validateInsidersVersion accepts exact -insiders SemVer and strips leading v', () => {
  assert.equal(validateInsidersVersion('1.7.0-insiders.20261213-d792742'), '1.7.0-insiders.20261213-d792742');
  assert.equal(validateInsidersVersion('v1.7.0-insiders.20261213-d792742'), '1.7.0-insiders.20261213-d792742');
  assert.throws(() => validateInsidersVersion('1.7.0-alpha.1'), /exact -insiders SemVer/);
  assert.throws(() => validateInsidersVersion('1.7.0'), /exact -insiders SemVer/);
});

test('buildSyncPrCopy formats passed and failed adaptation PR bodies with version marker', () => {
  const ok = buildSyncPrCopy({
    version: '1.7.0-insiders.20261213-d792742',
    checkPassed: true,
    updateCommand: 'pnpm update:sdk -- "$TARGET_VERSION"',
  });
  assert.equal(ok.title, 'chore(insiders): sync Univer SDK to 1.7.0-insiders.20261213-d792742');
  assert.match(ok.body, /auto-merging into `main`/);
  assert.match(ok.body, /<!-- univer-insiders-version:1\.7\.0-insiders\.20261213-d792742 -->/);

  const fail = buildSyncPrCopy({
    version: '1.7.0-insiders.20261213-d792742',
    checkPassed: false,
    updateCommand: 'pnpm update:sdk -- "$TARGET_VERSION"',
  });
  assert.match(fail.body, /Checks FAILED/);
  assert.match(fail.body, /Commit adaptation fixes directly to this PR; once merged into `main`/);
  assert.doesNotMatch(fail.body, /\(or `next`\)/);
});

test('configurePrivateScopes appends @univerjs, @univerjs-pro, and @univer-cli registries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-insiders-npmrc-'));
  try {
    const npmrc = join(dir, '.npmrc');
    configurePrivateScopes(npmrc, 'https://insider-npm-registry.univer.work/');
    const text = readFileSync(npmrc, 'utf8');
    assert.match(text, /@univerjs:registry=https:\/\/insider-npm-registry\.univer\.work\//);
    assert.match(text, /@univerjs-pro:registry=https:\/\/insider-npm-registry\.univer\.work\//);
    assert.match(text, /@univer-cli:registry=https:\/\/insider-npm-registry\.univer\.work\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
