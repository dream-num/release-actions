import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  compareSemver,
  deriveTargetDistTag,
  normalizePromotableVersion,
  parseAllowedRefs,
  resolveTrustedReceipt,
} from './receipt.mjs';

const sha = 'a'.repeat(40);
const hash512 = (x) => 'sha512-' + createHash('sha512').update(x).digest('base64');
const sha256 = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');

function makeReceiptZip(entries) {
  const py = `
import io, json, sys, zipfile
entries = json.loads(sys.stdin.read())
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for name, body in entries.items():
        zf.writestr(name, body)
sys.stdout.buffer.write(buf.getvalue())
`;
  const res = spawnSync('python3', ['-c', py], {
    input: JSON.stringify(entries),
    maxBuffer: 1024 * 1024,
  });
  assert.equal(res.status, 0);
  return res.stdout;
}

function makeMockGitHub({
  repo = 'dream-num/example-sdk',
  repoId = 1001,
  ownerId = 500,
  workflow = 'release.yml',
  workflowId = 2002,
  publishJob = 'publish',
  runs = [],
  artifactsByRun = {},
  jobsByRun = {},
  zipsByArtifact = {},
  mutateOnRecheck = null,
} = {}) {
  const owner = repo.split('/')[0];
  const workflowPath = `.github/workflows/${workflow}`;
  const seenUrls = [];
  let runChecks = 0;

  const fetcher = async (url, opts = {}) => {
    const u = new URL(String(url));
    seenUrls.push(u.pathname + u.search);
    if (u.hostname === 'storage.blob.core.windows.net') {
      const id = Number(u.pathname.slice(1));
      const zip = zipsByArtifact[id];
      return zip ? new Response(zip, { status: 200 }) : new Response('not found', { status: 404 });
    }
    assert.equal(u.origin, 'https://api.github.com');
    const path = u.pathname;
    if (path === `/repos/${repo}`) {
      const override = mutateOnRecheck?.repo?.();
      return Response.json(
        override ?? { id: repoId, full_name: repo, owner: { login: owner, id: ownerId } },
      );
    }
    if (path === `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}`) {
      return Response.json({ id: workflowId, path: workflowPath });
    }
    if (path === `/repos/${repo}/actions/workflows/${workflowId}/runs`) {
      const page = Number(u.searchParams.get('page') || '1');
      const pageRuns = Array.isArray(runs[0]) ? (runs[page - 1] ?? []) : page === 1 ? runs : [];
      const extra = mutateOnRecheck?.runs?.() ?? [];
      return Response.json({ workflow_runs: page === 1 ? [...extra, ...pageRuns] : pageRuns });
    }
    const runMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)$/u.exec(path);
    if (runMatch) {
      runChecks += 1;
      const id = Number(runMatch[1]);
      const flat = Array.isArray(runs[0]) ? runs.flat() : runs;
      const run = flat.find((r) => r.id === id);
      if (runChecks > 1 && mutateOnRecheck?.run) return Response.json(mutateOnRecheck.run(run));
      return run ? Response.json(run) : new Response('missing', { status: 404 });
    }
    const attemptMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/attempts\/(\d+)$/u.exec(path);
    if (attemptMatch) {
      const id = Number(attemptMatch[1]);
      const flat = Array.isArray(runs[0]) ? runs.flat() : runs;
      const run = flat.find((r) => r.id === id);
      return run ? Response.json(run) : new Response('missing', { status: 404 });
    }
    const jobsMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/u.exec(path);
    if (jobsMatch) {
      const id = Number(jobsMatch[1]);
      const attempt = Number(jobsMatch[2]);
      const jobs = jobsByRun[id] ?? [
        {
          name: publishJob,
          run_attempt: attempt,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-12-14T10:00:00Z',
          completed_at: '2026-12-14T10:05:00Z',
        },
      ];
      return Response.json({ total_count: jobs.length, jobs });
    }
    const artifactsMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/artifacts$/u.exec(path);
    if (artifactsMatch) {
      const id = Number(artifactsMatch[1]);
      const list = artifactsByRun[id] ?? [];
      return Response.json({ total_count: list.length, artifacts: list });
    }
    const zipMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/artifacts\/(\d+)\/zip$/u.exec(path);
    if (zipMatch) {
      const id = Number(zipMatch[1]);
      return new Response(null, {
        status: 302,
        headers: { location: `https://storage.blob.core.windows.net/${id}` },
      });
    }
    throw Error(`Unexpected GitHub mock path: ${path}`);
  };

  return { fetcher, seenUrls };
}

function makeRun({
  id = 101,
  attempt = 1,
  repo = 'dream-num/example-sdk',
  repoId = 1001,
  workflow = 'release.yml',
  workflowId = 2002,
  branch = 'main',
  headSha = sha,
  status = 'completed',
  conclusion = 'success',
  createdAt = '2026-12-14T10:00:00Z',
  title = 'Release candidate 1.2.3',
} = {}) {
  return {
    id,
    run_attempt: attempt,
    head_branch: branch,
    head_sha: headSha,
    path: `.github/workflows/${workflow}`,
    workflow_id: workflowId,
    event: 'workflow_dispatch',
    status,
    conclusion,
    created_at: createdAt,
    display_title: title,
    repository: { id: repoId, full_name: repo },
    head_repository: { id: repoId, full_name: repo },
  };
}

function makeArtifact({
  id = 301,
  runId = 101,
  attempt = 1,
  repoId = 1001,
  branch = 'main',
  headSha = sha,
  zip,
  expired = false,
  expiresAt = '2027-01-14T10:00:00Z',
  createdAt = '2026-12-14T10:03:00Z',
} = {}) {
  return {
    id,
    name: `insider-release-v1-${attempt}`,
    expired,
    expires_at: expiresAt,
    created_at: createdAt,
    size_in_bytes: zip.length,
    digest: sha256(zip),
    workflow_run: {
      id: runId,
      repository_id: repoId,
      head_repository_id: repoId,
      head_sha: headSha,
      head_branch: branch,
    },
  };
}

test('normalizePromotableVersion strips leading v and rejects non-promotable channels', () => {
  assert.equal(normalizePromotableVersion('v1.2.3'), '1.2.3');
  assert.equal(normalizePromotableVersion('1.2.3-alpha.1'), '1.2.3-alpha.1');
  assert.equal(normalizePromotableVersion('1.2.3-beta.2'), '1.2.3-beta.2');
  assert.equal(normalizePromotableVersion('1.2.3-rc.3'), '1.2.3-rc.3');
  assert.throws(() => normalizePromotableVersion('1.2.3-insiders.20261214-abcdef0'), /Promotable version/);
  assert.throws(() => normalizePromotableVersion('1.2.3-dev.1'), /Promotable version/);
});

test('parseAllowedRefs accepts comma and newline lists and rejects invalid refs', () => {
  assert.deepEqual(parseAllowedRefs('refs/heads/main, refs/heads/release/*'), [
    'refs/heads/main',
    'refs/heads/release/*',
  ]);
  assert.throws(() => parseAllowedRefs('refs/tags/v1.0.0'), /allowed-refs/);
});

test('deriveTargetDistTag handles prerelease, latest, release/* maintenance hotfix, and blocks main regression', () => {
  assert.equal(compareSemver('0.15.2', '0.16.0'), -1);
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1);

  assert.equal(deriveTargetDistTag({ version: '1.7.0-alpha.1', ref: 'refs/heads/main' }), 'alpha');
  assert.equal(deriveTargetDistTag({ version: '1.7.0-beta.2', ref: 'refs/heads/main' }), 'beta');
  assert.equal(deriveTargetDistTag({ version: '1.7.0-rc.1', ref: 'refs/heads/main' }), 'rc');

  // New package or >= public latest -> latest
  assert.equal(
    deriveTargetDistTag({ version: '1.7.0', ref: 'refs/heads/main', publicLatestVersions: [] }),
    'latest',
  );
  assert.equal(
    deriveTargetDistTag({ version: '1.7.0', ref: 'refs/heads/main', publicLatestVersions: ['1.6.9', '1.7.0'] }),
    'latest',
  );

  // Older maintenance branch hotfix -> release-<branch>
  assert.equal(
    deriveTargetDistTag({
      version: '0.15.2',
      ref: 'refs/heads/release/0.15',
      publicLatestVersions: ['0.16.0'],
    }),
    'release-0.15',
  );

  // Lower version from main -> blocked!
  assert.throws(
    () =>
      deriveTargetDistTag({
        version: '0.15.2',
        ref: 'refs/heads/main',
        publicLatestVersions: ['0.16.0'],
      }),
    /Blocked latest dist-tag regression/,
  );
});

test('resolveTrustedReceipt resolves multi-package receipt, supports anchor-package disambiguation, and binds caller repo', async () => {
  const pkgA = { name: '@univerkit/binding-engine', version: '1.0.0', integrity: hash512('a') };
  const pkgB = { name: '@univerkit/unit-comparison-viewer', version: '1.0.0', integrity: hash512('b') };

  const zipViewer = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/univerkit',
      runId: 202,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: sha,
      packages: [pkgB],
    }),
  });
  const zipBinding = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/univerkit',
      runId: 201,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: sha,
      packages: [pkgA],
    }),
    'package-footprint.observation.json': JSON.stringify({ schema: 'univer.eval.package-footprint.v1' }),
  });

  const runViewer = makeRun({
    id: 202,
    repo: 'dream-num/univerkit',
    createdAt: '2026-12-14T11:00:00Z',
    title: 'Release candidate (unit-comparison-viewer)',
  });
  const runBinding = makeRun({
    id: 201,
    repo: 'dream-num/univerkit',
    createdAt: '2026-12-14T10:00:00Z',
    title: 'Release candidate (html-binding)',
  });

  const mock = makeMockGitHub({
    repo: 'dream-num/univerkit',
    runs: [runViewer, runBinding],
    artifactsByRun: {
      202: [makeArtifact({ id: 302, runId: 202, zip: zipViewer })],
      201: [makeArtifact({ id: 301, runId: 201, zip: zipBinding })],
    },
    zipsByArtifact: { 302: zipViewer, 301: zipBinding },
  });

  const resolved = await resolveTrustedReceipt(
    {
      sourceRepo: 'dream-num/univerkit',
      version: 'v1.0.0',
      anchorPackage: '@univerkit/binding-engine',
      token: 'short-lived-token',
    },
    {
      fetcher: mock.fetcher,
      now: Date.parse('2026-12-14T12:00:00Z'),
      callerRepository: 'dream-num/univerkit',
      callerRepositoryId: '1001',
    },
  );

  assert.equal(resolved.runId, 201);
  assert.equal(resolved.version, '1.0.0');
  assert.equal(resolved.commit, sha);
  assert.deepEqual(resolved.packages, [pkgA]);
});

test('resolveTrustedReceipt fails closed when newest run mentioning version failed (no fallback to older run)', async () => {
  const pkg = { name: '@univer-cli/config', version: '1.7.0', integrity: hash512('cfg') };
  const zip = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/example-sdk',
      runId: 100,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: sha,
      packages: [pkg],
    }),
  });
  const mock = makeMockGitHub({
    runs: [
      makeRun({ id: 101, conclusion: 'failure', createdAt: '2026-12-14T11:00:00Z', title: 'Release 1.7.0' }),
      makeRun({ id: 100, conclusion: 'success', createdAt: '2026-12-14T10:00:00Z', title: 'Release 1.7.0' }),
    ],
    artifactsByRun: { 100: [makeArtifact({ id: 300, runId: 100, zip })] },
    zipsByArtifact: { 300: zip },
  });

  await assert.rejects(
    resolveTrustedReceipt(
      { sourceRepo: 'dream-num/example-sdk', version: '1.7.0' },
      { fetcher: mock.fetcher, now: Date.parse('2026-12-14T12:00:00Z') },
    ),
    /did not succeed/,
  );
});

test('resolveTrustedReceipt detects TOCTOU when a newer conflicting run appears during verification', async () => {
  const pkg = { name: '@univer-cli/config', version: '1.7.0', integrity: hash512('cfg') };
  const zip = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/example-sdk',
      runId: 100,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: sha,
      packages: [pkg],
    }),
  });
  let listCalls = 0;
  const mock = makeMockGitHub({
    runs: [makeRun({ id: 100, createdAt: '2026-12-14T10:00:00Z', title: 'Release 1.7.0' })],
    artifactsByRun: { 100: [makeArtifact({ id: 300, runId: 100, zip })] },
    zipsByArtifact: { 300: zip },
    mutateOnRecheck: {
      runs: () => {
        listCalls += 1;
        return listCalls > 1
          ? [makeRun({ id: 102, createdAt: '2026-12-14T11:30:00Z', title: 'Release 1.7.0' })]
          : [];
      },
    },
  });

  await assert.rejects(
    resolveTrustedReceipt(
      { sourceRepo: 'dream-num/example-sdk', version: '1.7.0' },
      { fetcher: mock.fetcher, now: Date.parse('2026-12-14T12:00:00Z') },
    ),
    /newer release run/,
  );
});
