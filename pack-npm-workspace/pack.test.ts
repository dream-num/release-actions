import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  collectExportTargets,
  deriveSnapshotVersion,
  resolveChannelAndVersion,
  runPackWorkspace,
  type PackageManifest,
} from './pack.ts';

function makeTarball(absDir: string, outDir: string, overrideManifest?: PackageManifest): void {
  const staging = mkdtempSync(join(tmpdir(), 'pack-test-stage-'));
  try {
    const pkgRoot = join(staging, 'package');
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    const manifest = overrideManifest ?? JSON.parse(readFileSync(join(absDir, 'package.json'), 'utf8'));
    writeFileSync(join(pkgRoot, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const distFile = join(absDir, 'dist', 'index.js');
    try {
      writeFileSync(join(pkgRoot, 'dist', 'index.js'), readFileSync(distFile));
    } catch {
      // Allow testing missing export target.
    }
    const slug = String(manifest.name || 'pkg').replace(/^@/u, '').replace(/\//gu, '-');
    const tgz = join(outDir, `${slug}-${manifest.version}.tgz`);
    execFileSync('tar', ['-czf', tgz, '-C', staging, 'package']);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function createFixtureWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'pack-ws-fixture-'));
  writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n", 'utf8');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'root', private: true }, null, 2),
    'utf8',
  );

  for (const [dir, name] of [
    ['packages/core', '@scope/core'],
    ['packages/cli', 'my-cli'],
  ] as const) {
    mkdirSync(join(root, dir, 'dist'), { recursive: true });
    writeFileSync(join(root, dir, 'dist', 'index.js'), 'export const ok = true;\n', 'utf8');
    writeFileSync(
      join(root, dir, 'package.json'),
      `${JSON.stringify(
        {
          name,
          version: '0.1.0',
          files: ['dist'],
          exports: { '.': './dist/index.js' },
          publishConfig: { access: 'public' },
          repository: {
            type: 'git',
            url: 'git+https://github.com/dream-num/demo.git',
            directory: dir,
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }
  return root;
}

describe('pack-npm-workspace', () => {
  it('derives insiders and dev snapshot versions deterministically', () => {
    const fixedNow = new Date('2026-12-16T09:00:00Z');
    assert.equal(
      deriveSnapshotVersion('0.1.0-rc.1', 'insiders', 'main', 'abcdef1234567', fixedNow),
      '0.1.0-insiders.20261216-abcdef1',
    );
    assert.equal(
      deriveSnapshotVersion('0.1.0', 'dev', 'feat/My_Branch', 'abcdef1234567', fixedNow),
      '0.1.0-dev.feat-my-branch-abcdef1',
    );
  });

  it('derives channel from single version input and fails closed on candidate mismatch', () => {
    const fixedNow = new Date('2026-12-16T09:00:00Z');
    assert.deepEqual(resolveChannelAndVersion({ currentVersion: '0.1.0', version: '' }), {
      channel: 'candidate',
      version: '0.1.0',
    });
    assert.deepEqual(resolveChannelAndVersion({ currentVersion: '0.1.0', version: 'v0.1.0' }), {
      channel: 'candidate',
      version: '0.1.0',
    });
    assert.deepEqual(
      resolveChannelAndVersion({
        currentVersion: '0.1.0',
        version: 'insiders',
        refName: 'main',
        sha: 'abcdef1234567',
        now: fixedNow,
      }),
      { channel: 'insiders', version: '0.1.0-insiders.20261216-abcdef1' },
    );
    assert.deepEqual(
      resolveChannelAndVersion({
        currentVersion: '0.1.0',
        version: 'dev',
        refName: 'feat/x',
        sha: 'abcdef1234567',
        now: fixedNow,
      }),
      { channel: 'dev', version: '0.1.0-dev.feat-x-abcdef1' },
    );
    assert.deepEqual(
      resolveChannelAndVersion({
        currentVersion: '0.1.0',
        version: '1.7.0-insiders.20261222-3941b06',
      }),
      { channel: 'insiders', version: '1.7.0-insiders.20261222-3941b06' },
    );
    assert.throws(
      () => resolveChannelAndVersion({ currentVersion: '0.1.0', version: '0.2.0' }),
      /Candidate version mismatch/u,
    );
    assert.throws(
      () => resolveChannelAndVersion({ currentVersion: '0.1.0', version: '0.1.0-nightly.1' }),
      /Invalid release version/u,
    );
  });

  it('collects nested export targets', () => {
    assert.deepEqual(
      collectExportTargets({
        '.': { types: './dist/index.d.ts', import: './dist/index.js' },
        './xlsx': './dist/xlsx.js',
      }),
      ['./dist/index.d.ts', './dist/index.js', './dist/xlsx.js'],
    );
  });

  it('passes check mode and leaves no output directory behind', async () => {
    const root = createFixtureWorkspace();
    try {
      const res = await runPackWorkspace({
        mode: 'check',
        workingDirectory: root,
        githubRepository: 'dream-num/demo',
        execPack: (_dir, absDir, outDir) => makeTarball(absDir, outDir),
      });
      assert.equal(res.channel, 'candidate');
      assert.equal(res.version, '0.1.0');
      assert.equal(res.tarballsDir, '');
      assert.deepEqual(res.packages, ['my-cli', '@scope/core']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('packs insiders snapshot, rewrites version temporarily, and restores package.json', async () => {
    const root = createFixtureWorkspace();
    try {
      const originalCore = readFileSync(join(root, 'packages/core/package.json'), 'utf8');
      const res = await runPackWorkspace({
        mode: 'pack',
        version: 'insiders',
        workingDirectory: root,
        githubRepository: 'dream-num/demo',
        ref: 'refs/heads/main',
        refName: 'main',
        sha: '1234567890abcdef',
        now: new Date('2026-12-16T00:00:00Z'),
        execPack: (_dir, absDir, outDir) => makeTarball(absDir, outDir),
      });
      assert.equal(res.channel, 'insiders');
      assert.equal(res.version, '0.1.0-insiders.20261216-1234567');
      assert.equal(res.tarballsDir, '.release/tarballs');
      assert.equal(readdirSync(join(root, '.release/tarballs')).length, 2);
      assert.equal(readFileSync(join(root, 'packages/core/package.json'), 'utf8'), originalCore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when repository.url does not match githubRepository', async () => {
    const root = createFixtureWorkspace();
    try {
      await assert.rejects(
        () =>
          runPackWorkspace({
            mode: 'check',
            workingDirectory: root,
            githubRepository: 'dream-num/other-repo',
            execPack: (_dir, absDir, outDir) => makeTarball(absDir, outDir),
          }),
        /repository\.url/u,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when packed tarball retains unresolved workspace:* dependency', async () => {
    const root = createFixtureWorkspace();
    try {
      await assert.rejects(
        () =>
          runPackWorkspace({
            mode: 'check',
            workingDirectory: root,
            githubRepository: 'dream-num/demo',
            execPack: (_dir, absDir, outDir) => {
              const manifest = JSON.parse(readFileSync(join(absDir, 'package.json'), 'utf8'));
              manifest.dependencies = { '@scope/core': 'workspace:*' };
              makeTarball(absDir, outDir, manifest);
            },
          }),
        /unresolved "workspace:\*"/u,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails fast in pack mode when channel and branch ref violate release policy', async () => {
    const root = createFixtureWorkspace();
    try {
      await assert.rejects(
        () =>
          runPackWorkspace({
            mode: 'pack',
            version: 'dev',
            workingDirectory: root,
            githubRepository: 'dream-num/demo',
            ref: 'refs/heads/main',
            refName: 'main',
            sha: '1234567890abcdef',
            execPack: (_dir, absDir, outDir) => makeTarball(absDir, outDir),
          }),
        /feature branch, not refs\/heads\/main/u,
      );
      await assert.rejects(
        () =>
          runPackWorkspace({
            mode: 'pack',
            version: 'insiders',
            workingDirectory: root,
            githubRepository: 'dream-num/demo',
            ref: 'refs/heads/feat/x',
            refName: 'feat/x',
            sha: '1234567890abcdef',
            execPack: (_dir, absDir, outDir) => makeTarball(absDir, outDir),
          }),
        /insiders snapshots must run from refs\/heads\/main/u,
      );
      await assert.rejects(
        () =>
          runPackWorkspace({
            mode: 'pack',
            version: '',
            workingDirectory: root,
            githubRepository: 'dream-num/demo',
            ref: 'refs/tags/v0.1.0',
            refName: 'v0.1.0',
            execPack: (_dir, absDir, outDir) => makeTarball(absDir, outDir),
          }),
        /Git branch ref/u,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
