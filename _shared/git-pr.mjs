import { execFileSync } from 'node:child_process';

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
  exec('git', ['push', '--force-with-lease', '-u', 'origin', branch], { cwd, env });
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
  if (!targetBase || targetBase.startsWith('-')) {
    throw new Error(`Invalid base branch "${base}"`);
  }
  configureBotIdentity({ cwd, env, exec });
  if (files.length > 0) {
    exec('git', ['add', '--', ...files], { cwd, env });
  } else {
    exec('git', ['add', '-A'], { cwd, env });
  }
  exec('git', ['commit', '-m', message], { cwd, env });
  const commit = exec('git', ['rev-parse', 'HEAD'], { cwd, env });
  exec('git', ['push', 'origin', `HEAD:refs/heads/${targetBase}`], { cwd, env });
  return { commit };
}

export function upsertPullRequest({
  base,
  head,
  title,
  body,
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
    prUrl = exec(
      'gh',
      ['pr', 'create', '--base', base, '--head', head, '--title', title, '--body', body],
      { cwd, env },
    );
  } else {
    exec('gh', ['pr', 'edit', prUrl, '--title', title, '--body', body], { cwd, env });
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
