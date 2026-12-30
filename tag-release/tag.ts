import {execFileSync} from 'node:child_process';
import {appendFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const TAG_PATTERN = /^[A-Za-z0-9._/@+-]+$/u;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
const ERROR_BODY_LIMIT = 1000;
const MAX_REPORTED_WORKFLOW_DIFFS = 20;

function assertInvariant(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}

export interface ReleaseTagResult {
  status: 'created' | 'existing';
  tag: string;
  commit: string;
}

export interface CreateReleaseTagOptions {
  tag: string;
  commit: string;
  message?: string;
  remote?: string;
  workingDirectory?: string;
}

export interface CreateReleaseTagViaApiOptions {
  tag: string;
  commit: string;
  message?: string;
  repository: string;
  token: string;
  apiUrl?: string;
}

export interface GitTreeEntryInfo {
  sha: string;
  mode: string;
}

export interface WorkflowTreeSnapshot {
  exists: boolean;
  sha: string;
  truncated: boolean;
  entries: Map<string, GitTreeEntryInfo>;
}

export interface WorkflowTreeDiffEntry {
  path: string;
  kind: 'modified' | 'only-in-target' | 'only-in-default';
}

export interface WorkflowTreeDiffResult {
  identical: boolean;
  truncated: boolean;
  changes: WorkflowTreeDiffEntry[];
}

interface HttpJsonResponse {
  status: number;
  ok: boolean;
  json: Record<string, unknown> | null;
  text: string;
}

type FetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<{status: number; ok: boolean; text: () => Promise<string>}>;

function validateTagAndCommit(tag: string, commit: string): {cleanTag: string; cleanCommit: string} {
  const cleanTag = String(tag ?? '').trim();
  const cleanCommit = String(commit ?? '').trim().toLowerCase();
  assertInvariant(
    cleanTag && TAG_PATTERN.test(cleanTag) && !cleanTag.includes('..') && !cleanTag.startsWith('/'),
    `Invalid Git tag name "${tag}"`,
  );
  assertInvariant(COMMIT_PATTERN.test(cleanCommit), `Invalid 40-hex commit SHA "${commit}"`);
  return {cleanTag, cleanCommit};
}

function encodeRefPath(refName: string): string {
  return encodeURIComponent(refName).replace(/%2F/giu, '/');
}

export function shellSingleQuote(value: string): string {
  return `'${String(value).replace(/'/gu, `'\\''`)}'`;
}

function defaultGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
}

export function parseRemoteTagCommit(lsRemoteOutput: string, tag: string): string {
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

export function createReleaseTag(
  {tag, commit, message = '', remote = 'origin', workingDirectory = '.'}: CreateReleaseTagOptions,
  {git = defaultGit}: {git?: (args: string[], cwd: string) => string} = {},
): ReleaseTagResult {
  const {cleanTag, cleanCommit} = validateTagAndCommit(tag, commit);
  const cleanRemote = String(remote ?? 'origin').trim() || 'origin';
  const cwd = resolve(workingDirectory);

  const lsOutput = git(
    ['ls-remote', '--tags', cleanRemote, `refs/tags/${cleanTag}`, `refs/tags/${cleanTag}^{}`],
    cwd,
  );
  const existingCommit = parseRemoteTagCommit(lsOutput, cleanTag);
  if (existingCommit) {
    assertInvariant(
      existingCommit.toLowerCase() === cleanCommit,
      `Tag "${cleanTag}" already exists on "${cleanRemote}" pointing to ${existingCommit}, expected ${cleanCommit}`,
    );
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

export function diffWorkflowTrees(
  commitTree: WorkflowTreeSnapshot,
  defaultTree: WorkflowTreeSnapshot,
): WorkflowTreeDiffResult {
  const truncated = commitTree.truncated || defaultTree.truncated;
  if (!commitTree.exists && !defaultTree.exists) {
    return {identical: true, truncated: false, changes: []};
  }
  if (
    commitTree.exists &&
    defaultTree.exists &&
    !truncated &&
    commitTree.sha &&
    commitTree.sha === defaultTree.sha
  ) {
    return {identical: true, truncated: false, changes: []};
  }

  const paths = new Set<string>([...commitTree.entries.keys(), ...defaultTree.entries.keys()]);
  const changes: WorkflowTreeDiffEntry[] = [];
  for (const path of [...paths].sort()) {
    const targetEntry = commitTree.entries.get(path);
    const defaultEntry = defaultTree.entries.get(path);
    if (targetEntry && !defaultEntry) {
      changes.push({path, kind: 'only-in-target'});
    } else if (!targetEntry && defaultEntry) {
      changes.push({path, kind: 'only-in-default'});
    } else if (
      targetEntry &&
      defaultEntry &&
      (targetEntry.sha !== defaultEntry.sha || targetEntry.mode !== defaultEntry.mode)
    ) {
      changes.push({path, kind: 'modified'});
    }
  }

  return {
    identical: !truncated && changes.length === 0 && commitTree.exists === defaultTree.exists,
    truncated,
    changes,
  };
}

function parseWorkflowTreeResponse(resp: HttpJsonResponse): WorkflowTreeSnapshot | null {
  if (resp.status === 404) {
    return {exists: false, sha: '', truncated: false, entries: new Map()};
  }
  if (!resp.ok || !resp.json) return null;
  const sha = typeof resp.json.sha === 'string' ? resp.json.sha.toLowerCase() : '';
  const truncated = Boolean(resp.json.truncated);
  const rawTree = resp.json.tree;
  if (!Array.isArray(rawTree)) return null;
  const entries = new Map<string, GitTreeEntryInfo>();
  for (const item of rawTree) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.path !== 'string' || typeof rec.sha !== 'string') continue;
    entries.set(rec.path, {
      sha: rec.sha.toLowerCase(),
      mode: typeof rec.mode === 'string' ? rec.mode : '',
    });
  }
  return {exists: true, sha, truncated, entries};
}

async function resolveExistingTagCommit(
  baseUrl: string,
  cleanRepo: string,
  cleanTag: string,
  encodedTag: string,
  ghJson: (url: string, init?: RequestInit) => Promise<HttpJsonResponse>,
): Promise<string | null> {
  const refUrl = `${baseUrl}/repos/${cleanRepo}/git/ref/tags/${encodedTag}`;
  const existingRef = await ghJson(refUrl);
  const refObject = existingRef.json?.object as {sha?: unknown; type?: unknown} | undefined;
  if (existingRef.ok && typeof refObject?.sha === 'string' && refObject.sha) {
    let existingCommit = refObject.sha.toLowerCase();
    if (refObject.type === 'tag') {
      const tagObj = await ghJson(`${baseUrl}/repos/${cleanRepo}/git/tags/${existingCommit}`);
      const tagTarget = tagObj.json?.object as {sha?: unknown} | undefined;
      assertInvariant(
        tagObj.ok && typeof tagTarget?.sha === 'string' && tagTarget.sha,
        `Failed to dereference annotated tag "${cleanTag}" (HTTP ${tagObj.status}): ${tagObj.text.slice(0, ERROR_BODY_LIMIT)}`,
      );
      existingCommit = tagTarget.sha.toLowerCase();
    }
    return existingCommit;
  }
  assertInvariant(
    existingRef.status === 404,
    `Failed to query tag "${cleanTag}" on "${cleanRepo}" (HTTP ${existingRef.status}): ${existingRef.text.slice(0, ERROR_BODY_LIMIT)}`,
  );
  return null;
}

async function diagnoseCreateRef403(
  params: {
    baseUrl: string;
    cleanRepo: string;
    cleanTag: string;
    cleanCommit: string;
    tagMessage: string;
  },
  ghJson: (url: string, init?: RequestInit) => Promise<HttpJsonResponse>,
): Promise<string> {
  const {baseUrl, cleanRepo, cleanTag, cleanCommit, tagMessage} = params;
  try {
    const repoResp = await ghJson(`${baseUrl}/repos/${cleanRepo}`);
    const defaultBranch =
      repoResp.ok && typeof repoResp.json?.default_branch === 'string'
        ? repoResp.json.default_branch.trim()
        : '';
    if (!defaultBranch) return '';

    const encodedDefaultBranch = encodeRefPath(defaultBranch);
    const branchRefResp = await ghJson(
      `${baseUrl}/repos/${cleanRepo}/git/ref/heads/${encodedDefaultBranch}`,
    );
    const branchObject = branchRefResp.json?.object as {sha?: unknown} | undefined;
    const defaultHeadSha =
      branchRefResp.ok && typeof branchObject?.sha === 'string'
        ? branchObject.sha.trim().toLowerCase()
        : '';
    if (!COMMIT_PATTERN.test(defaultHeadSha)) return '';

    const [commitTreeResp, defaultTreeResp] = await Promise.all([
      ghJson(`${baseUrl}/repos/${cleanRepo}/git/trees/${cleanCommit}:.github/workflows`),
      ghJson(`${baseUrl}/repos/${cleanRepo}/git/trees/${defaultHeadSha}:.github/workflows`),
    ]);
    const commitTree = parseWorkflowTreeResponse(commitTreeResp);
    const defaultTree = parseWorkflowTreeResponse(defaultTreeResp);
    if (!commitTree || !defaultTree) return '';

    const diff = diffWorkflowTrees(commitTree, defaultTree);
    if (diff.identical) {
      return (
        `\nDiagnostics: POST /git/tags succeeded (token has "contents: write"), and the ".github/workflows" tree at target commit ${cleanCommit} currently matches default branch "${defaultBranch}" (${defaultHeadSha}). ` +
        `Check repository/organization tag rulesets, tag protection rules, default-branch drift between the 403 and this check, or GitHub App integration restrictions.`
      );
    }

    const lines: string[] = [
      '',
      `Root cause: GitHub rejects creating a new ref ("refs/tags/${cleanTag}") via GITHUB_TOKEN (or a GitHub App token without "workflows: write") when the target commit's ".github/workflows/*" tree differs from default branch "${defaultBranch}" (${defaultHeadSha}).`,
      `Note: POST /git/tags succeeded (confirming "contents: write" is present); GitHub's REST API masks the "workflows" permission rejection as HTTP 403 "Resource not accessible by integration".`,
    ];
    if (diff.changes.length > 0) {
      const shown = diff.changes.slice(0, MAX_REPORTED_WORKFLOW_DIFFS);
      const formatted = shown.map((c) => {
        const label =
          c.kind === 'only-in-default' ? `only-in-${defaultBranch}` : c.kind;
        return `.github/workflows/${c.path} (${label})`;
      });
      const overflow =
        diff.changes.length > shown.length
          ? `, (+${diff.changes.length - shown.length} more)`
          : '';
      lines.push(`Differing workflow files: ${formatted.join(', ')}${overflow}`);
    }
    if (diff.truncated) {
      lines.push('Note: GitHub truncated one or more ".github/workflows" tree responses; additional workflow files may differ.');
    }

    const safeMessage = tagMessage.replace(/[\r\n]+/gu, ' ').trim() || `Release ${cleanTag}`;
    const cmd =
      `git fetch origin ${cleanCommit} && ` +
      `git tag -a ${shellSingleQuote(cleanTag)} ${cleanCommit} -m ${shellSingleQuote(safeMessage)} && ` +
      `git push origin ${shellSingleQuote(`refs/tags/${cleanTag}`)}`;
    lines.push(
      `Manual remediation (run in a local clone of ${cleanRepo} using SSH or a personal token with "workflow" scope):`,
      `  ${cmd}`,
    );
    return lines.join('\n');
  } catch {
    return '';
  }
}

export async function createReleaseTagViaApi(
  {
    tag,
    commit,
    message = '',
    repository,
    token,
    apiUrl = 'https://api.github.com',
  }: CreateReleaseTagViaApiOptions,
  {fetchImpl = fetch as unknown as FetchLike, now = () => new Date().toISOString()}: {
    fetchImpl?: FetchLike;
    now?: () => string;
  } = {},
): Promise<ReleaseTagResult> {
  const {cleanTag, cleanCommit} = validateTagAndCommit(tag, commit);
  const cleanRepo = String(repository ?? '').trim();
  const cleanToken = String(token ?? '').trim();
  const baseUrl = String(apiUrl || 'https://api.github.com').replace(/\/+$/u, '');
  assertInvariant(REPO_PATTERN.test(cleanRepo), `Invalid repository "${repository}"`);
  assertInvariant(Boolean(cleanToken), 'Missing github-token for GitHub REST API tag mode');

  const headers: Record<string, string> = {
    Authorization: `Bearer ${cleanToken}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function ghJson(url: string, init: RequestInit = {}): Promise<HttpJsonResponse> {
    const resp = await fetchImpl(url, {
      ...init,
      headers: {...headers, ...(init.headers as Record<string, string> | undefined)},
    });
    const text = await resp.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      /* non-JSON error body */
    }
    return {status: resp.status, ok: resp.ok, json, text};
  }

  const encodedTag = encodeRefPath(cleanTag);
  const existingCommit = await resolveExistingTagCommit(
    baseUrl,
    cleanRepo,
    cleanTag,
    encodedTag,
    ghJson,
  );
  if (existingCommit) {
    assertInvariant(
      existingCommit === cleanCommit,
      `Tag "${cleanTag}" already exists on "${cleanRepo}" pointing to ${existingCommit}, expected ${cleanCommit}`,
    );
    return {status: 'existing', tag: cleanTag, commit: cleanCommit};
  }

  const commitCheck = await ghJson(`${baseUrl}/repos/${cleanRepo}/git/commits/${cleanCommit}`);
  assertInvariant(
    commitCheck.ok,
    `Target commit ${cleanCommit} not found on "${cleanRepo}" (HTTP ${commitCheck.status}): ${commitCheck.text.slice(0, ERROR_BODY_LIMIT)}`,
  );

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
  const createdTagSha =
    createdTagObj.ok && typeof createdTagObj.json?.sha === 'string' ? createdTagObj.json.sha : '';
  if (!createdTagSha) {
    const hint =
      createdTagObj.status === 403
        ? ` Hint: verify the token has "contents: write" on "${cleanRepo}" and the repository is not archived.`
        : '';
    throw Error(
      `Failed to create annotated tag object "${cleanTag}" (HTTP ${createdTagObj.status}): ${createdTagObj.text.slice(0, ERROR_BODY_LIMIT)}${hint}`,
    );
  }

  const createdRef = await ghJson(`${baseUrl}/repos/${cleanRepo}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({
      ref: `refs/tags/${cleanTag}`,
      sha: createdTagSha,
    }),
  });

  if (!createdRef.ok) {
    if (createdRef.status === 422 && /reference already exists/iu.test(createdRef.text)) {
      const racedCommit = await resolveExistingTagCommit(
        baseUrl,
        cleanRepo,
        cleanTag,
        encodedTag,
        ghJson,
      );
      if (racedCommit) {
        assertInvariant(
          racedCommit === cleanCommit,
          `Tag "${cleanTag}" already exists on "${cleanRepo}" pointing to ${racedCommit}, expected ${cleanCommit}`,
        );
        return {status: 'existing', tag: cleanTag, commit: cleanCommit};
      }
    }

    let detail = '';
    if (createdRef.status === 403) {
      detail = await diagnoseCreateRef403(
        {baseUrl, cleanRepo, cleanTag, cleanCommit, tagMessage},
        ghJson,
      );
    }
    throw Error(
      `Failed to create ref "refs/tags/${cleanTag}" (HTTP ${createdRef.status}): ${createdRef.text.slice(0, ERROR_BODY_LIMIT)}${detail}`,
    );
  }

  return {status: 'created', tag: cleanTag, commit: cleanCommit};
}

async function runCli(): Promise<void> {
  const token = String(process.env.TAG_GITHUB_TOKEN ?? '').trim();
  const result = token
    ? await createReleaseTagViaApi({
        tag: process.env.TAG_NAME ?? '',
        commit: process.env.TAG_COMMIT ?? '',
        message: process.env.TAG_MESSAGE ?? '',
        repository: process.env.TAG_REPOSITORY || process.env.GITHUB_REPOSITORY || '',
        token,
        apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
      })
    : createReleaseTag({
        tag: process.env.TAG_NAME ?? '',
        commit: process.env.TAG_COMMIT ?? '',
        message: process.env.TAG_MESSAGE ?? '',
        remote: process.env.TAG_REMOTE || 'origin',
        workingDirectory: process.env.TAG_WORKDIR || '.',
      });

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `status=${result.status}\ntag=${result.tag}\ncommit=${result.commit}\n`,
    );
  }
  console.log(
    result.status === 'existing'
      ? `Tag ${result.tag} already points to ${result.commit}; skipping.`
      : `Created and pushed tag ${result.tag} at ${result.commit}.`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
