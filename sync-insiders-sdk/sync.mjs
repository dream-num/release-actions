import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const INSIDERS_SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-insiders(\.[0-9A-Za-z-]+)*$/u;

export function validateInsidersVersion(raw) {
  const version = String(raw ?? '').trim().replace(/^v/u, '');
  if (!INSIDERS_SEMVER_RE.test(version)) {
    throw new Error(`sync-insiders-sdk requires an exact -insiders SemVer, got: ${String(raw ?? '')}`);
  }
  return version;
}

export function buildSyncPrCopy({ version, checkPassed, updateCommand, baseBranch = 'main' }) {
  const title = `chore(insiders): sync Univer SDK to ${version}`;
  const statusNote = checkPassed
    ? `Checks passed; auto-merging into \`${baseBranch}\` and triggering insiders release.`
    : `Checks FAILED against upstream \`${version}\`. Commit adaptation fixes directly to this PR; once merged into \`${baseBranch}\`, insiders release will trigger automatically.`;
  const body = [
    `Automated insiders SDK sync for \`${version}\`:`,
    '',
    `- Updated upstream Univer SDK dependencies via \`${updateCommand}\``,
    `- Status: ${statusNote}`,
    '',
    `<!-- univer-insiders-version:${version} -->`,
  ].join('\n');
  return { title, body };
}

function writeOutput(name, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  appendFileSync(out, `${name}=${value}\n`, 'utf8');
}

function runCommand(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim();
}

function runShell(command, env) {
  const res = spawnSync('bash', ['-euo', 'pipefail', '-c', command], {
    stdio: 'inherit',
    env,
  });
  return res.status ?? 1;
}

export function configurePrivateScopes(npmrcPath = join(homedir(), '.npmrc'), registry = 'https://insider-npm-registry.univer.work/') {
  const lines = [
    `@univerjs:registry=${registry}`,
    `@univerjs-pro:registry=${registry}`,
    `@univer-cli:registry=${registry}`,
  ];
  appendFileSync(npmrcPath, `\n${lines.join('\n')}\n`, 'utf8');
}

export function runSync(env = process.env) {
  const version = validateInsidersVersion(env.INPUT_VERSION);
  const baseBranch = String(env.INPUT_BASE_BRANCH ?? 'main').trim() || 'main';
  const syncBranch = String(env.INPUT_SYNC_BRANCH ?? 'chore/sync-insiders').trim() || 'chore/sync-insiders';
  const updateCommand = String(env.INPUT_UPDATE_COMMAND ?? '').trim();
  const checkCommand = String(env.INPUT_CHECK_COMMAND ?? '').trim();
  const registry = String(env.INPUT_INSIDER_REGISTRY ?? 'https://insider-npm-registry.univer.work/').trim();
  if (!updateCommand || !checkCommand) {
    throw new Error('sync-insiders-sdk requires both update-command and check-command');
  }

  // Ensure base branch exists and check it out
  const hasBase = spawnSync('git', ['ls-remote', '--exit-code', '--heads', 'origin', baseBranch], { stdio: 'ignore' }).status === 0;
  if (hasBase) {
    runCommand('git', ['fetch', 'origin', baseBranch]);
    runCommand('git', ['checkout', '-B', baseBranch, `origin/${baseBranch}`]);
  } else {
    runCommand('git', ['checkout', '-B', baseBranch, 'origin/main']);
    runCommand('git', ['push', '-u', 'origin', baseBranch]);
  }

  configurePrivateScopes(join(homedir(), '.npmrc'), registry);

  const cmdEnv = { ...env, TARGET_VERSION: version };
  const updateStatus = runShell(updateCommand, cmdEnv);
  if (updateStatus !== 0) {
    throw new Error(`update-command failed with exit code ${updateStatus}`);
  }

  const checkPassed = runShell(checkCommand, cmdEnv) === 0;
  writeOutput('check-passed', checkPassed ? 'true' : 'false');

  const dirty = runCommand('git', ['status', '--porcelain']);
  if (!dirty) {
    process.stdout.write(`${baseBranch} is already aligned to ${version}.\n`);
    writeOutput('merged-version', '');
    writeOutput('merged-sha', '');
    writeOutput('pr-url', '');
    return { version, checkPassed, changed: false, prUrl: '', mergedVersion: '', mergedSha: '' };
  }

  runCommand('git', ['config', 'user.name', 'github-actions[bot]']);
  runCommand('git', ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  runCommand('git', ['checkout', '-B', syncBranch]);
  runCommand('git', ['add', '-A']);
  runCommand('git', ['commit', '-m', `chore(insiders): sync Univer SDK to ${version}`]);
  runCommand('git', ['push', '--force-with-lease', 'origin', syncBranch]);

  const { title, body } = buildSyncPrCopy({ version, checkPassed, updateCommand, baseBranch });
  const ghEnv = { ...env, GH_TOKEN: env.INPUT_TOKEN || env.GH_TOKEN || '' };
  let prUrl = runCommand(
    'gh',
    ['pr', 'list', '--head', syncBranch, '--base', baseBranch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // ""'],
    { env: ghEnv },
  );
  if (!prUrl) {
    prUrl = runCommand(
      'gh',
      ['pr', 'create', '--base', baseBranch, '--head', syncBranch, '--title', title, '--body', body],
      { env: ghEnv },
    );
  } else {
    runCommand('gh', ['pr', 'edit', prUrl, '--title', title, '--body', body], { env: ghEnv });
  }
  writeOutput('pr-url', prUrl);

  if (checkPassed) {
    runCommand('gh', ['pr', 'merge', prUrl, '--squash', '--delete-branch=false'], { env: ghEnv });
    runCommand('git', ['fetch', 'origin', baseBranch]);
    const mergedSha = runCommand('git', ['rev-parse', `origin/${baseBranch}`]);
    writeOutput('merged-version', version);
    writeOutput('merged-sha', mergedSha);
    return { version, checkPassed, changed: true, prUrl, mergedVersion: version, mergedSha };
  }

  writeOutput('merged-version', '');
  writeOutput('merged-sha', '');
  return { version, checkPassed, changed: true, prUrl, mergedVersion: '', mergedSha: '' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSync();
}
