import { appendFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const base = process.env.FIXTURE_DIRECTORY;
const entries = JSON.parse(await readFile(join(base, 'entries.json'), 'utf8'));
const receiptZip = await readFile(join(base, 'receipt.zip'));
const receiptDigest = 'sha256:' + createHash('sha256').update(receiptZip).digest('hex');

const insiderOrigin = 'https://insider-npm-registry.univer.work';
const githubOrigin = 'https://api.github.com';
const blobOrigin = 'https://storage.blob.core.windows.net';
const oidcOrigin = 'https://token.actions.githubusercontent.com';

const repo = 'synthetic/sdk-fixture';
const repoId = 9001;
const ownerId = 5001;
const workflowId = 8001;
const runId = 4242;
const attempt = 1;
const commit = 'a'.repeat(40);
const version = entries[0].version;

const runRecord = {
  id: runId,
  run_attempt: attempt,
  head_branch: 'main',
  head_sha: commit,
  path: '.github/workflows/release.yml',
  workflow_id: workflowId,
  event: 'workflow_dispatch',
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-12-14T10:00:00Z',
  display_title: `Release candidate ${version}`,
  repository: { id: repoId, full_name: repo },
  head_repository: { id: repoId, full_name: repo },
};

const artifactRecord = {
  id: 7001,
  name: `insider-release-v1-${version}`,
  expired: false,
  expires_at: '2099-01-01T00:00:00Z',
  created_at: '2026-12-14T10:02:00Z',
  size_in_bytes: receiptZip.length,
  digest: receiptDigest,
  workflow_run: {
    id: runId,
    repository_id: repoId,
    head_repository_id: repoId,
    head_sha: commit,
    head_branch: 'main',
  },
};

const json = (value) => Response.json(value);

// Reject all unrecognized traffic instead of delegating to the real fetch.
globalThis.fetch = async (input, request = {}) => {
  const url = new URL(input);

  if (url.origin === oidcOrigin && url.pathname === '/oidc') {
    return json({ value: 'synthetic-oidc-jwt' });
  }

  if (url.origin === blobOrigin && url.pathname === '/receipt-7001') {
    return new Response(receiptZip, { status: 200 });
  }

  if (url.origin === githubOrigin) {
    const p = url.pathname;
    if (p === `/repos/${repo}`) {
      return json({ id: repoId, full_name: repo, owner: { login: 'synthetic', id: ownerId } });
    }
    if (p === `/repos/${repo}/actions/workflows/release.yml`) {
      return json({ id: workflowId, path: '.github/workflows/release.yml' });
    }
    if (p === `/repos/${repo}/actions/workflows/${workflowId}/runs`) {
      const page = Number(url.searchParams.get('page') || '1');
      return json({ workflow_runs: page === 1 ? [runRecord] : [] });
    }
    if (p === `/repos/${repo}/actions/runs/${runId}` || p === `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}`) {
      return json(runRecord);
    }
    if (p === `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs`) {
      return json({
        total_count: 1,
        jobs: [
          {
            name: 'publish',
            run_attempt: attempt,
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-14T10:00:00Z',
            completed_at: '2026-12-14T10:05:00Z',
          },
        ],
      });
    }
    if (p === `/repos/${repo}/actions/artifacts`) {
      const name = url.searchParams.get('name');
      const matched = !name || name === artifactRecord.name ? [artifactRecord] : [];
      return json({ total_count: matched.length, artifacts: matched });
    }
    if (p === `/repos/${repo}/actions/runs/${runId}/artifacts`) {
      return json({ total_count: 1, artifacts: [artifactRecord] });
    }
    if (p === `/repos/${repo}/actions/artifacts/7001/zip`) {
      return new Response(null, { status: 302, headers: { location: `${blobOrigin}/receipt-7001` } });
    }
    throw Error(`Unexpected GitHub fixture path: ${p}`);
  }

  if (url.origin === insiderOrigin) {
    if (
      url.pathname === '/-/insider/v1/promotions' &&
      url.searchParams.get('dryRun') === 'true' &&
      request.method === 'POST'
    ) {
      const { packages } = JSON.parse(request.body);
      if (
        packages.length !== 2 ||
        packages.some((x) => !entries.some((y) => x.name === y.name && x.version === y.version))
      ) {
        throw Error('Unexpected fixture batch');
      }
      return json({
        status: 'completed',
        dryRun: true,
        publicRegistryWriteVerified: false,
        packageCount: 2,
        packages: entries.toReversed().map(({ name, version: v }) => ({ name, version: v, publicVersion: 'publish' })),
      });
    }
    for (const [i, p] of entries.entries()) {
      const source = await readFile(join(base, 'pkg' + i + '.tgz'));
      const current =
        process.env.FIXTURE_MUTATE_TARBALL === 'true' && i === 1
          ? await readFile(join(base, 'pkg1-changed.tgz'))
          : source;
      if (decodeURIComponent(url.pathname) === '/' + p.name) {
        return json({
          name: p.name,
          versions: {
            [p.version]: {
              name: p.name,
              version: p.version,
              dist: {
                integrity: 'sha512-' + createHash('sha512').update(current).digest('base64'),
                tarball: insiderOrigin + '/tar' + i,
              },
            },
          },
          'dist-tags': { [p.tag]: p.version },
        });
      }
      if (url.pathname === '/tar' + i) {
        if (process.env.FIXTURE_NO_TARBALL === 'true') throw Error('Resolver must not fetch tarballs');
        await appendFile(join(base, 'downloads.txt'), url.pathname + '\n');
        return new Response(current);
      }
    }
    throw Error(`Unexpected Insider fixture path: ${url.pathname}`);
  }

  throw Error(`Unexpected non-fixture request origin: ${url.origin}`);
};
