import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {parsePackageDirs, publishConfiguredUnits, publishInsiderBatch, publishPrepackedTarballs, resolveChannelAndDistTag} from './publish.mjs';
import {loadReleaseUnits} from './units.mjs';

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
  assert.deepEqual(
    resolveChannelAndDistTag({channel: 'insiders', version: '1.2.3-insiders.20261201', ref: 'refs/heads/next'}),
    {mode: 'override', distTag: 'insiders'},
  );
  assert.throws(
    () => resolveChannelAndDistTag({channel: 'insiders', version: '1.2.3-insiders.1', ref: 'refs/heads/feat/x'}),
    /must run from refs\/heads\/main or refs\/heads\/next/,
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

test('loadReleaseUnits parses flat config, ignores private packages, and fails closed on unassigned public packages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'release-units-test-'));
  try {
    await mkdir(join(dir, '.github'), {recursive: true});
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await mkdir(join(dir, 'packages/b'), {recursive: true});
    await mkdir(join(dir, 'packages/internal'), {recursive: true});
    await writeFile(join(dir, 'packages/a/package.json'), JSON.stringify({name: '@demo/a', version: '1.0.0'}));
    await writeFile(join(dir, 'packages/b/package.json'), JSON.stringify({name: '@demo/b', version: '1.0.0'}));
    await writeFile(join(dir, 'packages/internal/package.json'), JSON.stringify({name: '@demo/internal', private: true}));
    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      core_kit: ['packages/a', 'packages/b'],
    }));

    const units = await loadReleaseUnits(dir, '.github/release-units.json');
    assert.deepEqual(units, [
      {id: 'core_kit', name: 'core-kit', tagPrefix: 'core-kit-v', packages: ['packages/a', 'packages/b']},
    ]);

    // Duplicate package across units fails closed.
    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      core_kit: ['packages/a'],
      other_kit: ['packages/a', 'packages/b'],
    }));
    await assert.rejects(() => loadReleaseUnits(dir, '.github/release-units.json'), /assigned to multiple units/);

    // Unassigned public package fails closed.
    await mkdir(join(dir, 'packages/forgotten'), {recursive: true});
    await writeFile(join(dir, 'packages/forgotten/package.json'), JSON.stringify({name: '@demo/forgotten', version: '0.1.0'}));
    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      core_kit: ['packages/a', 'packages/b'],
    }));
    await assert.rejects(
      () => loadReleaseUnits(dir, '.github/release-units.json'),
      /Unassigned public package\(s\) missing from release-units config: packages\/forgotten/,
    );
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('publishConfiguredUnits handles multi-unit insiders auto-derivation, candidate override rejection, and merged receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-configured-test-'));
  try {
    await mkdir(join(dir, '.github'), {recursive: true});
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await mkdir(join(dir, 'packages/b'), {recursive: true});
    await writeFile(join(dir, 'packages/a/package.json'), JSON.stringify({name: '@demo/a', version: '1.0.0-rc.1'}));
    await writeFile(join(dir, 'packages/b/package.json'), JSON.stringify({name: '@demo/b', version: '2.3.4'}));
    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      unit_a: ['packages/a'],
      unit_b: ['packages/b'],
    }));

    const {writeFileSync} = await import('node:fs');
    const mockExec = (cmd, args) => {
      if (cmd === 'pnpm' && args[0] === 'pack') {
        const dest = args[args.indexOf('--pack-destination') + 1];
        writeFileSync(join(dest, 'pkg.tgz'), Buffer.from('configured-bytes'));
      }
      return '';
    };

    // Candidate mode rejects any override.
    await assert.rejects(
      () => publishConfiguredUnits({
        configPath: '.github/release-units.json',
        inputsJson: JSON.stringify({channel: 'candidate', unit_a: true, unit_a_override: '1.0.0-rc.2'}),
        workingDirectory: dir,
        token: 'synthetic-token',
        repo: 'dream-num/univerkit',
        runId: 99,
        attempt: 1,
        ref: 'refs/heads/main',
        commit: COMMIT,
      }, {exec: mockExec}),
      /Version overrides are not allowed in candidate mode/,
    );

    // Insiders mode derives <X.Y.Z>-insiders.<YYYYMMDD>-<7sha> and merges receipts.
    const result = await publishConfiguredUnits({
      configPath: '.github/release-units.json',
      inputsJson: JSON.stringify({channel: 'insiders', unit_a: true, unit_b: true, unit_a_override: '', unit_b_override: '2.3.4-insiders.custom'}),
      workingDirectory: dir,
      token: 'synthetic-token',
      repo: 'dream-num/univerkit',
      runId: 100,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: COMMIT,
      now: new Date('2026-12-02T00:00:00Z'),
    }, {exec: mockExec});

    assert.equal(result.receipt.packages.length, 2);
    assert.equal(result.receipt.packages[0].version, '1.0.0-insiders.20261202-aaaaaaa');
    assert.equal(result.receipt.packages[1].version, '2.3.4-insiders.custom');
    const written = JSON.parse(await readFile(result.receiptPath, 'utf8'));
    assert.equal(written.packages.length, 2);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('loadReleaseUnits discovers packages from pnpm-workspace.yaml including custom globs and negations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pnpm-workspace-units-test-'));
  try {
    await mkdir(join(dir, '.github'), {recursive: true});
    await mkdir(join(dir, 'libs/core'), {recursive: true});
    await mkdir(join(dir, 'apps/cli'), {recursive: true});
    await mkdir(join(dir, 'apps/playground'), {recursive: true});
    await writeFile(join(dir, 'pnpm-workspace.yaml'), [
      'packages:',
      '  - "libs/*"',
      '  - apps/*',
      '  - "!apps/playground"',
      '',
      'allowBuilds:',
      '  esbuild: true',
      '',
    ].join('\n'));
    await writeFile(join(dir, 'libs/core/package.json'), JSON.stringify({name: '@demo/core', version: '1.0.0'}));
    await writeFile(join(dir, 'apps/cli/package.json'), JSON.stringify({name: '@demo/cli', version: '1.0.0'}));
    await writeFile(join(dir, 'apps/playground/package.json'), JSON.stringify({name: '@demo/playground', version: '0.0.1'}));

    // Only libs/core assigned -> apps/cli must fail closed, apps/playground is excluded by negation.
    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      core_sdk: ['libs/core'],
    }));
    await assert.rejects(
      () => loadReleaseUnits(dir, '.github/release-units.json'),
      /Unassigned public package\(s\) missing from release-units config: apps\/cli/,
    );

    // Assigning both libs/core and apps/cli passes (apps/playground ignored by pnpm-workspace negation).
    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      core_sdk: ['libs/core', 'apps/cli'],
    }));
    const units = await loadReleaseUnits(dir, '.github/release-units.json');
    assert.deepEqual(units, [
      {id: 'core_sdk', name: 'core-sdk', tagPrefix: 'core-sdk-v', packages: ['libs/core', 'apps/cli']},
    ]);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('publishPrepackedTarballs topologically sorts, hashes exact tarballs, atomically batch-publishes, and writes Schema 1 receipt', async () => {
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
    let batchRequest = null;

    const result = await publishPrepackedTarballs({
      tarballsDir: '.release/tarballs',
      channel: 'candidate',
      version: '1.7.0-alpha.1',
      workingDirectory: dir,
      token: 'secret-token',
      repo: 'dream-num/univer-cli-sdk',
      runId: '42',
      attempt: '1',
      ref: 'refs/heads/main',
      commit: COMMIT,
    }, {
      exec(cmd, args) {
        if (cmd === 'tar') {
          return manifests.get(args[1]);
        }
        throw Error(`Unexpected command: ${cmd}`);
      },
      async fetcher(url, options) {
        batchRequest = {url, method: options.method, headers: options.headers, body: JSON.parse(options.body)};
        return new Response(JSON.stringify({ok: true, success: true}), {status: 201});
      },
    });

    assert.equal(result.distTag, 'alpha');
    assert.equal(batchRequest.url, 'https://insider-npm-registry.univer.work/-/pnpm/v1/publish');
    assert.equal(batchRequest.method, 'PUT');
    assert.equal(batchRequest.headers.authorization, 'Bearer secret-token');
    assert.deepEqual(batchRequest.body.packages.map(p => p.name), ['@demo/core', '@demo/app']);
    assert.equal(batchRequest.body.packages[0]['dist-tags'].alpha, '1.7.0-alpha.1');
    assert.equal(
      batchRequest.body.packages[0]._attachments['core-1.7.0-alpha.1.tgz'].data,
      coreBytes.toString('base64'),
    );
    assert.equal(result.receipt.schema, 1);
    assert.equal(result.receipt.packages.length, 2);
    assert.equal(result.receipt.packages[0].name, '@demo/core');
    assert.equal(result.receipt.packages[0].integrity, 'sha512-' + createHash('sha512').update(coreBytes).digest('base64'));
    assert.equal(result.receipt.packages[1].name, '@demo/app');
    assert.equal(result.receipt.packages[1].integrity, 'sha512-' + createHash('sha512').update(appBytes).digest('base64'));
    const written = JSON.parse(await readFile(result.receiptPath, 'utf8'));
    assert.deepEqual(written, result.receipt);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('publishPrepackedTarballs fails closed on tarball version mismatch without publishing', async () => {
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
        token: 'secret-token',
        repo: 'dream-num/univer-cli-sdk',
        runId: '42',
        attempt: '1',
        ref: 'refs/heads/main',
        commit: COMMIT,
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
