import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {bumpConfiguredUnits, computeNextVersion, normalizeBumpMode} from './bump.mjs';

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
