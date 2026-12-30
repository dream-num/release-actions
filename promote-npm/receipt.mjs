import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  compareSemVer as compareSemver,
  deriveCandidateDistTag,
  normalizePromotableVersion,
  normalizeReleaseBranchDistTag,
  PROMOTABLE_PRERELEASE_RE,
  validateVersion,
} from '../_shared/semver.mjs';
import { validatePackageName } from './engine.mjs';

export { compareSemver, normalizePromotableVersion };

const GITHUB_API = 'https://api.github.com';
const RECEIPT_LIMIT = 64 * 1024;
const JSON_BODY_LIMIT = 4 * 1024 * 1024;
const PAGE_SIZE = 30;
const MAX_ARTIFACT_PAGES = 5;
const MAX_RUN_PAGES = 5;
const MAX_JOB_PAGES = 5;

const safeID = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u;
const shaPattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const validHash = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const workflowFilePattern = /^[A-Za-z0-9._-]+\.ya?ml$/u;
const allowedBranchPattern = /^refs\/heads\/(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)(?:\/\*)?$/u;
const unitPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const sha256 = (data) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const require = (ok, message) => {
  if (!ok) throw Error(message);
};
const keysAre = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const validDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function normalizeReleaseUnit(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  require(typeof raw === 'string', 'Invalid release unit');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  require(unitPattern.test(trimmed), `Invalid release unit "${raw}": expected 1-64 chars matching [A-Za-z0-9._-]`);
  return trimmed;
}

export function formatReceiptArtifactName(version, unit = '') {
  validateVersion(version);
  const normalizedUnit = normalizeReleaseUnit(unit);
  return normalizedUnit ? `insider-release-v1-${version}-${normalizedUnit}` : `insider-release-v1-${version}`;
}

export function parseAllowedRefs(raw) {
  const input = raw === undefined || raw === '' ? 'refs/heads/main,refs/heads/release/*' : raw;
  const list = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input
          .split(/[\n,]+/u)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  require(
    list.length >= 1 &&
      list.length <= 10 &&
      list.every((r) => typeof r === 'string' && allowedBranchPattern.test(r)),
    'allowed-refs must contain 1 to 10 valid refs/heads/... patterns',
  );
  return [...new Set(list)];
}

export function deriveExpectedInsiderDistTag({ version, ref }) {
  return deriveCandidateDistTag({ version, ref });
}

export function deriveTargetDistTag({ version, ref, publicLatestVersions = [] }) {
  const normalized = normalizePromotableVersion(version);
  const pre = PROMOTABLE_PRERELEASE_RE.exec(normalized);
  if (pre) return pre[4];

  let highestPublicLatest = null;
  for (const v of publicLatestVersions) {
    if (typeof v !== 'string' || !v) continue;
    try {
      validateVersion(v);
    } catch {
      continue;
    }
    if (highestPublicLatest === null || compareSemver(v, highestPublicLatest) > 0) {
      highestPublicLatest = v;
    }
  }

  if (highestPublicLatest === null || compareSemver(normalized, highestPublicLatest) >= 0) {
    return 'latest';
  }

  const maintenanceTag = normalizeReleaseBranchDistTag(ref);
  if (maintenanceTag) {
    return maintenanceTag;
  }

  throw Error(
    `Blocked latest dist-tag regression: version ${normalized} is lower than current public latest ${highestPublicLatest}, and source ref "${ref ?? ''}" is not a release/* maintenance branch`,
  );
}

function matchesAllowedRef(ref, allowedRefs) {
  return allowedRefs.some((pattern) =>
    pattern.endsWith('/*') ? ref.startsWith(pattern.slice(0, -1)) : ref === pattern,
  );
}

async function readBody(response, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    require(bytes <= limit, 'GitHub response is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function readReceiptZip(zip) {
  const child = spawnSync('python3', ['-I', fileURLToPath(new URL('./read-receipt.py', import.meta.url))], {
    input: zip,
    encoding: 'utf8',
    maxBuffer: RECEIPT_LIMIT,
    timeout: 5000,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH },
  });
  require(child.status === 0, 'Invalid receipt ZIP');
  try {
    return JSON.parse(child.stdout);
  } catch {
    throw Error('Invalid receipt JSON');
  }
}

export async function resolveTrustedReceipt(
  {
    sourceRepo,
    version: rawVersion,
    sourceWorkflow = 'release.yml',
    publishJob = 'publish',
    allowedRefs: rawAllowedRefs = 'refs/heads/main,refs/heads/release/*',
    unit: rawUnit = '',
    anchorPackage = '',
    token,
  },
  { fetcher = fetch, now = Date.now(), callerRepository, callerRepositoryId } = {},
) {
  const version = normalizePromotableVersion(rawVersion);
  const unit = normalizeReleaseUnit(rawUnit);
  const artifactName = formatReceiptArtifactName(version, unit);
  require(
    typeof sourceRepo === 'string' &&
      repositoryPattern.test(sourceRepo) &&
      !/\/(?:\.|\.\.)$/u.test(sourceRepo) &&
      sourceRepo.length <= 150,
    'Invalid source-repo',
  );
  const workflowFile =
    typeof sourceWorkflow === 'string' && sourceWorkflow.startsWith('.github/workflows/')
      ? sourceWorkflow.slice('.github/workflows/'.length)
      : sourceWorkflow;
  require(
    typeof workflowFile === 'string' && workflowFilePattern.test(workflowFile),
    'Invalid source-workflow filename',
  );
  const workflowPath = `.github/workflows/${workflowFile}`;
  require(
    typeof publishJob === 'string' && publishJob.length > 0 && publishJob.length <= 128,
    'Invalid publish-job name',
  );
  const allowedRefs = parseAllowedRefs(rawAllowedRefs);
  const anchor = typeof anchorPackage === 'string' ? anchorPackage.trim() : '';
  if (anchor) validatePackageName(anchor);

  const root = '/repos/' + sourceRepo;
  const sourceOwner = sourceRepo.split('/')[0];
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    ...(token ? { authorization: 'Bearer ' + token } : {}),
  };

  async function request(url, options) {
    try {
      return await fetcher(url, {
        ...options,
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw Error('GitHub source request failed');
    }
  }

  async function json(path) {
    const result = await request(GITHUB_API + path, { headers });
    require(result.status === 200, `GitHub source API returned HTTP ${result.status} for ${path}`);
    const bytes = await readBody(result, JSON_BODY_LIMIT);
    try {
      return JSON.parse(bytes);
    } catch {
      throw Error('Invalid GitHub source metadata');
    }
  }

  async function sourceIdentity() {
    const repo = await json(root);
    require(
      repo?.full_name === sourceRepo &&
        safeID(repo.id) &&
        repo.owner?.login === sourceOwner &&
        safeID(repo.owner.id),
      'GitHub did not confirm the exact source repository and owner',
    );
    if (callerRepository === sourceRepo) {
      require(
        typeof callerRepositoryId === 'string' && String(repo.id) === callerRepositoryId,
        'Source repository does not match the running workflow repository',
      );
    }
    const workflowRecord = await json(root + '/actions/workflows/' + encodeURIComponent(workflowFile));
    require(
      workflowRecord?.path === workflowPath && safeID(workflowRecord.id),
      'GitHub did not confirm the exact source workflow',
    );
    return {
      repositoryId: repo.id,
      ownerId: repo.owner.id,
      workflowId: workflowRecord.id,
      sourcePrivate: Boolean(repo.private),
    };
  }

  const source = await sourceIdentity();

  async function listMatchingArtifacts() {
    const found = new Map();
    for (let page = 1; page <= MAX_ARTIFACT_PAGES; page += 1) {
      const path =
        root +
        '/actions/artifacts?' +
        new URLSearchParams({
          name: artifactName,
          per_page: String(PAGE_SIZE),
          page: String(page),
        });
      const result = await json(path);
      require(Array.isArray(result?.artifacts), 'Artifact list is invalid');
      for (const artifact of result.artifacts) {
        if (!safeID(artifact?.id) || found.has(artifact.id)) continue;
        if (
          artifact.name !== artifactName ||
          artifact.expired !== false ||
          !validDate(artifact.expires_at) ||
          Date.parse(artifact.expires_at) <= now ||
          !validDate(artifact.created_at) ||
          !safeID(artifact.size_in_bytes) ||
          artifact.size_in_bytes > RECEIPT_LIMIT ||
          typeof artifact.digest !== 'string' ||
          !digestPattern.test(artifact.digest) ||
          !safeID(artifact.workflow_run?.id) ||
          artifact.workflow_run.repository_id !== source.repositoryId ||
          artifact.workflow_run.head_repository_id !== source.repositoryId ||
          typeof artifact.workflow_run.head_branch !== 'string' ||
          typeof artifact.workflow_run.head_sha !== 'string' ||
          !shaPattern.test(artifact.workflow_run.head_sha)
        ) {
          continue;
        }
        const fullRef = 'refs/heads/' + artifact.workflow_run.head_branch;
        if (!matchesAllowedRef(fullRef, allowedRefs)) continue;
        found.set(artifact.id, artifact);
      }
      if (result.artifacts.length < PAGE_SIZE) break;
    }
    return [...found.values()].sort(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id,
    );
  }

  async function listWorkflowRunsForCommit(headSha, headBranch) {
    const found = new Map();
    for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
      const runsPath =
        root +
        '/actions/workflows/' +
        source.workflowId +
        '/runs?' +
        new URLSearchParams({
          event: 'workflow_dispatch',
          head_sha: headSha,
          per_page: String(PAGE_SIZE),
          page: String(page),
        });
      const result = await json(runsPath);
      require(Array.isArray(result?.workflow_runs), 'Branch run list is invalid');
      for (const run of result.workflow_runs) {
        if (safeID(run?.id) && found.has(run.id)) continue;
        if (typeof run?.head_branch !== 'string' || run.head_branch !== headBranch) continue;
        if (run.path !== workflowPath) continue;
        require(
          safeID(run.id) &&
            safeID(run.run_attempt) &&
            typeof run.head_sha === 'string' &&
            run.head_sha === headSha &&
            shaPattern.test(run.head_sha) &&
            run.workflow_id === source.workflowId &&
            run.event === 'workflow_dispatch' &&
            run.repository?.id === source.repositoryId &&
            run.repository.full_name === sourceRepo &&
            run.head_repository?.id === source.repositoryId &&
            run.head_repository.full_name === sourceRepo &&
            validDate(run.created_at),
          'Branch run list contains unverified candidates',
        );
        found.set(run.id, run);
      }
      if (result.workflow_runs.length < PAGE_SIZE) break;
    }
    return [...found.values()].sort(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id,
    );
  }

  async function listAttemptJobs(base, attempt) {
    const found = new Map();
    let totalCount = null;
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      const result = await json(
        `${base}/attempts/${attempt}/jobs?` + new URLSearchParams({ per_page: '100', page: String(page) }),
      );
      require(Array.isArray(result?.jobs), 'Source job list is invalid');
      if (totalCount === null && typeof result.total_count === 'number') {
        totalCount = result.total_count;
      }
      for (const job of result.jobs) {
        const key = safeID(job?.id) ? job.id : `${page}:${found.size}`;
        if (!found.has(key)) found.set(key, job);
      }
      if (result.jobs.length < 100 || (totalCount !== null && found.size >= totalCount)) break;
    }
    require(totalCount !== null && found.size === totalCount, 'Source job list is incomplete');
    return [...found.values()];
  }

  async function downloadVerifiedArtifactZip(artifact) {
    const dlRes = await request(GITHUB_API + root + '/actions/artifacts/' + artifact.id + '/zip', {
      headers,
    });
    require(dlRes.status === 302, 'GitHub did not return a receipt download URL');
    let location;
    try {
      location = new URL(dlRes.headers.get('location'));
    } catch {
      throw Error('Invalid receipt download URL');
    }
    require(
      location.protocol === 'https:' &&
        !location.username &&
        !location.password &&
        !location.hash &&
        !location.port &&
        /^(?:[a-z0-9]+\.blob\.core\.windows\.net|[a-z0-9-]+\.actions\.githubusercontent\.com)$/u.test(
          location.hostname,
        ),
      'Untrusted receipt storage origin',
    );
    const download = await request(location.href, {});
    require(download.status === 200, 'Receipt download failed');
    const zip = await readBody(download, RECEIPT_LIMIT);
    require(
      zip.length === artifact.size_in_bytes && sha256(zip) === artifact.digest,
      'Receipt archive digest mismatch',
    );
    return zip;
  }

  function receiptMatchesSelection(receipt) {
    if (!Array.isArray(receipt?.packages) || receipt.packages.length === 0) return false;
    if (!receipt.packages.every((item) => item?.version === version)) return false;
    if (anchor && !receipt.packages.some((item) => item?.name === anchor)) return false;
    return true;
  }

function getReusableJobPrefix(name) {
  if (typeof name !== 'string') return '';
  const sep = name.indexOf(' / ');
  if (sep <= 0) return '';
  const caller = name.slice(0, sep).trim();
  const callee = name.slice(sep + 3).trim();
  return caller.length > 0 && callee.length > 0 ? name.slice(0, sep + 3) : '';
}

  const candidateArtifacts = await listMatchingArtifacts();
  // Multi-unit reusable-workflow orchestrators pass both a non-empty `unit` and a reusable-workflow
  // job name `<caller> / <callee>`. A failure in an unrelated sibling reusable unit marks the
  // aggregate run `failure`, so scope completion to `<caller> / ` plus all top-level non-reusable jobs.
  const reusableUnitPrefix = unit ? getReusableJobPrefix(publishJob) : '';
  const isAcceptableRunConclusion = (run) =>
    run?.status === 'completed' &&
    (run.conclusion === 'success' || (Boolean(reusableUnitPrefix) && run.conclusion === 'failure'));
  let chosen;

  for (const artifact of candidateArtifacts) {
    const run = await json(root + '/actions/runs/' + artifact.workflow_run.id);
    if (
      run?.workflow_id !== source.workflowId ||
      run?.path !== workflowPath ||
      run?.event !== 'workflow_dispatch' ||
      run?.repository?.id !== source.repositoryId ||
      run?.repository?.full_name !== sourceRepo ||
      run?.head_repository?.id !== source.repositoryId ||
      run?.head_repository?.full_name !== sourceRepo ||
      typeof run?.head_branch !== 'string' ||
      !matchesAllowedRef('refs/heads/' + run.head_branch, allowedRefs)
    ) {
      continue;
    }
    if (run.status === 'completed' && run.conclusion === 'cancelled') {
      continue;
    }

    const zip = await downloadVerifiedArtifactZip(artifact);
    const receipt = readReceiptZip(zip);
    if (!receiptMatchesSelection(receipt)) {
      continue;
    }

    if (!isAcceptableRunConclusion(run)) {
      throw Error(
        `Newest release run #${run.id} for version ${version} did not succeed (status=${run.status}, conclusion=${run.conclusion}); no older release selected`,
      );
    }

    chosen = { run, artifact, receipt };
    break;
  }

  require(
    chosen,
    `No successful publishing run in ${sourceRepo} (${workflowPath}) matched version ${version}` +
      (unit ? ` (unit ${unit})` : '') +
      (anchor ? ` containing anchor package ${anchor}` : '') +
      ` on allowed refs [${allowedRefs.join(', ')}]`,
  );

  const runId = chosen.run.id;
  const expectedRef = 'refs/heads/' + chosen.run.head_branch;
  const base = root + '/actions/runs/' + runId;

  function verifyRunRecord(run) {
    require(
      run?.id === runId &&
        safeID(run.run_attempt) &&
        run.repository?.id === source.repositoryId &&
        run.repository.full_name === sourceRepo &&
        run.head_repository?.id === source.repositoryId &&
        run.head_repository.full_name === sourceRepo &&
        run.path === workflowPath &&
        run.workflow_id === source.workflowId &&
        run.event === 'workflow_dispatch' &&
        run.head_branch === chosen.run.head_branch &&
        typeof run.head_sha === 'string' &&
        shaPattern.test(run.head_sha),
      'Source run does not match the trusted producer',
    );
    require(
      isAcceptableRunConclusion(run),
      'Latest source attempt is not completed successfully',
    );
    return run;
  }

  const latest = verifyRunRecord(chosen.run);
  const attempt = latest.run_attempt;
  const exact = verifyRunRecord(await json(base + '/attempts/' + attempt));
  require(
    exact.run_attempt === attempt &&
      exact.head_sha === latest.head_sha &&
      exact.conclusion === latest.conclusion,
    'Source attempt changed',
  );

  const jobs = await listAttemptJobs(base, attempt);
  const jobMatches = jobs.filter((j) => j.name === publishJob);
  require(
    jobMatches.length === 1 &&
      jobMatches[0].run_attempt === attempt &&
      jobMatches[0].status === 'completed' &&
      jobMatches[0].conclusion === 'success' &&
      validDate(jobMatches[0].started_at) &&
      validDate(jobMatches[0].completed_at),
    `Source publish job "${publishJob}" is not confirmed successful in attempt ${attempt}`,
  );
  const job = jobMatches[0];
  if (exact.conclusion !== 'success') {
    const malformedJobs = jobs.filter(
      (j) => typeof j?.name !== 'string' || j.name.trim().length === 0 || j.run_attempt !== attempt,
    );
    require(
      malformedJobs.length === 0,
      `Source run #${runId} contains malformed or cross-attempt job record(s) in attempt ${attempt}`,
    );
    const isCleanJob = (j) =>
      j.status === 'completed' && (j.conclusion === 'success' || j.conclusion === 'skipped');
    const unitJobs = jobs.filter((j) => j.name.startsWith(reusableUnitPrefix));
    const failedUnitJobs = unitJobs.filter((j) => !isCleanJob(j));
    require(
      failedUnitJobs.length === 0,
      `Source reusable-workflow unit "${reusableUnitPrefix.slice(0, -3)}" has non-successful job(s) in attempt ${attempt}: ${failedUnitJobs.map((j) => `${j.name} (${j.status}/${j.conclusion})`).join(', ')}`,
    );
    const topLevelJobs = jobs.filter((j) => !getReusableJobPrefix(j.name));
    const failedTopLevelJobs = topLevelJobs.filter((j) => !isCleanJob(j));
    require(
      failedTopLevelJobs.length === 0,
      `Source run #${runId} has non-successful top-level job(s) in attempt ${attempt}: ${failedTopLevelJobs.map((j) => `${j.name} (${j.status}/${j.conclusion})`).join(', ')}`,
    );
    const failedSiblingReusableJobs = jobs.filter(
      (j) =>
        Boolean(getReusableJobPrefix(j.name)) &&
        !j.name.startsWith(reusableUnitPrefix) &&
        j.status === 'completed' &&
        (j.conclusion === 'failure' || j.conclusion === 'timed_out'),
    );
    require(
      failedSiblingReusableJobs.length > 0,
      `Source run #${runId} failed without an attributable sibling reusable-workflow failure in attempt ${attempt}`,
    );
  }

  const artifactResult = await json(
    base + '/artifacts?' + new URLSearchParams({ per_page: String(PAGE_SIZE), name: artifactName }),
  );
  const artifact = artifactResult?.artifacts?.[0];
  require(
    artifactResult?.total_count === 1 &&
      Array.isArray(artifactResult.artifacts) &&
      artifactResult.artifacts.length === 1 &&
      artifact?.name === artifactName &&
      artifact.id === chosen.artifact.id &&
      artifact.digest === chosen.artifact.digest &&
      safeID(artifact.id) &&
      artifact.expired === false &&
      validDate(artifact.expires_at) &&
      Date.parse(artifact.expires_at) > now &&
      validDate(artifact.created_at) &&
      Date.parse(artifact.created_at) >= Date.parse(job.started_at) &&
      Date.parse(artifact.created_at) <= Date.parse(job.completed_at) &&
      safeID(artifact.size_in_bytes) &&
      artifact.size_in_bytes <= RECEIPT_LIMIT &&
      typeof artifact.digest === 'string' &&
      digestPattern.test(artifact.digest) &&
      artifact.workflow_run?.id === runId &&
      artifact.workflow_run.repository_id === source.repositoryId &&
      artifact.workflow_run.head_repository_id === source.repositoryId &&
      artifact.workflow_run.head_sha === exact.head_sha &&
      artifact.workflow_run.head_branch === exact.head_branch,
    'Expected one current source receipt with verified artifact identity',
  );

  // Reuse the already SHA-256-verified receipt parsed during candidate selection.
  const receipt = chosen.receipt;
  require(
    keysAre(receipt, ['schema', 'repo', 'runId', 'attempt', 'ref', 'commit', 'packages']) &&
      receipt.schema === 1 &&
      receipt.repo === sourceRepo &&
      receipt.runId === runId &&
      receipt.attempt === attempt &&
      receipt.ref === expectedRef &&
      receipt.commit === exact.head_sha &&
      Array.isArray(receipt.packages) &&
      receipt.packages.length >= 1 &&
      receipt.packages.length <= 100,
    'Receipt does not match the latest successful source attempt',
  );

  const seenNames = new Set();
  const packages = receipt.packages.map((item) => {
    require(keysAre(item, ['name', 'version', 'integrity']), 'Invalid receipt package entry');
    validatePackageName(item.name);
    validateVersion(item.version);
    require(
      !seenNames.has(item.name) && validHash.test(item.integrity),
      'Duplicate package or invalid integrity in receipt',
    );
    require(
      item.version === version,
      `Receipt package ${item.name}@${item.version} does not match requested version ${version}`,
    );
    seenNames.add(item.name);
    return { name: item.name, version: item.version, integrity: item.integrity };
  });

  if (anchor) {
    require(seenNames.has(anchor), `Receipt does not contain required anchor package ${anchor}`);
  }

  // Anti-regression for same commit + Anti-TOCTOU re-verification
  // Only treat a newer run on the same commit as a conflict if it actually produced
  // the same receipt artifactName (same version + unit). This allows same-commit
  // batched publishing of different units (e.g. univerkit / univer-rs) and dry_run
  // runs that emit no receipt.
  async function runProducedReceiptArtifact(targetRunId) {
    const result = await json(
      `${root}/actions/runs/${targetRunId}/artifacts?` +
        new URLSearchParams({ per_page: String(PAGE_SIZE), name: artifactName }),
    );
    require(Array.isArray(result?.artifacts), 'Run artifact list is invalid');
    return result.artifacts.some((a) => a?.name === artifactName);
  }

  const commitRuns = await listWorkflowRunsForCommit(exact.head_sha, exact.head_branch);
  const runIdx = commitRuns.findIndex((r) => r.id === runId);
  require(runIdx !== -1, 'Selected branch run disappeared during verification');
  for (const newerRun of commitRuns.slice(0, runIdx)) {
    if (newerRun.status === 'completed' && newerRun.conclusion === 'cancelled') continue;
    if (await runProducedReceiptArtifact(newerRun.id)) {
      throw Error(
        `Newer release run #${newerRun.id} for commit ${exact.head_sha} produced ${artifactName} (status=${newerRun.status}, conclusion=${newerRun.conclusion}); no older release selected`,
      );
    }
  }

  const current = verifyRunRecord(await json(base));
  require(
    current.run_attempt === attempt &&
      current.head_sha === exact.head_sha &&
      current.conclusion === exact.conclusion,
    'Source attempt changed during verification',
  );

  const finalArtifacts = await listMatchingArtifacts();
  const artifactIdx = finalArtifacts.findIndex((a) => a.id === artifact.id);
  require(artifactIdx !== -1, 'Selected receipt artifact disappeared during verification');
  const newerArtifactAppeared = finalArtifacts
    .slice(0, artifactIdx)
    .some((a) => !candidateArtifacts.some((prev) => prev.id === a.id));
  require(!newerArtifactAppeared, 'A newer release receipt for this version appeared during verification');

  const currentSource = await sourceIdentity();
  require(
    currentSource.repositoryId === source.repositoryId &&
      currentSource.ownerId === source.ownerId &&
      currentSource.workflowId === source.workflowId &&
      currentSource.sourcePrivate === source.sourcePrivate,
    'Source repository or workflow identity changed during verification',
  );

  return {
    sourceRepo,
    sourcePrivate: source.sourcePrivate,
    repositoryId: source.repositoryId,
    version,
    commit: exact.head_sha,
    runId,
    attempt,
    ref: expectedRef,
    packages,
  };
}
