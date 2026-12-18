import {execFileSync} from 'node:child_process';
import {appendFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = (ok, message) => { if (!ok) throw Error(message); };
const commitPattern = /^[0-9a-f]{40}$/u;
const tagPattern = /^[A-Za-z0-9._/@+-]+$/u;
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

function validateTagAndCommit(tag, commit) {
  const cleanTag = String(tag ?? '').trim();
  const cleanCommit = String(commit ?? '').trim().toLowerCase();
  require(cleanTag && tagPattern.test(cleanTag) && !cleanTag.includes('..') && !cleanTag.startsWith('/'),
    `Invalid Git tag name "${tag}"`);
  require(commitPattern.test(cleanCommit),
    `Invalid 40-hex commit SHA "${commit}"`);
  return {cleanTag, cleanCommit};
}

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
  const {cleanTag, cleanCommit} = validateTagAndCommit(tag, commit);
  const cleanRemote = String(remote ?? 'origin').trim() || 'origin';
  const cwd = resolve(workingDirectory);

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
    git(['config', 'user.name', BOT_NAME], cwd);
  }
  try {
    git(['config', 'user.email'], cwd);
  } catch {
    git(['config', 'user.email', BOT_EMAIL], cwd);
  }

  const tagMessage = String(message ?? '').trim() || `Release ${cleanTag}`;
  git(['tag', '-a', cleanTag, cleanCommit, '-m', tagMessage], cwd);
  git(['push', cleanRemote, `refs/tags/${cleanTag}`], cwd);
  return {status: 'created', tag: cleanTag, commit: cleanCommit};
}

export async function createReleaseTagViaApi({
  tag,
  commit,
  message = '',
  repository,
  token,
  apiUrl = 'https://api.github.com',
}, {fetchImpl = fetch, now = () => new Date().toISOString()} = {}) {
  const {cleanTag, cleanCommit} = validateTagAndCommit(tag, commit);
  const cleanRepo = String(repository ?? '').trim();
  const cleanToken = String(token ?? '').trim();
  const baseUrl = String(apiUrl || 'https://api.github.com').replace(/\/+$/u, '');
  require(repoPattern.test(cleanRepo), `Invalid repository "${repository}"`);
  require(Boolean(cleanToken), 'Missing github-token for GitHub REST API tag mode');

  const headers = {
    Authorization: `Bearer ${cleanToken}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function ghJson(url, init = {}) {
    const resp = await fetchImpl(url, {...init, headers: {...headers, ...init.headers}});
    const text = await resp.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
    return {status: resp.status, ok: resp.ok, json, text};
  }

  const encodedTag = encodeURIComponent(cleanTag).replace(/%2F/giu, '/');
  const refUrl = `${baseUrl}/repos/${cleanRepo}/git/ref/tags/${encodedTag}`;
  const existingRef = await ghJson(refUrl);
  if (existingRef.ok && existingRef.json?.object?.sha) {
    let existingCommit = String(existingRef.json.object.sha).toLowerCase();
    if (existingRef.json.object.type === 'tag') {
      const tagObj = await ghJson(`${baseUrl}/repos/${cleanRepo}/git/tags/${existingCommit}`);
      require(tagObj.ok && tagObj.json?.object?.sha,
        `Failed to dereference annotated tag "${cleanTag}" (HTTP ${tagObj.status}): ${tagObj.text.slice(0, 200)}`);
      existingCommit = String(tagObj.json.object.sha).toLowerCase();
    }
    require(existingCommit === cleanCommit,
      `Tag "${cleanTag}" already exists on "${cleanRepo}" pointing to ${existingCommit}, expected ${cleanCommit}`);
    return {status: 'existing', tag: cleanTag, commit: cleanCommit};
  }
  require(existingRef.status === 404,
    `Failed to query tag "${cleanTag}" on "${cleanRepo}" (HTTP ${existingRef.status}): ${existingRef.text.slice(0, 200)}`);

  const commitCheck = await ghJson(`${baseUrl}/repos/${cleanRepo}/git/commits/${cleanCommit}`);
  require(commitCheck.ok,
    `Target commit ${cleanCommit} not found on "${cleanRepo}" (HTTP ${commitCheck.status}): ${commitCheck.text.slice(0, 200)}`);

  const tagMessage = String(message ?? '').trim() || `Release ${cleanTag}`;
  const createdTagObj = await ghJson(`${baseUrl}/repos/${cleanRepo}/git/tags`, {
    method: 'POST',
    body: JSON.stringify({
      tag: cleanTag,
      message: tagMessage,
      object: cleanCommit,
      type: 'commit',
      tagger: {name: BOT_NAME, email: BOT_EMAIL, date: now()},
    }),
  });
  require(createdTagObj.ok && createdTagObj.json?.sha,
    `Failed to create annotated tag object "${cleanTag}" (HTTP ${createdTagObj.status}): ${createdTagObj.text.slice(0, 200)}`);

  const createdRef = await ghJson(`${baseUrl}/repos/${cleanRepo}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({
      ref: `refs/tags/${cleanTag}`,
      sha: createdTagObj.json.sha,
    }),
  });
  require(createdRef.ok,
    `Failed to create ref "refs/tags/${cleanTag}" (HTTP ${createdRef.status}): ${createdRef.text.slice(0, 200)}`);

  return {status: 'created', tag: cleanTag, commit: cleanCommit};
}

async function runCli() {
  const token = String(process.env.TAG_GITHUB_TOKEN ?? '').trim();
  const result = token
    ? await createReleaseTagViaApi({
        tag: process.env.TAG_NAME,
        commit: process.env.TAG_COMMIT,
        message: process.env.TAG_MESSAGE,
        repository: process.env.TAG_REPOSITORY || process.env.GITHUB_REPOSITORY,
        token,
        apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
      })
    : createReleaseTag({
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
