import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildGitAuthEnv,
  commitAndPushBranch,
  configureBotIdentity,
  detectProtectedHumanSyncPr,
  mergePullRequest,
  upsertPullRequest,
} from '../_shared/git-pr.mjs';
import { compareSemVer, parseSemVer, planSyncRoute } from './plan.mjs';

const PUBLIC_NPM_REGISTRY = 'https://registry.npmjs.org/';
const INSIDER_NPM_REGISTRY = 'https://insider-npm-registry.univer.work/';
const INSIDER_OR_DEV_RE = /insider-npm-registry\.univer\.work|-(?:dev|insiders)\./i;
const INSIDERS_PRERELEASE_RE = /-insiders(?:\.|$)/i;
const UNIVER_SCOPES = ['@univerjs/', '@univerjs-pro/', '@univer-cli/'];
const INSIDER_NPMRC_CONTENT =
  '@univerjs:registry=https://insider-npm-registry.univer.work/\n' +
  '@univerjs-pro:registry=https://insider-npm-registry.univer.work/\n' +
  '@univer-cli:registry=https://insider-npm-registry.univer.work/\n';

function execGit(args, allowFail = false, env = process.env) {
  const authEnv = buildGitAuthEnv({ env });
  try {
    return execFileSync('git', args, { encoding: 'utf8', env: authEnv, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    if (allowFail) return '';
    throw error;
  }
}

export function runUpdateCommand(command, { version, cwd, env = process.env } = {}) {
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', command], {
    cwd,
    env: { ...env, TARGET_VERSION: version },
    stdio: 'inherit',
  });
  if (result.error) {
    throw new Error(`update-command failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`update-command failed with exit code ${result.status ?? 1}`);
  }
}

export function assertPublicHygiene(files) {
  for (const file of files) {
    if (!existsSync(file)) continue;
    const content = readFileSync(file, 'utf8');
    if (INSIDER_OR_DEV_RE.test(content)) {
      throw new Error(`Public hygiene check failed: "${file}" still contains Insider or -dev/-insiders entries`);
    }
  }
}

function hasTrackedInsiderRegistry(env = process.env) {
  const candidates = execGit(
    [
      'ls-files',
      '--',
      '*.npmrc',
      '.npmrc',
      'pnpm-workspace.yaml',
      '*/pnpm-workspace.yaml',
      '*/*/pnpm-workspace.yaml',
    ],
    true,
    env,
  )
    .split('\n')
    .filter(Boolean);
  return candidates.some(
    (file) => existsSync(file) && readFileSync(file, 'utf8').includes('insider-npm-registry.univer.work'),
  );
}

function execCmd(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
}

function extractManifestSdkVersion(content, versionPackage) {
  if (!content) return undefined;
  try {
    const pkg = JSON.parse(content);
    const raw = pkg.dependencies?.[versionPackage] ?? pkg.devDependencies?.[versionPackage];
    if (!raw) return undefined;
    return parseSemVer(raw).raw;
  } catch {
    return undefined;
  }
}

function readBranchSdkVersion(ref, versionManifestPath, versionPackage, env = process.env) {
  const content = execGit(['show', `${ref}:${versionManifestPath}`], true, env);
  return extractManifestSdkVersion(content, versionPackage);
}

const PNPM_LOCKFILE_RE = /(^|\/)pnpm-lock\.yaml$/u;

function defaultExec(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  }).trim();
}

export function parseStrictBoolean(raw, name, defaultValue = false) {
  const normalized = (raw ?? '').trim();
  if (!normalized) return defaultValue;
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid ${name} "${raw}" (expected "true" or "false")`);
}

function fetchBranchRef(branch, { cwd, env, exec = defaultExec, depth, blobless = false } = {}) {
  const args = ['fetch', '--no-tags'];
  if (depth) args.push(`--depth=${depth}`);
  if (blobless) args.push('--filter=blob:none');
  args.push('origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  exec('git', args, { cwd, env });
}

function remoteBranchExists(branch, { cwd, env = process.env, exec = defaultExec } = {}) {
  const authEnv = buildGitAuthEnv({ cwd, env, exec });
  const ref = `refs/heads/${branch}`;
  const out = exec('git', ['ls-remote', '--heads', 'origin', ref], { cwd, env: authEnv });
  return out
    .split(/\r?\n/u)
    .some((line) => line.trim().endsWith(`\t${ref}`) || line.trim().endsWith(` ${ref}`));
}

export function isRemoteBranchAncestorOf(
  ancestorBranch,
  descendantBranch,
  { repository = '', cwd, env = process.env, exec = defaultExec } = {},
) {
  try {
    exec('git', ['merge-base', '--is-ancestor', `origin/${ancestorBranch}`, `origin/${descendantBranch}`], {
      cwd,
      env,
    });
    return true;
  } catch {
    // Shallow checkouts may lack the merge-base locally; fall back to GitHub compare API when available.
  }
  const repoSlug = (repository || env.GITHUB_REPOSITORY || '').trim();
  if (!repoSlug) return false;
  try {
    const aheadBy = exec(
      'gh',
      [
        'api',
        `repos/${repoSlug}/compare/${encodeURIComponent(descendantBranch)}...${encodeURIComponent(ancestorBranch)}`,
        '--jq',
        '.ahead_by',
      ],
      { cwd, env },
    );
    return aheadBy === '0';
  } catch {
    return false;
  }
}

export function fastForwardRemoteBranch(
  sourceRef,
  targetBranch,
  expectedTargetSha,
  { cwd, env = process.env, exec = defaultExec } = {},
) {
  if (!/^[0-9a-f]{40}$/iu.test(String(expectedTargetSha ?? '').trim())) {
    throw new Error(`Invalid expected SHA "${expectedTargetSha}" when fast-forwarding "${targetBranch}"`);
  }
  const authEnv = buildGitAuthEnv({ cwd, env, exec });
  const targetRef = `refs/heads/${targetBranch}`;
  exec(
    'git',
    ['push', `--force-with-lease=${targetRef}:${expectedTargetSha}`, 'origin', `${sourceRef}:${targetRef}`],
    { cwd, env: authEnv },
  );
  fetchBranchRef(targetBranch, { cwd, env: authEnv, exec });
}

export function createRemoteBranchFromRef(
  sourceRef,
  targetBranch,
  { cwd, env = process.env, exec = defaultExec } = {},
) {
  const authEnv = buildGitAuthEnv({ cwd, env, exec });
  const targetRef = `refs/heads/${targetBranch}`;
  if (remoteBranchExists(targetBranch, { cwd, env, exec })) {
    fetchBranchRef(targetBranch, { cwd, env: authEnv, exec });
    return { created: false };
  }
  try {
    exec(
      'git',
      ['push', `--force-with-lease=${targetRef}:`, 'origin', `${sourceRef}:${targetRef}`],
      { cwd, env: authEnv },
    );
    fetchBranchRef(targetBranch, { cwd, env: authEnv, exec });
    return { created: true };
  } catch (pushError) {
    if (remoteBranchExists(targetBranch, { cwd, env, exec })) {
      fetchBranchRef(targetBranch, { cwd, env: authEnv, exec });
      return { created: false };
    }
    throw pushError;
  }
}

function hasGitOrigin(cwd, exec = defaultExec) {
  try {
    return Boolean(exec('git', ['remote', 'get-url', 'origin'], { cwd }));
  } catch {
    return false;
  }
}

function hasOpenPrsTargetingBranch(branch, { repository, cwd, env = process.env, exec = defaultExec } = {}) {
  const args = ['pr', 'list', '--base', branch, '--state', 'open', '--limit', '1', '--json', 'url', '--jq', '.[].url'];
  if (repository) {
    args.push('--repo', repository);
  }
  const out = exec('gh', args, { cwd, env });
  return Boolean(out && out.trim());
}

export function cleanupGraduatedNextBranch({
  version,
  mainBranch = 'main',
  nextBranch = 'next',
  versionManifestPath = 'package.json',
  versionPackage = '',
  repository = '',
  remoteUrl = '',
  cwd,
  env = process.env,
  exec = defaultExec,
}) {
  const parsed = parseSemVer(version);
  if (parsed.prerelease.length > 0) {
    return { action: 'skip', reason: 'not-stable' };
  }
  if (nextBranch === mainBranch) {
    return { action: 'skip', reason: 'single-trunk' };
  }
  if (!versionPackage) {
    throw new Error('version-package is required for mode="cleanup-next" to prevent deleting a newer prerelease branch');
  }

  const repoSlug = (repository || env.GITHUB_REPOSITORY || '').trim();
  let workDir = cwd;
  let tempDir;
  try {
    if (!hasGitOrigin(workDir, exec)) {
      const originUrl =
        remoteUrl ||
        (repoSlug ? `${(env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/u, '')}/${repoSlug}.git` : '');
      if (!originUrl) {
        throw new Error(
          'mode="cleanup-next" requires either a git checkout with remote "origin" or GITHUB_REPOSITORY set',
        );
      }
      tempDir = mkdtempSync(join(tmpdir(), 'sync-public-sdk-cleanup-'));
      workDir = tempDir;
      exec('git', ['init', '--quiet'], { cwd: workDir, env });
      exec('git', ['remote', 'add', 'origin', originUrl], { cwd: workDir, env });
    }

    if (!remoteBranchExists(nextBranch, { cwd: workDir, env, exec })) {
      return { action: 'noop', reason: 'no-next-branch' };
    }
    const authEnv = buildGitAuthEnv({ cwd: workDir, env, exec });
    const useBlobless = Boolean(tempDir && /^https?:\/\//iu.test(exec('git', ['remote', 'get-url', 'origin'], { cwd: workDir, env })));
    try {
      fetchBranchRef(nextBranch, { cwd: workDir, env: authEnv, exec, depth: tempDir ? 1 : undefined, blobless: useBlobless });
    } catch (fetchError) {
      if (!remoteBranchExists(nextBranch, { cwd: workDir, env, exec })) {
        return { action: 'noop', reason: 'no-next-branch' };
      }
      throw fetchError;
    }
    const manifestContent = exec('git', ['show', `origin/${nextBranch}:${versionManifestPath}`], {
      cwd: workDir,
      env: authEnv,
    });
    const nextRaw = extractManifestSdkVersion(manifestContent, versionPackage);
    if (!nextRaw) {
      throw new Error(
        `Cannot verify "${versionPackage}" in origin/${nextBranch}:${versionManifestPath}; refusing to delete "${nextBranch}".`,
      );
    }
    const nextVer = parseSemVer(nextRaw);
    if (nextVer.prerelease.length === 0) {
      return { action: 'skip', reason: 'next-not-prerelease', nextVersion: nextVer.raw };
    }
    if (compareSemVer(nextVer, parsed) > 0) {
      return { action: 'skip', reason: 'next-is-newer', nextVersion: nextVer.raw };
    }
    if (hasOpenPrsTargetingBranch(nextBranch, { repository: repoSlug, cwd: workDir, env, exec })) {
      return { action: 'skip', reason: 'open-prs-targeting-next', nextVersion: nextVer.raw };
    }

    const targetRef = `refs/heads/${nextBranch}`;
    const expectedSha = exec('git', ['rev-parse', `origin/${nextBranch}`], { cwd: workDir, env: authEnv });
    try {
      exec(
        'git',
        ['push', `--force-with-lease=${targetRef}:${expectedSha}`, 'origin', `:${targetRef}`],
        { cwd: workDir, env: authEnv },
      );
      return { action: 'deleted', reason: 'graduated-next-deleted', nextVersion: nextVer.raw };
    } catch (deleteError) {
      if (!remoteBranchExists(nextBranch, { cwd: workDir, env, exec })) {
        return { action: 'noop', reason: 'no-next-branch' };
      }
      throw deleteError;
    }
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

export function mergeTargetBranchIntoWorkingTree(
  targetBranch,
  { branchName = 'HEAD', cwd, env, exec = defaultExec } = {},
) {
  configureBotIdentity({ cwd, env, exec });
  const targetRef = `origin/${targetBranch}`;
  try {
    exec('git', ['merge', '--no-edit', targetRef], { cwd, env });
    return { merged: true, resolvedLockfiles: [] };
  } catch (mergeError) {
    let unmergedRaw = '';
    try {
      unmergedRaw = exec('git', ['diff', '--name-only', '--diff-filter=U'], { cwd, env });
    } catch {
      throw mergeError;
    }
    const unmerged = unmergedRaw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    if (unmerged.length === 0) {
      throw mergeError;
    }

    const lockfiles = unmerged.filter((file) => PNPM_LOCKFILE_RE.test(file));
    const otherConflicts = unmerged.filter((file) => !PNPM_LOCKFILE_RE.test(file));
    if (otherConflicts.length > 0) {
      try {
        exec('git', ['merge', '--abort'], { cwd, env });
      } catch {
        // Best-effort cleanup before failing fast.
      }
      throw new Error(
        `Cannot merge ${targetRef} into ${branchName} without manual conflict resolution; conflicting non-lockfile path(s): ${otherConflicts.join(', ')}`,
      );
    }

    for (const file of lockfiles) {
      exec('git', ['checkout', '--ours', '--', file], { cwd, env });
      exec('git', ['add', '--', file], { cwd, env });
    }
    exec('git', ['commit', '--no-edit'], { cwd, env });
    console.log(
      `Merged ${targetRef} into ${branchName} (deferred ${lockfiles.length} conflicted lockfile(s) to regeneration: ${lockfiles.join(', ')})`,
    );
    return { merged: true, resolvedLockfiles: lockfiles };
  }
}

export function updateManifestDependencies(manifestPath, targetVersion, baseCohortVersions) {
  const cohortSet = new Set(
    typeof baseCohortVersions === 'string'
      ? [baseCohortVersions].filter(Boolean)
      : Array.isArray(baseCohortVersions) || baseCohortVersions instanceof Set
        ? [...baseCohortVersions].filter(Boolean)
        : [],
  );
  const raw = readFileSync(manifestPath, 'utf8');
  const pkg = JSON.parse(raw);
  let changed = false;
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, current] of Object.entries(deps)) {
      if (!UNIVER_SCOPES.some((prefix) => name.startsWith(prefix))) continue;
      if (name.endsWith("-binding")) continue;
      if (typeof current !== 'string' || current.startsWith('workspace:')) continue;
      const prefix = current.startsWith('^') ? '^' : current.startsWith('~') ? '~' : '';
      const bareCurrent = current.slice(prefix.length);
      if (cohortSet.size > 0 && !cohortSet.has(bareCurrent)) continue;
      const nextVal = `${prefix}${targetVersion}`;
      if (current !== nextVal) {
        deps[name] = nextVal;
        changed = true;
      }
    }
  }
  if (changed) {
    writeFileSync(manifestPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }
  return changed;
}

export function buildSyncPrContent({ version, baseBranch, targetBranch, reason, isInsiderMode }) {
  const title = isInsiderMode
    ? `chore(release): verify insider candidate ${version}`
    : `chore(release): sync public npm ${version}`;
  const body = isInsiderMode
    ? `**DO NOT MERGE** — Automated Insider candidate CI verification for \`${version}\` (\`${baseBranch}\` -> \`${targetBranch}\`, reason: \`${reason}\`).\n\n- Uses temporary scoped Insider \`.npmrc\` (\`${INSIDER_NPM_REGISTRY}\`)\n- Refreshes lockfile(s) against Insider candidate packages for pre-promotion CI verification only\n- **Never merge this PR** (opened as a Draft PR with auto-merge disabled; contains a temporary internal \`.npmrc\` and is superseded and auto-closed by \`chore/public-npm-${version}\` after public npm promotion).`
    : `Automated public npm sync for \`${version}\` (\`${baseBranch}\` -> \`${targetBranch}\`, reason: \`${reason}\`).\n\n- Removes any temporary Insider \`.npmrc\`\n- Refreshes lockfile(s) cleanly from \`https://registry.npmjs.org/\`\n- Enables auto-merge when supported by repository settings; otherwise ready for review once CI passes.`;
  return { title, body };
}

function writeOutputs(outputs) {
  const outFile = process.env.GITHUB_OUTPUT;
  if (!outFile) return;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  appendFileSync(outFile, `${lines.join('\n')}\n`, 'utf8');
}

export async function runSync(env = process.env) {
  const mode = (env.SYNC_MODE ?? 'sync').trim() || 'sync';
  if (!['sync', 'cleanup-next'].includes(mode)) {
    throw new Error(`Invalid SYNC_MODE "${mode}" (expected "sync" or "cleanup-next")`);
  }
  const rawVersion = (env.SYNC_VERSION ?? '').trim();
  if (!rawVersion) throw new Error('SYNC_VERSION is required');
  const version = parseSemVer(rawVersion).raw;

  const mainBranch = (env.SYNC_MAIN_BRANCH ?? 'main').trim() || 'main';
  const nextBranch = (env.SYNC_NEXT_BRANCH ?? 'next').trim() || 'next';
  const versionManifestPath = (env.SYNC_VERSION_MANIFEST ?? 'package.json').trim();
  const versionPackage = (env.SYNC_VERSION_PACKAGE ?? '').trim();

  if (mode === 'cleanup-next') {
    const result = cleanupGraduatedNextBranch({
      version,
      mainBranch,
      nextBranch,
      versionManifestPath,
      versionPackage,
      env,
    });
    console.log(
      `Cleanup next for ${version}: action=${result.action} reason=${result.reason}${result.nextVersion ? ` (next=${result.nextVersion})` : ''}`,
    );
    writeOutputs({
      action: result.action,
      reason: result.reason,
      pr_url: '',
      target_branch: nextBranch,
    });
    return;
  }

  const manageNextBranch = parseStrictBoolean(env.SYNC_MANAGE_NEXT_BRANCH, 'SYNC_MANAGE_NEXT_BRANCH', false);
  if (manageNextBranch && !versionPackage) {
    throw new Error('version-package is required when manage-next-branch="true"');
  }
  const explicitTargetBranch = (env.SYNC_TARGET_BRANCH ?? '').trim() || undefined;
  const layout = (env.SYNC_LOCKFILE_LAYOUT ?? 'workspace').trim();
  const subdirsGlobRoot = (env.SYNC_SUBDIRS_ROOT ?? 'examples').trim();
  const bumpDeps = parseStrictBoolean(env.SYNC_BUMP_UNIVER_DEPS, 'SYNC_BUMP_UNIVER_DEPS', false);
  const updateCommand = (env.SYNC_UPDATE_COMMAND ?? '').trim();
  const registryMode = (env.SYNC_REGISTRY_MODE ?? 'public').trim() || 'public';
  if (!['public', 'insider'].includes(registryMode)) {
    throw new Error(`Invalid SYNC_REGISTRY_MODE "${registryMode}" (expected "public" or "insider")`);
  }
  const isInsiderMode = registryMode === 'insider';
  if (!isInsiderMode && INSIDERS_PRERELEASE_RE.test(version)) {
    throw new Error(`Public sync rejects -insiders prerelease version "${version}"`);
  }
  if (updateCommand && bumpDeps) {
    throw new Error('Cannot combine update-command with bump-univer-deps=true; choose one update strategy');
  }

  execGit(['fetch', 'origin', mainBranch], false, env);
  const nextBranchExists =
    nextBranch === mainBranch ? true : remoteBranchExists(nextBranch, { env });
  if (nextBranchExists && nextBranch !== mainBranch) {
    execGit(['fetch', 'origin', nextBranch], false, env);
  }
  if (explicitTargetBranch && explicitTargetBranch !== mainBranch && explicitTargetBranch !== nextBranch) {
    if (!remoteBranchExists(explicitTargetBranch, { env })) {
      throw new Error(`Explicit target branch "${explicitTargetBranch}" does not exist on origin`);
    }
    execGit(['fetch', 'origin', explicitTargetBranch], false, env);
  }

  const mainVersion = versionPackage
    ? readBranchSdkVersion(`origin/${mainBranch}`, versionManifestPath, versionPackage)
    : undefined;
  const nextVersion =
    nextBranchExists && versionPackage
      ? nextBranch === mainBranch
        ? mainVersion
        : readBranchSdkVersion(`origin/${nextBranch}`, versionManifestPath, versionPackage)
      : undefined;
  const nextHeadSha =
    nextBranchExists && nextBranch !== mainBranch
      ? execGit(['rev-parse', `origin/${nextBranch}`], false, env)
      : '';
  const nextIsAncestorOfMain =
    manageNextBranch &&
    nextBranchExists &&
    nextBranch !== mainBranch &&
    Boolean(mainVersion && nextVersion) &&
    parseSemVer(nextVersion).prerelease.length === 0 &&
    compareSemVer(parseSemVer(mainVersion), parseSemVer(nextVersion)) > 0
      ? isRemoteBranchAncestorOf(nextBranch, mainBranch, { env })
      : false;

  const plan = planSyncRoute({
    version,
    mainVersion,
    nextVersion,
    nextBranchExists,
    nextIsAncestorOfMain,
    manageNextBranch,
    explicitTargetBranch,
    mainBranch,
    nextBranch,
  });

  if (plan.action === 'skip') {
    console.log(`Skipping public SDK sync for ${version}: ${plan.reason}`);
    writeOutputs({ action: 'skip', reason: plan.reason, pr_url: '', target_branch: '' });
    return;
  }

  console.log(
    `Planned ${registryMode} SDK sync for ${version}: base=${plan.baseBranch} -> target=${plan.targetBranch} (${plan.reason})`,
  );

  const branchName = isInsiderMode ? `chore/verify-insider-${version}` : `chore/public-npm-${version}`;
  const humanProtection = plan.createNextBranch
    ? { protected: false, prUrl: '', humanCommits: [], hasRemoteBranch: false }
    : detectProtectedHumanSyncPr({
        baseBranch: plan.targetBranch,
        syncBranch: branchName,
        env,
      });
  if (humanProtection.protected) {
    console.log(
      `Skipping ${branchName} because open PR ${humanProtection.prUrl} contains human adaptation commit(s).`,
    );
    writeOutputs({
      action: 'noop',
      reason: 'protected-human-pr',
      pr_url: humanProtection.prUrl,
      target_branch: plan.targetBranch,
    });
    return;
  }

  execGit(['checkout', '-B', branchName, `origin/${plan.baseBranch}`], false, env);

  if (plan.baseBranch !== plan.targetBranch && !plan.createNextBranch && !plan.fastForwardNextBranch) {
    mergeTargetBranchIntoWorkingTree(plan.targetBranch, { branchName, env });
  }

  if (!isInsiderMode && plan.baseBranch === plan.targetBranch && versionPackage) {
    const targetVersion = readBranchSdkVersion(`origin/${plan.targetBranch}`, versionManifestPath, versionPackage);
    if (
      targetVersion &&
      compareSemVer(parseSemVer(version), parseSemVer(targetVersion)) === 0 &&
      !hasTrackedInsiderRegistry(env)
    ) {
      console.log(`Target branch ${plan.targetBranch} is already at public SDK version ${version}.`);
      writeOutputs({
        action: 'noop',
        reason: 'already-at-version',
        pr_url: humanProtection.prUrl,
        target_branch: plan.targetBranch,
      });
      return;
    }
  }

  if (isInsiderMode) {
    writeFileSync('.npmrc', INSIDER_NPMRC_CONTENT);
  } else {
    const trackedNpmrcs = execGit(['ls-files', '--', '*.npmrc', '.npmrc'], true, env)
      .split('\n')
      .filter(Boolean);
    for (const file of trackedNpmrcs) {
      if (existsSync(file) && readFileSync(file, 'utf8').includes('insider-npm-registry.univer.work')) {
        execGit(['rm', '-f', file], false, env);
      }
    }
  }

  const lockfilesToCheck = new Set();
  if (updateCommand) {
    runUpdateCommand(updateCommand, { version, env });
  } else {
    if (bumpDeps) {
      const baseCohortVersions =
        plan.createNextBranch || plan.fastForwardNextBranch
          ? [mainVersion].filter(Boolean)
          : plan.baseBranch !== plan.targetBranch
            ? [nextVersion, mainVersion].filter(Boolean)
            : [plan.baseBranch === nextBranch ? nextVersion : mainVersion].filter(Boolean);
      const manifests = execGit(['ls-files', '--', 'package.json', '*/package.json', '*/*/package.json'], true, env)
        .split('\n')
        .filter(Boolean);
      for (const manifest of manifests) {
        updateManifestDependencies(manifest, version, baseCohortVersions);
      }
    }

    const installArgs = isInsiderMode
      ? ['install', '--lockfile-only', '--no-frozen-lockfile']
      : ['install', '--lockfile-only', '--no-frozen-lockfile', `--registry=${PUBLIC_NPM_REGISTRY}`];
    if (layout === 'per-subdir') {
      const entries = readdirSync(subdirsGlobRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
      const dirs = entries
        .map((entry) => join(subdirsGlobRoot, entry.name))
        .filter((dir) => existsSync(join(dir, 'package.json')));
      for (const dir of dirs) {
        execCmd('pnpm', ['--dir', dir, ...installArgs]);
        lockfilesToCheck.add(join(dir, 'pnpm-lock.yaml'));
      }
    } else {
      execCmd('pnpm', installArgs);
      lockfilesToCheck.add('pnpm-lock.yaml');
    }
  }

  if (!isInsiderMode) {
    const trackedHygieneFiles = execGit(
      [
        'ls-files',
        '--',
        'pnpm-lock.yaml',
        '*/pnpm-lock.yaml',
        '*/*/pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        '*/pnpm-workspace.yaml',
        '*/*/pnpm-workspace.yaml',
      ],
      true,
      env,
    )
      .split('\n')
      .filter(Boolean);
    for (const file of trackedHygieneFiles) lockfilesToCheck.add(file);
    assertPublicHygiene([...lockfilesToCheck]);
  }

  const dirty = execGit(['status', '--porcelain'], true, env);
  if (!dirty && (plan.baseBranch === plan.targetBranch || plan.createNextBranch || plan.fastForwardNextBranch)) {
    console.log(`Target branch ${plan.targetBranch} is already clean on ${registryMode} npm for ${version}.`);
    writeOutputs({
      action: 'noop',
      reason: 'already-clean',
      pr_url: humanProtection.prUrl,
      target_branch: plan.targetBranch,
    });
    return;
  }

  if (humanProtection.prUrl && humanProtection.hasRemoteBranch) {
    const untracked = execGit(['ls-files', '--others', '--exclude-standard'], true, env);
    const diffAgainstRemote = spawnSync('git', ['diff', '--quiet', `origin/${branchName}`], {
      env,
      stdio: 'ignore',
    }).status;
    if (!untracked && diffAgainstRemote === 0) {
      console.log(`Existing bot PR ${humanProtection.prUrl} is already up to date for ${version}; skipping push.`);
      writeOutputs({
        action: 'noop',
        reason: 'existing-pr-up-to-date',
        pr_url: humanProtection.prUrl,
        target_branch: plan.targetBranch,
      });
      return;
    }
  }

  const { title: prTitle, body: prBody } = buildSyncPrContent({
    version,
    baseBranch: plan.baseBranch,
    targetBranch: plan.targetBranch,
    reason: plan.reason,
    isInsiderMode,
  });

  if (plan.createNextBranch) {
    const { created } = createRemoteBranchFromRef(`origin/${plan.baseBranch}`, plan.targetBranch, { env });
    if (created) {
      console.log(`Created ephemeral prerelease branch "${plan.targetBranch}" from origin/${plan.baseBranch}.`);
    } else {
      const baseSha = execGit(['rev-parse', `origin/${plan.baseBranch}`], false, env);
      const nextSha = execGit(['rev-parse', `origin/${plan.targetBranch}`], false, env);
      if (baseSha !== nextSha) {
        throw new Error(
          `Concurrent run already created "${plan.targetBranch}" at ${nextSha.slice(0, 7)} (diverged from origin/${plan.baseBranch} ${baseSha.slice(0, 7)}); re-run this workflow to sync against "${plan.targetBranch}".`,
        );
      }
    }
  } else if (plan.fastForwardNextBranch) {
    fastForwardRemoteBranch(`origin/${plan.baseBranch}`, plan.targetBranch, nextHeadSha, { env });
    console.log(`Fast-forwarded unbumped ephemeral branch "${plan.targetBranch}" to origin/${plan.baseBranch}.`);
  }

  commitAndPushBranch({
    branch: branchName,
    message: prTitle,
    commitIfDirty: true,
    env,
  });

  const prUrl = upsertPullRequest({
    base: plan.targetBranch,
    head: branchName,
    title: prTitle,
    body: prBody,
    draft: isInsiderMode,
    env,
  });

  if (!isInsiderMode) {
    mergePullRequest({
      prUrl,
      mode: 'auto-squash',
      deleteBranch: true,
      bestEffort: true,
      env,
    });
    closeSupersededInsiderPr(version, prUrl);
  }

  writeOutputs({
    action: 'pr',
    reason: plan.reason,
    pr_url: prUrl,
    target_branch: plan.targetBranch,
  });
}

export function closeSupersededInsiderPr(version, supersededByUrl, exec = execFileSync) {
  const insiderBranch = `chore/verify-insider-${version}`;
  try {
    const raw = exec(
      'gh',
      ['pr', 'list', '--head', insiderBranch, '--state', 'open', '--json', 'url', '--jq', '.[].url'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    const urls = raw ? raw.split(/\r?\n/u).filter(Boolean) : [];
    for (const url of urls) {
      exec(
        'gh',
        ['pr', 'close', url, '--comment', `Superseded by ${supersededByUrl}`, '--delete-branch'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
      );
      console.log(`Closed superseded insider verification PR: ${url}`);
    }
    return urls;
  } catch (error) {
    console.warn(
      `::warning::Failed to close superseded insider PR on ${insiderBranch}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await runSync();
}
