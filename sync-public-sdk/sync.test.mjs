import assert from 'node:assert/strict';
import test from 'node:test';

import { closeSupersededInsiderPr } from './sync.mjs';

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
