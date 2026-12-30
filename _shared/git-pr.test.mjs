import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGitAuthEnv,
  commitAndDirectPush,
  commitAndPushBranch,
  mergePullRequest,
  upsertPullRequest,
} from './git-pr.mjs';

test('commitAndPushBranch configures github-actions[bot], commits dirty worktree, and pushes', () => {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'git' && args[0] === 'status') return ' M package.json';
    return '';
  };

  const res = commitAndPushBranch({
    branch: 'automation/bump-release-version',
    message: 'chore(release): bump 1.2.3',
    exec,
  });

  assert.equal(res.committed, true);
  assert.deepEqual(calls, [
    ['git', 'config', 'user.name', 'github-actions[bot]'],
    ['git', 'config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'],
    ['git', 'checkout', '-B', 'automation/bump-release-version'],
    ['git', 'status', '--porcelain'],
    ['git', 'add', '-A'],
    ['git', 'commit', '-m', 'chore(release): bump 1.2.3'],
    ['git', 'push', '--force-with-lease', '-u', 'origin', 'automation/bump-release-version'],
  ]);
});

test('upsertPullRequest creates when absent and edits when already open', () => {
  const createCalls = [];
  const created = upsertPullRequest({
    base: 'main',
    head: 'chore/sync',
    title: 'chore: sync',
    body: 'body',
    exec: (cmd, args) => {
      createCalls.push([cmd, ...args]);
      if (args[1] === 'list') return '';
      if (args[1] === 'create') return 'https://github.com/org/repo/pull/42';
      return '';
    },
  });
  assert.equal(created, 'https://github.com/org/repo/pull/42');
  assert.equal(createCalls[1][2], 'create');
  assert.equal(createCalls[1].includes('--draft'), false);

  const draftCalls = [];
  const createdDraft = upsertPullRequest({
    base: 'next',
    head: 'chore/verify-insider-1.8.0-alpha.0',
    title: 'chore(release): verify insider candidate 1.8.0-alpha.0',
    body: 'DO NOT MERGE',
    draft: true,
    exec: (cmd, args) => {
      draftCalls.push([cmd, ...args]);
      if (args[1] === 'list') return '';
      if (args[1] === 'create') return 'https://github.com/org/repo/pull/43';
      return '';
    },
  });
  assert.equal(createdDraft, 'https://github.com/org/repo/pull/43');
  assert.deepEqual(draftCalls[1], [
    'gh',
    'pr',
    'create',
    '--base',
    'next',
    '--head',
    'chore/verify-insider-1.8.0-alpha.0',
    '--title',
    'chore(release): verify insider candidate 1.8.0-alpha.0',
    '--body',
    'DO NOT MERGE',
    '--draft',
  ]);

  const editCalls = [];
  const updated = upsertPullRequest({
    base: 'main',
    head: 'chore/sync',
    title: 'chore: sync v2',
    body: 'body v2',
    exec: (cmd, args) => {
      editCalls.push([cmd, ...args]);
      if (args[1] === 'list') return 'https://github.com/org/repo/pull/42';
      return '';
    },
  });
  assert.equal(updated, 'https://github.com/org/repo/pull/42');
  assert.deepEqual(editCalls[1], ['gh', 'pr', 'edit', 'https://github.com/org/repo/pull/42', '--title', 'chore: sync v2', '--body', 'body v2']);

  const convertToDraftCalls = [];
  upsertPullRequest({
    base: 'next',
    head: 'chore/verify-insider-1.8.0-alpha.0',
    title: 'chore(release): verify insider candidate 1.8.0-alpha.0',
    body: 'DO NOT MERGE',
    draft: true,
    exec: (cmd, args) => {
      convertToDraftCalls.push([cmd, ...args]);
      if (args[1] === 'list') return 'https://github.com/org/repo/pull/43';
      if (args[1] === 'view') return 'false';
      return '';
    },
  });
  assert.deepEqual(convertToDraftCalls[2], ['gh', 'pr', 'view', 'https://github.com/org/repo/pull/43', '--json', 'isDraft', '--jq', '.isDraft']);
  assert.deepEqual(convertToDraftCalls[3], ['gh', 'pr', 'ready', '--undo', 'https://github.com/org/repo/pull/43']);
});

test('mergePullRequest supports auto-squash, immediate squash, and bestEffort fallback', () => {
  const seen = [];
  assert.equal(
    mergePullRequest({
      prUrl: 'https://github.com/org/repo/pull/1',
      mode: 'squash',
      deleteBranch: false,
      bestEffort: false,
      exec: (cmd, args) => {
        seen.push([cmd, ...args]);
        return '';
      },
    }),
    true,
  );
  assert.deepEqual(seen[0], ['gh', 'pr', 'merge', 'https://github.com/org/repo/pull/1', '--squash', '--delete-branch=false']);

  assert.equal(
    mergePullRequest({
      prUrl: 'https://github.com/org/repo/pull/1',
      mode: 'auto-squash',
      bestEffort: true,
      exec: () => {
        throw new Error('auto-merge disabled');
      },
    }),
    false,
  );
});

test('buildGitAuthEnv injects GIT_CONFIG_* extraheader for HTTPS origin and preserves existing GIT_CONFIG_COUNT', () => {
  const token = 'ghs_short_lived_token';
  const expectedHeader = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;

  const authEnv = buildGitAuthEnv({
    env: {
      GH_TOKEN: token,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: '*',
    },
    exec: (cmd, args) => {
      assert.deepEqual([cmd, ...args], ['git', 'remote', 'get-url', 'origin']);
      return 'https://github.com/dream-num/univer.git';
    },
  });

  assert.equal(authEnv.GIT_CONFIG_COUNT, '3');
  assert.equal(authEnv.GIT_CONFIG_KEY_0, 'safe.directory');
  assert.equal(authEnv.GIT_CONFIG_VALUE_0, '*');
  assert.equal(authEnv.GIT_CONFIG_KEY_1, 'http.https://github.com/.extraheader');
  assert.equal(authEnv.GIT_CONFIG_VALUE_1, '');
  assert.equal(authEnv.GIT_CONFIG_KEY_2, 'http.https://github.com/.extraheader');
  assert.equal(authEnv.GIT_CONFIG_VALUE_2, expectedHeader);

  // Non-HTTPS or local path leaves env untouched
  for (const remoteUrl of ['git@github.com:dream-num/univer.git', '/tmp/remote.git']) {
    const baseEnv = { GH_TOKEN: token };
    const unchanged = buildGitAuthEnv({
      env: baseEnv,
      exec: () => remoteUrl,
    });
    assert.equal(unchanged, baseEnv);
    assert.equal(unchanged.GIT_CONFIG_COUNT, undefined);
  }
});

test('commitAndDirectPush validates base, files, staged index, remote base existence, and HEAD === origin/<base>', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);

  // Invalid base names
  for (const badBase of ['', 'refs/heads/main', 'main..other', 'main branch', '-main']) {
    assert.throws(
      () => commitAndDirectPush({ base: badBase, message: 'bump', files: ['package.json'], exec: () => '' }),
      /Invalid base branch/,
    );
  }

  // Empty files list rejected
  assert.throws(
    () => commitAndDirectPush({ base: 'main', message: 'bump', files: [], exec: () => '' }),
    /explicit non-empty files list is required/,
  );

  // Dirty staged index rejected
  assert.throws(
    () =>
      commitAndDirectPush({
        base: 'main',
        message: 'bump',
        files: ['package.json'],
        exec: (_cmd, args) => (args[0] === 'diff' ? 'other.txt' : ''),
      }),
    /git index already contains staged changes/,
  );

  // Nonexistent remote base rejected
  assert.throws(
    () =>
      commitAndDirectPush({
        base: 'nonexistent',
        message: 'bump',
        files: ['package.json'],
        exec: (_cmd, args) => {
          if (args[0] === 'diff') return '';
          if (args[0] === 'ls-remote') return '';
          return '';
        },
      }),
    /Remote base branch "refs\/heads\/nonexistent" does not exist on origin/,
  );

  // HEAD ahead of / different from origin/<base> rejected
  assert.throws(
    () =>
      commitAndDirectPush({
        base: 'main',
        message: 'bump',
        files: ['package.json'],
        exec: (_cmd, args) => {
          if (args[0] === 'diff') return '';
          if (args[0] === 'ls-remote') return `${shaA}\trefs/heads/main`;
          if (args[0] === 'rev-parse') return shaB;
          return '';
        },
      }),
    new RegExp(`Refusing direct-push: HEAD \\(${shaB}\\) does not match origin/main \\(${shaA}\\)`),
  );

  // Passes HTTPS auth env to both ls-remote and push
  const seenEnvs = {};
  const res = commitAndDirectPush({
    base: 'main',
    message: 'chore(release): bump 1.2.3',
    files: ['packages/a/package.json'],
    env: { GH_TOKEN: 'ghs_test_direct_push' },
    exec: (_cmd, args, opts) => {
      if (args[0] === 'remote') return 'https://github.com/dream-num/univer.git';
      if (args[0] === 'diff') return '';
      if (args[0] === 'ls-remote') {
        seenEnvs.lsRemote = opts?.env;
        return `${shaA}\trefs/heads/main`;
      }
      if (args[0] === 'rev-parse') {
        return seenEnvs.committed ? shaB : shaA;
      }
      if (args[0] === 'commit') {
        seenEnvs.committed = true;
        return '';
      }
      if (args[0] === 'push') {
        seenEnvs.push = opts?.env;
        return '';
      }
      return '';
    },
  });
  assert.equal(res.commit, shaB);
  assert.equal(seenEnvs.lsRemote?.GIT_CONFIG_COUNT, '2');
  assert.equal(seenEnvs.push?.GIT_CONFIG_COUNT, '2');
});
