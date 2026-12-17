import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFile, copyFile, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, join, relative, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {INSIDER_REGISTRY as INSIDER, mintGithubOidcToken} from '../_shared/oidc.mjs';
import {
  DEV_SEMVER_RE,
  INSIDERS_SEMVER_RE,
  normalizeReleaseBranchDistTag,
  PROMOTABLE_PRERELEASE_RE,
  SEMVER_RE,
  STABLE_SEMVER_RE,
  validateVersion,
} from '../_shared/semver.mjs';
import {validatePackageName} from '../promote-npm/engine.mjs';
import {buildFootprintObservationDocument, formatBytes, inspectTarballFootprint} from './footprint.mjs';

const require = (ok, message) => { if (!ok) throw Error(message); };
const shaPattern = /^[a-f0-9]{40}$/u;
const repoPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u;
const safePositiveInt = value => Number.isSafeInteger(value) && value > 0;

const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_UPLOAD_ATTEMPTS = 2;
const PREFLIGHT_CONCURRENCY = 6;
const PUBLIC_NPM_REGISTRY = 'https://registry.npmjs.org/';
const UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export function normalizeReleaseUnit(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  require(typeof raw === 'string', 'Invalid release unit');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  require(UNIT_PATTERN.test(trimmed), `Invalid release unit "${raw}": expected 1-64 chars matching [A-Za-z0-9._-]`);
  return trimmed;
}

export function formatReceiptArtifactName(version, unit = '') {
  validateVersion(version);
  const normalizedUnit = normalizeReleaseUnit(unit);
  return normalizedUnit ? `insider-release-v1-${version}-${normalizedUnit}` : `insider-release-v1-${version}`;
}

export function formatFallbackArtifactName(runId, attempt, unit = '') {
  const numericRunId = Number(runId);
  const numericAttempt = Number(attempt);
  require(safePositiveInt(numericRunId) && safePositiveInt(numericAttempt), 'Invalid GitHub run ID or attempt');
  const normalizedUnit = normalizeReleaseUnit(unit);
  return normalizedUnit
    ? `insider-fallback-${numericRunId}-${numericAttempt}-${normalizedUnit}`
    : `insider-fallback-${numericRunId}-${numericAttempt}`;
}

export function formatErrorWithCause(error) {
  const base = error?.message ?? String(error ?? 'Unknown error');
  const cause = error?.cause;
  if (!cause || typeof cause !== 'object') return base;
  const parts = [cause.code, cause.message].filter((v) => typeof v === 'string' && v.length > 0);
  return parts.length > 0 ? `${base} (${parts.join(': ')})` : base;
}

export function resolveChannelAndDistTag({channel, version, ref}) {
  validateVersion(version);
  require(typeof ref === 'string' && /^refs\/heads\/[A-Za-z0-9_./-]+$/u.test(ref),
    `Release must run from a Git branch ref; got ${ref ?? '<empty>'}`);
  if (channel === 'candidate') {
    const maintenanceTag = normalizeReleaseBranchDistTag(ref);
    require(ref === 'refs/heads/main' || Boolean(maintenanceTag),
      `candidate releases must run from refs/heads/main or refs/heads/release/*; got ${ref}`);
    if (STABLE_SEMVER_RE.test(version)) {
      return {distTag: maintenanceTag ?? 'latest'};
    }
    const pre = PROMOTABLE_PRERELEASE_RE.exec(version);
    require(pre, `Invalid candidate version "${version}": expected X.Y.Z or X.Y.Z-(rc|beta|alpha).<suffix>`);
    return {distTag: pre[4]};
  }
  if (channel === 'insiders') {
    require(ref === 'refs/heads/main',
      `insiders snapshots must run from refs/heads/main; got ${ref}`);
    require(INSIDERS_SEMVER_RE.test(version),
      `insiders channel requires a -insiders.<suffix> SemVer; got ${version}`);
    return {distTag: 'insiders'};
  }
  if (channel === 'dev') {
    require(ref !== 'refs/heads/main', 'dev snapshots must run from a feature branch, not refs/heads/main');
    require(DEV_SEMVER_RE.test(version),
      `dev channel requires a -dev.<suffix> SemVer; got ${version}`);
    return {distTag: 'dev'};
  }
  throw Error(`Unsupported channel "${channel}": expected candidate, insiders, or dev`);
}

export async function verifyPublicDependenciesForCandidate(entries, fetcher = fetch) {
  const batchNames = new Set(entries.map((e) => e.name));
  const cache = new Map();
  const failures = [];

  async function fetchPublicPackument(pkgName) {
    if (cache.has(pkgName)) return cache.get(pkgName);
    const res = await fetcher(`${PUBLIC_NPM_REGISTRY}${encodeURIComponent(pkgName)}`, {
      method: 'GET',
      headers: {accept: 'application/vnd.npm.install-v1+json, application/json'},
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) {
      cache.set(pkgName, null);
      return null;
    }
    if (!res.ok) {
      throw Error(`Failed to verify public npm dependency "${pkgName}" (HTTP ${res.status})`);
    }
    const json = await res.json();
    cache.set(pkgName, json);
    return json;
  }

  for (const entry of entries) {
    const depGroups = [entry.manifest?.dependencies, entry.manifest?.optionalDependencies];
    for (const group of depGroups) {
      if (!group || typeof group !== 'object') continue;
      for (const [depName, rawSpec] of Object.entries(group)) {
        if (batchNames.has(depName)) continue;
        if (typeof rawSpec !== 'string') continue;
        const spec = rawSpec.trim();
        if (!spec || /^(?:workspace:|file:|link:|portal:|patch:|git\+|https?:)/u.test(spec)) continue;

        const packument = await fetchPublicPackument(depName);
        if (!packument) {
          failures.push(`${entry.name} depends on "${depName}@${spec}" (package not found on registry.npmjs.org)`);
          continue;
        }
        if (SEMVER_RE.test(spec) && !packument.versions?.[spec]) {
          failures.push(
            `${entry.name} depends on "${depName}@${spec}" (exact version not found on registry.npmjs.org; Insider-only dependency?)`,
          );
        }
      }
    }
  }

  if (failures.length > 0) {
    throw Error(
      `Candidate release blocked: public npm dependency check failed:\n- ${failures.join('\n- ')}`,
    );
  }
}

function safeInspectFootprint(bytes) {
  try {
    return inspectTarballFootprint(bytes);
  } catch {
    return {
      packageSizeBytes: bytes.byteLength,
      unpackedSizeBytes: null,
      fileCount: null,
      topDirectories: [],
      largestFiles: [],
    };
  }
}

export function isTransientPublishError(error) {
  const name = error?.name ?? '';
  const message = error?.message ?? String(error ?? '');
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  if (/\bHTTP (408|429|5\d\d)\b/u.test(message)) return true;
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|fetch failed|timed out|socket hang up|network/iu.test(message)) {
    return true;
  }
  return false;
}

export async function checkPublishedWithMatchingIntegrity(item, fetcher = fetch) {
  let res;
  try {
    res = await fetcher(`${INSIDER}${encodeURIComponent(item.name)}`, {
      method: 'GET',
      headers: {accept: 'application/json'},
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return false;
  }
  if (res.status === 404 || !res.ok) return false;
  let packument;
  try {
    packument = await res.json();
  } catch {
    return false;
  }
  const existing = packument?.versions?.[item.version]?.dist?.integrity;
  if (!existing) return false;
  if (existing !== item.integrity) {
    throw Error(
      `Registry already contains ${item.name}@${item.version} with different integrity (${existing} !== ${item.integrity})`,
    );
  }
  return true;
}

function defaultExec(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: options.timeout,
  });
  if (result.error) throw Error(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 600);
    throw Error(`${command} ${args[0] ?? ''} failed with exit code ${result.status}${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout ?? '';
}

export function topologicalSortTarballs(entries) {
  const byName = new Map(entries.map(e => [e.name, e]));
  const inDegree = new Map(entries.map(e => [e.name, 0]));
  const dependents = new Map(entries.map(e => [e.name, []]));

  for (const entry of entries) {
    const deps = new Set([
      ...Object.keys(entry.manifest.dependencies ?? {}),
      ...Object.keys(entry.manifest.peerDependencies ?? {}),
      ...Object.keys(entry.manifest.optionalDependencies ?? {}),
    ]);
    for (const dep of deps) {
      if (dep !== entry.name && byName.has(dep)) {
        dependents.get(dep).push(entry.name);
        inDegree.set(entry.name, inDegree.get(entry.name) + 1);
      }
    }
  }

  const ready = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([name]) => name)
    .sort();
  const ordered = [];

  while (ready.length > 0) {
    const name = ready.shift();
    ordered.push(byName.get(name));
    for (const next of dependents.get(name)) {
      const nextDeg = inDegree.get(next) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        ready.push(next);
        ready.sort();
      }
    }
  }

  // If a cycle exists, append remaining entries deterministically by name.
  if (ordered.length < entries.length) {
    const placed = new Set(ordered.map(e => e.name));
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!placed.has(entry.name)) ordered.push(entry);
    }
  }

  return ordered;
}

export function buildPreflightDocument({name, version, distTag, manifest}) {
  return {
    _id: name,
    name,
    'dist-tags': {[distTag]: version},
    versions: {
      [version]: {
        ...manifest,
        _id: `${name}@${version}`,
        name,
        version,
      },
    },
  };
}

export function buildPublishDocument({name, version, distTag, manifest, bytes, integrity}) {
  const unscoped = name.includes('/') ? name.split('/').pop() : name;
  const attachmentName = `${unscoped}-${version}.tgz`;
  const shasum = createHash('sha1').update(bytes).digest('hex');
  return {
    _id: name,
    name,
    'dist-tags': {[distTag]: version},
    versions: {
      [version]: {
        ...manifest,
        _id: `${name}@${version}`,
        name,
        version,
        dist: {
          integrity,
          shasum,
          tarball: `${INSIDER}${encodeURIComponent(name)}/-/${encodeURIComponent(attachmentName)}`,
        },
      },
    },
    _attachments: {
      [attachmentName]: {
        content_type: 'application/octet-stream',
        data: bytes.toString('base64'),
        length: bytes.byteLength,
      },
    },
  };
}

async function runWithConcurrency(items, concurrency, worker) {
  let nextIndex = 0;
  const workers = Array.from({length: Math.min(concurrency, items.length)}, async () => {
    while (nextIndex < items.length) {
      const current = items[nextIndex++];
      await worker(current);
    }
  });
  await Promise.all(workers);
}

async function preflightSinglePackage({item, distTag, token, maxAttempts, perAttemptTimeoutMs, fetcher}) {
  const url = `${INSIDER}${encodeURIComponent(item.name)}?dryRun=true`;
  const payload = JSON.stringify(
    buildPreflightDocument({
      name: item.name,
      version: item.version,
      distTag,
      manifest: item.manifest,
    }),
  );

  let lastTransientError;
  for (let tryNum = 1; tryNum <= maxAttempts; tryNum++) {
    try {
      const response = await fetcher(url, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token.trim()}`,
          'content-type': 'application/json',
        },
        body: payload,
        signal: AbortSignal.timeout(perAttemptTimeoutMs),
      });
      if (response.ok) {
        return {alreadyPublished: false};
      }
      const detail = (await response.text()).trim().slice(0, 600);
      if (response.status === 409 && await checkPublishedWithMatchingIntegrity(item, fetcher)) {
        return {alreadyPublished: true};
      }
      const err = Error(
        `Preflight failed for ${item.name}@${item.version} with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      );
      if (!isTransientPublishError(err)) throw err;
      lastTransientError = err;
    } catch (err) {
      if (!isTransientPublishError(err)) throw err;
      lastTransientError = err;
    }
  }
  throw lastTransientError;
}

async function publishSinglePackage({item, distTag, token, maxAttempts, perAttemptTimeoutMs, fetcher}) {
  const url = `${INSIDER}${encodeURIComponent(item.name)}`;
  const payload = JSON.stringify(
    buildPublishDocument({
      name: item.name,
      version: item.version,
      distTag,
      manifest: item.manifest,
      bytes: item.bytes,
      integrity: item.integrity,
    }),
  );

  let lastTransientError;
  for (let tryNum = 1; tryNum <= maxAttempts; tryNum++) {
    try {
      const response = await fetcher(url, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token.trim()}`,
          'content-type': 'application/json',
        },
        body: payload,
        signal: AbortSignal.timeout(perAttemptTimeoutMs),
      });
      if (response.ok) {
        return {reused: false};
      }
      const detail = (await response.text()).trim().slice(0, 600);
      if (response.status === 409 && await checkPublishedWithMatchingIntegrity(item, fetcher)) {
        return {reused: true};
      }
      const err = Error(
        `Publish failed for ${item.name}@${item.version} with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      );
      if (!isTransientPublishError(err)) throw err;
      lastTransientError = err;
    } catch (err) {
      if (!isTransientPublishError(err)) throw err;
      lastTransientError = err;
    }

    // Before retrying after a transient failure, check whether Insider already committed the exact tarball.
    if (await checkPublishedWithMatchingIntegrity(item, fetcher)) {
      return {reused: true};
    }
  }
  throw lastTransientError;
}

export async function publishPrepackedTarballs({
  tarballsDir,
  channel,
  version,
  workingDirectory = '.',
  unit = '',
  token,
  repo,
  runId,
  attempt,
  ref,
  commit,
  uploadTimeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
  uploadAttempts = DEFAULT_UPLOAD_ATTEMPTS,
  enablePullFallback = true,
  checkPublicDeps = false,
}, {exec = defaultExec, fetcher = fetch} = {}) {
  const root = resolve(workingDirectory);
  require(typeof tarballsDir === 'string' && tarballsDir.trim().length > 0, 'tarballs-dir is required');
  const trimmedDir = tarballsDir.trim();
  require(!trimmedDir.startsWith('/') && !trimmedDir.includes('..') && !trimmedDir.includes('\0'),
    `tarballs-dir must be a clean relative path: ${trimmedDir}`);
  const absTarballsDir = resolve(root, trimmedDir);
  const relDir = relative(root, absTarballsDir);
  require(relDir !== '' && relDir !== '..' && !relDir.startsWith(`..${sep}`),
    `tarballs-dir escapes workspace: ${trimmedDir}`);

  const normalizedUnit = normalizeReleaseUnit(unit);
  const {distTag} = resolveChannelAndDistTag({channel, version, ref});
  const receiptArtifactName = formatReceiptArtifactName(version, normalizedUnit);
  require(typeof token === 'string' && token.trim().length > 0, 'Insider OIDC token is required');
  require(typeof repo === 'string' && repoPattern.test(repo), 'Invalid GITHUB_REPOSITORY');
  const numericRunId = Number(runId);
  const numericAttempt = Number(attempt);
  require(safePositiveInt(numericRunId) && safePositiveInt(numericAttempt), 'Invalid GitHub run ID or attempt');
  require(typeof commit === 'string' && shaPattern.test(commit), 'Invalid GITHUB_SHA');

  const files = (await readdir(absTarballsDir)).filter(f => f.endsWith('.tgz')).sort();
  require(files.length >= 1 && files.length <= 100,
    `Expected 1 to 100 .tgz files in ${trimmedDir}, found ${files.length}`);

  const seenNames = new Set();
  const inspected = [];
  for (const file of files) {
    const tarballPath = join(absTarballsDir, file);
    const bytes = await readFile(tarballPath);
    require(bytes.length > 0, `Empty tarball: ${file}`);
    const manifestRaw = exec('tar', ['-xOzf', tarballPath, 'package/package.json'], {cwd: root, env: process.env});
    let manifest;
    try { manifest = JSON.parse(manifestRaw); } catch { throw Error(`Invalid package/package.json in ${file}`); }
    require(manifest && typeof manifest === 'object' && !Array.isArray(manifest),
      `Invalid package/package.json in ${file}`);
    require(manifest.private !== true, `Cannot publish private package tarball: ${file}`);
    validatePackageName(manifest.name);
    require(!seenNames.has(manifest.name), `Duplicate package name in tarballs: ${manifest.name}`);
    seenNames.add(manifest.name);
    require(manifest.version === version,
      `Version mismatch in ${file} (${manifest.name}): tarball has "${manifest.version}", expected "${version}"`);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const footprint = safeInspectFootprint(bytes);
    inspected.push({name: manifest.name, version, integrity, tarballPath, manifest, bytes, footprint});
  }

  const ordered = topologicalSortTarballs(inspected);
  if (channel === 'candidate' && checkPublicDeps) {
    await verifyPublicDependenciesForCandidate(ordered, fetcher);
  }

  const maxAttempts = Math.max(1, Number(uploadAttempts) || DEFAULT_UPLOAD_ATTEMPTS);
  const perAttemptTimeoutMs = Math.max(1_000, Number(uploadTimeoutMs) || DEFAULT_UPLOAD_TIMEOUT_MS);

  // Phase 1: Lightweight metadata preflight (PUT /<package>?dryRun=true) across all packages
  // before writing the first tarball.
  const alreadyPublished = new Set();
  await runWithConcurrency(ordered, PREFLIGHT_CONCURRENCY, async (item) => {
    const preflightResult = await preflightSinglePackage({
      item,
      distTag,
      token,
      maxAttempts,
      perAttemptTimeoutMs,
      fetcher,
    });
    if (preflightResult.alreadyPublished) {
      alreadyPublished.add(item.name);
    }
  });

  const receipt = {
    schema: 1,
    repo,
    runId: numericRunId,
    attempt: numericAttempt,
    ref,
    commit,
    packages: ordered.map(({name, version: v, integrity}) => ({name, version: v, integrity})),
  };

  const receiptDir = normalizedUnit
    ? join(root, '.release', 'receipt', normalizedUnit)
    : join(root, '.release', 'receipt');
  const receiptPath = join(receiptDir, 'insider-receipt.json');
  const footprintPath = join(receiptDir, 'package-footprint.observation.json');

  // Phase 2: Publish package-by-package in topological order via standard npm PUT /<package>.
  // If a package exhausts transient retries (e.g. cross-border large tarball timeout) and
  // pull fallback is enabled, stage remaining unpublished tarballs for server-side ingest.
  let reusedCount = alreadyPublished.size;
  for (let idx = 0; idx < ordered.length; idx += 1) {
    const item = ordered[idx];
    if (alreadyPublished.has(item.name)) continue;
    try {
      const outcome = await publishSinglePackage({
        item,
        distTag,
        token,
        maxAttempts,
        perAttemptTimeoutMs,
        fetcher,
      });
      if (outcome.reused) reusedCount += 1;
    } catch (error) {
      if (!enablePullFallback || !isTransientPublishError(error)) {
        throw error;
      }

      const remaining = ordered.slice(idx).filter((entry) => !alreadyPublished.has(entry.name));
      const fallbackDir = normalizedUnit
        ? join(root, '.release', 'fallback-tarballs', normalizedUnit)
        : join(root, '.release', 'fallback-tarballs');
      const fallbackArtifactName = formatFallbackArtifactName(numericRunId, numericAttempt, normalizedUnit);
      await rm(fallbackDir, {recursive: true, force: true});
      await mkdir(fallbackDir, {recursive: true});

      const fallbackPackages = [];
      for (const entry of remaining) {
        const fileName = basename(entry.tarballPath);
        await copyFile(entry.tarballPath, join(fallbackDir, fileName));
        fallbackPackages.push({
          name: entry.name,
          version: entry.version,
          integrity: entry.integrity,
          tarballFileName: fileName,
          footprint: entry.footprint,
        });
      }

      const fallbackPlanPath = join(fallbackDir, 'fallback-plan.json');
      await writeFile(
        fallbackPlanPath,
        JSON.stringify(
          {
            schema: 1,
            repo,
            runId: numericRunId,
            attempt: numericAttempt,
            ref,
            commit,
            channel,
            distTag,
            unit: normalizedUnit,
            receiptDir,
            receiptPath,
            footprintPath,
            receipt,
            allPackages: ordered.map(({name, version: v, integrity, footprint}) => ({
              name,
              version: v,
              integrity,
              footprint,
            })),
            packages: fallbackPackages,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );

      console.warn(
        `::warning::Direct PUT failed transiently for ${item.name}@${item.version} (${formatErrorWithCause(error)}); staged ${remaining.length} remaining package(s) for Insider artifact pull fallback.`,
      );

      return {
        receipt,
        receiptPath,
        receiptDir,
        receiptArtifactName,
        footprintPath,
        footprints: ordered,
        distTag,
        version,
        channel,
        transport: 'artifact-pull-fallback',
        reusedCount,
        fallbackNeeded: true,
        fallbackDir,
        fallbackPlanPath,
        fallbackArtifactName,
        fallbackPackages,
      };
    }
  }

  await mkdir(receiptDir, {recursive: true});
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');

  const transport = 'direct-single-publish';
  const footprintDoc = buildFootprintObservationDocument({
    repo,
    runId: numericRunId,
    attempt: numericAttempt,
    ref,
    commit,
    channel,
    distTag,
    transport,
    packages: ordered,
  });
  await writeFile(footprintPath, JSON.stringify(footprintDoc, null, 2) + '\n', 'utf8');

  return {
    receipt,
    receiptPath,
    receiptDir,
    receiptArtifactName,
    footprintPath,
    footprints: ordered,
    distTag,
    version,
    channel,
    transport,
    reusedCount,
    fallbackNeeded: false,
    fallbackDir: '',
    fallbackArtifactName: '',
  };
}

export function resolveCheckedOutCommit(workingDirectory = '.', fallbackSha = '', exec = defaultExec) {
  try {
    const head = String(exec('git', ['rev-parse', 'HEAD'], {cwd: resolve(workingDirectory)}) ?? '').trim();
    if (shaPattern.test(head)) return head;
  } catch {
    // Non-git working directories fall back to the workflow event SHA.
  }
  return fallbackSha;
}

export async function resolvePublishToken(env = process.env, fetcher = fetch) {
  return mintGithubOidcToken({
    audience: new URL(INSIDER).origin,
    env,
    fetcher,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const resolvedToken = await resolvePublishToken(process.env);
    const uploadTimeoutMs = Number(process.env.PUBLISH_UPLOAD_TIMEOUT_SECONDS || 120) * 1000;
    const uploadAttempts = Number(process.env.PUBLISH_UPLOAD_ATTEMPTS || 2);
    const enablePullFallback = process.env.PUBLISH_ENABLE_PULL_FALLBACK !== 'false';
    const checkPublicDeps = process.env.PUBLISH_CHECK_PUBLIC_DEPS === 'true';
    const workingDirectory = process.env.PUBLISH_WORKING_DIRECTORY || '.';
    const commit = resolveCheckedOutCommit(workingDirectory, process.env.GITHUB_SHA);
    const result = await publishPrepackedTarballs({
      tarballsDir: process.env.PUBLISH_TARBALLS_DIR,
      channel: process.env.PUBLISH_CHANNEL,
      version: process.env.PUBLISH_VERSION,
      workingDirectory,
      unit: process.env.PUBLISH_UNIT || '',
      token: resolvedToken,
      repo: process.env.GITHUB_REPOSITORY,
      runId: process.env.GITHUB_RUN_ID,
      attempt: process.env.GITHUB_RUN_ATTEMPT,
      ref: process.env.GITHUB_REF,
      commit,
      uploadTimeoutMs,
      uploadAttempts,
      enablePullFallback,
      checkPublicDeps,
    });
    if (process.env.GITHUB_OUTPUT) {
      const receiptDir = result.receiptDir ?? dirname(result.receiptPath);
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `receipt_path=${result.receiptPath}\n` +
        `receipt_dir=${receiptDir}\n` +
        `receipt_artifact_name=${result.receiptArtifactName}\n` +
        `dist_tag=${result.distTag}\n` +
        `version=${result.version}\n` +
        `fallback_needed=${result.fallbackNeeded ? 'true' : 'false'}\n` +
        `fallback_dir=${result.fallbackDir ?? ''}\n` +
        `fallback_artifact_name=${result.fallbackArtifactName ?? ''}\n`,
      );
    }
    if (process.env.GITHUB_STEP_SUMMARY && !result.fallbackNeeded) {
      const footprintByName = new Map((result.footprints ?? []).map(p => [p.name, p.footprint]));
      const rows = result.receipt.packages
        .map(p => {
          const fp = footprintByName.get(p.name);
          const sizeCell = fp && fp.unpackedSizeBytes !== null
            ? `${formatBytes(fp.packageSizeBytes)} / ${formatBytes(fp.unpackedSizeBytes)} (${fp.fileCount} files)`
            : fp
              ? formatBytes(fp.packageSizeBytes)
              : '-';
          return `| \`${p.name}\` | \`${p.version}\` | \`${p.integrity.slice(0, 24)}...\` | ${sizeCell} |`;
        })
        .join('\n');
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `## Published to Insider NPM\n\n` +
        `- Channel: \`${result.channel}\`\n` +
        `- Registry: \`${INSIDER}\`\n` +
        `- Commit: \`${result.receipt.commit}\`\n\n` +
        `| Package | Version | Integrity (SHA-512) | Footprint (Pack / Unpacked) |\n| :--- | :--- | :--- | :--- |\n${rows}\n`,
      );
    }
  } catch (error) {
    console.error(formatErrorWithCause(error));
    process.exitCode = 1;
  }
}
