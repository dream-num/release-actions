import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  compareSemver,
  deriveExpectedInsiderDistTag,
  deriveTargetDistTag,
  formatReceiptArtifactName,
  normalizePromotableVersion,
  normalizeReleaseUnit,
  parseAllowedRefs,
  resolveTrustedReceipt,
} from './receipt.mjs';

const sha = 'a'.repeat(40);
const sha2 = 'b'.repeat(40);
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
  repoPrivate = false,
  ownerId = 500,
  workflow = 'release.yml',
  workflowId = 2002,
  publishJob = 'publish',
  runs = [],
  artifacts = null,
  artifactsByRun = {},
  jobsByRun = {},
  zipsByArtifact = {},
  mutateOnRecheck = null,
} = {}) {
  const owner = repo.split('/')[0];
  const workflowPath = `.github/workflows/${workflow}`;
  const seenUrls = [];
  let runChecks = 0;
  let zipDownloads = 0;

  const allArtifactsFlat = () =>
    artifacts
      ? Array.isArray(artifacts[0])
        ? artifacts.flat()
        : artifacts
      : Object.values(artifactsByRun).flat();

  const fetcher = async (url) => {
    const u = new URL(String(url));
    seenUrls.push(u.pathname + u.search);
    if (u.hostname === 'storage.blob.core.windows.net') {
      zipDownloads += 1;
      const id = Number(u.pathname.slice(1));
      const zip = zipsByArtifact[id];
      return zip ? new Response(zip, { status: 200 }) : new Response('not found', { status: 404 });
    }
    assert.equal(u.origin, 'https://api.github.com');
    const path = u.pathname;
    if (path === `/repos/${repo}`) {
      const override = mutateOnRecheck?.repo?.();
      return Response.json(
        override ?? { id: repoId, full_name: repo, private: repoPrivate, owner: { login: owner, id: ownerId } },
      );
    }
    if (path === `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}`) {
      return Response.json({ id: workflowId, path: workflowPath });
    }
    if (path === `/repos/${repo}/actions/artifacts`) {
      const nameFilter = u.searchParams.get('name');
      const page = Number(u.searchParams.get('page') || '1');
      const baseList = Array.isArray(artifacts?.[0])
        ? (artifacts[page - 1] ?? [])
        : page === 1
          ? allArtifactsFlat()
          : [];
      const extra = page === 1 ? (mutateOnRecheck?.artifacts?.() ?? []) : [];
      const filtered = [...extra, ...baseList].filter((a) => !nameFilter || a.name === nameFilter);
      return Response.json({ total_count: filtered.length, artifacts: filtered });
    }
    if (path === `/repos/${repo}/actions/workflows/${workflowId}/runs`) {
      const page = Number(u.searchParams.get('page') || '1');
      const headSha = u.searchParams.get('head_sha');
      const pageRuns = Array.isArray(runs[0]) ? (runs[page - 1] ?? []) : page === 1 ? runs : [];
      const extra = page === 1 ? (mutateOnRecheck?.runs?.() ?? []) : [];
      const combined = [...extra, ...pageRuns].filter((r) => !headSha || r.head_sha === headSha);
      return Response.json({ workflow_runs: combined });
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
      const page = Number(u.searchParams.get('page') || '1');
      const configured = jobsByRun[id];
      if (configured && Array.isArray(configured[0])) {
        const total = configured.flat().length;
        return Response.json({ total_count: total, jobs: configured[page - 1] ?? [] });
      }
      const jobs = configured ?? [
        {
          id: 9000 + id,
          name: publishJob,
          run_attempt: attempt,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-12-14T10:00:00Z',
          completed_at: '2026-12-14T10:05:00Z',
        },
      ];
      return Response.json({ total_count: jobs.length, jobs: page === 1 ? jobs : [] });
    }
    const artifactsMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/artifacts$/u.exec(path);
    if (artifactsMatch) {
      const id = Number(artifactsMatch[1]);
      const nameFilter = u.searchParams.get('name');
      const list = (artifactsByRun[id] ?? allArtifactsFlat().filter((a) => a.workflow_run?.id === id)).filter(
        (a) => !nameFilter || a.name === nameFilter,
      );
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

  return { fetcher, seenUrls, getZipDownloads: () => zipDownloads };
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
  title = 'Manual dispatch',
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
  version = '1.0.0',
  unit = '',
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
    name: formatReceiptArtifactName(version, unit),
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

test('parseAllowedRefs and normalizeReleaseUnit validate inputs', () => {
  assert.deepEqual(parseAllowedRefs('refs/heads/main, refs/heads/release/*'), [
    'refs/heads/main',
    'refs/heads/release/*',
  ]);
  assert.throws(() => parseAllowedRefs('refs/tags/v1.0.0'), /allowed-refs/);
  assert.equal(normalizeReleaseUnit('exchange-node'), 'exchange-node');
  assert.throws(() => normalizeReleaseUnit('bad/unit'), /Invalid release unit/);
});

test('deriveTargetDistTag and deriveExpectedInsiderDistTag handle prerelease, latest, nested release/*, and block main regression', () => {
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

  // Older maintenance branch hotfix (including nested path) -> release-<normalized>
  assert.equal(
    deriveTargetDistTag({
      version: '0.15.2',
      ref: 'refs/heads/release/0.15',
      publicLatestVersions: ['0.16.0'],
    }),
    'release-0.15',
  );
  assert.equal(
    deriveTargetDistTag({
      version: '0.15.2',
      ref: 'refs/heads/release/core/0.15',
      publicLatestVersions: ['0.16.0'],
    }),
    'release-core-0.15',
  );

  // Expected Insider dist-tag isolates release/* from main latest
  assert.equal(deriveExpectedInsiderDistTag({ version: '0.15.2', ref: 'refs/heads/main' }), 'latest');
  assert.equal(deriveExpectedInsiderDistTag({ version: '0.15.2', ref: 'refs/heads/release/0.15' }), 'release-0.15');
  assert.equal(
    deriveExpectedInsiderDistTag({ version: '0.15.2', ref: 'refs/heads/release/core/0.15' }),
    'release-core-0.15',
  );
  assert.equal(deriveExpectedInsiderDistTag({ version: '0.15.2-rc.1', ref: 'refs/heads/release/0.15' }), 'rc');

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

test('B2 & B3: resolveTrustedReceipt locates version-named artifact, supports unit + reusable workflow publish-job, downloads ZIP once, and returns sourcePrivate', async () => {
  const pkgNode = { name: '@univerjs-pro/exchange-node', version: '1.0.0', integrity: hash512('node') };
  const pkgWasm = { name: '@univerjs-pro/exchange-wasm', version: '1.0.0', integrity: hash512('wasm') };

  // Same run_id (reusable workflows) publishing same version for two different units
  const zipNode = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/univer-rs',
      runId: 500,
      attempt: 2,
      ref: 'refs/heads/main',
      commit: sha,
      packages: [pkgNode],
    }),
  });
  const zipWasm = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/univer-rs',
      runId: 500,
      attempt: 2,
      ref: 'refs/heads/main',
      commit: sha,
      packages: [pkgWasm],
    }),
  });

  const sharedRun = makeRun({
    id: 500,
    attempt: 2,
    repo: 'dream-num/univer-rs',
    createdAt: '2026-12-14T10:00:00Z',
    title: 'Completely unrelated run title',
  });

  const mock = makeMockGitHub({
    repo: 'dream-num/univer-rs',
    repoPrivate: true,
    runs: [sharedRun],
    jobsByRun: {
      500: [
        {
          id: 91,
          name: 'exchange-node / publish',
          run_attempt: 2,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-12-14T10:00:00Z',
          completed_at: '2026-12-14T10:05:00Z',
        },
        {
          id: 92,
          name: 'wasm / publish',
          run_attempt: 2,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-12-14T10:00:00Z',
          completed_at: '2026-12-14T10:05:00Z',
        },
      ],
    },
    artifactsByRun: {
      500: [
        makeArtifact({ id: 301, runId: 500, version: '1.0.0', unit: 'exchange-node', zip: zipNode }),
        makeArtifact({ id: 302, runId: 500, version: '1.0.0', unit: 'wasm', zip: zipWasm }),
      ],
    },
    zipsByArtifact: { 301: zipNode, 302: zipWasm },
  });

  const resolved = await resolveTrustedReceipt(
    {
      sourceRepo: 'dream-num/univer-rs',
      version: 'v1.0.0',
      unit: 'exchange-node',
      publishJob: 'exchange-node / publish',
      token: 'short-lived-token',
    },
    {
      fetcher: mock.fetcher,
      now: Date.parse('2026-12-14T12:00:00Z'),
      callerRepository: 'dream-num/univer-rs',
      callerRepositoryId: '1001',
    },
  );

  assert.equal(resolved.runId, 500);
  assert.equal(resolved.attempt, 2);
  assert.equal(resolved.version, '1.0.0');
  assert.equal(resolved.sourcePrivate, true);
  assert.deepEqual(resolved.packages, [pkgNode]);
  assert.equal(mock.getZipDownloads(), 1, 'receipt ZIP should be downloaded only once');
});

test('B2: resolveTrustedReceipt fails closed when newest run for version failed on re-run or same commit (zero display_title guessing)', async () => {
  const pkg = { name: '@univer-cli/config', version: '1.7.0', integrity: hash512('cfg') };
  const zipOld = makeReceiptZip({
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
  const zipFailedRerun = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/example-sdk',
      runId: 101,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: sha2,
      packages: [pkg],
    }),
  });

  // Case 1: Newer run #101 had a failed attempt 2 -> must NOT fall back to older run #100
  const mock1 = makeMockGitHub({
    runs: [
      makeRun({ id: 101, attempt: 2, headSha: sha2, conclusion: 'failure', createdAt: '2026-12-14T11:00:00Z' }),
      makeRun({ id: 100, attempt: 1, headSha: sha, conclusion: 'success', createdAt: '2026-12-14T10:00:00Z' }),
    ],
    artifactsByRun: {
      101: [makeArtifact({ id: 301, runId: 101, version: '1.7.0', headSha: sha2, createdAt: '2026-12-14T11:02:00Z', zip: zipFailedRerun })],
      100: [makeArtifact({ id: 300, runId: 100, version: '1.7.0', headSha: sha, createdAt: '2026-12-14T10:02:00Z', zip: zipOld })],
    },
    zipsByArtifact: { 301: zipFailedRerun, 300: zipOld },
  });

  await assert.rejects(
    resolveTrustedReceipt(
      { sourceRepo: 'dream-num/example-sdk', version: '1.7.0' },
      { fetcher: mock1.fetcher, now: Date.parse('2026-12-14T12:00:00Z') },
    ),
    /did not succeed/,
  );

  // Case 2: Same commit has a newer failed run #102 that produced the same receipt artifact -> must block
  const mock2 = makeMockGitHub({
    runs: [
      makeRun({ id: 102, attempt: 1, headSha: sha, conclusion: 'failure', createdAt: '2026-12-14T11:00:00Z' }),
      makeRun({ id: 100, attempt: 1, headSha: sha, conclusion: 'success', createdAt: '2026-12-14T10:00:00Z' }),
    ],
    artifacts: [
      makeArtifact({ id: 300, runId: 100, version: '1.7.0', headSha: sha, createdAt: '2026-12-14T10:02:00Z', zip: zipOld }),
    ],
    artifactsByRun: {
      102: [
        makeArtifact({
          id: 302,
          runId: 102,
          version: '1.7.0',
          headSha: sha,
          expired: true,
          createdAt: '2026-12-14T11:02:00Z',
          zip: zipOld,
        }),
      ],
      100: [makeArtifact({ id: 300, runId: 100, version: '1.7.0', headSha: sha, createdAt: '2026-12-14T10:02:00Z', zip: zipOld })],
    },
    zipsByArtifact: { 300: zipOld },
  });

  await assert.rejects(
    resolveTrustedReceipt(
      { sourceRepo: 'dream-num/example-sdk', version: '1.7.0' },
      { fetcher: mock2.fetcher, now: Date.parse('2026-12-14T12:00:00Z') },
    ),
    /Newer release run #102 for commit/,
  );
});

test('resolveTrustedReceipt allows same-commit newer runs for different units or dry_run without receipt', async () => {
  const pkgNode = { name: '@univerjs-pro/exchange-node', version: '1.7.0', integrity: hash512('node') };
  const pkgWasm = { name: '@univerjs-pro/exchange-wasm', version: '1.7.0', integrity: hash512('wasm') };
  const zipNode = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/univer-rs',
      runId: 100,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: sha,
      packages: [pkgNode],
    }),
  });
  const zipWasm = makeReceiptZip({
    'insider-receipt.json': JSON.stringify({
      schema: 1,
      repo: 'dream-num/univer-rs',
      runId: 102,
      attempt: 1,
      ref: 'refs/heads/main',
      commit: sha,
      packages: [pkgWasm],
    }),
  });

  const mock = makeMockGitHub({
    repo: 'dream-num/univer-rs',
    runs: [
      // Newer dry_run: true run on the same commit (no receipt artifact)
      makeRun({ id: 103, repo: 'dream-num/univer-rs', headSha: sha, conclusion: 'success', createdAt: '2026-12-14T11:30:00Z' }),
      // Newer release run on the same commit for a DIFFERENT unit (wasm)
      makeRun({ id: 102, repo: 'dream-num/univer-rs', headSha: sha, conclusion: 'success', createdAt: '2026-12-14T11:00:00Z' }),
      // Target release run for exchange-node
      makeRun({ id: 100, repo: 'dream-num/univer-rs', headSha: sha, conclusion: 'success', createdAt: '2026-12-14T10:00:00Z' }),
    ],
    artifactsByRun: {
      103: [],
      102: [makeArtifact({ id: 302, runId: 102, version: '1.7.0', unit: 'wasm', headSha: sha, createdAt: '2026-12-14T11:02:00Z', zip: zipWasm })],
      100: [makeArtifact({ id: 300, runId: 100, version: '1.7.0', unit: 'exchange-node', headSha: sha, createdAt: '2026-12-14T10:02:00Z', zip: zipNode })],
    },
    zipsByArtifact: { 300: zipNode, 302: zipWasm },
  });

  const resolved = await resolveTrustedReceipt(
    { sourceRepo: 'dream-num/univer-rs', version: '1.7.0', unit: 'exchange-node' },
    { fetcher: mock.fetcher, now: Date.parse('2026-12-14T12:00:00Z') },
  );

  assert.equal(resolved.runId, 100);
  assert.deepEqual(resolved.packages, [pkgNode]);
});

test('B1: resolveTrustedReceipt uses per_page=30, deduplicates paged runs/artifacts, and skips historically renamed workflow paths', async () => {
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
  const art = makeArtifact({ id: 300, runId: 100, version: '1.7.0', zip });
  const goodRun = makeRun({ id: 100, headSha: sha, createdAt: '2026-12-14T10:00:00Z' });
  const renamedOldRun = makeRun({
    id: 99,
    headSha: sha,
    workflow: 'old-release-name.yml',
    createdAt: '2026-12-14T09:00:00Z',
  });

  // Pad page 1 to 30 entries with duplicates across page 1 & page 2 + renamed workflow path
  const page1Runs = [
    goodRun,
    ...Array.from({ length: 29 }, () => renamedOldRun),
  ];
  const page2Runs = [goodRun]; // duplicate run.id across pagination boundary

  const mock = makeMockGitHub({
    runs: [page1Runs, page2Runs],
    artifacts: [[art], [art]], // duplicate artifact.id across pages
    artifactsByRun: { 100: [art] },
    zipsByArtifact: { 300: zip },
  });

  const resolved = await resolveTrustedReceipt(
    { sourceRepo: 'dream-num/example-sdk', version: '1.7.0' },
    { fetcher: mock.fetcher, now: Date.parse('2026-12-14T12:00:00Z') },
  );

  assert.equal(resolved.runId, 100);
  assert.ok(mock.seenUrls.some((u) => u.includes('/actions/artifacts?') && u.includes('per_page=30')));
  assert.ok(mock.seenUrls.some((u) => u.includes('/runs?') && u.includes('per_page=30')));
});

test('resolveTrustedReceipt detects TOCTOU when a newer receipt artifact appears during verification', async () => {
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
  let artifactListCalls = 0;
  const mock = makeMockGitHub({
    runs: [makeRun({ id: 100, createdAt: '2026-12-14T10:00:00Z' })],
    artifactsByRun: { 100: [makeArtifact({ id: 300, runId: 100, version: '1.7.0', zip })] },
    zipsByArtifact: { 300: zip },
    mutateOnRecheck: {
      artifacts: () => {
        artifactListCalls += 1;
        return artifactListCalls > 1
          ? [makeArtifact({ id: 305, runId: 105, version: '1.7.0', createdAt: '2026-12-14T11:30:00Z', zip })]
          : [];
      },
    },
  });

  await assert.rejects(
    resolveTrustedReceipt(
      { sourceRepo: 'dream-num/example-sdk', version: '1.7.0' },
      { fetcher: mock.fetcher, now: Date.parse('2026-12-14T12:00:00Z') },
    ),
    /newer release receipt/,
  );
});

test('resolveTrustedReceipt scopes aggregate run failure to reusable-workflow unit and enforces top-level and anti-regression guards', async () => {
  const pkg = { name: '@example/unit-b-binding', version: '1.5.0-alpha.0', integrity: hash512('unit-b') };
  const makeUnitZip = (runId) =>
    makeReceiptZip({
      'insider-receipt.json': JSON.stringify({
        schema: 1,
        repo: 'dream-num/example-multi-unit',
        runId,
        attempt: 1,
        ref: 'refs/heads/main',
        commit: sha,
        packages: [pkg],
      }),
    });
  const zip201 = makeUnitZip(201);
  const art201 = makeArtifact({
    id: 401,
    runId: 201,
    version: '1.5.0-alpha.0',
    unit: 'unit-b',
    headSha: sha,
    createdAt: '2026-12-14T10:03:00Z',
    zip: zip201,
  });
  const baseRun = (overrides = {}) =>
    makeRun({
      id: 201,
      repo: 'dream-num/example-multi-unit',
      workflow: 'publish-all.yml',
      headSha: sha,
      conclusion: 'failure',
      createdAt: '2026-12-14T10:00:00Z',
      ...overrides,
    });
  const baseOpts = {
    sourceRepo: 'dream-num/example-multi-unit',
    version: '1.5.0-alpha.0',
    sourceWorkflow: 'publish-all.yml',
    publishJob: 'Unit B / publish',
    unit: 'unit-b',
  };

  // Case 1: Sibling reusable unit ("Unit A / publish") failed; every "Unit B / ..." job (including
  // nested reusable job & skipped leg) and every top-level non-reusable job succeeded or was skipped.
  const mockSiblingFailure = makeMockGitHub({
    repo: 'dream-num/example-multi-unit',
    workflow: 'publish-all.yml',
    runs: [baseRun()],
    artifactsByRun: { 201: [art201] },
    zipsByArtifact: { 401: zip201 },
    jobsByRun: {
      201: [
        { id: 1, name: 'plan', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:00:00Z', completed_at: '2026-12-14T10:00:30Z' },
        { id: 2, name: 'dispatch-downstream', run_attempt: 1, status: 'completed', conclusion: 'skipped', started_at: '2026-12-14T10:04:30Z', completed_at: '2026-12-14T10:04:30Z' },
        { id: 3, name: 'Unit A / publish', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:01:00Z', completed_at: '2026-12-14T10:02:00Z' },
        { id: 4, name: 'Unit B / prepare', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:00:35Z', completed_at: '2026-12-14T10:01:00Z' },
        { id: 5, name: 'Unit B / optional-check', run_attempt: 1, status: 'completed', conclusion: 'skipped', started_at: '2026-12-14T10:01:00Z', completed_at: '2026-12-14T10:01:00Z' },
        { id: 6, name: 'Unit B / linux-build (x64) / build', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:01:05Z', completed_at: '2026-12-14T10:01:50Z' },
        { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
        { id: 8, name: 'Unit B / verify', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:04:05Z', completed_at: '2026-12-14T10:04:20Z' },
      ],
    },
  });

  const resolved = await resolveTrustedReceipt(baseOpts, {
    fetcher: mockSiblingFailure.fetcher,
    now: Date.parse('2026-12-14T12:00:00Z'),
  });
  assert.equal(resolved.runId, 201);
  assert.deepEqual(resolved.packages, [pkg]);

  // Case 2: Post-publish or nested job inside the SAME reusable unit failed / cancelled / wrong attempt -> must reject.
  for (const [badJob, expectedPattern] of [
    [{ id: 8, name: 'Unit B / verify', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:04:05Z', completed_at: '2026-12-14T10:04:20Z' }, /non-successful job\(s\)/],
    [{ id: 6, name: 'Unit B / linux-build (x64) / build', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:01:05Z', completed_at: '2026-12-14T10:01:50Z' }, /non-successful job\(s\)/],
    [{ id: 8, name: 'Unit B / verify', run_attempt: 1, status: 'completed', conclusion: 'cancelled', started_at: '2026-12-14T10:04:05Z', completed_at: '2026-12-14T10:04:20Z' }, /non-successful job\(s\)/],
    [{ id: 8, name: 'Unit B / verify', run_attempt: 2, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:04:05Z', completed_at: '2026-12-14T10:04:20Z' }, /malformed or cross-attempt job record/],
  ]) {
    const mockBadSameUnit = makeMockGitHub({
      repo: 'dream-num/example-multi-unit',
      workflow: 'publish-all.yml',
      runs: [baseRun()],
      artifactsByRun: { 201: [art201] },
      zipsByArtifact: { 401: zip201 },
      jobsByRun: {
        201: [
          { id: 3, name: 'Unit A / publish', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:01:00Z', completed_at: '2026-12-14T10:02:00Z' },
          { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
          badJob,
        ],
      },
    });
    await assert.rejects(
      resolveTrustedReceipt(baseOpts, { fetcher: mockBadSameUnit.fetcher, now: Date.parse('2026-12-14T12:00:00Z') }),
      expectedPattern,
    );
  }

  // Case 3: Top-level non-reusable gate job (without "<caller> / <callee>" format) failed -> must reject.
  for (const badTopLevel of [
    { id: 1, name: 'security-scan', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:00:00Z', completed_at: '2026-12-14T10:00:30Z' },
    { id: 1, name: 'security-gate / ', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:00:00Z', completed_at: '2026-12-14T10:00:30Z' },
  ]) {
    const mockTopLevelFailure = makeMockGitHub({
      repo: 'dream-num/example-multi-unit',
      workflow: 'publish-all.yml',
      runs: [baseRun()],
      artifactsByRun: { 201: [art201] },
      zipsByArtifact: { 401: zip201 },
      jobsByRun: {
        201: [
          badTopLevel,
          { id: 3, name: 'Unit A / publish', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:01:00Z', completed_at: '2026-12-14T10:02:00Z' },
          { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
        ],
      },
    });
    await assert.rejects(
      resolveTrustedReceipt(baseOpts, { fetcher: mockTopLevelFailure.fetcher, now: Date.parse('2026-12-14T12:00:00Z') }),
      /non-successful top-level job\(s\)/,
    );
  }

  // Case 4: Aggregate run failed without an attributable sibling failure (0 siblings, neutral, in_progress, cross-attempt, or malformed job name) -> must reject.
  for (const [jobs, pattern] of [
    [
      [
        { id: 1, name: 'plan', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:00:00Z', completed_at: '2026-12-14T10:00:30Z' },
        { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
      ],
      /without an attributable sibling reusable-workflow failure/,
    ],
    [
      [
        { id: 3, name: 'Unit A / check', run_attempt: 1, status: 'completed', conclusion: 'neutral', started_at: '2026-12-14T10:01:00Z', completed_at: '2026-12-14T10:02:00Z' },
        { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
      ],
      /without an attributable sibling reusable-workflow failure/,
    ],
    [
      [
        { id: 3, name: 'Unit A / publish', run_attempt: 1, status: 'in_progress', conclusion: null, started_at: '2026-12-14T10:01:00Z', completed_at: null },
        { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
      ],
      /without an attributable sibling reusable-workflow failure/,
    ],
    [
      [
        { id: 3, name: 'Unit A / publish', run_attempt: 2, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:01:00Z', completed_at: '2026-12-14T10:02:00Z' },
        { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
      ],
      /malformed or cross-attempt job record/,
    ],
    [
      [
        { id: 9, name: null, run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:01:00Z', completed_at: '2026-12-14T10:02:00Z' },
        { id: 3, name: 'Unit A / publish', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T10:01:00Z', completed_at: '2026-12-14T10:02:00Z' },
        { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
      ],
      /malformed or cross-attempt job record/,
    ],
  ]) {
    const mockBadRunJobs = makeMockGitHub({
      repo: 'dream-num/example-multi-unit',
      workflow: 'publish-all.yml',
      runs: [baseRun()],
      artifactsByRun: { 201: [art201] },
      zipsByArtifact: { 401: zip201 },
      jobsByRun: { 201: jobs },
    });
    await assert.rejects(
      resolveTrustedReceipt(baseOpts, { fetcher: mockBadRunJobs.fetcher, now: Date.parse('2026-12-14T12:00:00Z') }),
      pattern,
    );
  }

  // Case 5: Non-reusable job name (no " / ") or empty unit must still reject aggregate run conclusion=failure.
  await assert.rejects(
    resolveTrustedReceipt({ ...baseOpts, publishJob: 'publish' }, {
      fetcher: mockSiblingFailure.fetcher,
      now: Date.parse('2026-12-14T12:00:00Z'),
    }),
    /Newest release run #201 for version 1\.5\.0-alpha\.0 did not succeed/,
  );
  const artNoUnit = makeArtifact({
    id: 402,
    runId: 201,
    version: '1.5.0-alpha.0',
    unit: '',
    headSha: sha,
    createdAt: '2026-12-14T10:03:00Z',
    zip: zip201,
  });
  const mockNoUnit = makeMockGitHub({
    repo: 'dream-num/example-multi-unit',
    workflow: 'publish-all.yml',
    runs: [baseRun()],
    artifactsByRun: { 201: [artNoUnit] },
    zipsByArtifact: { 402: zip201 },
  });
  await assert.rejects(
    resolveTrustedReceipt({ ...baseOpts, unit: '' }, {
      fetcher: mockNoUnit.fetcher,
      now: Date.parse('2026-12-14T12:00:00Z'),
    }),
    /Newest release run #201 for version 1\.5\.0-alpha\.0 did not succeed/,
  );

  // Case 6: In-progress aggregate run must still be rejected even for reusable-workflow units.
  const mockInProgress = makeMockGitHub({
    repo: 'dream-num/example-multi-unit',
    workflow: 'publish-all.yml',
    runs: [baseRun({ status: 'in_progress', conclusion: null })],
    artifactsByRun: { 201: [art201] },
    zipsByArtifact: { 401: zip201 },
  });
  await assert.rejects(
    resolveTrustedReceipt(baseOpts, { fetcher: mockInProgress.fetcher, now: Date.parse('2026-12-14T12:00:00Z') }),
    /did not succeed \(status=in_progress/,
  );

  // Case 7: Anti-regression — newer run #202 failed inside the SAME unit while older run #201 was green -> must reject without falling back.
  const zip202 = makeUnitZip(202);
  const art202 = makeArtifact({
    id: 403,
    runId: 202,
    version: '1.5.0-alpha.0',
    unit: 'unit-b',
    headSha: sha,
    createdAt: '2026-12-14T11:03:00Z',
    zip: zip202,
  });
  const mockAntiRegression = makeMockGitHub({
    repo: 'dream-num/example-multi-unit',
    workflow: 'publish-all.yml',
    runs: [
      baseRun({ id: 202, conclusion: 'failure', createdAt: '2026-12-14T11:00:00Z' }),
      baseRun({ id: 201, conclusion: 'success', createdAt: '2026-12-14T10:00:00Z' }),
    ],
    artifactsByRun: { 202: [art202], 201: [art201] },
    zipsByArtifact: { 403: zip202, 401: zip201 },
    jobsByRun: {
      202: [
        { id: 10, name: 'Unit A / publish', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T11:01:00Z', completed_at: '2026-12-14T11:02:00Z' },
        { id: 11, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T11:02:00Z', completed_at: '2026-12-14T11:04:00Z' },
        { id: 12, name: 'Unit B / verify', run_attempt: 1, status: 'completed', conclusion: 'failure', started_at: '2026-12-14T11:04:05Z', completed_at: '2026-12-14T11:04:20Z' },
      ],
      201: [
        { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
      ],
    },
  });
  await assert.rejects(
    resolveTrustedReceipt(baseOpts, { fetcher: mockAntiRegression.fetcher, now: Date.parse('2026-12-14T12:00:00Z') }),
    /non-successful job\(s\).*Unit B \/ verify/,
  );

  // Case 8: TOCTOU — run conclusion changes between initial verification and final re-check -> must reject.
  let runReadCount = 0;
  const mockConclusionDrift = makeMockGitHub({
    repo: 'dream-num/example-multi-unit',
    workflow: 'publish-all.yml',
    runs: [baseRun({ conclusion: 'success' })],
    artifactsByRun: { 201: [art201] },
    zipsByArtifact: { 401: zip201 },
    jobsByRun: {
      201: [
        { id: 7, name: 'Unit B / publish', run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-14T10:02:00Z', completed_at: '2026-12-14T10:04:00Z' },
      ],
    },
  });
  const driftFetcher = async (url, init) => {
    const res = await mockConclusionDrift.fetcher(url, init);
    if (String(url).endsWith('/actions/runs/201')) {
      runReadCount += 1;
      if (runReadCount >= 2) {
        const body = await res.json();
        return Response.json({ ...body, conclusion: 'failure' });
      }
    }
    return res;
  };
  await assert.rejects(
    resolveTrustedReceipt(baseOpts, { fetcher: driftFetcher, now: Date.parse('2026-12-14T12:00:00Z') }),
    /Source attempt changed during verification/,
  );
});
