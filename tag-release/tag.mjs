import {execFileSync} from 'node:child_process';
import {appendFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = (ok, message) => { if (!ok) throw Error(message); };
const commitPattern = /^[0-9a-f]{40}$/u;
const tagPattern = /^[A-Za-z0-9._/@+-]+$/u;

function defaultGit(args, cwd) {
  return execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
}

export function parseRemoteTagCommit(lsRemoteOutput, tag) {
  let direct = '';
  let peeled = '';
  for (const line of String(lsRemoteOutput ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, ref] = trimmed.split(/\s+/u);
    if (ref === `refs/tags/${tag}^{}`) peeled = sha;
    else if (ref === `refs/tags/${tag}`) direct = sha;
  }
  return peeled || direct || '';
}

export function createReleaseTag({
  tag,
  commit,
  message = '',
  remote = 'origin',
  workingDirectory = '.',
}, {git = defaultGit} = {}) {
  const cleanTag = String(tag ?? '').trim();
  const cleanCommit = String(commit ?? '').trim().toLowerCase();
  const cleanRemote = String(remote ?? 'origin').trim() || 'origin';
  const cwd = resolve(workingDirectory);

  require(cleanTag && tagPattern.test(cleanTag) && !cleanTag.includes('..') && !cleanTag.startsWith('/'),
    `Invalid Git tag name "${tag}"`);
  require(commitPattern.test(cleanCommit),
    `Invalid 40-hex commit SHA "${commit}"`);

  const lsOutput = git(['ls-remote', '--tags', cleanRemote, `refs/tags/${cleanTag}`, `refs/tags/${cleanTag}^{}`], cwd);
  const existingCommit = parseRemoteTagCommit(lsOutput, cleanTag);
  if (existingCommit) {
    require(existingCommit.toLowerCase() === cleanCommit,
      `Tag "${cleanTag}" already exists on "${cleanRemote}" pointing to ${existingCommit}, expected ${cleanCommit}`);
    return {status: 'existing', tag: cleanTag, commit: cleanCommit};
  }

  try {
    git(['cat-file', '-e', `${cleanCommit}^{commit}`], cwd);
  } catch {
    git(['fetch', '--no-tags', cleanRemote, cleanCommit], cwd);
  }

  try {
    git(['config', 'user.name'], cwd);
  } catch {
    git(['config', 'user.name', 'github-actions[bot]'], cwd);
  }
  try {
    git(['config', 'user.email'], cwd);
  } catch {
    git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], cwd);
  }

  const tagMessage = String(message ?? '').trim() || `Release ${cleanTag}`;
  git(['tag', '-a', cleanTag, cleanCommit, '-m', tagMessage], cwd);
  git(['push', cleanRemote, `refs/tags/${cleanTag}`], cwd);
  return {status: 'created', tag: cleanTag, commit: cleanCommit};
}

async function runCli() {
  const result = createReleaseTag({
    tag: process.env.TAG_NAME,
    commit: process.env.TAG_COMMIT,
    message: process.env.TAG_MESSAGE,
    remote: process.env.TAG_REMOTE || 'origin',
    workingDirectory: process.env.TAG_WORKDIR || '.',
  });

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `status=${result.status}\ntag=${result.tag}\ncommit=${result.commit}\n`,
    );
  }
  console.log(result.status === 'existing'
    ? `Tag ${result.tag} already points to ${result.commit}; skipping.`
    : `Created and pushed tag ${result.tag} at ${result.commit}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runCli().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
