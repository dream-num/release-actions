import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { commitAndPushBranch, mergePullRequest, upsertPullRequest } from '../_shared/git-pr.mjs';
import { INSIDERS_SEMVER_RE } from '../_shared/semver.mjs';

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

export function isBotAuthor({ name = '', email = '' } = {}) {
  const normalizedName = String(name).trim();
  const normalizedEmail = String(email).trim();
  return (
    /\[bot\]$/iu.test(normalizedName) ||
    /\[bot\]@users\.noreply\.github\.com$/iu.test(normalizedEmail)
  );
}

export function findHumanCommits(logOutput) {
  return String(logOutput ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [sha = '', name = '', email = ''] = line.split('\t');
      return { sha, name, email };
    })
    .filter((commit) => commit.sha !== '' && !isBotAuthor(commit));
}

export function findOpenSyncPr({ baseBranch, syncBranch, env, exec = runCommand }) {
  try {
    const out = exec(
      'gh',
      ['pr', 'list', '--head', syncBranch, '--base', baseBranch, '--state', 'open', '--json', 'url', '--jq', '.[0].url'],
      { env },
    );
    return out && out !== 'null' ? out : '';
  } catch {
    return '';
  }
}

export function detectProtectedHumanSyncPr({
  baseBranch,
  syncBranch,
  cwd,
  env,
  exec = runCommand,
}) {
  const openPrUrl = findOpenSyncPr({ baseBranch, syncBranch, env, exec });
  if (!openPrUrl) {
    return { protected: false, prUrl: '', humanCommits: [] };
  }
  const hasSyncBranch =
    spawnSync('git', ['ls-remote', '--exit-code', '--heads', 'origin', syncBranch], {
      cwd,
      stdio: 'ignore',
    }).status === 0;
  if (!hasSyncBranch) {
    return { protected: false, prUrl: openPrUrl, humanCommits: [] };
  }
  exec('git', ['fetch', 'origin', syncBranch], { cwd });
  const logOutput = exec(
    'git',
    ['log', `origin/${baseBranch}..origin/${syncBranch}`, '--format=%H%x09%an%x09%ae'],
    { cwd },
  );
  const humanCommits = findHumanCommits(logOutput);
  return {
    protected: humanCommits.length > 0,
    prUrl: openPrUrl,
    humanCommits,
  };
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

  const ghEnv = { ...env, GH_TOKEN: env.INPUT_TOKEN || env.GH_TOKEN || '' };
  const humanProtection = detectProtectedHumanSyncPr({
    baseBranch,
    syncBranch,
    env: ghEnv,
  });
  if (humanProtection.protected) {
    const summary =
      `Skipping automatic insiders sync for \`${version}\`: open PR ${humanProtection.prUrl} on ` +
      `\`${syncBranch}\` contains ${humanProtection.humanCommits.length} human commit(s).`;
    process.stdout.write(`${summary}\n`);
    try {
      runCommand(
        'gh',
        [
          'pr',
          'comment',
          humanProtection.prUrl,
          '--body',
          `Upstream insiders \`${version}\` is available, but automatic overwrite was skipped because \`${syncBranch}\` contains ${humanProtection.humanCommits.length} human commit(s). Merge or rebase this PR to resume automated syncs.`,
        ],
        { env: ghEnv },
      );
    } catch {
      // Best-effort PR notification; protection still holds.
    }
    writeOutput('check-passed', 'true');
    writeOutput('merged-version', '');
    writeOutput('merged-sha', '');
    writeOutput('pr-url', humanProtection.prUrl);
    return {
      version,
      checkPassed: true,
      changed: false,
      skippedHumanCommits: true,
      prUrl: humanProtection.prUrl,
      mergedVersion: '',
      mergedSha: '',
    };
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

  commitAndPushBranch({
    branch: syncBranch,
    message: `chore(insiders): sync Univer SDK to ${version}`,
  });

  const { title, body } = buildSyncPrCopy({ version, checkPassed, updateCommand, baseBranch });
  const prUrl = upsertPullRequest({
    base: baseBranch,
    head: syncBranch,
    title,
    body,
    env: ghEnv,
  });
  writeOutput('pr-url', prUrl);

  if (checkPassed) {
    mergePullRequest({
      prUrl,
      mode: 'squash',
      deleteBranch: false,
      bestEffort: false,
      env: ghEnv,
    });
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
