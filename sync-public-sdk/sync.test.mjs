import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertPublicHygiene,
  buildSyncPrContent,
  cleanupGraduatedNextBranch,
  closeSupersededInsiderPr,
  createRemoteBranchFromRef,
  fastForwardRemoteBranch,
  isRemoteBranchAncestorOf,
  mergeTargetBranchIntoWorkingTree,
  parseStrictBoolean,
  runSync,
  runUpdateCommand,
  updateManifestDependencies,
} from './sync.mjs';
import { buildGitAuthEnv } from '../_shared/git-pr.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function createDivergedRepo({ mainFiles, nextFiles }) {
  const root = mkdtempSync(join(tmpdir(), 'sync-public-sdk-test-'));
  const remoteDir = join(root, 'remote.git');
  const workDir = join(root, 'work');
  git(root, ['init', '--bare', remoteDir]);
  git(root, ['clone', remoteDir, workDir]);
  git(workDir, ['config', 'user.name', 'Test User']);
  git(workDir, ['config', 'user.email', 'test@example.com']);
  git(workDir, ['checkout', '-b', 'main']);

  mkdirSync(join(workDir, 'examples/slide-gen-cli'), { recursive: true });
  writeFileSync(
    join(workDir, 'examples/slide-gen-cli/package.json'),
    JSON.stringify(
      {
        name: 'slide-gen-cli',
        dependencies: { '@univerjs/core': '1.6.3' },
        devDependencies: { fflate: '0.8.3' },
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(join(workDir, 'examples/slide-gen-cli/pnpm-lock.yaml'), 'lockfileVersion: 9.0\nbase: 1.6.3\n');
  git(workDir, ['add', '-A']);
  git(workDir, ['commit', '-m', 'base commit']);
  git(workDir, ['push', '-u', 'origin', 'main']);

  // Create next branch from base
  git(workDir, ['checkout', '-b', 'next']);
  for (const [relPath, content] of Object.entries(nextFiles)) {
    const abs = join(workDir, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  git(workDir, ['add', '-A']);
  git(workDir, ['commit', '-m', 'next commit']);
  git(workDir, ['push', '-u', 'origin', 'next']);

  // Advance main branch
  git(workDir, ['checkout', 'main']);
  for (const [relPath, content] of Object.entries(mainFiles)) {
    const abs = join(workDir, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  git(workDir, ['add', '-A']);
  git(workDir, ['commit', '-m', 'main commit']);
  git(workDir, ['push', 'origin', 'main']);

  // Checkout graduation working branch from origin/next (as sync.mjs does)
  git(workDir, ['fetch', 'origin', 'main', 'next']);
  git(workDir, ['checkout', '-B', 'chore/verify-insider-1.7.0', 'origin/next']);
  return { root, workDir };
}

test('closeSupersededInsiderPr closes matching open insider verification PRs and deletes branch', () => {
  const calls = [];
  const fakeExec = (cmd, args) => {
    calls.push([cmd, args]);
    if (args[0] === 'pr' && args[1] === 'list') {
      return 'https://github.com/dream-num/example/pull/10\n';
    }
    return '';
  };

  const closed = closeSupersededInsiderPr(
    '1.7.0',
    'https://github.com/dream-num/example/pull/11',
    fakeExec,
  );
  assert.deepEqual(closed, ['https://github.com/dream-num/example/pull/10']);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [
    'gh',
    ['pr', 'list', '--head', 'chore/verify-insider-1.7.0', '--state', 'open', '--json', 'url', '--jq', '.[].url'],
  ]);
  assert.deepEqual(calls[1], [
    'gh',
    [
      'pr',
      'close',
      'https://github.com/dream-num/example/pull/10',
      '--comment',
      'Superseded by https://github.com/dream-num/example/pull/11',
      '--delete-branch',
    ],
  ]);
});

test('closeSupersededInsiderPr is a no-op when no open insider verification PR exists', () => {
  const calls = [];
  const fakeExec = (cmd, args) => {
    calls.push([cmd, args]);
    return '';
  };
  const closed = closeSupersededInsiderPr('1.7.0', 'https://github.com/dream-num/example/pull/11', fakeExec);
  assert.deepEqual(closed, []);
  assert.equal(calls.length, 1);
});

test('mergeTargetBranchIntoWorkingTree resolves pnpm-lock.yaml-only conflicts and preserves main changes', () => {
  const { root, workDir } = createDivergedRepo({
    mainFiles: {
      'examples/slide-gen-cli/package.json':
        JSON.stringify(
          {
            name: 'slide-gen-cli',
            dependencies: { '@univerjs/core': '1.6.3' },
            devDependencies: { 'ooxml-inspector': '0.3.0' },
          },
          null,
          2,
        ) + '\n',
      'examples/slide-gen-cli/pnpm-lock.yaml': 'lockfileVersion: 9.0\nbase: 1.6.3-ooxml\n',
      'main-only.txt': 'from-main\n',
    },
    nextFiles: {
      'examples/slide-gen-cli/package.json':
        JSON.stringify(
          {
            name: 'slide-gen-cli',
            dependencies: { '@univerjs/core': '1.7.0-alpha.2' },
            devDependencies: { fflate: '0.8.3' },
          },
          null,
          2,
        ) + '\n',
      'examples/slide-gen-cli/pnpm-lock.yaml': 'lockfileVersion: 9.0\nbase: 1.7.0-alpha.2\n',
    },
  });

  try {
    const result = mergeTargetBranchIntoWorkingTree('main', {
      branchName: 'chore/verify-insider-1.7.0',
      cwd: workDir,
    });
    assert.equal(result.merged, true);
    assert.deepEqual(result.resolvedLockfiles, ['examples/slide-gen-cli/pnpm-lock.yaml']);
    assert.equal(git(workDir, ['status', '--porcelain']), '');
    assert.equal(readFileSync(join(workDir, 'main-only.txt'), 'utf8'), 'from-main\n');
    const pkg = JSON.parse(readFileSync(join(workDir, 'examples/slide-gen-cli/package.json'), 'utf8'));
    assert.equal(pkg.dependencies['@univerjs/core'], '1.7.0-alpha.2');
    assert.equal(pkg.devDependencies['ooxml-inspector'], '0.3.0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mergeTargetBranchIntoWorkingTree aborts and fails fast on non-lockfile conflicts', () => {
  const { root, workDir } = createDivergedRepo({
    mainFiles: {
      'examples/slide-gen-cli/package.json':
        JSON.stringify(
          {
            name: 'slide-gen-cli',
            dependencies: { '@univerjs/core': '1.6.4' },
            devDependencies: { fflate: '0.8.3' },
          },
          null,
          2,
        ) + '\n',
    },
    nextFiles: {
      'examples/slide-gen-cli/package.json':
        JSON.stringify(
          {
            name: 'slide-gen-cli',
            dependencies: { '@univerjs/core': '1.7.0-alpha.2' },
            devDependencies: { fflate: '0.8.3' },
          },
          null,
          2,
        ) + '\n',
    },
  });

  try {
    assert.throws(
      () =>
        mergeTargetBranchIntoWorkingTree('main', {
          branchName: 'chore/verify-insider-1.7.0',
          cwd: workDir,
        }),
      /conflicting non-lockfile path\(s\): examples\/slide-gen-cli\/package\.json/,
    );
    // Merge must be cleanly aborted (no dirty/unmerged working tree left behind).
    assert.equal(git(workDir, ['status', '--porcelain']), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('updateManifestDependencies bumps multiple cohort versions during graduation without touching unrelated deps', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-public-sdk-manifest-'));
  try {
    const manifestPath = join(root, 'package.json');
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          dependencies: {
            '@univerjs/core': '1.7.0-alpha.2',
            '@univerjs/docs': '1.6.3',
            '@univerjs-pro/cli-assets': '0.1.0',
            '@univerjs-pro/exchange-node-binding': '1.3.1',
          },
        },
        null,
        2,
      ) + '\n',
    );
    const changed = updateManifestDependencies(manifestPath, '1.7.0', ['1.7.0-alpha.2', '1.6.3']);
    assert.equal(changed, true);
    const updated = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.deepEqual(updated.dependencies, {
      '@univerjs/core': '1.7.0',
      '@univerjs/docs': '1.7.0',
      '@univerjs-pro/cli-assets': '0.1.0',
      '@univerjs-pro/exchange-node-binding': '1.3.1',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runUpdateCommand exports TARGET_VERSION and runs under bash -euo pipefail', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-public-sdk-cmd-'));
  try {
    runUpdateCommand('test "$TARGET_VERSION" = "1.7.0-alpha.3" && echo "$TARGET_VERSION" > out.txt', {
      version: '1.7.0-alpha.3',
      cwd: root,
    });
    assert.equal(readFileSync(join(root, 'out.txt'), 'utf8').trim(), '1.7.0-alpha.3');

    assert.throws(
      () => runUpdateCommand('false | true', { version: '1.7.0-alpha.3', cwd: root }),
      /update-command failed with exit code 1/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('assertPublicHygiene rejects insider registry, -dev, and -insiders entries across workspace and lockfiles', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-public-sdk-hygiene-'));
  try {
    const clean = join(root, 'pnpm-lock.yaml');
    writeFileSync(clean, 'lockfileVersion: 9.0\n"@univerjs/core@1.7.0-alpha.3": {}\n');
    assert.doesNotThrow(() => assertPublicHygiene([clean]));

    const insiderWs = join(root, 'pnpm-workspace.yaml');
    writeFileSync(insiderWs, 'registries:\n  "@univerjs": "https://insider-npm-registry.univer.work/"\n');
    assert.throws(() => assertPublicHygiene([clean, insiderWs]), /Public hygiene check failed/);

    const insidersLock = join(root, 'insiders-lock.yaml');
    writeFileSync(insidersLock, '"@univerjs/core@1.7.0-insiders.20261224-abc": {}\n');
    assert.throws(() => assertPublicHygiene([insidersLock]), /Public hygiene check failed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildGitAuthEnv defaults env to process.env so persist-credentials:false still authenticates pushes', () => {
  const prev = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'ghs_test_default_env_token';
  try {
    const authEnv = buildGitAuthEnv({
      exec: () => 'https://github.com/dream-num/openworkspace.git',
    });
    assert.equal(authEnv.GIT_CONFIG_COUNT, '2');
    assert.equal(authEnv.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
    assert.equal(authEnv.GIT_CONFIG_VALUE_0, '');
    assert.equal(authEnv.GIT_CONFIG_KEY_1, 'http.https://github.com/.extraheader');
    assert.match(authEnv.GIT_CONFIG_VALUE_1, /^AUTHORIZATION: basic /);
  } finally {
    if (prev === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prev;
  }
});

test('createRemoteBranchFromRef ignores suffix-matching branches and handles concurrent creation atomically', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-public-sdk-create-next-'));
  const remoteDir = join(root, 'remote.git');
  const workDir = join(root, 'work');
  const peerDir = join(root, 'peer');
  try {
    git(root, ['init', '--bare', remoteDir]);
    git(root, ['clone', remoteDir, workDir]);
    git(workDir, ['config', 'user.name', 'Test User']);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['checkout', '-b', 'main']);
    writeFileSync(join(workDir, 'README.md'), 'hello\n');
    git(workDir, ['add', 'README.md']);
    git(workDir, ['commit', '-m', 'init main']);
    git(workDir, ['push', '-u', 'origin', 'main']);

    // Create a suffix-matching branch feature/next that must NOT be mistaken for refs/heads/next
    git(workDir, ['push', 'origin', 'HEAD:refs/heads/feature/next']);
    git(workDir, ['fetch', 'origin', 'main']);

    const mainSha = git(workDir, ['rev-parse', 'origin/main']);
    const first = createRemoteBranchFromRef('origin/main', 'next', { cwd: workDir, env: { ...process.env, GH_TOKEN: '' } });
    assert.deepEqual(first, { created: true });
    assert.equal(git(workDir, ['rev-parse', 'origin/next']), mainSha);

    const second = createRemoteBranchFromRef('origin/main', 'next', { cwd: workDir, env: { ...process.env, GH_TOKEN: '' } });
    assert.deepEqual(second, { created: false });

    // Simulate concurrent TOCTOU: peer creates next at a different commit before our atomic push
    git(root, ['clone', remoteDir, peerDir]);
    git(peerDir, ['config', 'user.name', 'Peer']);
    git(peerDir, ['config', 'user.email', 'peer@example.com']);
    git(peerDir, ['checkout', 'main']);
    writeFileSync(join(peerDir, 'README.md'), 'peer advance\n');
    git(peerDir, ['add', 'README.md']);
    git(peerDir, ['commit', '-m', 'peer commit']);
    const peerSha = git(peerDir, ['rev-parse', 'HEAD']);
    git(peerDir, ['push', 'origin', 'HEAD:refs/heads/next-race']);

    // Custom exec simulates ls-remote initially returning empty then push hitting lease failure
    let lsCalls = 0;
    const raceResult = createRemoteBranchFromRef('origin/main', 'next-race', {
      cwd: workDir,
      env: { ...process.env, GH_TOKEN: '' },
      exec: (cmd, args, opts) => {
        if (cmd === 'git' && args[0] === 'ls-remote') {
          lsCalls += 1;
          if (lsCalls === 1) return '';
        }
        return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
      },
    });
    assert.deepEqual(raceResult, { created: false });
    // Remote next-race must NOT be overwritten by our older origin/main
    assert.equal(git(workDir, ['rev-parse', 'origin/next-race']), peerSha);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cleanupGraduatedNextBranch protects unbumped/newer/open-PR next, supports zero-checkout, and handles concurrent delete', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-public-sdk-cleanup-next-'));
  const remoteDir = join(root, 'remote.git');
  const workDir = join(root, 'work');
  const nonGitDir = join(root, 'no-checkout');
  mkdirSync(nonGitDir, { recursive: true });
  let openPrsOutput = '';
  const fakeExec = (cmd, args, opts) => {
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
      return openPrsOutput;
    }
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
  };
  try {
    git(root, ['init', '--bare', remoteDir]);
    git(root, ['clone', remoteDir, workDir]);
    git(workDir, ['config', 'user.name', 'Test User']);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['checkout', '-b', 'main']);
    writeFileSync(
      join(workDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { '@univerjs/core': '1.7.0' } }, null, 2) + '\n',
    );
    git(workDir, ['add', 'package.json']);
    git(workDir, ['commit', '-m', 'init stable 1.7.0']);
    git(workDir, ['push', '-u', 'origin', 'main']);
    // Newly created next still sitting at stable 1.7.0 before first alpha PR merges
    git(workDir, ['push', 'origin', 'HEAD:refs/heads/next']);

    // Patch 1.7.1 on main must NOT delete newly-created next still at stable 1.7.0
    assert.deepEqual(
      cleanupGraduatedNextBranch({
        version: '1.7.1',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        cwd: workDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: fakeExec,
      }),
      { action: 'skip', reason: 'next-not-prerelease', nextVersion: '1.7.0' },
    );
    assert.ok(git(workDir, ['ls-remote', '--heads', 'origin', 'refs/heads/next']));

    // Advance next to prerelease 1.8.0-alpha.0
    git(workDir, ['checkout', '-b', 'next']);
    writeFileSync(
      join(workDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { '@univerjs/core': '1.8.0-alpha.0' } }, null, 2) + '\n',
    );
    git(workDir, ['add', 'package.json']);
    git(workDir, ['commit', '-m', 'alpha 1.8.0-alpha.0']);
    git(workDir, ['push', 'origin', 'HEAD:refs/heads/next']);
    git(workDir, ['checkout', 'main']);

    // Prerelease version does not delete next
    assert.deepEqual(
      cleanupGraduatedNextBranch({
        version: '1.8.0-alpha.1',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        cwd: workDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: fakeExec,
      }),
      { action: 'skip', reason: 'not-stable' },
    );

    // Patch release 1.7.1 on main must NOT delete newer 1.8.0-alpha.0 next branch
    assert.deepEqual(
      cleanupGraduatedNextBranch({
        version: '1.7.1',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        cwd: workDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: fakeExec,
      }),
      { action: 'skip', reason: 'next-is-newer', nextVersion: '1.8.0-alpha.0' },
    );

    // Open PR targeting next prevents deletion even on stable 1.8.0
    openPrsOutput = 'https://github.com/dream-num/demo/pull/42\n';
    assert.deepEqual(
      cleanupGraduatedNextBranch({
        version: '1.8.0',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        cwd: workDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: fakeExec,
      }),
      { action: 'skip', reason: 'open-prs-targeting-next', nextVersion: '1.8.0-alpha.0' },
    );
    assert.ok(git(workDir, ['ls-remote', '--heads', 'origin', 'refs/heads/next']));

    // Once open PRs are closed, zero-checkout mode deletes graduated 1.8.0-alpha.0 next branch
    openPrsOutput = '';
    assert.deepEqual(
      cleanupGraduatedNextBranch({
        version: '1.8.0',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        remoteUrl: remoteDir,
        cwd: nonGitDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: fakeExec,
      }),
      { action: 'deleted', reason: 'graduated-next-deleted', nextVersion: '1.8.0-alpha.0' },
    );
    assert.equal(git(workDir, ['ls-remote', '--heads', 'origin', 'refs/heads/next']), '');

    // Subsequent call is a clean no-op
    assert.deepEqual(
      cleanupGraduatedNextBranch({
        version: '1.8.0',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        remoteUrl: remoteDir,
        cwd: nonGitDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: fakeExec,
      }),
      { action: 'noop', reason: 'no-next-branch' },
    );

    // Concurrent delete TOCTOU returns clean noop when branch is already gone
    git(workDir, ['push', 'origin', 'next:refs/heads/next']);
    const raceExec = (cmd, args, opts) => {
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') return '';
      if (cmd === 'git' && args[0] === 'push' && args.some((a) => a === ':refs/heads/next')) {
        // Delete remotely first so the lease-guarded push fails concurrently
        git(workDir, ['push', 'origin', ':refs/heads/next']);
      }
      return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
    };
    assert.deepEqual(
      cleanupGraduatedNextBranch({
        version: '1.8.0',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        cwd: workDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: raceExec,
      }),
      { action: 'noop', reason: 'no-next-branch' },
    );

    // Concurrent delete during fetch returns clean noop
    git(workDir, ['push', 'origin', 'next:refs/heads/next']);
    const fetchRaceExec = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'fetch') {
        git(workDir, ['push', 'origin', ':refs/heads/next']);
      }
      return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
    };
    assert.deepEqual(
      cleanupGraduatedNextBranch({
        version: '1.8.0',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        cwd: workDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: fetchRaceExec,
      }),
      { action: 'noop', reason: 'no-next-branch' },
    );

    // Concurrent advance of next between fetch and delete must fail closed (never silently noop)
    git(workDir, ['push', 'origin', 'next:refs/heads/next']);
    const advanceRaceExec = (cmd, args, opts) => {
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') return '';
      if (cmd === 'git' && args[0] === 'push' && args.some((a) => a === ':refs/heads/next')) {
        // Push a new commit to remote next before lease-guarded delete executes
        git(workDir, ['checkout', 'next']);
        writeFileSync(join(workDir, 'extra.txt'), 'concurrent advance\n');
        git(workDir, ['add', 'extra.txt']);
        git(workDir, ['commit', '-m', 'concurrent next commit']);
        git(workDir, ['push', 'origin', 'HEAD:refs/heads/next']);
        git(workDir, ['checkout', 'main']);
      }
      return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
    };
    assert.throws(() =>
      cleanupGraduatedNextBranch({
        version: '1.8.0',
        versionManifestPath: 'package.json',
        versionPackage: '@univerjs/core',
        cwd: workDir,
        env: { ...process.env, GH_TOKEN: '' },
        exec: advanceRaceExec,
      }),
    );
    assert.ok(git(workDir, ['ls-remote', '--heads', 'origin', 'refs/heads/next']));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseStrictBoolean and runSync reject invalid boolean, invalid mode, and manage-next-branch without version-package', async () => {
  assert.equal(parseStrictBoolean('', 'FLAG', false), false);
  assert.equal(parseStrictBoolean('true', 'FLAG', false), true);
  assert.equal(parseStrictBoolean('false', 'FLAG', true), false);
  assert.throws(() => parseStrictBoolean('True', 'FLAG'), /Invalid FLAG/);
  assert.throws(() => parseStrictBoolean('yes', 'FLAG'), /Invalid FLAG/);

  await assert.rejects(
    () => runSync({ SYNC_MODE: 'invalid', SYNC_VERSION: '1.8.0' }),
    /Invalid SYNC_MODE/,
  );
  await assert.rejects(
    () => runSync({ SYNC_VERSION: '1.8.0-alpha.0', SYNC_MANAGE_NEXT_BRANCH: 'true', SYNC_VERSION_PACKAGE: '' }),
    /version-package is required when manage-next-branch="true"/,
  );
});

test('buildSyncPrContent makes insider verification PRs unambiguously non-mergeable Draft PRs', () => {
  const insider = buildSyncPrContent({
    version: '1.8.0-alpha.0',
    baseBranch: 'main',
    targetBranch: 'next',
    reason: 'prerelease-create-next',
    isInsiderMode: true,
  });
  assert.equal(insider.title, 'chore(release): verify insider candidate 1.8.0-alpha.0');
  assert.match(insider.body, /\*\*DO NOT MERGE\*\*/);
  assert.match(insider.body, /\*\*Never merge this PR\*\*/);
  assert.match(insider.body, /Draft PR/);
  assert.doesNotMatch(insider.body, /before public promotion|premature merge/i);

  const pub = buildSyncPrContent({
    version: '1.8.0-alpha.0',
    baseBranch: 'next',
    targetBranch: 'next',
    reason: 'prerelease-to-next',
    isInsiderMode: false,
  });
  assert.equal(pub.title, 'chore(release): sync public npm 1.8.0-alpha.0');
  assert.match(pub.body, /Automated public npm sync/);
});

test('isRemoteBranchAncestorOf and fastForwardRemoteBranch safely advance unbumped next with lease guard', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-public-sdk-ff-next-'));
  const remoteDir = join(root, 'remote.git');
  const workDir = join(root, 'work');
  try {
    git(root, ['init', '--bare', remoteDir]);
    git(root, ['clone', remoteDir, workDir]);
    git(workDir, ['config', 'user.name', 'Test User']);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['checkout', '-b', 'main']);
    writeFileSync(join(workDir, 'README.md'), 'v1.7.0\n');
    git(workDir, ['add', 'README.md']);
    git(workDir, ['commit', '-m', 'init 1.7.0']);
    git(workDir, ['push', '-u', 'origin', 'main']);
    git(workDir, ['push', 'origin', 'HEAD:refs/heads/next']);
    const nextSha = git(workDir, ['rev-parse', 'HEAD']);

    // Advance main with 1.7.1 hotfix
    writeFileSync(join(workDir, 'README.md'), 'v1.7.1\n');
    git(workDir, ['add', 'README.md']);
    git(workDir, ['commit', '-m', 'hotfix 1.7.1']);
    git(workDir, ['push', 'origin', 'main']);
    const mainSha = git(workDir, ['rev-parse', 'HEAD']);
    git(workDir, ['fetch', 'origin', 'main', 'next']);

    assert.equal(isRemoteBranchAncestorOf('next', 'main', { cwd: workDir, env: { ...process.env, GH_TOKEN: '' } }), true);

    // Wrong expected SHA fails lease guard
    assert.throws(() =>
      fastForwardRemoteBranch('origin/main', 'next', '0'.repeat(40), {
        cwd: workDir,
        env: { ...process.env, GH_TOKEN: '' },
      }),
    );

    // Correct expected SHA fast-forwards origin/next to origin/main
    fastForwardRemoteBranch('origin/main', 'next', nextSha, {
      cwd: workDir,
      env: { ...process.env, GH_TOKEN: '' },
    });
    assert.equal(git(workDir, ['rev-parse', 'origin/next']), mainSha);

    // Diverged next is NOT an ancestor of main
    git(workDir, ['checkout', '-b', 'next', 'origin/next']);
    writeFileSync(join(workDir, 'next-only.txt'), 'diverged\n');
    git(workDir, ['add', 'next-only.txt']);
    git(workDir, ['commit', '-m', 'next commit']);
    git(workDir, ['push', 'origin', 'HEAD:refs/heads/next']);
    git(workDir, ['fetch', 'origin', 'next']);
    assert.equal(isRemoteBranchAncestorOf('next', 'main', { cwd: workDir, env: { ...process.env, GH_TOKEN: '' } }), false);

    // Shallow-checkout fallback uses GitHub compare API when local merge-base fails
    assert.equal(
      isRemoteBranchAncestorOf('next', 'main', {
        repository: 'dream-num/demo',
        exec: (cmd, args) => {
          if (cmd === 'git') throw new Error('shallow');
          assert.equal(cmd, 'gh');
          assert.equal(args[1], 'repos/dream-num/demo/compare/main...next');
          return '0';
        },
      }),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
