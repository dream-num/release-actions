import { createHash } from 'node:crypto';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertPublishContext,
  INSIDER,
  isValidPromotionTag,
  planPromotion,
  preparePromotion,
  publishPromotion,
  readPublicLatestTag,
  retirePromoted,
  validatePackageName,
  validateVersion,
} from './engine.mjs';
import { deriveExpectedInsiderDistTag, deriveTargetDistTag, resolveTrustedReceipt } from './receipt.mjs';

const validHash = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const PUBLIC_LATEST_CONCURRENCY = 6;

function sanitizeArtifactSegment(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '');
}

export function resolveDefaultBatchDirectory(env = process.env) {
  const tempRoot = (env.RUNNER_TEMP ?? '').trim() || tmpdir();
  return join(tempRoot, 'promotion-batch');
}

export function formatBatchResultFilename({ unit = '', anchorPackage = '' } = {}) {
  const segments = [
    sanitizeArtifactSegment(unit),
    sanitizeArtifactSegment(anchorPackage),
  ].filter(Boolean);
  if (segments.length === 0) return 'batch-result.json';
  const base = `batch-result-${segments.join('-')}`;
  if (base.length <= 120) return `${base}.json`;
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 8);
  return `${base.slice(0, 111).replace(/[-.]+$/gu, '')}-${hash}.json`;
}

export function formatPromotionEvidenceArtifactName({
  runId,
  attempt,
  sourceRepo = '',
  unit = '',
  anchorPackage = '',
  version = '',
} = {}) {
  const base = `public-promotion-${sanitizeArtifactSegment(runId) || 'local'}-${sanitizeArtifactSegment(attempt) || '1'}`;
  const normalizedVersion = String(version ?? '')
    .trim()
    .replace(/^v(?=\d)/u, '');
  const segments = [
    sanitizeArtifactSegment(sourceRepo),
    sanitizeArtifactSegment(unit),
    sanitizeArtifactSegment(anchorPackage),
    sanitizeArtifactSegment(normalizedVersion),
  ].filter(Boolean);
  if (segments.length === 0) return base;
  const full = `${base}-${segments.join('-')}`;
  if (full.length <= 128) return full;
  const hash = createHash('sha256').update(full).digest('hex').slice(0, 8);
  return `${full.slice(0, 119).replace(/[-.]+$/gu, '')}-${hash}`;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export function parseBatch(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 128 * 1024) {
    throw Error('Batch manifest missing or too large');
  }
  const m = JSON.parse(raw);
  if (
    m?.schema !== 1 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(m.batchId ?? '') ||
    m.sourceRegistry !== INSIDER ||
    !Array.isArray(m.packages) ||
    m.packages.length < 1 ||
    m.packages.length > 100 ||
    Object.keys(m).some((k) => !['schema', 'batchId', 'sourceRegistry', 'packages'].includes(k))
  ) {
    throw Error('Invalid batch manifest');
  }
  const names = new Set();
  for (const p of m.packages) {
    if (!p || Object.keys(p).some((k) => !['name', 'version', 'integrity', 'tag'].includes(k))) {
      throw Error('Invalid batch package');
    }
    validatePackageName(p.name);
    validateVersion(p.version);
    if (
      names.has(p.name) ||
      !validHash.test(p.integrity ?? '') ||
      !isValidPromotionTag(p.tag) ||
      (p.tag === 'latest' && /[-+]/u.test(p.version))
    ) {
      throw Error('Duplicate package, invalid integrity, or invalid tag/version');
    }
    names.add(p.name);
  }
  return m;
}

export async function runBatch({
  raw,
  mode = 'validate',
  directory,
  resultFilename = 'batch-result.json',
  env = process.env,
  deps = {},
  insiderTag,
  metadata = {},
  skipRetire = false,
}) {
  const m = parseBatch(raw);
  if (!['validate', 'submit'].includes(mode)) throw Error('Invalid batch mode');
  if (mode === 'submit') assertPublishContext(env);
  const resolvedDirectory = directory || resolveDefaultBatchDirectory(env);
  const {
    plan = planPromotion,
    prepare = preparePromotion,
    publish = publishPromotion,
    retire = retirePromoted,
    save = async (report) =>
      writeFile(join(resolvedDirectory, resultFilename), JSON.stringify(report, null, 2) + '\n'),
  } = deps;
  await mkdir(resolvedDirectory, { recursive: true });
  const report = {
    batchId: m.batchId,
    mode,
    phase: 'validating',
    ...metadata,
    packages: m.packages.map((p) => ({ ...p, status: 'not_attempted' })),
  };
  await save(report);
  const options = [];
  try {
    // One registry plan covers the complete dependency cohort; separate one-package dry-runs do not.
    const p = await plan({ packages: m.packages.map(({ name, version }) => ({ name, version })), env });
    if (
      p?.status !== 'completed' ||
      p.dryRun !== true ||
      p.publicRegistryWriteVerified !== false ||
      p.packageCount !== m.packages.length ||
      !Array.isArray(p.packages) ||
      p.packages.length !== m.packages.length
    ) {
      throw Error('Batch dry-run did not return an exact plan');
    }
    const requested = new Map(m.packages.map((x, i) => [x.name, { x, i }]));
    const seen = new Set();
    for (let position = 0; position < p.packages.length; position += 1) {
      const entry = p.packages[position];
      const target = requested.get(entry?.name);
      if (
        !target ||
        seen.has(entry.name) ||
        entry.version !== target.x.version ||
        !['publish', 'reuse'].includes(entry.publicVersion)
      ) {
        throw Error('Batch dry-run plan mismatch');
      }
      seen.add(entry.name);
      options.push({
        i: target.i,
        opts: {
          packageName: target.x.name,
          version: target.x.version,
          latest: target.x.tag === 'latest',
          targetTag: target.x.tag,
          ...(insiderTag ? { insiderTag } : {}),
          directory: join(resolvedDirectory, 'package-' + position),
          env,
          batchPlan: { ...p, packageCount: 1, packages: [entry] },
        },
      });
    }
    // Every manifest and every tarball is checked before first write; the server order is used to submit.
    for (const { i, opts } of options) {
      const record = await prepare(opts);
      if (record.integrity !== m.packages[i].integrity) {
        throw Error('Batch artifact integrity mismatch');
      }
      report.packages[i].status = 'validated';
    }
  } catch (error) {
    report.phase = 'validation_failed';
    await save(report);
    throw error;
  }
  report.phase = mode === 'validate' ? 'validated' : 'submitting';
  await save(report);
  if (mode === 'validate') return report;
  for (const { i, opts } of options) {
    report.packages[i].status = 'attempting';
    await save(report);
    try {
      const result = await publish(opts);
      report.packages[i].status = result.action;
      report.packages[i].tagUpdated = result.tagUpdated;
    } catch (error) {
      report.packages[i].status = 'failed_or_unknown';
      report.phase = 'incomplete';
      await save(report);
      throw error;
    }
    await save(report);
  }
  report.phase = 'submission_complete';
  if (skipRetire) {
    report.retirement = { status: 'deferred' };
  } else {
    try {
      const retired = await retire({
        packages: m.packages.map(({ name, version }) => ({ name, version })),
        env,
      });
      report.retirement = {
        status: 'completed',
        retiredCount: retired?.retiredCount ?? 0,
        alreadyRetiredCount: retired?.alreadyRetiredCount ?? 0,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`::warning::Public npm promotion succeeded, but Insider retirement failed: ${message}`);
      report.retirement = { status: 'failed', error: message };
    }
  }
  await save(report);
  return report;
}

export async function runPromotion({
  sourceRepo,
  version,
  sourceWorkflow = 'release.yml',
  publishJob = 'publish',
  allowedRefs = 'refs/heads/main,refs/heads/release/*',
  unit = '',
  anchorPackage = '',
  token,
  mode = 'validate',
  directory,
  env = process.env,
  deps = {},
  skipRetire = false,
}) {
  if (!['validate', 'submit'].includes(mode)) throw Error('Invalid promotion mode');
  if (mode === 'submit') assertPublishContext(env);

  const {
    resolveReceipt = resolveTrustedReceipt,
    readPublicLatest = readPublicLatestTag,
    fetcher = fetch,
    now = Date.now(),
    ...batchDeps
  } = deps;

  const resolved = await resolveReceipt(
    {
      sourceRepo,
      version,
      sourceWorkflow,
      publishJob,
      allowedRefs,
      unit,
      anchorPackage,
      token,
    },
    {
      fetcher,
      now,
      callerRepository: env.GITHUB_REPOSITORY,
      callerRepositoryId: env.GITHUB_REPOSITORY_ID,
    },
  );

  // Only stable X.Y.Z versions need public latest readback for anti-regression checking.
  let publicLatestVersions = [];
  if (!resolved.version.includes('-')) {
    publicLatestVersions = await mapWithConcurrency(
      resolved.packages,
      PUBLIC_LATEST_CONCURRENCY,
      (pkg) => readPublicLatest(pkg.name, fetcher),
    );
  }

  const distTag = deriveTargetDistTag({
    version: resolved.version,
    ref: resolved.ref,
    publicLatestVersions,
  });
  const insiderTag = deriveExpectedInsiderDistTag({
    version: resolved.version,
    ref: resolved.ref,
  });

  const manifest = {
    schema: 1,
    batchId: `gh-${resolved.repositoryId}-${resolved.runId}-${resolved.attempt}`,
    sourceRegistry: INSIDER,
    packages: resolved.packages.map((pkg) => ({ ...pkg, tag: distTag })),
  };

  const metadata = {
    sourceRepo: resolved.sourceRepo,
    sourcePrivate: Boolean(resolved.sourcePrivate),
    runId: resolved.runId,
    attempt: resolved.attempt,
    commit: resolved.commit,
    ref: resolved.ref,
    version: resolved.version,
    distTag,
  };

  const resolvedDirectory = directory || resolveDefaultBatchDirectory(env);
  const resultFilename = formatBatchResultFilename({ unit, anchorPackage });

  return runBatch({
    raw: JSON.stringify(manifest),
    mode,
    directory: resolvedDirectory,
    resultFilename,
    env,
    deps: batchDeps,
    insiderTag,
    metadata,
    skipRetire,
  });
}

export function formatBatchPromotionSummary(result, env = process.env) {
  const modeLabel = result.mode === 'submit' ? 'Public npm Promotion' : 'Public npm Promotion (Dry Run)';
  const sourceRepo = (result.sourceRepo || env.ACTION_SOURCE_REPO || env.GITHUB_REPOSITORY || '').trim();
  const sourceRunId = String(result.runId ?? env.ACTION_SOURCE_RUN_ID ?? '').trim();
  const sourceRunAttempt = String(result.attempt ?? env.ACTION_SOURCE_RUN_ATTEMPT ?? '').trim();
  const sourceCommit = (result.commit || env.ACTION_SOURCE_COMMIT || '').trim();
  const sourceRef = (result.ref || env.ACTION_SOURCE_REF || '').trim();
  const isPrivate = Boolean(result.sourcePrivate) || env.ACTION_REPO_PRIVATE === 'true';

  const lines = [`## ${modeLabel}`, ''];
  lines.push('### Build Provenance & Reproducibility');
  if (sourceRepo) {
    lines.push(
      `- **Source Repository**: ${isPrivate ? `\`${sourceRepo}\`` : `[\`${sourceRepo}\`](https://github.com/${sourceRepo})`}`,
    );
  }
  if (sourceCommit) {
    const shortSha = sourceCommit.slice(0, 12);
    lines.push(
      `- **Source Commit**: ${
        isPrivate || !sourceRepo
          ? `\`${sourceCommit}\``
          : `[\`${shortSha}\`](https://github.com/${sourceRepo}/commit/${sourceCommit}) (\`${sourceCommit}\`)`
      }`,
    );
  }
  if (sourceRef) {
    lines.push(`- **Source Ref**: \`${sourceRef}\``);
  }
  if (sourceRunId && sourceRepo) {
    const runPath = sourceRunAttempt
      ? `https://github.com/${sourceRepo}/actions/runs/${sourceRunId}/attempts/${sourceRunAttempt}`
      : `https://github.com/${sourceRepo}/actions/runs/${sourceRunId}`;
    lines.push(
      `- **Source Build CI Run**: ${
        isPrivate
          ? `\`run ${sourceRunId}${sourceRunAttempt ? ` (attempt ${sourceRunAttempt})` : ''}\``
          : `[Run #${sourceRunId}${sourceRunAttempt ? ` (attempt ${sourceRunAttempt})` : ''}](${runPath})`
      }`,
    );
  }
  lines.push(
    '- **Artifact Integrity Guarantee**: Exact original `.tgz` bytes downloaded from Insider NPM and verified byte-for-byte against the expected SHA-512 digest — **zero rebuild or repack**.',
  );
  lines.push('');

  lines.push('### Promoted Packages');
  lines.push('| Package | Version | Dist-Tag | Action | Verified SHA-512 | Public npm |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const pkg of result.packages ?? []) {
    const pkgUrl = `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`;
    const digest = typeof pkg.integrity === 'string' ? `\`${pkg.integrity.slice(0, 24)}...\`` : '-';
    lines.push(
      `| \`${pkg.name}\` | \`${pkg.version}\` | \`${pkg.tag}\` | \`${pkg.status}\` | ${digest} | [npmjs](${pkgUrl}) |`,
    );
  }
  lines.push('');

  if (result.retirement) {
    lines.push(
      `- **Insider Retirement**: \`${result.retirement.status}\`` +
        (typeof result.retirement.retiredCount === 'number'
          ? ` (retired: ${result.retirement.retiredCount}, already retired: ${result.retirement.alreadyRetiredCount ?? 0})`
          : ''),
    );
  }
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sourceRepo = process.env.ACTION_SOURCE_REPO || process.env.GITHUB_REPOSITORY;
  const unit = process.env.ACTION_UNIT || '';
  const anchorPackage = process.env.ACTION_ANCHOR_PACKAGE || '';
  const version = process.env.ACTION_VERSION || '';
  const evidenceArtifactName = formatPromotionEvidenceArtifactName({
    runId: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    sourceRepo,
    unit,
    anchorPackage,
    version,
  });
  const directory = resolveDefaultBatchDirectory(process.env);
  const resultFilename = formatBatchResultFilename({ unit, anchorPackage });
  const batchResultPath = join(directory, resultFilename);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `evidence_artifact_name=${evidenceArtifactName}\nbatch_result_path=${batchResultPath}\n`,
    );
  }
  await rm(batchResultPath, { force: true });
  try {
    const result = await runPromotion({
      sourceRepo,
      version,
      sourceWorkflow: process.env.ACTION_SOURCE_WORKFLOW || 'release.yml',
      publishJob: process.env.ACTION_PUBLISH_JOB || 'publish',
      allowedRefs: process.env.ACTION_ALLOWED_REFS || 'refs/heads/main,refs/heads/release/*',
      unit,
      anchorPackage,
      token: process.env.ACTION_TOKEN,
      mode: process.env.ACTION_MODE || 'validate',
      directory,
      skipRetire: process.env.ACTION_SKIP_RETIRE === 'true',
    });
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `report=${JSON.stringify(result)}\n` +
          `version=${result.version}\n` +
          `commit=${result.commit}\n` +
          `run_id=${result.runId}\n` +
          `attempt=${result.attempt}\n` +
          `dist_tag=${result.distTag}\n`,
      );
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, formatBatchPromotionSummary(result, process.env));
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
