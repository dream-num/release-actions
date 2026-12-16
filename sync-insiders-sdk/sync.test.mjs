import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildSyncPrCopy,
  configurePrivateScopes,
  detectProtectedHumanSyncPr,
  findHumanCommits,
  isBotAuthor,
  validateInsidersVersion,
} from './sync.mjs';

test('validateInsidersVersion accepts exact -insiders SemVer and strips leading v', () => {
  assert.equal(validateInsidersVersion('1.7.0-insiders.20261213-d792742'), '1.7.0-insiders.20261213-d792742');
  assert.equal(validateInsidersVersion('v1.7.0-insiders.20261213-d792742'), '1.7.0-insiders.20261213-d792742');
  assert.throws(() => validateInsidersVersion('1.7.0-alpha.1'), /exact -insiders SemVer/);
  assert.throws(() => validateInsidersVersion('1.7.0'), /exact -insiders SemVer/);
});

test('buildSyncPrCopy formats passed and failed adaptation PR bodies with version marker', () => {
  const ok = buildSyncPrCopy({
    version: '1.7.0-insiders.20261213-d792742',
    checkPassed: true,
    updateCommand: 'pnpm update:sdk -- "$TARGET_VERSION"',
  });
  assert.equal(ok.title, 'chore(insiders): sync Univer SDK to 1.7.0-insiders.20261213-d792742');
  assert.match(ok.body, /auto-merging into `main`/);
  assert.match(ok.body, /<!-- univer-insiders-version:1\.7\.0-insiders\.20261213-d792742 -->/);

  const fail = buildSyncPrCopy({
    version: '1.7.0-insiders.20261213-d792742',
    checkPassed: false,
    updateCommand: 'pnpm update:sdk -- "$TARGET_VERSION"',
  });
  assert.match(fail.body, /Checks FAILED/);
  assert.match(fail.body, /Commit adaptation fixes directly to this PR; once merged into `main`/);
});

test('configurePrivateScopes appends @univerjs, @univerjs-pro, and @univer-cli registries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-insiders-npmrc-'));
  try {
    const npmrc = join(dir, '.npmrc');
    configurePrivateScopes(npmrc, 'https://insider-npm-registry.univer.work/');
    const text = readFileSync(npmrc, 'utf8');
    assert.match(text, /@univerjs:registry=https:\/\/insider-npm-registry\.univer\.work\//);
    assert.match(text, /@univerjs-pro:registry=https:\/\/insider-npm-registry\.univer\.work\//);
    assert.match(text, /@univer-cli:registry=https:\/\/insider-npm-registry\.univer\.work\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isBotAuthor and findHumanCommits distinguish bot commits from human commits', () => {
  assert.equal(isBotAuthor({ name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' }), true);
  assert.equal(isBotAuthor({ name: 'univer-dev-worker[bot]', email: '123+univer-dev-worker[bot]@users.noreply.github.com' }), true);
  assert.equal(isBotAuthor({ name: 'Alice', email: 'alice@example.com' }), false);

  const botOnlyLog = [
    'aaaa1111\tgithub-actions[bot]\t41898282+github-actions[bot]@users.noreply.github.com',
    'bbbb2222\tuniver-dev-worker[bot]\t123+univer-dev-worker[bot]@users.noreply.github.com',
  ].join('\n');
  assert.deepEqual(findHumanCommits(botOnlyLog), []);

  const mixedLog = [
    'cccc3333\tAlice\talice@example.com',
    'aaaa1111\tgithub-actions[bot]\t41898282+github-actions[bot]@users.noreply.github.com',
  ].join('\n');
  assert.deepEqual(findHumanCommits(mixedLog), [
    { sha: 'cccc3333', name: 'Alice', email: 'alice@example.com' },
  ]);
});

test('detectProtectedHumanSyncPr protects open PR with human commits and allows bot-only or closed-PR branches', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-insiders-protect-'));
  const originDir = join(root, 'origin.git');
  const workDir = join(root, 'work');
  const git = (args, cwd = workDir) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  try {
    git(['init', '--bare', '--initial-branch=main', originDir], root);
    git(['clone', originDir, workDir], root);
    git(['config', 'user.name', 'github-actions[bot]']);
    git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
    writeFileSync(join(workDir, 'a.txt'), 'base\n', 'utf8');
    git(['add', 'a.txt']);
    git(['commit', '-m', 'base']);
    git(['push', '-u', 'origin', 'main']);

    // 1. Open PR with bot-only commit -> NOT protected (safe to overwrite and self-heal)
    git(['checkout', '-b', 'chore/sync-insiders']);
    writeFileSync(join(workDir, 'a.txt'), 'bot\n', 'utf8');
    git(['add', 'a.txt']);
    git(['commit', '-m', 'chore(insiders): sync']);
    git(['push', '-u', 'origin', 'chore/sync-insiders']);
    git(['checkout', 'main']);

    const mockOpenPrExec = (cmd, args, opts) => {
      if (cmd === 'gh') return 'https://github.com/dream-num/example/pull/42';
      return execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim();
    };
    const botResult = detectProtectedHumanSyncPr({
      baseBranch: 'main',
      syncBranch: 'chore/sync-insiders',
      cwd: workDir,
      exec: mockOpenPrExec,
    });
    assert.equal(botResult.protected, false);
    assert.equal(botResult.humanCommits.length, 0);

    // 2. Human pushes adaptation commit to the open PR -> PROTECTED
    git(['checkout', 'chore/sync-insiders']);
    git(['config', 'user.name', 'Alice']);
    git(['config', 'user.email', 'alice@example.com']);
    writeFileSync(join(workDir, 'fix.txt'), 'adaptation\n', 'utf8');
    git(['add', 'fix.txt']);
    git(['commit', '-m', 'fix: adapt to upstream API']);
    git(['push', 'origin', 'chore/sync-insiders']);
    git(['checkout', 'main']);

    const humanResult = detectProtectedHumanSyncPr({
      baseBranch: 'main',
      syncBranch: 'chore/sync-insiders',
      cwd: workDir,
      exec: mockOpenPrExec,
    });
    assert.equal(humanResult.protected, true);
    assert.equal(humanResult.prUrl, 'https://github.com/dream-num/example/pull/42');
    assert.equal(humanResult.humanCommits.length, 1);
    assert.equal(humanResult.humanCommits[0].name, 'Alice');

    // 3. After PR is merged/closed (no open PR), stale leftover branch is NOT protected
    const mockClosedPrExec = (cmd, args, opts) => {
      if (cmd === 'gh') return '';
      return execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim();
    };
    const closedResult = detectProtectedHumanSyncPr({
      baseBranch: 'main',
      syncBranch: 'chore/sync-insiders',
      cwd: workDir,
      exec: mockClosedPrExec,
    });
    assert.equal(closedResult.protected, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
