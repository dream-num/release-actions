import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  collectPackagesToVerify,
  runFinalize,
  waitForPublicVisibility,
} from './finalize.mjs';

test('collectPackagesToVerify merges batch result files, skips unattempted, and deduplicates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finalize-test-'));
  try {
    await writeFile(
      join(dir, 'batch-result-a.json'),
      JSON.stringify({
        version: '1.7.0-alpha.2',
        packages: [
          { name: '@univerjs-pro/a', version: '1.7.0-alpha.2', integrity: 'sha512-aaa', status: 'submitted' },
          { name: '@univerjs-pro/skip', version: '1.7.0-alpha.2', status: 'not_attempted' },
        ],
      }),
    );
    await writeFile(
      join(dir, 'batch-result-b.json'),
      JSON.stringify({
        version: '1.7.0-alpha.2',
        packages: [
          { name: '@univerjs-pro/a', version: '1.7.0-alpha.2', integrity: 'sha512-aaa', status: 'reused' },
          { name: '@univerjs-pro/b', version: '1.7.0-alpha.2', integrity: 'sha512-bbb', status: 'submitted' },
        ],
      }),
    );

    const { packages, inferredVersion } = await collectPackagesToVerify({
      batchResultPaths: [dir],
    });
    assert.equal(inferredVersion, '1.7.0-alpha.2');
    assert.deepEqual(packages, [
      { name: '@univerjs-pro/a', version: '1.7.0-alpha.2', integrity: 'sha512-aaa' },
      { name: '@univerjs-pro/b', version: '1.7.0-alpha.2', integrity: 'sha512-bbb' },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collectPackagesToVerify skips validate-mode files and non-promoted statuses, and clears ambiguous inferredVersion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finalize-allowlist-'));
  try {
    await writeFile(
      join(dir, 'batch-result-dryrun.json'),
      JSON.stringify({
        mode: 'validate',
        version: '9.9.9',
        packages: [
          { name: '@demo/dryrun', version: '9.9.9', integrity: 'sha512-dry', status: 'submitted' },
        ],
      }),
    );
    await writeFile(
      join(dir, 'batch-result-failed.json'),
      JSON.stringify({
        mode: 'submit',
        version: '1.0.0',
        packages: [
          { name: '@demo/validated-only', version: '1.0.0', status: 'validated' },
          { name: '@demo/attempting', version: '1.0.0', status: 'attempting' },
          { name: '@demo/failed', version: '1.0.0', status: 'failed_or_unknown' },
        ],
      }),
    );
    await writeFile(
      join(dir, 'batch-result-ok-1.json'),
      JSON.stringify({
        mode: 'submit',
        version: '1.0.0',
        packages: [{ name: '@demo/ok1', version: '1.0.0', integrity: 'sha512-1', status: 'submitted' }],
      }),
    );
    await writeFile(
      join(dir, 'batch-result-ok-2.json'),
      JSON.stringify({
        mode: 'submit',
        version: '2.0.0',
        packages: [{ name: '@demo/ok2', version: '2.0.0', integrity: 'sha512-2', status: 'reused' }],
      }),
    );

    const { packages, inferredVersion } = await collectPackagesToVerify({
      batchResultPaths: [dir],
    });
    assert.equal(inferredVersion, '');
    assert.deepEqual(packages, [
      { name: '@demo/ok1', version: '1.0.0', integrity: 'sha512-1' },
      { name: '@demo/ok2', version: '2.0.0', integrity: 'sha512-2' },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('waitForPublicVisibility polls until all packages appear with matching integrity', async () => {
  let pollCount = 0;
  let clock = 0;
  const fetcher = async (url, init) => {
    assert.equal(init?.headers?.['cache-control'], 'no-cache');
    assert.equal(init?.headers?.['x-gateway-cache'], 'refresh');
    if (url.includes('%2Fa')) {
      return new Response(
        JSON.stringify({ versions: { '1.7.0-alpha.2': { dist: { integrity: 'sha512-aaa' } } } }),
        { status: 200 },
      );
    }
    pollCount += 1;
    if (pollCount < 2) {
      return new Response(
        JSON.stringify({ versions: { '1.7.0-alpha.1': { dist: { integrity: 'sha512-old' } } } }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({ versions: { '1.7.0-alpha.2': { dist: { integrity: 'sha512-bbb' } } } }),
      { status: 200 },
    );
  };

  const result = await waitForPublicVisibility({
    packages: [
      { name: '@univerjs-pro/a', version: '1.7.0-alpha.2', integrity: 'sha512-aaa' },
      { name: '@univerjs-pro/b', version: '1.7.0-alpha.2', integrity: 'sha512-bbb' },
    ],
    pollIntervalMs: 1000,
    timeoutMs: 10_000,
    fetcher,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    log: () => {},
  });

  assert.equal(result.verifiedCount, 2);
  assert.equal(result.attempts, 2);
  assert.equal(result.elapsedMs, 1000);
});

test('waitForPublicVisibility fails with clear message on timeout', async () => {
  let clock = 0;
  const fetcher = async () =>
    new Response(JSON.stringify({ versions: {} }), { status: 200 });

  await assert.rejects(
    waitForPublicVisibility({
      packages: [{ name: '@univerjs-pro/missing', version: '1.7.0-alpha.2' }],
      pollIntervalMs: 1000,
      timeoutMs: 2000,
      fetcher,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      log: () => {},
    }),
    /Timed out.*@univerjs-pro\/missing@1\.7\.0-alpha\.2/,
  );
});

test('runFinalize verifies public visibility, retires Insider packages, and dispatches downstream repos', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, method: init?.method || 'GET', body: init?.body });
    if (url.startsWith('https://registry.npmjs.org/')) {
      return new Response(
        JSON.stringify({ versions: { '1.7.0-alpha.2': { dist: { integrity: 'sha512-ok' } } } }),
        { status: 200 },
      );
    }
    if (url.startsWith('https://api.github.com/repos/')) {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  let retiredPayload;
  const result = await runFinalize({
    packagesJson: JSON.stringify([
      { name: '@univer-cli/headless-univer', version: '1.7.0-alpha.2', integrity: 'sha512-ok' },
    ]),
    dispatchRepos: ['dream-num/univer-cli-examples'],
    dispatchEventType: 'sdk-public-promoted',
    dispatchVersion: '1.7.0-alpha.2',
    githubToken: 'ghs_test',
    deps: {
      fetcher,
      retire: async ({ packages }) => {
        retiredPayload = packages;
        return { retiredCount: packages.length, alreadyRetiredCount: 0 };
      },
      log: () => {},
    },
  });

  assert.equal(result.verifiedCount, 1);
  assert.equal(result.retiredCount, 1);
  assert.deepEqual(retiredPayload, [{ name: '@univer-cli/headless-univer', version: '1.7.0-alpha.2' }]);
  assert.deepEqual(result.dispatchedRepos, ['dream-num/univer-cli-examples']);
  const dispatchCall = calls.find((c) => c.url.includes('/dispatches'));
  assert.ok(dispatchCall);
  assert.deepEqual(JSON.parse(dispatchCall.body), {
    event_type: 'sdk-public-promoted',
    client_payload: { version: '1.7.0-alpha.2' },
  });
});
