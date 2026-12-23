import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import { buildFootprintObservationDocument, inspectTarballFootprint } from './footprint.mjs';
import { resolveArtifactDownloadUrl, runArtifactIngestFallback } from './ingest-fallback.mjs';
import {
  formatFallbackArtifactName,
  publishPrepackedTarballs,
  verifyPublicDependenciesForCandidate,
} from './publish.mjs';
import { formatBatchPromotionSummary } from '../promote-npm/batch.mjs';

function makeTarEntry(name, contentBuf) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(name.length, 100), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');

  const padLen = (512 - (contentBuf.length % 512)) % 512;
  return Buffer.concat([header, contentBuf, Buffer.alloc(padLen, 0)]);
}

function buildTestTgz(files) {
  const parts = files.map(([name, content]) => makeTarEntry(name, Buffer.from(content)));
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}

test('inspectTarballFootprint extracts compressed/unpacked sizes, file count, and directory totals', () => {
  const tgz = buildTestTgz([
    ['package/package.json', JSON.stringify({ name: 'univer-cli', version: '0.7.4' })],
    ['package/dist/chunks/a.js', 'x'.repeat(4000)],
    ['package/dist/chunks/b.js', 'y'.repeat(2000)],
    ['package/dist/index.js', 'z'.repeat(500)],
  ]);

  const fp = inspectTarballFootprint(tgz);
  assert.equal(fp.packageSizeBytes, tgz.byteLength);
  assert.equal(fp.fileCount, 4);
  assert.ok(fp.unpackedSizeBytes > 6500);
  assert.equal(fp.topDirectories[0].dir, 'dist/chunks');
  assert.equal(fp.topDirectories[0].bytes, 6000);
  assert.equal(fp.largestFiles[0].path, 'dist/chunks/a.js');

  const doc = buildFootprintObservationDocument({
    repo: 'dream-num/univer-cli',
    runId: 123,
    attempt: 1,
    ref: 'refs/heads/main',
    commit: 'a'.repeat(40),
    channel: 'candidate',
    distTag: 'latest',
    transport: 'direct-single-publish',
    packages: [{ name: 'univer-cli', version: '0.7.4', integrity: 'sha512-abc', footprint: fp }],
  });
  assert.equal(doc.schema, 'univer.eval.package-footprint.v1');
  assert.equal(doc.suite, 'package-footprint');
  assert.equal(doc.observations[0].case, 'univer-cli');
});

test('publishPrepackedTarballs retries transient single-package timeout and recovers via matching integrity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-retry-'));
  try {
    const tgzDir = join(root, 'tarballs');
    await mkdir(tgzDir, { recursive: true });
    const manifest = { name: 'univer-cli', version: '0.7.4' };
    const tgz = buildTestTgz([
      ['package/package.json', JSON.stringify(manifest)],
      ['package/dist/index.js', 'console.log("hi");\n'],
    ]);
    const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
    await writeFile(join(tgzDir, 'univer-cli-0.7.4.tgz'), tgz);

    let realPutAttempts = 0;
    const fetcher = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('?dryRun=true')) {
        return new Response(JSON.stringify({ dryRun: true, ok: true }), { status: 200 });
      }
      if (init.method === 'PUT') {
        realPutAttempts += 1;
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      // Idempotent GET check confirms server already committed the exact tarball.
      return new Response(JSON.stringify({ versions: { '0.7.4': { dist: { integrity } } } }), { status: 200 });
    };

    const result = await publishPrepackedTarballs(
      {
        tarballsDir: 'tarballs',
        channel: 'candidate',
        version: '0.7.4',
        workingDirectory: root,
        token: 'oidc-jwt',
        repo: 'dream-num/univer-cli',
        runId: 99,
        attempt: 1,
        ref: 'refs/heads/main',
        commit: 'b'.repeat(40),
        uploadAttempts: 2,
        uploadTimeoutMs: 5000,
        checkPublicDeps: false,
      },
      {
        exec: () => JSON.stringify(manifest),
        fetcher,
      },
    );

    assert.equal(realPutAttempts, 1);
    assert.equal(result.reusedCount, 1);
    assert.equal(result.transport, 'direct-single-publish');

    const fpDoc = JSON.parse(await readFile(result.footprintPath, 'utf8'));
    assert.equal(fpDoc.observations[0].metrics.fileCount, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publishPrepackedTarballs does NOT retry on HTTP 403 policy rejection during preflight', async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-403-'));
  try {
    const tgzDir = join(root, 'tarballs');
    await mkdir(tgzDir, { recursive: true });
    const manifest = { name: 'univer-cli', version: '0.7.4' };
    const tgz = buildTestTgz([['package/package.json', JSON.stringify(manifest)]]);
    await writeFile(join(tgzDir, 'univer-cli-0.7.4.tgz'), tgz);

    let putAttempts = 0;
    const fetcher = async () => {
      putAttempts += 1;
      return new Response('tag already has an active Insider Version', { status: 403 });
    };

    await assert.rejects(
      () =>
        publishPrepackedTarballs(
          {
            tarballsDir: 'tarballs',
            channel: 'candidate',
            version: '0.7.4',
            workingDirectory: root,
            token: 'oidc-jwt',
            repo: 'dream-num/univer-cli',
            runId: 99,
            attempt: 1,
            ref: 'refs/heads/main',
            commit: 'b'.repeat(40),
            uploadAttempts: 2,
            checkPublicDeps: false,
          },
          { exec: () => JSON.stringify(manifest), fetcher },
        ),
      /HTTP 403/u,
    );
    assert.equal(putAttempts, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verifyPublicDependenciesForCandidate blocks Insider-only deps and allows public or same-batch deps', async () => {
  const fetcher = async (url, init) => {
    assert.equal(init?.headers?.['cache-control'], 'no-cache');
    assert.equal(init?.headers?.['x-gateway-cache'], 'refresh');
    if (url.includes('public-dep')) {
      return new Response(JSON.stringify({ versions: { '1.2.3': {} } }), { status: 200 });
    }
    if (url.includes('insider-only-ver')) {
      return new Response(JSON.stringify({ versions: { '1.0.0': {} } }), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };

  // Public dep + same-batch dep -> passes
  await verifyPublicDependenciesForCandidate(
    [
      { name: 'pkg-a', manifest: { dependencies: { 'public-dep': '1.2.3', 'pkg-b': '0.1.0' } } },
      { name: 'pkg-b', manifest: { dependencies: {} } },
    ],
    fetcher,
  );

  // Insider-only exact version -> fails fast
  await assert.rejects(
    () =>
      verifyPublicDependenciesForCandidate(
        [{ name: 'pkg-a', manifest: { dependencies: { 'insider-only-ver': '2.0.0-insiders.1' } } }],
        fetcher,
      ),
    /Candidate release blocked[\s\S]*insider-only-ver@2\.0\.0-insiders\.1/u,
  );
});

test('formatBatchPromotionSummary renders clickable build provenance links for public repos and redacts private repos', () => {
  const result = {
    mode: 'submit',
    packages: [
      {
        name: 'univer-cli',
        version: '0.7.4',
        tag: 'latest',
        status: 'submitted',
        integrity: 'sha512-Chhd1x/D9u/iGoKYm8EltbGoNkB/aJEcalJpQY0pyihtAlDnca/0HbScrSbm4a141fmFrd4LW7veDnI/ilussA==',
      },
    ],
    retirement: { status: 'completed', retiredCount: 1, alreadyRetiredCount: 0 },
  };

  const publicMd = formatBatchPromotionSummary(result, {
    ACTION_SOURCE_REPO: 'dream-num/univer-cli',
    ACTION_SOURCE_RUN_ID: '48758208888',
    ACTION_SOURCE_RUN_ATTEMPT: '1',
    ACTION_SOURCE_COMMIT: '9860dfd111111111111111111111111111111111',
    ACTION_SOURCE_REF: 'refs/heads/main',
    ACTION_REPO_PRIVATE: 'false',
  });
  assert.match(publicMd, /https:\/\/github\.com\/dream-num\/univer-cli\/actions\/runs\/48758208888\/attempts\/1/u);
  assert.match(publicMd, /https:\/\/github\.com\/dream-num\/univer-cli\/commit\/9860dfd111111111111111111111111111111111/u);
  assert.match(publicMd, /https:\/\/www\.npmjs\.com\/package\/univer-cli\/v\/0\.7\.4/u);

  const privateMd = formatBatchPromotionSummary(result, {
    ACTION_SOURCE_REPO: 'dream-num/univer-cli-sdk',
    ACTION_SOURCE_RUN_ID: '999',
    ACTION_SOURCE_COMMIT: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ACTION_REPO_PRIVATE: 'true',
  });
  assert.doesNotMatch(privateMd, /https:\/\/github\.com\/dream-num\/univer-cli-sdk/u);
});

test('publishPrepackedTarballs stages remaining tarballs on PUT timeout and ingest-fallback completes via OIDC + full receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-fallback-'));
  try {
    const tgzDir = join(root, 'tarballs');
    await mkdir(tgzDir, { recursive: true });

    const coreManifest = { name: '@demo/core', version: '0.15.2' };
    const heavyManifest = { name: '@demo/heavy', version: '0.15.2', dependencies: { '@demo/core': '0.15.2' } };
    const appManifest = { name: '@demo/app', version: '0.15.2', dependencies: { '@demo/heavy': '0.15.2' } };

    const coreTgz = buildTestTgz([['package/package.json', JSON.stringify(coreManifest)]]);
    const heavyTgz = buildTestTgz([
      ['package/package.json', JSON.stringify(heavyManifest)],
      ['package/dist/native.node', 'x'.repeat(2048)],
    ]);
    const appTgz = buildTestTgz([['package/package.json', JSON.stringify(appManifest)]]);

    const corePath = join(tgzDir, '01-core.tgz');
    const heavyPath = join(tgzDir, '02-heavy.tgz');
    const appPath = join(tgzDir, '03-app.tgz');
    await writeFile(corePath, coreTgz);
    await writeFile(heavyPath, heavyTgz);
    await writeFile(appPath, appTgz);

    const manifests = new Map([
      [corePath, JSON.stringify(coreManifest)],
      [heavyPath, JSON.stringify(heavyManifest)],
      [appPath, JSON.stringify(appManifest)],
    ]);

    let heavyPutAttempts = 0;
    const publishResult = await publishPrepackedTarballs(
      {
        tarballsDir: 'tarballs',
        channel: 'candidate',
        version: '0.15.2',
        unit: 'exchange-node',
        workingDirectory: root,
        token: 'oidc-jwt-step1',
        repo: 'dream-num/univer-rs',
        runId: 505,
        attempt: 1,
        ref: 'refs/heads/main',
        commit: 'c'.repeat(40),
        uploadAttempts: 2,
        uploadTimeoutMs: 5000,
        enablePullFallback: true,
        checkPublicDeps: false,
      },
      {
        exec: (_cmd, args) => manifests.get(args[1]),
        fetcher: async (url, init) => {
          if (init.method === 'PUT' && url.endsWith('?dryRun=true')) {
            return new Response(JSON.stringify({ dryRun: true, ok: true }), { status: 200 });
          }
          if (init.method === 'PUT' && url.includes('%40demo%2Fcore')) {
            return new Response(JSON.stringify({ ok: true }), { status: 201 });
          }
          if (init.method === 'PUT' && url.includes('%40demo%2Fheavy')) {
            heavyPutAttempts += 1;
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            throw err;
          }
          if (init.method === 'GET') {
            return new Response('Not Found', { status: 404 });
          }
          throw new Error(`Unexpected request: ${init.method} ${url}`);
        },
      },
    );

    assert.equal(heavyPutAttempts, 2);
    assert.equal(publishResult.fallbackNeeded, true);
    assert.equal(publishResult.transport, 'artifact-pull-fallback');
    assert.equal(publishResult.fallbackArtifactName, 'insider-fallback-505-1-exchange-node');
    assert.equal(formatFallbackArtifactName(505, 1), 'insider-fallback-505-1');
    assert.deepEqual(
      publishResult.fallbackPackages.map((p) => p.name),
      ['@demo/heavy', '@demo/app'],
    );
    // Receipt must not exist on disk yet before ingest completes.
    await assert.rejects(() => access(publishResult.receiptPath));
    // Staged tarballs exist in unit-scoped fallbackDir.
    await access(join(publishResult.fallbackDir, '02-heavy.tgz'));
    await access(join(publishResult.fallbackDir, '03-app.tgz'));

    const signedDownloadUrl = 'https://pipelinesghubeus1.actions.githubusercontent.com/artifact-download-token';
    let ingestRequest;
    const ingestResult = await runArtifactIngestFallback(
      {
        planPath: publishResult.fallbackPlanPath,
        artifactId: '987654321',
        githubToken: 'ghs_short_lived_token',
        insiderToken: 'oidc-jwt-step2',
        repo: 'dream-num/univer-rs',
      },
      {
        fetcher: async (url, init) => {
          if (url === 'https://api.github.com/repos/dream-num/univer-rs/actions/artifacts/987654321/zip') {
            assert.equal(init.redirect, 'manual');
            assert.equal(init.headers.authorization, 'Bearer ghs_short_lived_token');
            return new Response(null, { status: 302, headers: { location: signedDownloadUrl } });
          }
          if (url === 'https://insider-npm-registry.univer.work/-/insider/v1/ingest-artifact') {
            assert.equal(init.method, 'POST');
            assert.equal(init.headers.authorization, 'Bearer oidc-jwt-step2');
            ingestRequest = JSON.parse(init.body);
            return new Response(
              JSON.stringify({
                ok: true,
                success: true,
                ingested: ingestRequest.packages.map((p) => ({
                  name: p.name,
                  version: p.version,
                  distTag: p.distTag,
                  integrity: p.integrity,
                })),
              }),
              { status: 201 },
            );
          }
          throw new Error(`Unexpected ingest fetch: ${url}`);
        },
      },
    );

    assert.equal(ingestResult.transport, 'artifact-pull-fallback');
    assert.equal(ingestRequest.packages.length, 2);
    assert.deepEqual(
      ingestRequest.packages.map((p) => ({
        name: p.name,
        version: p.version,
        distTag: p.distTag,
        archiveFormat: p.archiveFormat,
        tarballFileName: p.tarballFileName,
        downloadUrl: p.downloadUrl,
      })),
      [
        {
          name: '@demo/heavy',
          version: '0.15.2',
          distTag: 'latest',
          archiveFormat: 'zip',
          tarballFileName: '02-heavy.tgz',
          downloadUrl: signedDownloadUrl,
        },
        {
          name: '@demo/app',
          version: '0.15.2',
          distTag: 'latest',
          archiveFormat: 'zip',
          tarballFileName: '03-app.tgz',
          downloadUrl: signedDownloadUrl,
        },
      ],
    );

    // Complete Schema 1 receipt written with all 3 packages (strict 7-key contract).
    const writtenReceipt = JSON.parse(await readFile(publishResult.receiptPath, 'utf8'));
    assert.deepEqual(Object.keys(writtenReceipt).sort(), [
      'attempt',
      'commit',
      'packages',
      'ref',
      'repo',
      'runId',
      'schema',
    ]);
    assert.deepEqual(
      writtenReceipt.packages.map((p) => p.name),
      ['@demo/core', '@demo/heavy', '@demo/app'],
    );

    // Footprint observation written with artifact-pull-fallback transport and all 3 packages.
    const writtenFootprint = JSON.parse(await readFile(publishResult.footprintPath, 'utf8'));
    assert.equal(writtenFootprint.transport, 'artifact-pull-fallback');
    assert.deepEqual(
      writtenFootprint.observations.map((o) => o.case),
      ['@demo/core', '@demo/heavy', '@demo/app'],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publishPrepackedTarballs throws transient PUT timeout when enablePullFallback is false', async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-no-fallback-'));
  try {
    const tgzDir = join(root, 'tarballs');
    await mkdir(tgzDir, { recursive: true });
    const manifest = { name: '@demo/heavy', version: '1.0.0' };
    const tgzPath = join(tgzDir, 'heavy.tgz');
    await writeFile(tgzPath, buildTestTgz([['package/package.json', JSON.stringify(manifest)]]));

    await assert.rejects(
      () =>
        publishPrepackedTarballs(
          {
            tarballsDir: 'tarballs',
            channel: 'candidate',
            version: '1.0.0',
            workingDirectory: root,
            token: 'oidc-jwt',
            repo: 'dream-num/univer-rs',
            runId: 101,
            attempt: 1,
            ref: 'refs/heads/main',
            commit: 'd'.repeat(40),
            uploadAttempts: 1,
            enablePullFallback: false,
            checkPublicDeps: false,
          },
          {
            exec: () => JSON.stringify(manifest),
            fetcher: async (url, init) => {
              if (init.method === 'PUT' && url.endsWith('?dryRun=true')) {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }
              if (init.method === 'PUT') {
                const err = new Error('The operation was aborted due to timeout');
                err.name = 'TimeoutError';
                throw err;
              }
              return new Response('Not Found', { status: 404 });
            },
          },
        ),
      /timeout/iu,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveArtifactDownloadUrl rejects non-https redirects and non-numeric artifact IDs', async () => {
  await assert.rejects(
    () =>
      resolveArtifactDownloadUrl({
        repo: 'dream-num/univer-rs',
        artifactId: 'not-a-number',
        githubToken: 'tok',
      }),
    /Invalid artifact ID/u,
  );
  await assert.rejects(
    () =>
      resolveArtifactDownloadUrl(
        {
          repo: 'dream-num/univer-rs',
          artifactId: '12345',
          githubToken: 'tok',
        },
        async () => new Response(null, { status: 302, headers: { location: 'http://insecure.invalid/a.zip' } }),
      ),
    /missing https location header/u,
  );
});
