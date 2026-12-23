import { appendFile, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { retirePromoted } from '../promote-npm/engine.mjs';

const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
const CHECK_CONCURRENCY = 6;

export function parseList(raw) {
  return String(raw ?? '')
    .split(/[\n,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function expandJsonFiles(paths) {
  const files = [];
  for (const target of paths) {
    let info;
    try {
      info = await stat(target);
    } catch {
      continue;
    }
    if (info.isFile()) {
      files.push(target);
    } else if (info.isDirectory()) {
      const entries = await readdir(target, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(target, entry.name);
        if (entry.isDirectory()) {
          files.push(...(await expandJsonFiles([full])));
        } else if (entry.isFile() && entry.name.endsWith('.json')) {
          files.push(full);
        }
      }
    }
  }
  return files;
}

const PROMOTED_PACKAGE_STATUSES = new Set(['submitted', 'reused', 'published']);

export async function collectPackagesToVerify({ batchResultPaths = [], packagesJson = '' }) {
  const byKey = new Map();
  const inferredVersions = new Set();

  const files = await expandJsonFiles(batchResultPaths);
  for (const file of files) {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (parsed?.mode === 'validate') continue;
    const list = Array.isArray(parsed?.packages) ? parsed.packages : [];
    let addedFromFile = false;
    for (const pkg of list) {
      if (!pkg?.name || !pkg?.version) continue;
      if (!PROMOTED_PACKAGE_STATUSES.has(pkg.status)) continue;
      addedFromFile = true;
      const key = `${pkg.name}@${pkg.version}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          name: pkg.name,
          version: pkg.version,
          ...(pkg.integrity ? { integrity: pkg.integrity } : {}),
        });
      }
    }
    if (addedFromFile && typeof parsed?.version === 'string' && parsed.version.trim()) {
      inferredVersions.add(parsed.version.trim());
    }
  }
  const inferredVersion = inferredVersions.size === 1 ? [...inferredVersions][0] : '';

  if (packagesJson && packagesJson.trim()) {
    const list = JSON.parse(packagesJson);
    if (!Array.isArray(list)) {
      throw new Error('packages-json must be a JSON array');
    }
    for (const pkg of list) {
      if (!pkg?.name || !pkg?.version) {
        throw new Error('Each entry in packages-json must include name and version');
      }
      const key = `${pkg.name}@${pkg.version}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          name: pkg.name,
          version: pkg.version,
          ...(pkg.integrity ? { integrity: pkg.integrity } : {}),
        });
      }
    }
  }

  return { packages: [...byKey.values()], inferredVersion };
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

// Query the default public npm edge packument (matching what pnpm/npm consumers see).
export async function checkPackageVisibleOnPublicNpm(pkg, fetcher = fetch) {
  const encoded = encodeURIComponent(pkg.name);
  const url = `${PUBLIC_REGISTRY}${encoded}`;
  try {
    const res = await fetcher(url, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8',
        'cache-control': 'no-cache',
        'x-gateway-cache': 'refresh',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { visible: false, reason: `HTTP ${res.status}` };
    }
    const packument = await res.json();
    const versionEntry = packument?.versions?.[pkg.version];
    if (!versionEntry) {
      return { visible: false, reason: 'version not yet in packument' };
    }
    if (pkg.integrity && versionEntry?.dist?.integrity !== pkg.integrity) {
      return {
        visible: false,
        reason: `integrity mismatch (expected ${pkg.integrity}, got ${versionEntry?.dist?.integrity ?? 'missing'})`,
      };
    }
    return { visible: true };
  } catch (error) {
    return { visible: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function waitForPublicVisibility({
  packages,
  pollIntervalMs = 15_000,
  timeoutMs = 600_000,
  fetcher = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  log = console.log,
}) {
  if (packages.length === 0) {
    return { verifiedCount: 0, attempts: 0, elapsedMs: 0 };
  }

  const startedAt = now();
  let pending = [...packages];
  let attempts = 0;

  while (pending.length > 0) {
    attempts += 1;
    const checks = await mapWithConcurrency(pending, CHECK_CONCURRENCY, async (pkg) => ({
      pkg,
      ...(await checkPackageVisibleOnPublicNpm(pkg, fetcher)),
    }));
    const stillPending = checks.filter((item) => !item.visible);
    const verifiedSoFar = packages.length - stillPending.length;
    log(
      `[public-visibility] attempt ${attempts}: ${verifiedSoFar}/${packages.length} visible on registry.npmjs.org`,
    );

    if (stillPending.length === 0) {
      return { verifiedCount: packages.length, attempts, elapsedMs: now() - startedAt };
    }

    const elapsedMs = now() - startedAt;
    if (elapsedMs >= timeoutMs) {
      const sample = stillPending
        .slice(0, 5)
        .map((item) => `${item.pkg.name}@${item.pkg.version} (${item.reason})`)
        .join(', ');
      throw new Error(
        `Timed out after ${Math.round(elapsedMs / 1000)}s waiting for ${stillPending.length}/${packages.length} package(s) on public npm: ${sample}`,
      );
    }

    pending = stillPending.map((item) => item.pkg);
    const remainingMs = Math.max(0, timeoutMs - elapsedMs);
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }

  return { verifiedCount: packages.length, attempts, elapsedMs: now() - startedAt };
}

export async function dispatchDownstreamRepos({
  repos,
  eventType,
  version,
  targetBranch = '',
  githubToken,
  fetcher = fetch,
  log = console.log,
}) {
  if (repos.length === 0) return [];
  if (!githubToken) {
    throw new Error('github-token is required when dispatch-repos is specified');
  }
  if (!version) {
    throw new Error('dispatch-version is required when dispatch-repos is specified');
  }

  const dispatched = [];
  for (const repo of repos) {
    const clientPayload = {
      version,
      ...(targetBranch ? { target_branch: targetBranch } : {}),
    };
    const res = await fetcher(`https://api.github.com/repos/${repo}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${githubToken}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({ event_type: eventType, client_payload: clientPayload }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Failed to dispatch ${eventType} to ${repo}: HTTP ${res.status} ${detail}`.trim());
    }
    log(`[dispatch] sent ${eventType} (version=${version}) to ${repo}`);
    dispatched.push(repo);
  }
  return dispatched;
}

export async function runFinalize({
  batchResultPaths = [],
  packagesJson = '',
  pollIntervalMs = 15_000,
  timeoutMs = 600_000,
  retireInsider = true,
  dispatchRepos = [],
  dispatchEventType = 'sdk-public-promoted',
  dispatchVersion = '',
  dispatchTargetBranch = '',
  githubToken = '',
  env = process.env,
  deps = {},
}) {
  const {
    fetcher = fetch,
    retire = retirePromoted,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    log = console.log,
  } = deps;

  const { packages, inferredVersion } = await collectPackagesToVerify({
    batchResultPaths,
    packagesJson,
  });
  if (packages.length === 0) {
    throw new Error('No promoted packages found to verify');
  }

  const visibility = await waitForPublicVisibility({
    packages,
    pollIntervalMs,
    timeoutMs,
    fetcher,
    sleep,
    now,
    log,
  });

  let retiredCount = 0;
  let alreadyRetiredCount = 0;
  if (retireInsider) {
    const retired = await retire({
      packages: packages.map(({ name, version }) => ({ name, version })),
      env,
      fetcher,
    });
    retiredCount = retired?.retiredCount ?? 0;
    alreadyRetiredCount = retired?.alreadyRetiredCount ?? 0;
    log(`[retire] completed (retired=${retiredCount}, alreadyRetired=${alreadyRetiredCount})`);
  }

  const resolvedVersion = dispatchVersion || inferredVersion;
  const dispatchedRepos = await dispatchDownstreamRepos({
    repos: dispatchRepos,
    eventType: dispatchEventType,
    version: resolvedVersion,
    targetBranch: dispatchTargetBranch,
    githubToken,
    fetcher,
    log,
  });

  return {
    verifiedCount: visibility.verifiedCount,
    attempts: visibility.attempts,
    elapsedMs: visibility.elapsedMs,
    retiredCount,
    alreadyRetiredCount,
    dispatchedRepos,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const pollIntervalSeconds = Number.parseFloat(process.env.FINALIZE_POLL_INTERVAL_SECONDS || '15');
    const timeoutSeconds = Number.parseFloat(process.env.FINALIZE_TIMEOUT_SECONDS || '600');
    const result = await runFinalize({
      batchResultPaths: parseList(process.env.FINALIZE_BATCH_RESULT_PATHS),
      packagesJson: process.env.FINALIZE_PACKAGES_JSON || '',
      pollIntervalMs: Number.isFinite(pollIntervalSeconds) && pollIntervalSeconds > 0 ? pollIntervalSeconds * 1000 : 15_000,
      timeoutMs: Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds * 1000 : 600_000,
      retireInsider: (process.env.FINALIZE_RETIRE_INSIDER || 'true') !== 'false',
      dispatchRepos: parseList(process.env.FINALIZE_DISPATCH_REPOS),
      dispatchEventType: process.env.FINALIZE_DISPATCH_EVENT_TYPE || 'sdk-public-promoted',
      dispatchVersion: (process.env.FINALIZE_DISPATCH_VERSION || '').trim(),
      dispatchTargetBranch: (process.env.FINALIZE_DISPATCH_TARGET_BRANCH || '').trim(),
      githubToken: (process.env.FINALIZE_GITHUB_TOKEN || '').trim(),
    });
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `verified_count=${result.verifiedCount}\n` +
          `retired_count=${result.retiredCount}\n` +
          `already_retired_count=${result.alreadyRetiredCount}\n` +
          `dispatched_repos=${result.dispatchedRepos.join(',')}\n`,
      );
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = [
        '### Public NPM Visibility & Finalization',
        '',
        `- **Publicly verified**: ${result.verifiedCount} package(s) (${result.attempts} check(s), ${Math.round(result.elapsedMs / 1000)}s)`,
        `- **Insider retired**: ${result.retiredCount} retired, ${result.alreadyRetiredCount} already retired`,
        `- **Downstream dispatched**: ${result.dispatchedRepos.length > 0 ? result.dispatchedRepos.join(', ') : 'none'}`,
        '',
      ];
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
