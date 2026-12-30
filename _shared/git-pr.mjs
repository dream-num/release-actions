import { execFileSync, spawnSync } from 'node:child_process';

export const DEFAULT_GIT_BOT_NAME = 'github-actions[bot]';
export const DEFAULT_GIT_BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

function defaultExec(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    ...opts,
  }).trim();
}

export function configureBotIdentity({
  cwd,
  env,
  name = DEFAULT_GIT_BOT_NAME,
  email = DEFAULT_GIT_BOT_EMAIL,
  exec = defaultExec,
} = {}) {
  exec('git', ['config', 'user.name', name], { cwd, env });
  exec('git', ['config', 'user.email', email], { cwd, env });
}

export function buildGitAuthEnv({ cwd, env = process.env, exec = defaultExec } = {}) {
  const token = typeof env?.GH_TOKEN === 'string' ? env.GH_TOKEN.trim() : '';
  if (!token) return env;

  let remoteUrl = '';
  try {
    remoteUrl = exec('git', ['remote', 'get-url', 'origin'], { cwd, env }) || '';
  } catch {
    return env;
  }

  let parsed;
  try {
    parsed = new URL(remoteUrl.trim());
  } catch {
    return env;
  }
  if (parsed.protocol !== 'https:') return env;

  const configKey = `http.${parsed.origin}/.extraheader`;
  const basicAuth = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');

  const nextEnv = { ...env };
  const existingCount = Number.parseInt(String(nextEnv.GIT_CONFIG_COUNT ?? '0'), 10);
  const baseIdx = Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0;

  // Clear any existing extraheader (e.g. actions/checkout's github.token) before applying GH_TOKEN.
  nextEnv[`GIT_CONFIG_KEY_${baseIdx}`] = configKey;
  nextEnv[`GIT_CONFIG_VALUE_${baseIdx}`] = '';
  nextEnv[`GIT_CONFIG_KEY_${baseIdx + 1}`] = configKey;
  nextEnv[`GIT_CONFIG_VALUE_${baseIdx + 1}`] = `AUTHORIZATION: basic ${basicAuth}`;
  nextEnv.GIT_CONFIG_COUNT = String(baseIdx + 2);
  return nextEnv;
}

export function commitAndPushBranch({
  branch,
  message,
  baseRef,
  commitIfDirty = true,
  cwd,
  env,
  exec = defaultExec,
}) {
  configureBotIdentity({ cwd, env, exec });
  if (branch) {
    const checkoutArgs = baseRef ? ['checkout', '-B', branch, baseRef] : ['checkout', '-B', branch];
    exec('git', checkoutArgs, { cwd, env });
  }
  const dirty = exec('git', ['status', '--porcelain'], { cwd, env });
  let committed = false;
  if (dirty || !commitIfDirty) {
    exec('git', ['add', '-A'], { cwd, env });
    exec('git', ['commit', '-m', message], { cwd, env });
    committed = true;
  }
  const pushEnv = buildGitAuthEnv({ cwd, env, exec });
  exec('git', ['push', '--force-with-lease', '-u', 'origin', branch], { cwd, env: pushEnv });
  return { committed };
}

export function commitAndDirectPush({
  base,
  message,
  files = [],
  cwd,
  env,
  exec = defaultExec,
}) {
  const targetBase = String(base ?? '').trim();
  if (
    !targetBase ||
    targetBase.startsWith('-') ||
    targetBase.startsWith('refs/heads/') ||
    /\s/u.test(targetBase) ||
    targetBase.includes('..')
  ) {
    throw new Error(`Invalid base branch "${base}"`);
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Refusing direct-push: explicit non-empty files list is required');
  }

  const preStaged = exec('git', ['diff', '--cached', '--name-only'], { cwd, env });
  if (preStaged) {
    throw new Error(
      `Refusing direct-push: git index already contains staged changes (${preStaged.split(/\r?\n/u).join(', ')})`,
    );
  }

  const authEnv = buildGitAuthEnv({ cwd, env, exec });
  const lsRemoteOutput = exec(
    'git',
    ['ls-remote', '--heads', 'origin', `refs/heads/${targetBase}`],
    { cwd, env: authEnv },
  );
  const remoteBaseSha = (lsRemoteOutput || '').split(/\s+/u)[0] || '';
  if (!/^[0-9a-f]{40}$/iu.test(remoteBaseSha)) {
    throw new Error(`Remote base branch "refs/heads/${targetBase}" does not exist on origin`);
  }
  const headSha = exec('git', ['rev-parse', 'HEAD'], { cwd, env });
  if (headSha !== remoteBaseSha) {
    throw new Error(
      `Refusing direct-push: HEAD (${headSha}) does not match origin/${targetBase} (${remoteBaseSha})`,
    );
  }

  configureBotIdentity({ cwd, env, exec });
  exec('git', ['add', '--', ...files], { cwd, env });
  exec('git', ['commit', '-m', message], { cwd, env });
  const commit = exec('git', ['rev-parse', 'HEAD'], { cwd, env });
  exec('git', ['push', 'origin', `HEAD:refs/heads/${targetBase}`], { cwd, env: authEnv });
  return { commit };
}

export function upsertPullRequest({
  base,
  head,
  title,
  body,
  draft = false,
  cwd,
  env,
  exec = defaultExec,
}) {
  let prUrl = exec(
    'gh',
    ['pr', 'list', '--head', head, '--base', base, '--state', 'open', '--json', 'url', '--jq', '.[0].url // ""'],
    { cwd, env },
  );
  if (!prUrl) {
    const createArgs = ['pr', 'create', '--base', base, '--head', head, '--title', title, '--body', body];
    if (draft) createArgs.push('--draft');
    prUrl = exec('gh', createArgs, { cwd, env });
  } else {
    exec('gh', ['pr', 'edit', prUrl, '--title', title, '--body', body], { cwd, env });
    if (draft) {
      const isDraft = exec('gh', ['pr', 'view', prUrl, '--json', 'isDraft', '--jq', '.isDraft'], { cwd, env });
      if (isDraft === 'false') {
        exec('gh', ['pr', 'ready', '--undo', prUrl], { cwd, env });
      }
    }
  }
  return prUrl;
}

export function mergePullRequest({
  prUrl,
  mode = 'auto-squash',
  deleteBranch = true,
  bestEffort = true,
  cwd,
  env,
  exec = defaultExec,
}) {
  if (!prUrl || mode === 'none') return false;
  const args = ['pr', 'merge', prUrl];
  if (mode === 'auto-squash') {
    args.push('--auto', '--squash');
  } else if (mode === 'squash') {
    args.push('--squash');
  } else {
    throw new Error(`Unsupported PR merge mode: "${mode}"`);
  }
  args.push(deleteBranch ? '--delete-branch' : '--delete-branch=false');

  try {
    exec('gh', args, { cwd, env });
    return true;
  } catch (error) {
    if (!bestEffort) throw error;
    console.warn('::warning::Could not enable auto-merge; merge manually once CI checks pass.');
    return false;
  }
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

export function findOpenSyncPr({ baseBranch, syncBranch, cwd, env = process.env, exec = defaultExec }) {
  try {
    const out = exec(
      'gh',
      ['pr', 'list', '--head', syncBranch, '--base', baseBranch, '--state', 'open', '--json', 'url', '--jq', '.[0].url'],
      { cwd, env },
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
  env = process.env,
  exec = defaultExec,
}) {
  const openPrUrl = findOpenSyncPr({ baseBranch, syncBranch, cwd, env, exec });
  if (!openPrUrl) {
    return { protected: false, prUrl: '', humanCommits: [], hasRemoteBranch: false };
  }
  const authEnv = buildGitAuthEnv({ cwd, env, exec });
  const hasSyncBranch =
    spawnSync('git', ['ls-remote', '--exit-code', '--heads', 'origin', syncBranch], {
      cwd,
      env: authEnv,
      stdio: 'ignore',
    }).status === 0;
  if (!hasSyncBranch) {
    return { protected: false, prUrl: openPrUrl, humanCommits: [], hasRemoteBranch: false };
  }
  exec('git', ['fetch', 'origin', syncBranch], { cwd, env: authEnv });
  const logOutput = exec(
    'git',
    ['log', `origin/${baseBranch}..origin/${syncBranch}`, '--format=%H%x09%an%x09%ae'],
    { cwd, env },
  );
  const humanCommits = findHumanCommits(logOutput);
  return {
    protected: humanCommits.length > 0,
    prUrl: openPrUrl,
    humanCommits,
    hasRemoteBranch: true,
  };
}
