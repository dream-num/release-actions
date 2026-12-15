import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {bumpConfiguredUnits, bumpWorkspaceVersion, computeNextVersion, normalizeBumpMode, runBump} from './bump.mjs';
import {loadReleaseUnits} from './units.mjs';

test('normalizeBumpMode parses plain and descriptive labels', () => {
  assert.equal(normalizeBumpMode('unchanged'), 'unchanged');
  assert.equal(normalizeBumpMode('patch (x.y.Z)'), 'patch');
  assert.equal(normalizeBumpMode('minor'), 'minor');
  assert.equal(normalizeBumpMode('major (X.0.0)'), 'major');
  assert.equal(normalizeBumpMode('custom'), 'custom');
  assert.throws(() => normalizeBumpMode('prerelease'), /Unsupported bump mode/);
});

test('computeNextVersion enforces stable auto-bump and custom SemVer rules', () => {
  assert.equal(computeNextVersion(['1.2.3', '1.2.3'], 'patch', ''), '1.2.4');
  assert.equal(computeNextVersion(['1.2.3'], 'minor', ''), '1.3.0');
  assert.equal(computeNextVersion(['1.2.3'], 'major', ''), '2.0.0');
  assert.equal(computeNextVersion(['1.0.0-rc.1'], 'custom', '1.0.0-rc.2'), '1.0.0-rc.2');
  assert.equal(computeNextVersion(['1.0.0-rc.1', '0.9.0'], 'custom', '1.0.0'), '1.0.0');
  assert.throws(
    () => computeNextVersion(['1.0.0-rc.1'], 'patch', ''),
    /Cannot auto-bump "patch" from prerelease/,
  );
  assert.throws(
    () => computeNextVersion(['1.0.0'], 'custom', '1.0.0-insiders.1'),
    /Invalid custom version/,
  );
  assert.throws(
    () => computeNextVersion(['1.0.0'], 'patch', '1.0.1'),
    /select "custom" to apply it/,
  );
  assert.throws(
    () => computeNextVersion(['1.0.0'], 'custom', '1.0.0'),
    /equals current version/,
  );
});

test('bumpConfiguredUnits updates selected unit package.json files and rejects unassigned public packages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bump-units-test-'));
  try {
    await mkdir(join(dir, '.github'), {recursive: true});
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await mkdir(join(dir, 'packages/b'), {recursive: true});
    await mkdir(join(dir, 'packages/internal'), {recursive: true});
    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      core_kit: ['packages/a', 'packages/b'],
    }));
    await writeFile(join(dir, 'packages/a/package.json'), JSON.stringify({name: '@demo/a', version: '1.0.0'}, null, 2));
    await writeFile(join(dir, 'packages/b/package.json'), JSON.stringify({name: '@demo/b', version: '1.0.0'}, null, 2));
    await writeFile(join(dir, 'packages/internal/package.json'), JSON.stringify({name: '@demo/internal', private: true, version: '0.0.0'}, null, 2));

    const result = await bumpConfiguredUnits({
      configPath: '.github/release-units.json',
      rawInputs: {core_kit: 'minor', core_kit_custom: ''},
      workingDirectory: dir,
    });
    assert.equal(result.summary, 'core-kit -> 1.1.0');
    assert.equal(JSON.parse(await readFile(join(dir, 'packages/a/package.json'), 'utf8')).version, '1.1.0');
    assert.equal(JSON.parse(await readFile(join(dir, 'packages/b/package.json'), 'utf8')).version, '1.1.0');

    // Adding an unassigned public package must fail closed.
    await mkdir(join(dir, 'packages/unassigned'), {recursive: true});
    await writeFile(join(dir, 'packages/unassigned/package.json'), JSON.stringify({name: '@demo/unassigned', version: '0.1.0'}));
    await assert.rejects(
      () => bumpConfiguredUnits({
        configPath: '.github/release-units.json',
        rawInputs: {core_kit: 'patch', core_kit_custom: ''},
        workingDirectory: dir,
      }),
      /Unassigned public package\(s\) missing from release-units config: packages\/unassigned/,
    );
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('bumpConfiguredUnits rejects all-unchanged or custom value with unchanged mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bump-units-noop-'));
  try {
    await mkdir(join(dir, '.github'), {recursive: true});
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({core_kit: ['packages/a']}));
    await writeFile(join(dir, 'packages/a/package.json'), JSON.stringify({name: '@demo/a', version: '1.0.0'}));

    await assert.rejects(
      () => bumpConfiguredUnits({
        configPath: '.github/release-units.json',
        rawInputs: {core_kit: 'unchanged', core_kit_custom: ''},
        workingDirectory: dir,
      }),
      /Select at least one release unit/,
    );
    await assert.rejects(
      () => bumpConfiguredUnits({
        configPath: '.github/release-units.json',
        rawInputs: {core_kit: 'unchanged', core_kit_custom: '1.0.1'},
        workingDirectory: dir,
      }),
      /bump mode is "unchanged"/,
    );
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

    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      core_kit: ['packages/a'],
      other_kit: ['packages/a', 'packages/b'],
    }));
    await assert.rejects(() => loadReleaseUnits(dir, '.github/release-units.json'), /assigned to multiple units/);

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

    await writeFile(join(dir, '.github/release-units.json'), JSON.stringify({
      core_sdk: ['libs/core'],
    }));
    await assert.rejects(
      () => loadReleaseUnits(dir, '.github/release-units.json'),
      /Unassigned public package\(s\) missing from release-units config: apps\/cli/,
    );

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

test('bumpWorkspaceVersion discovers non-private pnpm-workspace packages and bumps all to fixed SemVer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bump-workspace-fixed-'));
  try {
    await mkdir(join(dir, 'packages/sdk-core'), {recursive: true});
    await mkdir(join(dir, 'packages/sdk-ui'), {recursive: true});
    await mkdir(join(dir, 'packages/internal-tools'), {recursive: true});
    await mkdir(join(dir, 'examples/demo'), {recursive: true});
    await writeFile(join(dir, 'pnpm-workspace.yaml'), [
      'packages:',
      '  - "packages/*"',
      '  - "examples/*"',
      '  - "!examples/demo"',
      '',
    ].join('\n'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({name: 'repo-root', private: true, version: '0.0.0'}));
    await writeFile(join(dir, 'packages/sdk-core/package.json'), JSON.stringify({name: '@demo/sdk-core', version: '1.6.0'}, null, 2));
    await writeFile(join(dir, 'packages/sdk-ui/package.json'), JSON.stringify({name: '@demo/sdk-ui', version: '1.6.0'}, null, 2));
    await writeFile(join(dir, 'packages/internal-tools/package.json'), JSON.stringify({name: '@demo/internal', private: true, version: '0.0.1'}, null, 2));
    await writeFile(join(dir, 'examples/demo/package.json'), JSON.stringify({name: '@demo/example', version: '0.1.0'}, null, 2));

    const result = await bumpWorkspaceVersion({version: 'v1.7.0-rc.1', workingDirectory: dir});
    assert.equal(result.version, '1.7.0-rc.1');
    assert.equal(result.summary, 'workspace -> 1.7.0-rc.1');
    assert.deepEqual(result.changed[0].packages, ['@demo/sdk-core', '@demo/sdk-ui']);
    assert.equal(JSON.parse(await readFile(join(dir, 'packages/sdk-core/package.json'), 'utf8')).version, '1.7.0-rc.1');
    assert.equal(JSON.parse(await readFile(join(dir, 'packages/sdk-ui/package.json'), 'utf8')).version, '1.7.0-rc.1');
    assert.equal(JSON.parse(await readFile(join(dir, 'packages/internal-tools/package.json'), 'utf8')).version, '0.0.1');
    assert.equal(JSON.parse(await readFile(join(dir, 'examples/demo/package.json'), 'utf8')).version, '0.1.0');

    // Re-running with identical version fails closed.
    await assert.rejects(
      () => bumpWorkspaceVersion({version: '1.7.0-rc.1', workingDirectory: dir}),
      /equals current version/,
    );
    // Non-release prerelease channels (e.g. -insiders) fail closed.
    await assert.rejects(
      () => bumpWorkspaceVersion({version: '1.7.0-insiders.1', workingDirectory: dir}),
      /Invalid target version/,
    );
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('runBump enforces mutual exclusion between version mode and config/inputs mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bump-run-mode-'));
  try {
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await writeFile(join(dir, 'packages/a/package.json'), JSON.stringify({name: '@demo/a', version: '1.0.0'}));

    await assert.rejects(
      () => runBump({version: '1.1.0', configPath: '.github/release-units.json', workingDirectory: dir}),
      /Cannot combine "version" with "config" or "inputs"/,
    );
    await assert.rejects(
      () => runBump({workingDirectory: dir}),
      /Provide either "version"/,
    );

    const calls = [];
    const res = await runBump({
      version: '1.1.0',
      workingDirectory: dir,
      createPr: true,
      branch: 'automation/bump-release-version',
      base: 'main',
      exec: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'git' && args[0] === 'status') return ' M packages/a/package.json';
        if (cmd === 'gh' && args[1] === 'list') return '';
        if (cmd === 'gh' && args[1] === 'create') return 'https://github.com/org/repo/pull/99';
        return '';
      },
    });
    assert.equal(res.prUrl, 'https://github.com/org/repo/pull/99');
    assert.equal(res.commit, '');
    assert.ok(calls.some((c) => c[0] === 'gh' && c[1] === 'pr' && c[2] === 'merge'));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('runBump rejects invalid delivery-mode and contradictory direct-push + createPr=false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bump-delivery-validation-'));
  try {
    await mkdir(join(dir, 'packages/a'), {recursive: true});
    await writeFile(join(dir, 'packages/a/package.json'), JSON.stringify({name: '@demo/a', version: '1.0.0'}));

    await assert.rejects(
      () => runBump({version: '1.1.0', workingDirectory: dir, deliveryMode: 'force-push'}),
      /Unsupported delivery-mode "force-push"/,
    );

    await assert.rejects(
      () => runBump({version: '1.1.0', workingDirectory: dir, createPr: false, deliveryMode: 'direct-push'}),
      /delivery-mode "direct-push" cannot be combined with create-pr: false/,
    );

    const calls = [];
    const res = await runBump({
      version: '1.1.0',
      workingDirectory: dir,
      createPr: false,
      deliveryMode: 'pr',
      exec: (cmd, args) => {
        calls.push([cmd, ...args]);
        return '';
      },
    });
    assert.equal(res.version, '1.1.0');
    assert.equal(res.prUrl, '');
    assert.equal(res.commit, '');
    assert.deepEqual(calls, []);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('runBump delivery-mode direct-push fast-forward pushes to base, returns commit SHA, and fails closed on non-fast-forward', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bump-direct-push-'));
  const git = (args, cwd) => execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();
  try {
    const remoteDir = join(dir, 'remote.git');
    const localDir = join(dir, 'local');
    const otherDir = join(dir, 'other');

    await mkdir(remoteDir, {recursive: true});
    git(['init', '--bare', '--initial-branch=main'], remoteDir);
    git(['clone', remoteDir, localDir], dir);
    git(['config', 'user.name', 'Test User'], localDir);
    git(['config', 'user.email', 'test@example.com'], localDir);

    await mkdir(join(localDir, 'packages/a'), {recursive: true});
    await writeFile(join(localDir, 'packages/a/package.json'), JSON.stringify({name: '@demo/a', version: '1.0.0'}, null, 2));
    git(['add', '-A'], localDir);
    git(['commit', '-m', 'init'], localDir);
    git(['push', '-u', 'origin', 'main'], localDir);

    // Untracked file must NOT be committed by direct-push.
    await writeFile(join(localDir, 'untracked.tmp'), 'ignore me', 'utf8');

    const res = await runBump({
      version: '1.1.0',
      workingDirectory: localDir,
      createPr: true,
      deliveryMode: 'direct-push',
      base: 'main',
    });

    assert.equal(res.prUrl, '');
    assert.match(res.commit, /^[0-9a-f]{40}$/u);
    assert.equal(git(['rev-parse', 'refs/heads/main'], remoteDir), res.commit);
    assert.equal(git(['log', '-1', '--format=%an <%ae>', res.commit], remoteDir), 'github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>');
    assert.equal(git(['log', '-1', '--format=%s', res.commit], remoteDir), 'chore(release): bump workspace -> 1.1.0');
    assert.equal(git(['show', '--name-only', '--format=', res.commit], remoteDir), 'packages/a/package.json');

    // Nonexistent remote base branch must fail closed (no implicit branch creation).
    await assert.rejects(
      () => runBump({
        version: '1.1.1',
        workingDirectory: localDir,
        createPr: true,
        deliveryMode: 'direct-push',
        base: 'does-not-exist',
      }),
      /Remote base branch "refs\/heads\/does-not-exist" does not exist on origin/,
    );
    git(['checkout', '--', 'packages/a/package.json'], localDir);

    // Pre-staged file in git index must fail closed so unrelated changes cannot leak into direct-push.
    await writeFile(join(localDir, 'leaked.txt'), 'do not commit', 'utf8');
    git(['add', 'leaked.txt'], localDir);
    await assert.rejects(
      () => runBump({
        version: '1.1.2',
        workingDirectory: localDir,
        createPr: true,
        deliveryMode: 'direct-push',
        base: 'main',
      }),
      /git index already contains staged changes/,
    );
    git(['reset', 'HEAD', '--', 'leaked.txt'], localDir);
    git(['checkout', '--', 'packages/a/package.json'], localDir);

    // Feature branch ahead of origin/main must fail closed (never fast-forward unreviewed commits onto main).
    git(['checkout', '-b', 'feat/unreviewed'], localDir);
    await writeFile(join(localDir, 'feature.txt'), 'unreviewed commit\n', 'utf8');
    git(['add', 'feature.txt'], localDir);
    git(['commit', '-m', 'unreviewed feature commit'], localDir);
    await assert.rejects(
      () => runBump({
        version: '1.1.3',
        workingDirectory: localDir,
        createPr: true,
        deliveryMode: 'direct-push',
        base: 'main',
      }),
      /Refusing direct-push: HEAD \([0-9a-f]{40}\) does not match origin\/main/,
    );
    git(['checkout', '--', 'packages/a/package.json'], localDir);
    git(['checkout', 'main'], localDir);

    // Advance remote main from a second clone so localDir is behind -> must fail closed.
    git(['clone', remoteDir, otherDir], dir);
    git(['config', 'user.name', 'Other User'], otherDir);
    git(['config', 'user.email', 'other@example.com'], otherDir);
    await writeFile(join(otherDir, 'README.md'), 'concurrent commit\n', 'utf8');
    git(['add', 'README.md'], otherDir);
    git(['commit', '-m', 'concurrent commit'], otherDir);
    git(['push', 'origin', 'main'], otherDir);
    const remoteHeadBefore = git(['rev-parse', 'refs/heads/main'], remoteDir);

    await assert.rejects(
      () => runBump({
        version: '1.2.0',
        workingDirectory: localDir,
        createPr: true,
        deliveryMode: 'direct-push',
        base: 'main',
      }),
      /Refusing direct-push: HEAD \([0-9a-f]{40}\) does not match origin\/main/,
    );
    assert.equal(git(['rev-parse', 'refs/heads/main'], remoteDir), remoteHeadBefore);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
