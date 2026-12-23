import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
  formatReceiptArtifactName,
  normalizeReleaseUnit,
  publishPrepackedTarballs,
  resolveChannelAndDistTag,
  resolveCheckedOutCommit,
  resolvePublishToken,
} from './publish.mjs';

const COMMIT = 'a'.repeat(40);

test('resolveChannelAndDistTag enforces branch and SemVer rules per channel', () => {
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'candidate', version: '1.2.3', ref: 'refs/heads/main'}),
    {channel: 'candidate', distTag: 'latest'},
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'candidate', version: '0.15.2', ref: 'refs/heads/release/0.15'}),
    {channel: 'candidate', distTag: 'release-0.15'},
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'candidate', version: '0.15.2', ref: 'refs/heads/release/core/0.15'}),
    {channel: 'candidate', distTag: 'release-core-0.15'},
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'candidate', version: '1.2.3-rc.1', ref: 'refs/heads/release/1.2.3'}),
    {channel: 'candidate', distTag: 'rc'},
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'candidate', version: '1.2.3-alpha.1', ref: 'refs/heads/main'}),
    {channel: 'candidate', distTag: 'alpha'},
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'candidate', version: '1.2.3-insiders.1', ref: 'refs/heads/main'}),
    /Invalid candidate version/,
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'candidate', version: '1.2.3', ref: 'refs/heads/feat/x'}),
    /must run from refs\/heads\/main or refs\/heads\/release/,
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'insiders', version: '1.2.3-insiders.20261201', ref: 'refs/heads/main'}),
    {channel: 'insiders', distTag: 'insiders'},
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'insiders', version: '1.2.3-insiders.1', ref: 'refs/heads/next'}),
    /must run from refs\/heads\/main/,
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'insiders', version: '1.2.3-insiders.1', ref: 'refs/heads/feat/x'}),
    /must run from refs\/heads\/main/,
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'dev', version: '1.2.3-dev.feat', ref: 'refs/heads/feat/x'}),
    {channel: 'dev', distTag: 'dev'},
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'dev', version: '1.2.3-dev.feat', ref: 'refs/heads/main'}),
    /must run from a feature branch/,
  );
});

test('resolveChannelAndDistTag infers channel from version when channel is omitted and rejects invalid explicit channel', () => {
  assert.deepEqual(
    resolveChannelAndDistTag({channel: '', version: '0.1.0', ref: 'refs/heads/main'}),
    {channel: 'candidate', distTag: 'latest'},
  );
  assert.deepEqual(
    resolveChannelAndDistTag({version: '0.1.0-rc.1', ref: 'refs/heads/release/0.1'}),
    {channel: 'candidate', distTag: 'rc'},
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: '  ', version: '0.1.0-insiders.20261223', ref: 'refs/heads/main'}),
    {channel: 'insiders', distTag: 'insiders'},
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: '', version: '0.1.0-dev.feat', ref: 'refs/heads/feat/cli'}),
    {channel: 'dev', distTag: 'dev'},
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: '', version: '0.1.0-dev.feat', ref: 'refs/heads/main'}),
    /must run from a feature branch/,
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: '', version: '0.1.0-canary.1', ref: 'refs/heads/main'}),
    /Cannot infer release channel/,
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'latest', version: '0.1.0', ref: 'refs/heads/main'}),
    /Unsupported channel "latest"/,
  );
});

test('resolvePublishToken requires GitHub Actions OIDC and ignores static INSIDER_TOKEN', async () => {
  await assert.rejects(
    () => resolvePublishToken({INSIDER_TOKEN: 'static-secret'}),
    /GitHub Actions OIDC \(id-token: write\) is required/,
  );

  let seenUrl = '';
  const token = await resolvePublishToken(
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token',
    },
    async (url) => {
      seenUrl = url;
      return new Response(JSON.stringify({value: 'oidc-jwt-value'}), {status: 200});
    },
  );
  assert.equal(token, 'oidc-jwt-value');
  assert.match(seenUrl, /audience=https%3A%2F%2Finsider-npm-registry\.univer\.work/u);
});

test('publishPrepackedTarballs runs metadata dryRun preflight, then publishes topologically via per-package PUT and writes receipt + footprint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-prepacked-'));
  try {
    const tarballsDir = join(dir, '.release/tarballs');
    await mkdir(tarballsDir, {recursive: true});
    const appTgz = join(tarballsDir, '01-app.tgz');
    const coreTgz = join(tarballsDir, '02-core.tgz');
    const appBytes = Buffer.from('fake-app-tgz-bytes');
    const coreBytes = Buffer.from('fake-core-tgz-bytes');
    await writeFile(appTgz, appBytes);
    await writeFile(coreTgz, coreBytes);

    const manifests = new Map([
      [appTgz, JSON.stringify({name: '@demo/app', version: '1.7.0-alpha.1', dependencies: {'@demo/core': '1.7.0-alpha.1'}})],
      [coreTgz, JSON.stringify({name: '@demo/core', version: '1.7.0-alpha.1'})],
    ]);
    const preflightRequests = [];
    const publishRequests = [];

    const result = await publishPrepackedTarballs({
      tarballsDir: '.release/tarballs',
      channel: 'candidate',
      version: '1.7.0-alpha.1',
      workingDirectory: dir,
      token: 'oidc-token',
      repo: 'dream-num/univer-cli-sdk',
      runId: '42',
      attempt: '1',
      ref: 'refs/heads/main',
      commit: COMMIT,
      checkPublicDeps: false,
    }, {
      exec(cmd, args) {
        if (cmd === 'tar') {
          return manifests.get(args[1]);
        }
        throw Error(`Unexpected command: ${cmd}`);
      },
      async fetcher(url, options) {
        const body = JSON.parse(options.body);
        if (url.endsWith('?dryRun=true')) {
          preflightRequests.push({url, method: options.method, headers: options.headers, body});
          return new Response(JSON.stringify({dryRun: true, ok: true}), {status: 200});
        }
        publishRequests.push({url, method: options.method, headers: options.headers, body});
        return new Response(JSON.stringify({ok: 'published'}), {status: 201});
      },
    });

    assert.equal(result.distTag, 'alpha');
    assert.equal(result.transport, 'direct-single-publish');

    // Phase 1: metadata-only dryRun preflight (no _attachments)
    assert.equal(preflightRequests.length, 2);
    for (const req of preflightRequests) {
      assert.equal(req.method, 'PUT');
      assert.equal(req.headers.authorization, 'Bearer oidc-token');
      assert.equal(req.body._attachments, undefined);
    }

    // Phase 2: topological per-package PUT /<package>
    assert.deepEqual(
      publishRequests.map(r => r.url),
      [
        'https://insider-npm-registry.univer.work/%40demo%2Fcore',
        'https://insider-npm-registry.univer.work/%40demo%2Fapp',
      ],
    );
    assert.equal(publishRequests[0].body['dist-tags'].alpha, '1.7.0-alpha.1');
    assert.equal(
      publishRequests[0].body._attachments['core-1.7.0-alpha.1.tgz'].data,
      coreBytes.toString('base64'),
    );

    assert.equal(result.receipt.schema, 1);
    assert.equal(result.receipt.packages.length, 2);
    assert.equal(result.receipt.packages[0].name, '@demo/core');
    assert.equal(result.receipt.packages[0].integrity, 'sha512-' + createHash('sha512').update(coreBytes).digest('base64'));
    assert.equal(result.receipt.packages[1].name, '@demo/app');
    assert.equal(result.receipt.packages[1].integrity, 'sha512-' + createHash('sha512').update(appBytes).digest('base64'));
    const writtenReceipt = JSON.parse(await readFile(result.receiptPath, 'utf8'));
    assert.deepEqual(writtenReceipt, result.receipt);
    const writtenFootprint = JSON.parse(await readFile(result.footprintPath, 'utf8'));
    assert.equal(writtenFootprint.transport, 'direct-single-publish');
    assert.equal(writtenFootprint.observations.length, 2);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('publishPrepackedTarballs aborts before any real write when preflight fails for any package', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-preflight-block-'));
  try {
    const tarballsDir = join(dir, '.release/tarballs');
    await mkdir(tarballsDir, {recursive: true});
    const coreTgz = join(tarballsDir, '01-core.tgz');
    const appTgz = join(tarballsDir, '02-app.tgz');
    await writeFile(coreTgz, Buffer.from('core-bytes'));
    await writeFile(appTgz, Buffer.from('app-bytes'));

    const manifests = new Map([
      [coreTgz, JSON.stringify({name: '@demo/core', version: '1.0.0'})],
      [appTgz, JSON.stringify({name: '@demo/app', version: '1.0.0', dependencies: {'@demo/core': '0.9.0'}})],
    ]);
    let realPutCount = 0;

    await assert.rejects(
      () => publishPrepackedTarballs({
        tarballsDir: '.release/tarballs',
        channel: 'candidate',
        version: '1.0.0',
        workingDirectory: dir,
        token: 'oidc-token',
        repo: 'dream-num/univer-cli-sdk',
        runId: '42',
        attempt: '1',
        ref: 'refs/heads/main',
        commit: COMMIT,
        checkPublicDeps: false,
      }, {
        exec: (_cmd, args) => manifests.get(args[1]),
        async fetcher(url, options) {
          if (options.method === 'PUT' && url.endsWith('?dryRun=true')) {
            if (url.includes('%40demo%2Fapp')) {
              return new Response('Dependency version cohort rejected @demo/app@1.0.0', {status: 409});
            }
            return new Response(JSON.stringify({dryRun: true, ok: true}), {status: 200});
          }
          if (options.method === 'GET') {
            return new Response('Not Found', {status: 404});
          }
          realPutCount += 1;
          return new Response(JSON.stringify({ok: true}), {status: 201});
        },
      }),
      /Preflight failed for @demo\/app@1\.0\.0 with HTTP 409/u,
    );
    assert.equal(realPutCount, 0);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('publishPrepackedTarballs idempotently skips packages already published with matching SHA-512 and rejects mismatched SHA-512', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-idempotent-'));
  try {
    const tarballsDir = join(dir, '.release/tarballs');
    await mkdir(tarballsDir, {recursive: true});
    const coreTgz = join(tarballsDir, '01-core.tgz');
    const appTgz = join(tarballsDir, '02-app.tgz');
    const coreBytes = Buffer.from('core-bytes');
    const appBytes = Buffer.from('app-bytes');
    const coreIntegrity = 'sha512-' + createHash('sha512').update(coreBytes).digest('base64');
    await writeFile(coreTgz, coreBytes);
    await writeFile(appTgz, appBytes);

    const manifests = new Map([
      [coreTgz, JSON.stringify({name: '@demo/core', version: '1.0.0'})],
      [appTgz, JSON.stringify({name: '@demo/app', version: '1.0.0', dependencies: {'@demo/core': '1.0.0'}})],
    ]);

    const realPuts = [];
    const result = await publishPrepackedTarballs({
      tarballsDir: '.release/tarballs',
      channel: 'candidate',
      version: '1.0.0',
      workingDirectory: dir,
      token: 'oidc-token',
      repo: 'dream-num/univer-cli-sdk',
      runId: '42',
      attempt: '2',
      ref: 'refs/heads/main',
      commit: COMMIT,
      checkPublicDeps: false,
    }, {
      exec: (_cmd, args) => manifests.get(args[1]),
      async fetcher(url, options) {
        if (options.method === 'PUT' && url.endsWith('?dryRun=true')) {
          if (url.includes('%40demo%2Fcore')) {
            return new Response('already exists', {status: 409});
          }
          return new Response(JSON.stringify({dryRun: true, ok: true}), {status: 200});
        }
        if (options.method === 'GET' && url.includes('%40demo%2Fcore')) {
          return new Response(JSON.stringify({
            versions: {'1.0.0': {dist: {integrity: coreIntegrity}}},
          }), {status: 200});
        }
        realPuts.push(url);
        return new Response(JSON.stringify({ok: true}), {status: 201});
      },
    });

    assert.equal(result.reusedCount, 1);
    assert.deepEqual(realPuts, ['https://insider-npm-registry.univer.work/%40demo%2Fapp']);
    assert.equal(result.receipt.packages.length, 2);

    // Mismatched integrity on 409 must fail closed before any write.
    let mismatchRealPuts = 0;
    await assert.rejects(
      () => publishPrepackedTarballs({
        tarballsDir: '.release/tarballs',
        channel: 'candidate',
        version: '1.0.0',
        workingDirectory: dir,
        token: 'oidc-token',
        repo: 'dream-num/univer-cli-sdk',
        runId: '42',
        attempt: '2',
        ref: 'refs/heads/main',
        commit: COMMIT,
        checkPublicDeps: false,
      }, {
        exec: (_cmd, args) => manifests.get(args[1]),
        async fetcher(url, options) {
          if (options.method === 'PUT' && url.endsWith('?dryRun=true')) {
            return new Response('already exists', {status: 409});
          }
          if (options.method === 'GET') {
            return new Response(JSON.stringify({
              versions: {'1.0.0': {dist: {integrity: 'sha512-different'}}},
            }), {status: 200});
          }
          mismatchRealPuts += 1;
          return new Response(JSON.stringify({ok: true}), {status: 201});
        },
      }),
      /different integrity/u,
    );
    assert.equal(mismatchRealPuts, 0);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('publishPrepackedTarballs fails closed on tarball version mismatch without calling registry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-prepacked-mismatch-'));
  try {
    const tarballsDir = join(dir, '.release/tarballs');
    await mkdir(tarballsDir, {recursive: true});
    const tgz = join(tarballsDir, 'pkg.tgz');
    await writeFile(tgz, Buffer.from('fake-tgz'));
    let fetchCalled = false;

    await assert.rejects(
      () => publishPrepackedTarballs({
        tarballsDir: '.release/tarballs',
        channel: 'candidate',
        version: '1.7.0-alpha.1',
        workingDirectory: dir,
        token: 'oidc-token',
        repo: 'dream-num/univer-cli-sdk',
        runId: '42',
        attempt: '1',
        ref: 'refs/heads/main',
        commit: COMMIT,
        checkPublicDeps: false,
      }, {
        exec(cmd) {
          if (cmd === 'tar') return JSON.stringify({name: '@demo/core', version: '1.7.0-alpha.0'});
          throw Error(`Unexpected command: ${cmd}`);
        },
        async fetcher() {
          fetchCalled = true;
          return new Response('', {status: 201});
        },
      }),
      /Version mismatch in pkg\.tgz/,
    );
    assert.equal(fetchCalled, false);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('B2: formatReceiptArtifactName and unit option produce collision-free artifact names and isolated receipt dirs', async () => {
  assert.equal(formatReceiptArtifactName('1.2.3'), 'insider-release-v1-1.2.3');
  assert.equal(formatReceiptArtifactName('1.2.3', 'exchange-node'), 'insider-release-v1-1.2.3-exchange-node');
  assert.equal(normalizeReleaseUnit('  wasm_v1  '), 'wasm_v1');
  assert.throws(() => normalizeReleaseUnit('../bad'), /Invalid release unit/);
  assert.throws(() => normalizeReleaseUnit('has/slash'), /Invalid release unit/);

  const dir = await mkdtemp(join(tmpdir(), 'publish-unit-'));
  try {
    const tarballsDir = join(dir, '.release/tarballs');
    await mkdir(tarballsDir, {recursive: true});
    const tgz = join(tarballsDir, 'pkg.tgz');
    await writeFile(tgz, Buffer.from('unit-pkg-bytes'));
    const result = await publishPrepackedTarballs({
      tarballsDir: '.release/tarballs',
      channel: 'candidate',
      version: '0.15.2',
      unit: 'exchange-node',
      workingDirectory: dir,
      token: 'oidc-token',
      repo: 'dream-num/univer-rs',
      runId: '501',
      attempt: '1',
      ref: 'refs/heads/release/core/0.15',
      commit: COMMIT,
      checkPublicDeps: false,
    }, {
      exec() {
        return JSON.stringify({name: '@univerjs-pro/exchange-node', version: '0.15.2'});
      },
      async fetcher() {
        return new Response(JSON.stringify({ok: true}), {status: 200});
      },
    });
    assert.equal(result.distTag, 'release-core-0.15');
    assert.equal(result.receiptArtifactName, 'insider-release-v1-0.15.2-exchange-node');
    assert.equal(result.receiptDir, join(dir, '.release', 'receipt', 'exchange-node'));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('resolveCheckedOutCommit prefers checked-out git HEAD over event fallback SHA', () => {
  const realHead = 'b'.repeat(40);
  const eventSha = 'c'.repeat(40);
  assert.equal(
    resolveCheckedOutCommit('.', eventSha, () => `${realHead}\n`),
    realHead,
  );
  assert.equal(
    resolveCheckedOutCommit('.', eventSha, () => {
      throw new Error('not a git repo');
    }),
    eventSha,
  );
  assert.equal(
    resolveCheckedOutCommit('.', eventSha, () => 'invalid-sha'),
    eventSha,
  );
});
