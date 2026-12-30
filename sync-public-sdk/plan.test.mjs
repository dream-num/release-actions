import assert from 'node:assert/strict';
import test from 'node:test';

import { compareSemVer, parseSemVer, planSyncRoute } from './plan.mjs';

test('compareSemVer orders stable above prerelease and compares prerelease identifiers numerically', () => {
  assert.ok(compareSemVer(parseSemVer('1.7.0'), parseSemVer('1.7.0-rc.1')) > 0);
  assert.ok(compareSemVer(parseSemVer('1.7.0-alpha.10'), parseSemVer('1.7.0-alpha.2')) > 0);
  assert.ok(compareSemVer(parseSemVer('1.6.4'), parseSemVer('1.6.3')) > 0);
  assert.equal(compareSemVer(parseSemVer('^1.7.0-alpha.1'), parseSemVer('v1.7.0-alpha.1')), 0);
});

test('planSyncRoute routes prerelease to next and rejects prerelease targeting main', () => {
  assert.deepEqual(
    planSyncRoute({
      version: '1.7.0-alpha.2',
      mainVersion: '1.6.2',
      nextVersion: '1.7.0-alpha.1',
      nextBranchExists: true,
    }),
    { action: 'sync', baseBranch: 'next', targetBranch: 'next', reason: 'prerelease-to-next' },
  );

  assert.throws(
    () =>
      planSyncRoute({
        version: '1.7.0-alpha.2',
        mainVersion: '1.6.2',
        nextVersion: '1.7.0-alpha.1',
        nextBranchExists: true,
        explicitTargetBranch: 'main',
      }),
    /cannot target "main"/,
  );
});

test('planSyncRoute keeps stable patch on main without touching next', () => {
  assert.deepEqual(
    planSyncRoute({
      version: '1.6.3',
      mainVersion: '1.6.2',
      nextVersion: '1.7.0-alpha.1',
      nextBranchExists: true,
    }),
    { action: 'sync', baseBranch: 'main', targetBranch: 'main', reason: 'stable-patch-on-main' },
  );
});

test('planSyncRoute graduates next -> main when next minor becomes stable', () => {
  assert.deepEqual(
    planSyncRoute({
      version: '1.7.0',
      mainVersion: '1.6.3',
      nextVersion: '1.7.0-rc.1',
      nextBranchExists: true,
    }),
    { action: 'sync', baseBranch: 'next', targetBranch: 'main', reason: 'graduate-next-to-main' },
  );
});

test('planSyncRoute skips older hotfixes below main', () => {
  assert.deepEqual(
    planSyncRoute({
      version: '1.5.9',
      mainVersion: '1.6.3',
      nextVersion: '1.7.0-alpha.1',
      nextBranchExists: true,
    }),
    { action: 'skip', reason: 'older-than-main-hotfix' },
  );
});

test('planSyncRoute supports single-trunk repos with nextBranch === mainBranch', () => {
  assert.deepEqual(
    planSyncRoute({
      version: '1.7.0-alpha.3',
      mainBranch: 'main',
      nextBranch: 'main',
      mainVersion: '1.7.0-alpha.2',
      nextVersion: '1.7.0-alpha.2',
      nextBranchExists: true,
    }),
    { action: 'sync', baseBranch: 'main', targetBranch: 'main', reason: 'prerelease-to-next' },
  );

  assert.deepEqual(
    planSyncRoute({
      version: '1.7.0-alpha.3',
      mainBranch: 'main',
      nextBranch: 'main',
      mainVersion: '1.7.0-alpha.2',
      nextVersion: '1.7.0-alpha.2',
      nextBranchExists: true,
      explicitTargetBranch: 'main',
    }),
    { action: 'sync', baseBranch: 'main', targetBranch: 'main', reason: 'explicit-target-branch' },
  );

  assert.deepEqual(
    planSyncRoute({
      version: '1.7.0-alpha.1',
      mainBranch: 'main',
      nextBranch: 'main',
      mainVersion: '1.7.0-alpha.2',
      nextVersion: '1.7.0-alpha.2',
      nextBranchExists: true,
    }),
    { action: 'skip', reason: 'older-than-next' },
  );

  assert.deepEqual(
    planSyncRoute({
      version: '1.7.0',
      mainBranch: 'main',
      nextBranch: 'main',
      mainVersion: '1.7.0-alpha.2',
      nextVersion: '1.7.0-alpha.2',
      nextBranchExists: true,
    }),
    { action: 'sync', baseBranch: 'main', targetBranch: 'main', reason: 'stable-patch-on-main' },
  );
});

test('planSyncRoute preserves conservative skip and legacy dual-branch compatibility when manageNextBranch is false', () => {
  assert.deepEqual(
    planSyncRoute({
      version: '1.8.0-alpha.0',
      mainVersion: '1.7.0',
      nextBranchExists: false,
      manageNextBranch: false,
      registryMode: 'public',
    }),
    { action: 'skip', reason: 'no-next-branch' },
  );

  // Legacy persistent next behind main remains compatible when manageNextBranch is false
  assert.deepEqual(
    planSyncRoute({
      version: '1.8.0-alpha.0',
      mainVersion: '1.7.0',
      nextVersion: '1.7.0-rc.1',
      nextBranchExists: true,
      manageNextBranch: false,
      registryMode: 'public',
    }),
    { action: 'sync', baseBranch: 'next', targetBranch: 'next', reason: 'prerelease-to-next' },
  );
});

test('planSyncRoute manages ephemeral next lifecycle for insider and public prereleases', () => {
  // Insider prerelease verifies against main without creating next
  assert.deepEqual(
    planSyncRoute({
      version: '1.8.0-alpha.0',
      mainVersion: '1.7.0',
      nextBranchExists: false,
      manageNextBranch: true,
      registryMode: 'insider',
    }),
    { action: 'sync', baseBranch: 'main', targetBranch: 'main', reason: 'prerelease-insider-on-main' },
  );

  // Public prerelease creates next from main on cycle start
  assert.deepEqual(
    planSyncRoute({
      version: '1.8.0-alpha.0',
      mainVersion: '1.7.0',
      nextBranchExists: false,
      manageNextBranch: true,
      registryMode: 'public',
    }),
    {
      action: 'sync',
      baseBranch: 'main',
      targetBranch: 'next',
      createNextBranch: true,
      reason: 'prerelease-create-next',
    },
  );

  // Prerelease older than main is skipped even when stale next exists
  assert.deepEqual(
    planSyncRoute({
      version: '1.7.0-alpha.3',
      mainVersion: '1.7.0',
      nextVersion: '1.7.0-alpha.2',
      nextBranchExists: true,
      manageNextBranch: true,
      registryMode: 'public',
    }),
    { action: 'skip', reason: 'older-than-main' },
  );

  // Stale next behind main fails closed for both public and insider modes when manageNextBranch is true
  for (const registryMode of ['public', 'insider']) {
    assert.throws(
      () =>
        planSyncRoute({
          version: '1.8.0-alpha.0',
          mainVersion: '1.7.0',
          nextVersion: '1.7.0-alpha.2',
          nextBranchExists: true,
          manageNextBranch: true,
          registryMode,
        }),
      /Stale prerelease branch "next" \(1\.7\.0-alpha\.2\) is behind "main" \(1\.7\.0\)/,
    );
  }

  // Contradictory manageNextBranch + single-trunk configuration fails closed
  assert.throws(
    () =>
      planSyncRoute({
        version: '1.8.0-alpha.0',
        mainBranch: 'main',
        nextBranch: 'main',
        mainVersion: '1.7.0',
        nextVersion: '1.7.0',
        nextBranchExists: true,
        manageNextBranch: true,
      }),
    /manage-next-branch cannot be enabled when next-branch/,
  );

  // Missing resolved mainVersion (even before next exists) or nextVersion fails closed when manageNextBranch is true
  assert.throws(
    () =>
      planSyncRoute({
        version: '1.8.0-alpha.0',
        mainVersion: undefined,
        nextBranchExists: false,
        manageNextBranch: true,
        registryMode: 'public',
      }),
    /Cannot manage ephemeral prerelease branch "next" because "main" SDK version could not be resolved/,
  );

  assert.throws(
    () =>
      planSyncRoute({
        version: '1.8.0-alpha.0',
        mainVersion: '1.7.0',
        nextVersion: undefined,
        nextBranchExists: true,
        manageNextBranch: true,
      }),
    /Cannot verify whether "next" is stale against "main"/,
  );

  // Stable releases also fail closed when mainVersion or existing nextVersion cannot be resolved
  assert.throws(
    () =>
      planSyncRoute({
        version: '1.6.1',
        mainVersion: undefined,
        nextBranchExists: false,
        manageNextBranch: true,
      }),
    /Cannot manage ephemeral prerelease branch "next" because "main" SDK version could not be resolved/,
  );

  assert.throws(
    () =>
      planSyncRoute({
        version: '1.8.0',
        mainVersion: '1.7.0',
        nextVersion: undefined,
        nextBranchExists: true,
        manageNextBranch: true,
      }),
    /Cannot verify whether "next" should graduate to "main"/,
  );
});
