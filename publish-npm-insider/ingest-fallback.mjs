import { appendFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { INSIDER } from '../promote-npm/engine.mjs';
import { formatBytes } from './footprint.mjs';
import { resolvePublishToken } from './publish.mjs';

const require = (ok, message) => { if (!ok) throw Error(message); };

export async function resolveArtifactDownloadUrl({
  repo,
  artifactId,
  githubToken,
  apiBaseUrl = 'https://api.github.com',
}, fetcher = fetch) {
  require(typeof repo === 'string' && repo.includes('/'), 'Invalid GITHUB_REPOSITORY');
  require(artifactId && /^\d+$/u.test(String(artifactId)), `Invalid artifact ID: ${artifactId}`);
  require(typeof githubToken === 'string' && githubToken.trim().length > 0, 'GITHUB_TOKEN is required for artifact pull fallback');

  const url = `${apiBaseUrl.replace(/\/$/u, '')}/repos/${repo}/actions/artifacts/${artifactId}/zip`;
  const res = await fetcher(url, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      authorization: `Bearer ${githubToken.trim()}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dream-num-release-actions',
    },
    signal: AbortSignal.timeout(30_000),
  });

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    require(typeof location === 'string' && location.startsWith('https://'),
      `GitHub artifact API redirect missing https location header (HTTP ${res.status})`);
    return location;
  }
  const detail = (await res.text()).trim().slice(0, 400);
  throw Error(`Failed to resolve GitHub artifact download URL (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
}

export async function runArtifactIngestFallback({
  planPath,
  artifactId,
  githubToken,
  insiderToken,
  repo,
  apiBaseUrl,
}, { fetcher = fetch } = {}) {
  const plan = JSON.parse(await readFile(resolve(planPath), 'utf8'));
  require(Array.isArray(plan?.packages) && plan.packages.length > 0, 'Invalid fallback plan: missing packages');

  const downloadUrl = await resolveArtifactDownloadUrl(
    { repo, artifactId, githubToken, apiBaseUrl },
    fetcher,
  );

  const payload = {
    packages: plan.packages.map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      distTag: plan.distTag,
      integrity: pkg.integrity,
      downloadUrl,
      archiveFormat: 'zip',
      tarballFileName: pkg.tarballFileName,
    })),
  };

  const res = await fetcher(`${INSIDER}-/insider/v1/ingest-artifact`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${insiderToken.trim()}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(300_000),
  });

  if (!res.ok) {
    const detail = (await res.text()).trim().slice(0, 600);
    throw Error(`Insider artifact pull fallback failed with HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }

  return {
    plan,
    result: await res.json(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const root = resolve(process.env.PUBLISH_WORKING_DIRECTORY || '.');
    const planPath = join(root, '.release', 'fallback-tarballs', 'fallback-plan.json');
    const artifactId = process.env.FALLBACK_ARTIFACT_ID;
    const githubToken = process.env.GITHUB_TOKEN;
    const repo = process.env.GITHUB_REPOSITORY;
    const insiderToken = await resolvePublishToken(process.env);

    const { plan } = await runArtifactIngestFallback({
      planPath,
      artifactId,
      githubToken,
      insiderToken,
      repo,
    });

    await rm(join(root, '.release', 'fallback-tarballs'), { recursive: true, force: true });

    if (process.env.GITHUB_STEP_SUMMARY) {
      const rows = plan.packages
        .map((p) => {
          const fp = p.footprint;
          const sizeCell = fp
            ? `${formatBytes(fp.packageSizeBytes)} / ${formatBytes(fp.unpackedSizeBytes)} (${fp.fileCount} files)`
            : '-';
          return `| \`${p.name}\` | \`${p.version}\` | \`${p.integrity.slice(0, 24)}...\` | ${sizeCell} |`;
        })
        .join('\n');
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `\n## Published to Insider NPM (Artifact Pull Fallback)\n\n` +
        `- Transport: \`artifact-pull-fallback\` (direct push timed out; ingested via \`/-/insider/v1/ingest-artifact\`)\n` +
        `- Channel: \`${plan.channel}\`\n` +
        `- Dist-Tag: \`${plan.distTag}\`\n` +
        `- Registry: \`${INSIDER}\`\n` +
        `- Commit: \`${plan.commit}\`\n\n` +
        `| Package | Version | Integrity (SHA-512) | Footprint (Pack / Unpacked) |\n| :--- | :--- | :--- | :--- |\n${rows}\n`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
