import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024;

const FORBIDDEN_BINARY_EXT_RE =
  /\.(?:exe|bin|so|dylib|dll|wasm|zip|tar|gz|tgz|xz|7z|jar|pdf|png|jpe?g|gif|webp|ico|mp4|mov|woff2?|ttf|otf)$/i;

export interface RepoHygieneOptions {
  repoRoot: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  trackedFiles?: readonly string[];
}

export interface RepoHygieneResult {
  ok: boolean;
  filesChecked: number;
  totalBytes: number;
  violations: string[];
}

export function checkRepoHygiene(opts: RepoHygieneOptions): RepoHygieneResult {
  const repoRoot = path.resolve(opts.repoRoot);
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const trackedFiles =
    opts.trackedFiles ??
    execFileSync('git', ['-C', repoRoot, 'ls-files', '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);

  let totalBytes = 0;
  let filesChecked = 0;
  const violations: string[] = [];

  for (const rel of trackedFiles) {
    const normalized = rel.replace(/\\/g, '/');
    if (
      normalized === 'node_modules' ||
      normalized.startsWith('node_modules/') ||
      normalized.includes('/node_modules/')
    ) {
      violations.push(`tracked node_modules path: ${normalized}`);
      continue;
    }
    if (FORBIDDEN_BINARY_EXT_RE.test(normalized)) {
      violations.push(`forbidden binary extension: ${normalized}`);
      continue;
    }
    const abs = path.join(repoRoot, rel);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    filesChecked += 1;
    totalBytes += stat.size;
    if (stat.size > maxFileBytes) {
      violations.push(
        `file exceeds ${Math.round(maxFileBytes / 1024)} KiB cap (${(stat.size / 1024).toFixed(1)} KiB): ${normalized}`,
      );
    }
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) {
      violations.push(`file contains NUL bytes (binary content): ${normalized}`);
    }
  }

  if (totalBytes > maxTotalBytes) {
    violations.push(
      `total tracked size ${(totalBytes / 1024).toFixed(1)} KiB exceeds ${Math.round(maxTotalBytes / 1024)} KiB cap`,
    );
  }

  return {
    ok: violations.length === 0,
    filesChecked,
    totalBytes,
    violations,
  };
}

function main(): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = checkRepoHygiene({ repoRoot });
  if (!result.ok) {
    console.error('check-repo-hygiene: FAILED');
    for (const v of result.violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
  console.log(
    `check-repo-hygiene: passed (${result.filesChecked} tracked files, ${(result.totalBytes / 1024).toFixed(1)} KiB total).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
