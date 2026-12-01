import assert from 'node:assert/strict';
import test from 'node:test';
import {createReleaseTag, parseRemoteTagCommit} from './tag.mjs';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

test('parseRemoteTagCommit prefers dereferenced annotated tag commit', () => {
  const output = `${COMMIT_B}\trefs/tags/pkg-v1.0.0\n${COMMIT_A}\trefs/tags/pkg-v1.0.0^{}\n`;
  assert.equal(parseRemoteTagCommit(output, 'pkg-v1.0.0'), COMMIT_A);
  assert.equal(parseRemoteTagCommit(`${COMMIT_A}\trefs/tags/pkg-v1.0.0\n`, 'pkg-v1.0.0'), COMMIT_A);
  assert.equal(parseRemoteTagCommit('', 'pkg-v1.0.0'), '');
});

test('createReleaseTag is idempotent when remote tag already points to target commit', () => {
  const calls = [];
  const git = (args) => {
    calls.push(args);
    if (args[0] === 'ls-remote') return `${COMMIT_A}\trefs/tags/kit-v1.0.0^{}\n`;
    return '';
  };
  const result = createReleaseTag({tag: 'kit-v1.0.0', commit: COMMIT_A}, {git});
  assert.deepEqual(result, {status: 'existing', tag: 'kit-v1.0.0', commit: COMMIT_A});
  assert.equal(calls.length, 1);
});

test('createReleaseTag fails closed when remote tag points to a different commit', () => {
  const git = (args) => (args[0] === 'ls-remote' ? `${COMMIT_B}\trefs/tags/kit-v1.0.0^{}\n` : '');
  assert.throws(
    () => createReleaseTag({tag: 'kit-v1.0.0', commit: COMMIT_A}, {git}),
    /already exists on "origin" pointing to/,
  );
});

test('createReleaseTag fetches missing commit, creates annotated tag, and pushes', () => {
  const calls = [];
  const git = (args) => {
    calls.push(args);
    if (args[0] === 'ls-remote') return '';
    if (args[0] === 'cat-file') throw Error('missing locally');
    if (args[0] === 'config' && args.length === 2) return 'bot';
    return '';
  };
  const result = createReleaseTag({tag: 'kit-v1.0.0-rc.1', commit: COMMIT_A}, {git});
  assert.deepEqual(result, {status: 'created', tag: 'kit-v1.0.0-rc.1', commit: COMMIT_A});
  assert.deepEqual(calls.map(c => c[0]), ['ls-remote', 'cat-file', 'fetch', 'config', 'config', 'tag', 'push']);
  assert.deepEqual(calls[5], ['tag', '-a', 'kit-v1.0.0-rc.1', COMMIT_A, '-m', 'Release kit-v1.0.0-rc.1']);
  assert.deepEqual(calls[6], ['push', 'origin', 'refs/tags/kit-v1.0.0-rc.1']);
});

test('createReleaseTag rejects invalid tag names and commit SHAs', () => {
  assert.throws(() => createReleaseTag({tag: 'bad..tag', commit: COMMIT_A}, {git: () => ''}), /Invalid Git tag/);
  assert.throws(() => createReleaseTag({tag: 'kit-v1.0.0', commit: 'not-a-sha'}, {git: () => ''}), /Invalid 40-hex commit/);
});
