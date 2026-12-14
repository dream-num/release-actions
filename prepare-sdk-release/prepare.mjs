import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const FORMAL_OR_PRERELEASE_SEMVER_RE =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(alpha|beta|rc)\.[0-9A-Za-z.-]+)?$/u;
const SAFE_DIR_SEGMENT_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;

export function validateReleaseTargetVersion(raw) {
  const version = String(raw ?? '').trim().replace(/^v/u, '');
  if (!FORMAL_OR_PRERELEASE_SEMVER_RE.test(version)) {
    throw new Error(
      `target-version must be a formal SemVer (X.Y.Z or X.Y.Z-(alpha|beta|rc).N), got: ${String(raw ?? '')}`,
    );
  }
  return version;
}

export function parsePackageDirs(raw) {
  const dirs = String(raw ?? 'packages')
    .split(/[\s,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (dirs.length === 0) {
    throw new Error('package-dirs must list at least one workspace directory');
  }
  for (const dir of dirs) {
    if (!SAFE_DIR_SEGMENT_RE.test(dir) || dir.includes('..')) {
      throw new Error(`Invalid package-dirs entry: ${dir}`);
    }
  }
  return [...new Set(dirs)];
}

export function bumpCohortManifests(rootDir, packageDirs, targetVersion) {
  const bumpedPackages = [];
  for (const base of packageDirs) {
    const absBase = join(rootDir, base);
    if (!existsSync(absBase)) continue;
    for (const dir of readdirSync(absBase).sort()) {
      const manifestPath = join(absBase, dir, 'package.json');
      if (!existsSync(manifestPath)) continue;
      const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (pkg.private === false) {
        pkg.version = targetVersion;
        writeFileSync(manifestPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
        bumpedPackages.push(pkg.name || `${base}/${dir}`);
      }
    }
  }
  if (bumpedPackages.length === 0) {
    throw new Error(`No non-private Release Cohort packages found under: ${packageDirs.join(', ')}`);
  }
  return bumpedPackages;
}

export function buildPreparePrCopy({ version, updateCommand, checkCommand, bumpedCount, prTitle = '' }) {
  const title = prTitle.trim() || `chore(release): prepare SDK release ${version}`;
  const body = [
    `Automated release preparation for \`${version}\`:`,
    '',
    `- Aligned upstream Univer SDK dependencies via \`${updateCommand}\``,
    `- Bumped ${bumpedCount} Release Cohort \`package.json\` manifests to \`${version}\``,
    `- Verified \`${checkCommand}\``,
  ].join('\n');
  return { title, body };
}

function writeOutput(name, value, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) return;
  appendFileSync(outputPath, `${name}=${value}\n`, 'utf8');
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

function configureGitPushAuth(token) {
  const isAppOrGatewayToken = token.startsWith('agj_') || token.startsWith('ghs_');
  const botName = isAppOrGatewayToken ? 'univer-dev-worker[bot]' : 'github-actions[bot]';
  const botEmail = isAppOrGatewayToken
    ? '6057167+univer-dev-worker[bot]@users.noreply.github.com'
    : '41898282+github-actions[bot]@users.noreply.github.com';

  runCommand('git', ['config', '--local', 'user.name', botName]);
  runCommand('git', ['config', '--local', 'user.email', botEmail]);
  spawnSync('git', ['config', '--local', '--unset-all', 'http.https://github.com/.extraheader'], { stdio: 'ignore' });
  runCommand('git', [
    'config',
    '--local',
    'credential.https://github.com.helper',
    '!f() { echo "username=x-access-token"; echo "password=${GH_TOKEN}"; }; f',
  ]);
}

export function runPrepare(env = process.env) {
  const version = validateReleaseTargetVersion(env.INPUT_TARGET_VERSION);
  const packageDirs = parsePackageDirs(env.INPUT_PACKAGE_DIRS ?? 'packages');
  const updateCommand = String(env.INPUT_UPDATE_COMMAND ?? '').trim();
  const checkCommand = String(env.INPUT_CHECK_COMMAND ?? '').trim();
  const baseBranch = String(env.INPUT_BASE_BRANCH ?? env.GITHUB_REF_NAME ?? 'main').trim() || 'main';
  const branchPrefix = String(env.INPUT_BRANCH_PREFIX ?? 'chore/prepare-release-').trim() || 'chore/prepare-release-';
  const prTitle = String(env.INPUT_PR_TITLE ?? '');
  const token = String(env.INPUT_TOKEN || env.GH_TOKEN || '').trim();

  if (!updateCommand || !checkCommand) {
    throw new Error('prepare-sdk-release requires both update-command and check-command');
  }
  if (!token) {
    throw new Error('prepare-sdk-release requires a GitHub token');
  }

  const cmdEnv = { ...env, TARGET_VERSION: version };
  const updateStatus = runShell(updateCommand, cmdEnv);
  if (updateStatus !== 0) {
    throw new Error(`update-command failed with exit code ${updateStatus}`);
  }

  const bumpedPackages = bumpCohortManifests(process.cwd(), packageDirs, version);
  process.stdout.write(`Bumped ${bumpedPackages.length} Release Cohort package manifests to ${version}\n`);

  const checkStatus = runShell(checkCommand, cmdEnv);
  if (checkStatus !== 0) {
    throw new Error(`check-command failed with exit code ${checkStatus}`);
  }

  writeOutput('target-version', version, env.GITHUB_OUTPUT);
  writeOutput('bumped-count', String(bumpedPackages.length), env.GITHUB_OUTPUT);

  const dirty = runCommand('git', ['status', '--porcelain']);
  if (!dirty) {
    process.stdout.write(`No changes to commit for ${version}.\n`);
    writeOutput('pr-url', '', env.GITHUB_OUTPUT);
    return { version, bumpedCount: bumpedPackages.length, changed: false, prUrl: '' };
  }

  const branch = `${branchPrefix}${version}`;
  const { title, body } = buildPreparePrCopy({
    version,
    updateCommand,
    checkCommand,
    bumpedCount: bumpedPackages.length,
    prTitle,
  });

  const ghEnv = { ...env, GH_TOKEN: token };
  configureGitPushAuth(token);
  runCommand('git', ['checkout', '-B', branch]);
  runCommand('git', ['add', '-A']);
  runCommand('git', ['commit', '-m', title]);
  runCommand('git', ['push', '--force-with-lease', 'origin', branch], { env: ghEnv });

  let prUrl = runCommand(
    'gh',
    ['pr', 'list', '--head', branch, '--base', baseBranch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // ""'],
    { env: ghEnv },
  );
  if (!prUrl) {
    prUrl = runCommand(
      'gh',
      ['pr', 'create', '--base', baseBranch, '--head', branch, '--title', title, '--body', body],
      { env: ghEnv },
    );
  } else {
    runCommand('gh', ['pr', 'edit', prUrl, '--title', title, '--body', body], { env: ghEnv });
  }

  writeOutput('pr-url', prUrl, env.GITHUB_OUTPUT);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `## Release Preparation PR\n- Target version: \`${version}\`\n- Bumped packages: \`${bumpedPackages.length}\`\n- PR: ${prUrl}\n`,
      'utf8',
    );
  }

  return { version, bumpedCount: bumpedPackages.length, changed: true, prUrl };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPrepare();
}
