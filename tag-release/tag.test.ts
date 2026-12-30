import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createReleaseTag,
  createReleaseTagViaApi,
  diffWorkflowTrees,
  parseRemoteTagCommit,
  shellSingleQuote,
} from './tag.ts';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_MAIN = 'e'.repeat(40);

function mockResp(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

test('parseRemoteTagCommit prefers dereferenced annotated tag commit', () => {
  const output = `${COMMIT_B}\trefs/tags/pkg-v1.0.0\n${COMMIT_A}\trefs/tags/pkg-v1.0.0^{}\n`;
  assert.equal(parseRemoteTagCommit(output, 'pkg-v1.0.0'), COMMIT_A);
  assert.equal(parseRemoteTagCommit(`${COMMIT_A}\trefs/tags/pkg-v1.0.0\n`, 'pkg-v1.0.0'), COMMIT_A);
  assert.equal(parseRemoteTagCommit('', 'pkg-v1.0.0'), '');
});

test('shellSingleQuote escapes single quotes and keeps shell metacharacters literal', () => {
  assert.equal(shellSingleQuote("Release $(whoami) `id` 'v1'"), `'Release $(whoami) \`id\` '\\''v1'\\'''`);
});

test('createReleaseTag is idempotent when remote tag already points to target commit', () => {
  const calls: string[][] = [];
  const git = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'ls-remote') return `${COMMIT_A}\trefs/tags/kit-v1.0.0^{}\n`;
    return '';
  };
  const result = createReleaseTag({tag: 'kit-v1.0.0', commit: COMMIT_A}, {git});
  assert.deepEqual(result, {status: 'existing', tag: 'kit-v1.0.0', commit: COMMIT_A});
  assert.equal(calls.length, 1);
});

test('createReleaseTag fails closed when remote tag points to a different commit', () => {
  const git = (args: string[]) => (args[0] === 'ls-remote' ? `${COMMIT_B}\trefs/tags/kit-v1.0.0^{}\n` : '');
  assert.throws(
    () => createReleaseTag({tag: 'kit-v1.0.0', commit: COMMIT_A}, {git}),
    /already exists on "origin" pointing to/,
  );
});

test('createReleaseTag fetches missing commit, creates annotated tag, and pushes', () => {
  const calls: string[][] = [];
  const git = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'ls-remote') return '';
    if (args[0] === 'cat-file') throw Error('missing locally');
    if (args[0] === 'config' && args.length === 2) return 'bot';
    return '';
  };
  const result = createReleaseTag({tag: 'kit-v1.0.0-rc.1', commit: COMMIT_A}, {git});
  assert.deepEqual(result, {status: 'created', tag: 'kit-v1.0.0-rc.1', commit: COMMIT_A});
  assert.deepEqual(calls.map((c) => c[0]), ['ls-remote', 'cat-file', 'fetch', 'config', 'config', 'tag', 'push']);
  assert.deepEqual(calls[5], ['tag', '-a', 'kit-v1.0.0-rc.1', COMMIT_A, '-m', 'Release kit-v1.0.0-rc.1']);
  assert.deepEqual(calls[6], ['push', 'origin', 'refs/tags/kit-v1.0.0-rc.1']);
});

test('createReleaseTag rejects invalid tag names and commit SHAs', () => {
  assert.throws(() => createReleaseTag({tag: 'bad..tag', commit: COMMIT_A}, {git: () => ''}), /Invalid Git tag/);
  assert.throws(() => createReleaseTag({tag: 'kit-v1.0.0', commit: 'not-a-sha'}, {git: () => ''}), /Invalid 40-hex commit/);
});

test('createReleaseTagViaApi is idempotent when existing annotated tag points to target commit', async () => {
  const calls: Array<{url: string; method: string}> = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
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
  const fetchImpl = async (url: string) => {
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
  const calls: Array<{url: string; method: string; body: Record<string, unknown> | null}> = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method || 'GET',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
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
  assert.equal(calls[2].body?.object, COMMIT_A);
  assert.equal(calls[3].body?.ref, 'refs/tags/v1.7.0-alpha.2-sec.1');
  assert.equal(calls[3].body?.sha, 'd'.repeat(40));
});

test('createReleaseTagViaApi diagnoses POST /git/refs 403 via symmetric Git Trees API when workflows differ', async () => {
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/git/ref/tags/v1.8.0-alpha.0')) return mockResp(404, {message: 'Not Found'});
    if (url.endsWith(`/git/commits/${COMMIT_A}`)) return mockResp(200, {sha: COMMIT_A});
    if (url.endsWith('/git/tags') && init?.method === 'POST') return mockResp(201, {sha: 'd'.repeat(40)});
    if (url.endsWith('/git/refs') && init?.method === 'POST') {
      return mockResp(403, {message: 'Resource not accessible by integration'});
    }
    if (url.endsWith('/repos/dream-num/univer-rs')) return mockResp(200, {default_branch: 'main'});
    if (url.endsWith('/git/ref/heads/main')) return mockResp(200, {object: {sha: COMMIT_MAIN}});
    if (url.endsWith(`/git/trees/${COMMIT_A}:.github/workflows`)) {
      return mockResp(200, {
        sha: '1'.repeat(40),
        truncated: false,
        tree: [
          {path: 'promote-public.yml', sha: '111', mode: '100644'},
          {path: 'legacy.yml', sha: '222', mode: '100644'},
          {path: 'unchanged.yml', sha: '333', mode: '100644'},
        ],
      });
    }
    if (url.endsWith(`/git/trees/${COMMIT_MAIN}:.github/workflows`)) {
      return mockResp(200, {
        sha: '2'.repeat(40),
        truncated: false,
        tree: [
          {path: 'promote-public.yml', sha: '999', mode: '100644'},
          {path: 'new-wf.yml', sha: '444', mode: '100644'},
          {path: 'unchanged.yml', sha: '333', mode: '100644'},
        ],
      });
    }
    return mockResp(500, `unexpected: ${url}`);
  };

  await assert.rejects(
    () =>
      createReleaseTagViaApi(
        {
          tag: 'v1.8.0-alpha.0',
          commit: COMMIT_A,
          message: "Release $(evil)\n'quoted'",
          repository: 'dream-num/univer-rs',
          token: 'tok',
        },
        {fetchImpl},
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /HTTP 403.*Resource not accessible by integration/);
      assert.match(err.message, /without "workflows: write"/);
      assert.match(err.message, /\.github\/workflows\/promote-public\.yml \(modified\)/);
      assert.match(err.message, /\.github\/workflows\/legacy\.yml \(only-in-target\)/);
      assert.match(err.message, /\.github\/workflows\/new-wf\.yml \(only-in-main\)/);
      assert.doesNotMatch(err.message, /unchanged\.yml/);
      assert.match(err.message, /local clone of dream-num\/univer-rs/);
      assert.match(err.message, new RegExp(`git fetch origin ${COMMIT_A} && git tag -a 'v1\\.8\\.0-alpha\\.0'`));
      assert.match(err.message, /-m 'Release \$\(evil\) '\\''quoted'\\'''/);
      return true;
    },
  );
});

test('createReleaseTagViaApi detects workflow diff when target branch has workflows but default branch has none (404)', async () => {
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/git/ref/tags/v1.0.0')) return mockResp(404, {message: 'Not Found'});
    if (url.endsWith(`/git/commits/${COMMIT_A}`)) return mockResp(200, {sha: COMMIT_A});
    if (url.endsWith('/git/tags') && init?.method === 'POST') return mockResp(201, {sha: 'd'.repeat(40)});
    if (url.endsWith('/git/refs') && init?.method === 'POST') {
      return mockResp(403, {message: 'Resource not accessible by integration'});
    }
    if (url.endsWith('/repos/dream-num/example')) return mockResp(200, {default_branch: 'main'});
    if (url.endsWith('/git/ref/heads/main')) return mockResp(200, {object: {sha: COMMIT_MAIN}});
    if (url.endsWith(`/git/trees/${COMMIT_A}:.github/workflows`)) {
      return mockResp(200, {
        sha: '1'.repeat(40),
        truncated: false,
        tree: [{path: 'release.yml', sha: '111', mode: '100644'}],
      });
    }
    if (url.endsWith(`/git/trees/${COMMIT_MAIN}:.github/workflows`)) {
      return mockResp(404, {message: 'Not Found'});
    }
    return mockResp(500, `unexpected: ${url}`);
  };

  await assert.rejects(
    () =>
      createReleaseTagViaApi(
        {tag: 'v1.0.0', commit: COMMIT_A, repository: 'dream-num/example', token: 'tok'},
        {fetchImpl},
      ),
    /\.github\/workflows\/release\.yml \(only-in-target\)/,
  );
});

test('createReleaseTagViaApi reports matching workflow trees accurately on POST /git/refs 403', async () => {
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/git/ref/tags/v1.0.0')) return mockResp(404, {message: 'Not Found'});
    if (url.endsWith(`/git/commits/${COMMIT_A}`)) return mockResp(200, {sha: COMMIT_A});
    if (url.endsWith('/git/tags') && init?.method === 'POST') return mockResp(201, {sha: 'd'.repeat(40)});
    if (url.endsWith('/git/refs') && init?.method === 'POST') {
      return mockResp(403, {message: 'Resource not accessible by integration'});
    }
    if (url.endsWith('/repos/dream-num/example')) return mockResp(200, {default_branch: 'main'});
    if (url.endsWith('/git/ref/heads/main')) return mockResp(200, {object: {sha: COMMIT_MAIN}});
    if (url.endsWith(`/git/trees/${COMMIT_A}:.github/workflows`) || url.endsWith(`/git/trees/${COMMIT_MAIN}:.github/workflows`)) {
      return mockResp(200, {sha: '9'.repeat(40), truncated: false, tree: []});
    }
    return mockResp(500, `unexpected: ${url}`);
  };

  await assert.rejects(
    () =>
      createReleaseTagViaApi(
        {tag: 'v1.0.0', commit: COMMIT_A, repository: 'dream-num/example', token: 'tok'},
        {fetchImpl},
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /POST \/git\/tags succeeded \(token has "contents: write"\)/);
      assert.match(err.message, /currently matches default branch "main"/);
      assert.doesNotMatch(err.message, /without "workflows: write"/);
      return true;
    },
  );
});

test('createReleaseTagViaApi preserves original 403 when diagnostic requests fail', async () => {
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/git/ref/tags/v1.0.0')) return mockResp(404, {message: 'Not Found'});
    if (url.endsWith(`/git/commits/${COMMIT_A}`)) return mockResp(200, {sha: COMMIT_A});
    if (url.endsWith('/git/tags') && init?.method === 'POST') return mockResp(201, {sha: 'd'.repeat(40)});
    if (url.endsWith('/git/refs') && init?.method === 'POST') {
      return mockResp(403, {message: 'Resource not accessible by integration'});
    }
    throw Error('network timeout');
  };

  await assert.rejects(
    () =>
      createReleaseTagViaApi(
        {tag: 'v1.0.0', commit: COMMIT_A, repository: 'dream-num/example', token: 'tok'},
        {fetchImpl},
      ),
    /Failed to create ref "refs\/tags\/v1\.0\.0" \(HTTP 403\): \{"message":"Resource not accessible by integration"\}$/,
  );
});

test('createReleaseTagViaApi distinguishes POST /git/tags 403 as missing contents: write', async () => {
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/git/ref/tags/v1.0.0')) return mockResp(404, {message: 'Not Found'});
    if (url.endsWith(`/git/commits/${COMMIT_A}`)) return mockResp(200, {sha: COMMIT_A});
    if (url.endsWith('/git/tags') && init?.method === 'POST') {
      return mockResp(403, {message: 'Resource not accessible by integration'});
    }
    return mockResp(500, 'unexpected');
  };

  await assert.rejects(
    () =>
      createReleaseTagViaApi(
        {tag: 'v1.0.0', commit: COMMIT_A, repository: 'dream-num/example', token: 'tok'},
        {fetchImpl},
      ),
    /Failed to create annotated tag object "v1\.0\.0" \(HTTP 403\).*contents: write/,
  );
});

test('createReleaseTagViaApi handles concurrent POST /git/refs 422 idempotently and fails closed on mismatch', async () => {
  let refReads = 0;
  const fetchSame = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/git/ref/tags/v1.0.0')) {
      refReads += 1;
      return refReads === 1
        ? mockResp(404, {message: 'Not Found'})
        : mockResp(200, {object: {type: 'tag', sha: 'c'.repeat(40)}});
    }
    if (url.endsWith(`/git/tags/${'c'.repeat(40)}`)) {
      return mockResp(200, {object: {type: 'commit', sha: COMMIT_A}});
    }
    if (url.endsWith(`/git/commits/${COMMIT_A}`)) return mockResp(200, {sha: COMMIT_A});
    if (url.endsWith('/git/tags') && init?.method === 'POST') return mockResp(201, {sha: 'd'.repeat(40)});
    if (url.endsWith('/git/refs') && init?.method === 'POST') {
      return mockResp(422, {message: 'Reference already exists'});
    }
    return mockResp(500, `unexpected: ${url}`);
  };

  const res = await createReleaseTagViaApi(
    {tag: 'v1.0.0', commit: COMMIT_A, repository: 'dream-num/example', token: 'tok'},
    {fetchImpl: fetchSame},
  );
  assert.deepEqual(res, {status: 'existing', tag: 'v1.0.0', commit: COMMIT_A});

  let refReadsMismatch = 0;
  const fetchMismatch = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/git/ref/tags/v1.0.0')) {
      refReadsMismatch += 1;
      return refReadsMismatch === 1
        ? mockResp(404, {message: 'Not Found'})
        : mockResp(200, {object: {type: 'commit', sha: COMMIT_B}});
    }
    if (url.endsWith(`/git/commits/${COMMIT_A}`)) return mockResp(200, {sha: COMMIT_A});
    if (url.endsWith('/git/tags') && init?.method === 'POST') return mockResp(201, {sha: 'd'.repeat(40)});
    if (url.endsWith('/git/refs') && init?.method === 'POST') {
      return mockResp(422, {message: 'Reference already exists'});
    }
    return mockResp(500, `unexpected: ${url}`);
  };

  await assert.rejects(
    () =>
      createReleaseTagViaApi(
        {tag: 'v1.0.0', commit: COMMIT_A, repository: 'dream-num/example', token: 'tok'},
        {fetchImpl: fetchMismatch},
      ),
    /already exists on "dream-num\/example" pointing to/,
  );
});

test('diffWorkflowTrees treats truncated trees as non-identical even if visible entries match', () => {
  const entries = new Map([['ci.yml', {sha: '111', mode: '100644'}]]);
  const diff = diffWorkflowTrees(
    {exists: true, sha: 'a', truncated: true, entries},
    {exists: true, sha: 'b', truncated: false, entries},
  );
  assert.equal(diff.identical, false);
  assert.equal(diff.truncated, true);
  assert.deepEqual(diff.changes, []);
});
