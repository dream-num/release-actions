import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import { buildFootprintObservationDocument, inspectTarballFootprint } from './footprint.mjs';
import { runArtifactIngestFallback } from './ingest-fallback.mjs';
import { publishPrepackedTarballs } from './publish.mjs';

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
    transport: 'direct-batch-publish',
    packages: [{ name: 'univer-cli', version: '0.7.4', integrity: 'sha512-abc', footprint: fp }],
  });
  assert.equal(doc.schema, 'univer.eval.package-footprint.v1');
  assert.equal(doc.suite, 'package-footprint');
  assert.equal(doc.observations[0].case, 'univer-cli');
});

test('publishPrepackedTarballs retries transient timeout and stages pull fallback when exhausted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-fallback-'));
  try {
    const tgzDir = join(root, 'tarballs');
    await mkdir(tgzDir, { recursive: true });
    const manifest = { name: 'univer-cli', version: '0.7.4' };
    const tgz = buildTestTgz([
      ['package/package.json', JSON.stringify(manifest)],
      ['package/dist/index.js', 'console.log("hi");\n'],
    ]);
    await writeFile(join(tgzDir, 'univer-cli-0.7.4.tgz'), tgz);

    let putAttempts = 0;
    const fetcher = async (url, init) => {
      if (init.method === 'PUT') {
        putAttempts += 1;
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      // Idempotent GET check returns 404 (not published yet)
      return new Response('Not Found', { status: 404 });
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
        enablePullFallback: true,
      },
      {
        exec: () => JSON.stringify(manifest),
        fetcher,
      },
    );

    assert.equal(putAttempts, 2);
    assert.equal(result.fallbackNeeded, true);
    assert.equal(result.transport, 'artifact-pull-fallback');

    const plan = JSON.parse(await readFile(join(result.fallbackDir, 'fallback-plan.json'), 'utf8'));
    assert.equal(plan.packages[0].name, 'univer-cli');
    assert.equal(plan.packages[0].tarballFileName, 'univer-cli-0.7.4.tgz');

    const fpDoc = JSON.parse(await readFile(result.footprintPath, 'utf8'));
    assert.equal(fpDoc.observations[0].metrics.fileCount, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publishPrepackedTarballs does NOT fall back on HTTP 403 policy rejection', async () => {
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
            enablePullFallback: true,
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

test('runArtifactIngestFallback resolves 302 artifact URL and calls Insider ingest-artifact endpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ingest-fallback-'));
  try {
    const integrity = `sha512-${createHash('sha512').update('demo').digest('base64')}`;
    const planPath = join(root, 'fallback-plan.json');
    await writeFile(
      planPath,
      JSON.stringify({
        schema: 1,
        repo: 'dream-num/univer-cli',
        runId: 99,
        attempt: 1,
        ref: 'refs/heads/main',
        commit: 'c'.repeat(40),
        channel: 'candidate',
        distTag: 'latest',
        packages: [
          {
            name: 'univer-cli',
            version: '0.7.4',
            integrity,
            tarballFileName: 'univer-cli-0.7.4.tgz',
          },
        ],
      }),
    );

    const calls = [];
    const fetcher = async (url, init) => {
      calls.push({ url, method: init.method, body: init.body });
      if (url.includes('/actions/artifacts/555/zip')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://productionresultssa12.blob.core.windows.net/test.zip?sig=ok' },
        });
      }
      if (url.includes('/-/insider/v1/ingest-artifact')) {
        return new Response(JSON.stringify({ ok: true, success: true }), { status: 201 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await runArtifactIngestFallback(
      {
        planPath,
        artifactId: '555',
        githubToken: 'ghs_test',
        insiderToken: 'oidc-jwt',
        repo: 'dream-num/univer-cli',
      },
      { fetcher },
    );

    assert.equal(res.result.ok, true);
    assert.equal(calls.length, 2);
    const ingestBody = JSON.parse(calls[1].body);
    assert.equal(
      ingestBody.packages[0].downloadUrl,
      'https://productionresultssa12.blob.core.windows.net/test.zip?sig=ok',
    );
    assert.equal(ingestBody.packages[0].archiveFormat, 'zip');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
