import assert from 'node:assert/strict';
import test from 'node:test';
import {createReleaseTag, createReleaseTagViaApi, parseRemoteTagCommit} from './tag.mjs';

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

function mockResp(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

test('createReleaseTagViaApi is idempotent when existing annotated tag points to target commit', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url, method: init?.method || 'GET'});
    if (url.endsWith('/git/ref/tags/v1.7.0-alpha.2-sec.1')) {
      return mockResp(200, {object: {type: 'tag', sha: 'c'.repeat(40)}});
    }
    if (url.endsWith(`/git/tags/${'c'.repeat(40)}`)) {
      return mockResp(200, {object: {type: 'commit', sha: COMMIT_A}});
    }
    return mockResp(500, 'unexpected');
  };
  const res = await createReleaseTagViaApi(
    {tag: 'v1.7.0-alpha.2-sec.1', commit: COMMIT_A, repository: 'dream-num/universer', token: 'tok'},
    {fetchImpl},
  );
  assert.deepEqual(res, {status: 'existing', tag: 'v1.7.0-alpha.2-sec.1', commit: COMMIT_A});
  assert.equal(calls.length, 2);
});

test('createReleaseTagViaApi fails closed when existing tag points to a different commit', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/git/ref/tags/v1.7.0')) {
      return mockResp(200, {object: {type: 'commit', sha: COMMIT_B}});
    }
    return mockResp(500, 'unexpected');
  };
  await assert.rejects(
    () => createReleaseTagViaApi({tag: 'v1.7.0', commit: COMMIT_A, repository: 'dream-num/universer', token: 'tok'}, {fetchImpl}),
    /already exists on "dream-num\/universer" pointing to/,
  );
});

test('createReleaseTagViaApi verifies commit, creates annotated tag object, and pushes ref without checkout', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null});
    if (url.endsWith('/git/ref/tags/v1.7.0-alpha.2-sec.1')) return mockResp(404, {message: 'Not Found'});
    if (url.endsWith(`/git/commits/${COMMIT_A}`)) return mockResp(200, {sha: COMMIT_A});
    if (url.endsWith('/git/tags') && init?.method === 'POST') return mockResp(201, {sha: 'd'.repeat(40)});
    if (url.endsWith('/git/refs') && init?.method === 'POST') return mockResp(201, {ref: 'refs/tags/v1.7.0-alpha.2-sec.1'});
    return mockResp(500, 'unexpected');
  };
  const res = await createReleaseTagViaApi(
    {tag: 'v1.7.0-alpha.2-sec.1', commit: COMMIT_A, repository: 'dream-num/universer', token: 'tok'},
    {fetchImpl, now: () => '2026-12-18T00:00:00.000Z'},
  );
  assert.deepEqual(res, {status: 'created', tag: 'v1.7.0-alpha.2-sec.1', commit: COMMIT_A});
  assert.equal(calls.length, 4);
  assert.equal(calls[2].body.object, COMMIT_A);
  assert.equal(calls[3].body.ref, 'refs/tags/v1.7.0-alpha.2-sec.1');
  assert.equal(calls[3].body.sha, 'd'.repeat(40));
});
