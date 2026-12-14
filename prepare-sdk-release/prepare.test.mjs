import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildPreparePrCopy,
  bumpCohortManifests,
  parsePackageDirs,
  validateReleaseTargetVersion,
} from './prepare.mjs';

test('validateReleaseTargetVersion accepts formal and alpha/beta/rc SemVer and rejects insiders/dev', () => {
  assert.equal(validateReleaseTargetVersion('1.7.0'), '1.7.0');
  assert.equal(validateReleaseTargetVersion('v1.7.0-alpha.1'), '1.7.0-alpha.1');
  assert.equal(validateReleaseTargetVersion('1.7.0-rc.2'), '1.7.0-rc.2');
  assert.throws(() => validateReleaseTargetVersion('1.7.0-insiders.1'), /formal SemVer/);
  assert.throws(() => validateReleaseTargetVersion('1.7.0-dev.1'), /formal SemVer/);
  assert.throws(() => validateReleaseTargetVersion('latest'), /formal SemVer/);
});

test('parsePackageDirs deduplicates valid workspace directories and rejects traversal', () => {
  assert.deepEqual(parsePackageDirs('packages, packages-community, packages'), ['packages', 'packages-community']);
  assert.throws(() => parsePackageDirs('../outside'), /Invalid package-dirs/);
  assert.throws(() => parsePackageDirs('   '), /at least one/);
});

test('bumpCohortManifests updates only private===false packages across configured directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prepare-sdk-release-'));
  try {
    mkdirSync(join(dir, 'packages', 'pkg-a'), { recursive: true });
    mkdirSync(join(dir, 'packages', 'pkg-private'), { recursive: true });
    mkdirSync(join(dir, 'packages-community', 'pkg-b'), { recursive: true });

    writeFileSync(
      join(dir, 'packages', 'pkg-a', 'package.json'),
      JSON.stringify({ name: '@scope/pkg-a', private: false, version: '1.6.0' }, null, 2),
    );
    writeFileSync(
      join(dir, 'packages', 'pkg-private', 'package.json'),
      JSON.stringify({ name: '@scope/pkg-private', private: true, version: '0.0.0' }, null, 2),
    );
    writeFileSync(
      join(dir, 'packages-community', 'pkg-b', 'package.json'),
      JSON.stringify({ name: '@scope/pkg-b', private: false, version: '1.6.0' }, null, 2),
    );

    const bumped = bumpCohortManifests(dir, ['packages', 'packages-community'], '1.7.0-alpha.1');
    assert.deepEqual(bumped, ['@scope/pkg-a', '@scope/pkg-b']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'packages', 'pkg-a', 'package.json'), 'utf8')).version, '1.7.0-alpha.1');
    assert.equal(JSON.parse(readFileSync(join(dir, 'packages', 'pkg-private', 'package.json'), 'utf8')).version, '0.0.0');
    assert.equal(
      JSON.parse(readFileSync(join(dir, 'packages-community', 'pkg-b', 'package.json'), 'utf8')).version,
      '1.7.0-alpha.1',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildPreparePrCopy formats concise release preparation PR title and body', () => {
  const copy = buildPreparePrCopy({
    version: '1.7.0',
    updateCommand: 'pnpm install --frozen-lockfile && pnpm update:sdk -- "$TARGET_VERSION"',
    checkCommand: 'pnpm check && pnpm test:release',
    bumpedCount: 33,
  });
  assert.equal(copy.title, 'chore(release): prepare SDK release 1.7.0');
  assert.match(copy.body, /Bumped 33 Release Cohort `package\.json` manifests to `1\.7\.0`/);
});
