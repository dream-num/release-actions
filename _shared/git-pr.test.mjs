import assert from 'node:assert/strict';
import test from 'node:test';
import { commitAndPushBranch, mergePullRequest, upsertPullRequest } from './git-pr.mjs';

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
