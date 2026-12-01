import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {parsePackageDirs, publishInsiderBatch, resolveChannelAndDistTag} from './publish.mjs';

const COMMIT = 'a'.repeat(40);

test('resolveChannelAndDistTag enforces branch and SemVer rules per channel', () => {
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'candidate', version: '1.2.3', ref: 'refs/heads/main'}),
    {mode: 'assert', distTag: 'latest'},
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'candidate', version: '1.2.3-rc.1', ref: 'refs/heads/release/1.2.3'}),
    {mode: 'assert', distTag: 'rc'},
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
    {mode: 'override', distTag: 'insiders'},
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'insiders', version: '1.2.3-insiders.1', ref: 'refs/heads/feat/x'}),
    /must run from refs\/heads\/main/,
  );
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'dev', version: '1.2.3-dev.feat', ref: 'refs/heads/feat/x'}),
    {mode: 'override', distTag: 'dev'},
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'dev', version: '1.2.3-dev.feat', ref: 'refs/heads/main'}),
    /must run from a feature branch/,
  );
});

test('parsePackageDirs rejects duplicates and path traversal', () => {
  assert.deepEqual(parsePackageDirs('packages/a,\n packages/b '), ['packages/a', 'packages/b']);
  assert.throws(() => parsePackageDirs('../escape'), /clean relative path/);
  assert.throws(() => parsePackageDirs('packages/a,packages/a'), /Duplicate package directory/);
});

test('candidate mode asserts exact package.json versions, computes SHA-512, publishes to Insider, and writes Schema 1 receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-insider-test-'));
  try {
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await mkdir(join(dir, 'packages/b'), {recursive: true});
    await writeFile(join(dir, 'packages/a/package.json'), JSON.stringify({name: '@univerkit/a', version: '1.0.0-rc.1'}));
    await writeFile(join(dir, 'packages/b/package.json'), JSON.stringify({name: '@univerkit/b', version: '1.0.0-rc.1'}));

    const calls = [];
    const fakeTarballs = {
      '@univerkit/a': Buffer.from('tarball-bytes-a'),
      '@univerkit/b': Buffer.from('tarball-bytes-b'),
    };
    const exec = (cmd, args, opts) => {
      calls.push({cmd, args, cwd: opts.cwd, npmrc: opts.env?.NPM_CONFIG_USERCONFIG});
      if (cmd === 'pnpm' && args[0] === 'pack') {
        const dest = args[args.indexOf('--pack-destination') + 1];
        const pkgName = opts.cwd.endsWith('/a') ? '@univerkit/a' : '@univerkit/b';
        const outFile = join(dest, `${pkgName.replace('/', '-').replace('@', '')}.tgz`);
        // Synchronous write using node:fs is fine in test mock, or write via child? Use writeFileSync.
        return outFile;
      }
      return '';
    };
    const {writeFileSync} = await import('node:fs');
    const mockExec = (cmd, args, opts) => {
      calls.push({cmd, args, cwd: opts.cwd});
      if (cmd === 'pnpm' && args[0] === 'pack') {
        const dest = args[args.indexOf('--pack-destination') + 1];
        const pkgName = opts.cwd.endsWith('/a') ? '@univerkit/a' : '@univerkit/b';
        writeFileSync(join(dest, 'pkg.tgz'), fakeTarballs[pkgName]);
      }
      return '';
    };

    const result = await publishInsiderBatch({
      packageDirs: 'packages/a,packages/b',
      channel: 'candidate',
      version: '1.0.0-rc.1',
      workingDirectory: dir,
      token: 'synthetic-insider-token',
      repo: 'dream-num/univerkit',
      runId: 42,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: COMMIT,
    }, {exec: mockExec});

    assert.equal(result.distTag, 'rc');
    assert.equal(result.receipt.schema, 1);
    assert.equal(result.receipt.repo, 'dream-num/univerkit');
    assert.equal(result.receipt.runId, 42);
    assert.equal(result.receipt.attempt, 1);
    assert.equal(result.receipt.ref, 'refs/heads/main');
    assert.equal(result.receipt.commit, COMMIT);
    assert.deepEqual(result.receipt.packages, [
      {
        name: '@univerkit/a',
        version: '1.0.0-rc.1',
        integrity: 'sha512-' + createHash('sha512').update(fakeTarballs['@univerkit/a']).digest('base64'),
      },
      {
        name: '@univerkit/b',
        version: '1.0.0-rc.1',
        integrity: 'sha512-' + createHash('sha512').update(fakeTarballs['@univerkit/b']).digest('base64'),
      },
    ]);

    const publishCalls = calls.filter(c => c.cmd === 'npm' && c.args[0] === 'publish');
    assert.equal(publishCalls.length, 2);
    assert.ok(publishCalls[0].args.includes('https://insider-npm-registry.univer.work/'));
    assert.ok(publishCalls[0].args.includes('rc'));

    const written = JSON.parse(await readFile(result.receiptPath, 'utf8'));
    assert.deepEqual(written, result.receipt);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('candidate mode fails closed on package.json version mismatch without publishing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-insider-mismatch-'));
  try {
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await writeFile(join(dir, 'packages/a/package.json'), JSON.stringify({name: '@univerkit/a', version: '0.9.0'}));
    let called = false;
    await assert.rejects(
      () => publishInsiderBatch({
        packageDirs: 'packages/a',
        channel: 'candidate',
        version: '1.0.0',
        workingDirectory: dir,
        token: 'synthetic-token',
        repo: 'dream-num/univerkit',
        runId: 10,
        attempt: 1,
        ref: 'refs/heads/main',
        commit: COMMIT,
      }, {exec: () => { called = true; }}),
      /Version mismatch/,
    );
    assert.equal(called, false);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('snapshot mode overrides package.json during pack and restores original file afterwards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-insider-snapshot-'));
  try {
    const pkgPath = join(dir, 'packages/a/package.json');
    const originalText = '{\n  "name": "@univerkit/a",\n  "version": "1.0.0-rc.1"\n}\n';
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await writeFile(pkgPath, originalText);

    const {readFileSync, writeFileSync} = await import('node:fs');
    let seenVersionDuringPack = '';
    const mockExec = (cmd, args, opts) => {
      if (cmd === 'pnpm' && args[0] === 'pack') {
        seenVersionDuringPack = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
        const dest = args[args.indexOf('--pack-destination') + 1];
        writeFileSync(join(dest, 'pkg.tgz'), Buffer.from('snapshot-bytes'));
      }
    };

    const result = await publishInsiderBatch({
      packageDirs: 'packages/a',
      channel: 'insiders',
      version: '1.0.0-insiders.20261201',
      workingDirectory: dir,
      token: 'synthetic-token',
      repo: 'dream-num/univerkit',
      runId: 77,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: COMMIT,
    }, {exec: mockExec});

    assert.equal(seenVersionDuringPack, '1.0.0-insiders.20261201');
    assert.equal(result.distTag, 'insiders');
    assert.equal(await readFile(pkgPath, 'utf8'), originalText);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
