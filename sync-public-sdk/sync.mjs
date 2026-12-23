import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  commitAndPushBranch,
  configureBotIdentity,
  mergePullRequest,
  upsertPullRequest,
} from '../_shared/git-pr.mjs';
import { parseSemVer, planSyncRoute } from './plan.mjs';

const PUBLIC_NPM_REGISTRY = 'https://registry.npmjs.org/';
const INSIDER_NPM_REGISTRY = 'https://insider-npm-registry.univer.work/';
const INSIDER_OR_DEV_RE = /insider-npm-registry\.univer\.work|-dev\./;
const UNIVER_SCOPES = ['@univerjs/', '@univerjs-pro/', '@univer-cli/'];
const INSIDER_NPMRC_CONTENT =
  '@univerjs:registry=https://insider-npm-registry.univer.work/\n' +
  '@univerjs-pro:registry=https://insider-npm-registry.univer.work/\n' +
  '@univer-cli:registry=https://insider-npm-registry.univer.work/\n';

function execGit(args, allowFail = false) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    if (allowFail) return '';
    throw error;
  }
}

function execCmd(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
}

function readBranchSdkVersion(ref, versionManifestPath, versionPackage) {
  const content = execGit(['show', `${ref}:${versionManifestPath}`], true);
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

const PNPM_LOCKFILE_RE = /(^|\/)pnpm-lock\.yaml$/u;

function defaultExec(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  }).trim();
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

function writeOutputs(outputs) {
  const outFile = process.env.GITHUB_OUTPUT;
  if (!outFile) return;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  appendFileSync(outFile, `${lines.join('\n')}\n`, 'utf8');
}

export async function runSync(env = process.env) {
  const rawVersion = (env.SYNC_VERSION ?? '').trim();
  if (!rawVersion) throw new Error('SYNC_VERSION is required');
  const version = parseSemVer(rawVersion).raw;

  const mainBranch = (env.SYNC_MAIN_BRANCH ?? 'main').trim() || 'main';
  const nextBranch = (env.SYNC_NEXT_BRANCH ?? 'next').trim() || 'next';
  const explicitTargetBranch = (env.SYNC_TARGET_BRANCH ?? '').trim() || undefined;
  const layout = (env.SYNC_LOCKFILE_LAYOUT ?? 'workspace').trim();
  const subdirsGlobRoot = (env.SYNC_SUBDIRS_ROOT ?? 'examples').trim();
  const versionManifestPath = (env.SYNC_VERSION_MANIFEST ?? 'package.json').trim();
  const versionPackage = (env.SYNC_VERSION_PACKAGE ?? '').trim();
  const bumpDeps = (env.SYNC_BUMP_UNIVER_DEPS ?? 'false').trim() === 'true';
  const registryMode = (env.SYNC_REGISTRY_MODE ?? 'public').trim() || 'public';
  if (!['public', 'insider'].includes(registryMode)) {
    throw new Error(`Invalid SYNC_REGISTRY_MODE "${registryMode}" (expected "public" or "insider")`);
  }
  const isInsiderMode = registryMode === 'insider';

  execGit(['fetch', 'origin', mainBranch]);
  const nextBranchExists = Boolean(execGit(['ls-remote', '--heads', 'origin', nextBranch], true));
  if (nextBranchExists) {
    execGit(['fetch', 'origin', nextBranch]);
  }

  const mainVersion = versionPackage
    ? readBranchSdkVersion(`origin/${mainBranch}`, versionManifestPath, versionPackage)
    : undefined;
  const nextVersion =
    nextBranchExists && versionPackage
      ? readBranchSdkVersion(`origin/${nextBranch}`, versionManifestPath, versionPackage)
      : undefined;

  const plan = planSyncRoute({
    version,
    mainVersion,
    nextVersion,
    nextBranchExists,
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
  execGit(['checkout', '-B', branchName, `origin/${plan.baseBranch}`]);

  if (plan.baseBranch !== plan.targetBranch) {
    mergeTargetBranchIntoWorkingTree(plan.targetBranch, { branchName });
  }

  if (isInsiderMode) {
    writeFileSync('.npmrc', INSIDER_NPMRC_CONTENT);
  } else {
    const trackedNpmrcs = execGit(['ls-files', '--', '*.npmrc', '.npmrc'], true)
      .split('\n')
      .filter(Boolean);
    for (const file of trackedNpmrcs) {
      if (existsSync(file) && readFileSync(file, 'utf8').includes('insider-npm-registry.univer.work')) {
        execGit(['rm', '-f', file]);
      }
    }
  }

  if (bumpDeps) {
    const baseCohortVersions =
      plan.baseBranch !== plan.targetBranch
        ? [nextVersion, mainVersion].filter(Boolean)
        : [plan.baseBranch === nextBranch ? nextVersion : mainVersion].filter(Boolean);
    const manifests = execGit(['ls-files', '--', 'package.json', '*/package.json', '*/*/package.json'], true)
      .split('\n')
      .filter(Boolean);
    for (const manifest of manifests) {
      updateManifestDependencies(manifest, version, baseCohortVersions);
    }
  }

  const installArgs = isInsiderMode
    ? ['install', '--lockfile-only', '--no-frozen-lockfile']
    : ['install', '--lockfile-only', '--no-frozen-lockfile', `--registry=${PUBLIC_NPM_REGISTRY}`];
  const lockfilesToCheck = [];
  if (layout === 'per-subdir') {
    const entries = readdirSync(subdirsGlobRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    const dirs = entries
      .map((entry) => join(subdirsGlobRoot, entry.name))
      .filter((dir) => existsSync(join(dir, 'package.json')));
    for (const dir of dirs) {
      execCmd('pnpm', ['--dir', dir, ...installArgs]);
      lockfilesToCheck.push(join(dir, 'pnpm-lock.yaml'));
    }
  } else {
    execCmd('pnpm', installArgs);
    lockfilesToCheck.push('pnpm-lock.yaml');
  }

  if (!isInsiderMode) {
    for (const lf of lockfilesToCheck) {
      if (!existsSync(lf)) continue;
      const content = readFileSync(lf, 'utf8');
      if (INSIDER_OR_DEV_RE.test(content)) {
        throw new Error(`Regenerated lockfile "${lf}" still contains Insider or -dev prerelease entries`);
      }
    }
  }

  const dirty = execGit(['status', '--porcelain'], true);
  if (!dirty && plan.baseBranch === plan.targetBranch) {
    console.log(`Target branch ${plan.targetBranch} is already clean on ${registryMode} npm for ${version}.`);
    writeOutputs({
      action: 'noop',
      reason: 'already-clean',
      pr_url: '',
      target_branch: plan.targetBranch,
    });
    return;
  }

  const prTitle = isInsiderMode
    ? `chore(release): verify insider candidate ${version}`
    : `chore(release): sync public npm ${version}`;
  const prBody = isInsiderMode
    ? `Automated Insider candidate verification for \`${version}\` (\`${plan.baseBranch}\` -> \`${plan.targetBranch}\`, reason: \`${plan.reason}\`).\n\n- Uses temporary scoped Insider \`.npmrc\` (\`${INSIDER_NPM_REGISTRY}\`)\n- Refreshes lockfile(s) against Insider candidate packages for pre-promotion CI verification\n- **Do not merge before public promotion** (auto-merge is disabled; for stable versions targeting \`main\`, a red \`merge-gate\` is expected protection against premature merge; superseded and auto-closed by \`chore/public-npm-${version}\` after promotion).`
    : `Automated public npm sync for \`${version}\` (\`${plan.baseBranch}\` -> \`${plan.targetBranch}\`, reason: \`${plan.reason}\`).\n\n- Removes any temporary Insider \`.npmrc\`\n- Refreshes lockfile(s) cleanly from \`https://registry.npmjs.org/\`\n- Auto-merge enabled once all CI & merge-gate checks pass.`;

  commitAndPushBranch({
    branch: branchName,
    message: prTitle,
    commitIfDirty: true,
  });

  const prUrl = upsertPullRequest({
    base: plan.targetBranch,
    head: branchName,
    title: prTitle,
    body: prBody,
  });

  if (!isInsiderMode) {
    mergePullRequest({
      prUrl,
      mode: 'auto-squash',
      deleteBranch: true,
      bestEffort: true,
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
