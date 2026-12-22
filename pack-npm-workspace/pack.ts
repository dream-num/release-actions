import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEV_SEMVER_RE,
  INSIDERS_SEMVER_RE,
  PROMOTABLE_PRERELEASE_RE,
  resolveChannelAndDistTag,
  STABLE_SEMVER_RE,
} from '../_shared/semver.mjs';
import { discoverWorkspacePackageDirs } from '../bump-npm-versions/units.mjs';

export type PackMode = 'check' | 'pack';
export type ReleaseChannel = 'candidate' | 'insiders' | 'dev';

export interface PackageManifest {
  name?: string;
  version?: string;
  private?: boolean;
  files?: unknown;
  exports?: unknown;
  publishConfig?: {
    access?: string;
    registry?: string;
  };
  repository?:
    | string
    | {
        type?: string;
        url?: string;
        directory?: string;
      };
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface DiscoveredPackage {
  dir: string;
  pkgPath: string;
  raw: string;
  manifest: PackageManifest;
}

export interface RunPackWorkspaceOptions {
  mode: PackMode;
  version?: string;
  tarballsDir?: string;
  workingDirectory?: string;
  checkRepository?: boolean;
  githubRepository?: string;
  ref?: string;
  refName?: string;
  sha?: string;
  now?: Date;
  execPack?: (dir: string, absDir: string, outDir: string) => void;
}

export interface RunPackWorkspaceResult {
  channel: ReleaseChannel;
  version: string;
  tarballsDir: string;
  packages: string[];
}

function fail(message: string): never {
  throw new Error(message);
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^0-9a-z-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 24);
  return cleaned || 'branch';
}

export function deriveSnapshotVersion(
  baseVersion: string,
  channel: 'insiders' | 'dev',
  refName: string,
  sha: string,
  now: Date = new Date(),
): string {
  const core = baseVersion.replace(/-.+$/u, '');
  const shortSha = (sha || '0000000').slice(0, 7);
  if (channel === 'insiders') {
    const ymd = [
      now.getUTCFullYear(),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0'),
    ].join('');
    return `${core}-insiders.${ymd}-${shortSha}`;
  }
  const branchSlug = sanitizeSegment(refName);
  return `${core}-dev.${branchSlug}-${shortSha}`;
}

export function resolveChannelAndVersion(params: {
  currentVersion: string;
  version?: string;
  refName?: string;
  sha?: string;
  now?: Date;
}): { channel: ReleaseChannel; version: string } {
  const { currentVersion, refName = '', sha = '', now } = params;
  const trimmed = (params.version ?? '').trim().replace(/^v(?=\d)/u, '');

  if (!trimmed) {
    if (!STABLE_SEMVER_RE.test(currentVersion) && !PROMOTABLE_PRERELEASE_RE.test(currentVersion)) {
      fail(
        `Workspace version "${currentVersion}" is not a promotable candidate SemVer (expected X.Y.Z or X.Y.Z-(alpha|beta|rc).<suffix>).`,
      );
    }
    return { channel: 'candidate', version: currentVersion };
  }

  if (trimmed === 'insiders') {
    return {
      channel: 'insiders',
      version: deriveSnapshotVersion(currentVersion, 'insiders', refName, sha, now),
    };
  }
  if (trimmed === 'dev') {
    return {
      channel: 'dev',
      version: deriveSnapshotVersion(currentVersion, 'dev', refName, sha, now),
    };
  }
  if (INSIDERS_SEMVER_RE.test(trimmed)) {
    return { channel: 'insiders', version: trimmed };
  }
  if (DEV_SEMVER_RE.test(trimmed)) {
    return { channel: 'dev', version: trimmed };
  }
  if (STABLE_SEMVER_RE.test(trimmed) || PROMOTABLE_PRERELEASE_RE.test(trimmed)) {
    if (trimmed !== currentVersion) {
      fail(
        `Candidate version mismatch: input "${trimmed}" does not match package.json "${currentVersion}".`,
      );
    }
    return { channel: 'candidate', version: currentVersion };
  }

  fail(
    `Invalid release version "${params.version ?? ''}" (expected empty, package.json version, 'insiders', X.Y.Z-insiders.<id>, 'dev', or X.Y.Z-dev.<id>).`,
  );
}

export function collectExportTargets(exportsField: unknown): string[] {
  const targets: string[] = [];
  function visit(node: unknown): void {
    if (typeof node === 'string') {
      targets.push(node);
      return;
    }
    if (node && typeof node === 'object') {
      for (const value of Object.values(node as Record<string, unknown>)) {
        visit(value);
      }
    }
  }
  visit(exportsField);
  return targets;
}

function normalizeRepoUrl(url: string): string {
  return url
    .trim()
    .replace(/^git\+/u, '')
    .replace(/\.git$/u, '')
    .replace(/\/+$/u, '');
}

export function validatePackageManifest(
  pkg: DiscoveredPackage,
  options: { checkRepository: boolean; githubRepository: string },
): string[] {
  const errors: string[] = [];
  const { dir, manifest } = pkg;

  if (!manifest.name || typeof manifest.name !== 'string') {
    errors.push(`${dir}: missing valid "name".`);
  }
  if (!manifest.version || typeof manifest.version !== 'string') {
    errors.push(`${dir}: missing valid "version".`);
  }
  if (manifest.publishConfig?.access !== 'public') {
    errors.push(`${dir}: publishConfig.access must be "public".`);
  }
  if (manifest.publishConfig?.registry) {
    errors.push(`${dir}: publishConfig.registry must not be hardcoded in package.json.`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    errors.push(`${dir}: must declare a non-empty "files" whitelist in package.json.`);
  }

  if (options.checkRepository && options.githubRepository) {
    const expectedUrl = `https://github.com/${options.githubRepository}`;
    const repo = manifest.repository;
    if (!repo || typeof repo !== 'object') {
      errors.push(
        `${dir}: repository must be an object with url matching "${expectedUrl}" for npm OIDC provenance.`,
      );
    } else {
      const actualUrl = typeof repo.url === 'string' ? normalizeRepoUrl(repo.url) : '';
      if (actualUrl !== expectedUrl) {
        errors.push(
          `${dir}: repository.url ("${repo.url ?? ''}") must match "${expectedUrl}" for npm OIDC provenance.`,
        );
      }
      if (dir !== '.' && repo.directory !== dir) {
        errors.push(
          `${dir}: repository.directory ("${repo.directory ?? ''}") must equal "${dir}" for npm OIDC provenance.`,
        );
      }
    }
  }

  return errors;
}

function defaultExecPack(_dir: string, absDir: string, outDir: string): void {
  execFileSync('pnpm', ['pack', '--pack-destination', outDir], {
    cwd: absDir,
    stdio: 'pipe',
  });
}

function verifyTarball(pkg: DiscoveredPackage, tarballPath: string): string[] {
  const errors: string[] = [];
  const entries = execFileSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const entrySet = new Set(entries);

  for (const target of collectExportTargets(pkg.manifest.exports)) {
    const normalized = `package/${target.replace(/^\.\//u, '')}`;
    if (!entrySet.has(normalized)) {
      errors.push(`${pkg.dir}: packed tarball is missing exported file "${normalized}".`);
    }
  }

  const packedPkgRaw = execFileSync('tar', ['-xOf', tarballPath, 'package/package.json'], {
    encoding: 'utf8',
  });
  const packedPkg = JSON.parse(packedPkgRaw) as PackageManifest;
  for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    const deps = packedPkg[depField] ?? {};
    for (const [depName, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && spec.startsWith('workspace:')) {
        errors.push(
          `${pkg.dir}: packed ${depField}.${depName} still contains unresolved "${spec}".`,
        );
      }
    }
  }

  return errors;
}

export async function discoverPublicPackages(root: string): Promise<DiscoveredPackage[]> {
  const dirs = await discoverWorkspacePackageDirs(root);
  const publicPkgs: DiscoveredPackage[] = [];
  for (const dir of dirs) {
    const pkgPath = dir === '.' ? join(root, 'package.json') : join(root, dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const raw = readFileSync(pkgPath, 'utf8');
    const manifest = JSON.parse(raw) as PackageManifest;
    if (manifest.private === true) continue;
    publicPkgs.push({ dir, pkgPath, raw, manifest });
  }
  return publicPkgs;
}

export async function runPackWorkspace(
  options: RunPackWorkspaceOptions,
): Promise<RunPackWorkspaceResult> {
  const {
    mode,
    version = '',
    tarballsDir = '.release/tarballs',
    workingDirectory = '.',
    checkRepository = true,
    githubRepository = '',
    ref = '',
    refName = '',
    sha = '',
    now,
    execPack = defaultExecPack,
  } = options;

  if (mode !== 'check' && mode !== 'pack') {
    fail(`Unsupported mode "${String(mode)}" (expected "check" or "pack").`);
  }

  const root = resolve(workingDirectory);
  const publicPkgs = await discoverPublicPackages(root);
  if (publicPkgs.length === 0) {
    fail('No non-private workspace packages discovered from pnpm-workspace.yaml.');
  }

  const errors: string[] = [];
  for (const pkg of publicPkgs) {
    errors.push(
      ...validatePackageManifest(pkg, {
        checkRepository,
        githubRepository,
      }),
    );
  }

  const uniqueVersions = [...new Set(publicPkgs.map((pkg) => pkg.manifest.version ?? ''))];
  if (uniqueVersions.length !== 1 || !uniqueVersions[0]) {
    errors.push(
      `Public workspace packages must share a single fixed version, found: ${uniqueVersions.join(', ')}.`,
    );
  }

  if (errors.length > 0) {
    fail(`Workspace release readiness check failed:\n- ${errors.join('\n- ')}`);
  }

  const currentVersion = uniqueVersions[0];
  const resolved =
    mode === 'check'
      ? { channel: 'candidate' as ReleaseChannel, version: currentVersion }
      : resolveChannelAndVersion({ currentVersion, version, refName, sha, now });
  const resolvedChannel = resolved.channel;
  const targetVersion = resolved.version;

  if (mode === 'pack') {
    resolveChannelAndDistTag({ channel: resolvedChannel, version: targetVersion, ref });
  }

  const absOutDir =
    mode === 'check'
      ? mkdtempSync(join(tmpdir(), 'pack-npm-workspace-check-'))
      : resolve(root, tarballsDir);

  if (mode === 'pack') {
    rmSync(absOutDir, { recursive: true, force: true });
    mkdirSync(absOutDir, { recursive: true });
  }

  const shouldRewriteVersion = mode === 'pack' && resolvedChannel !== 'candidate';
  const tarballErrors: string[] = [];

  try {
    if (shouldRewriteVersion) {
      for (const pkg of publicPkgs) {
        const updated = { ...pkg.manifest, version: targetVersion };
        writeFileSync(pkg.pkgPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      }
    }

    for (const pkg of publicPkgs) {
      const absDir = pkg.dir === '.' ? root : resolve(root, pkg.dir);
      const before = new Set(readdirSync(absOutDir));
      execPack(pkg.dir, absDir, absOutDir);
      const added = readdirSync(absOutDir).filter((name) => name.endsWith('.tgz') && !before.has(name));
      if (added.length !== 1) {
        tarballErrors.push(
          `${pkg.dir}: expected 1 newly packed .tgz in output dir, found ${added.length}.`,
        );
        continue;
      }
      tarballErrors.push(...verifyTarball(pkg, join(absOutDir, added[0])));
    }
  } finally {
    if (shouldRewriteVersion) {
      for (const pkg of publicPkgs) {
        writeFileSync(pkg.pkgPath, pkg.raw, 'utf8');
      }
    }
    if (mode === 'check') {
      rmSync(absOutDir, { recursive: true, force: true });
    }
  }

  if (tarballErrors.length > 0) {
    if (mode === 'pack') {
      rmSync(absOutDir, { recursive: true, force: true });
    }
    fail(`Packed tarball verification failed:\n- ${tarballErrors.join('\n- ')}`);
  }

  return {
    channel: resolvedChannel,
    version: targetVersion,
    tarballsDir: mode === 'pack' ? tarballsDir : '',
    packages: publicPkgs.map((pkg) => pkg.manifest.name as string),
  };
}

async function main(): Promise<void> {
  const mode = (process.env.PACK_MODE || 'pack').trim() as PackMode;
  const result = await runPackWorkspace({
    mode,
    version: process.env.PACK_VERSION || '',
    tarballsDir: process.env.PACK_TARBALLS_DIR || '.release/tarballs',
    workingDirectory: process.env.PACK_WORKING_DIRECTORY || '.',
    checkRepository: (process.env.PACK_CHECK_REPOSITORY || 'true').trim().toLowerCase() !== 'false',
    githubRepository: process.env.PACK_GITHUB_REPOSITORY || '',
    ref: process.env.PACK_GITHUB_REF || '',
    refName: process.env.PACK_GITHUB_REF_NAME || '',
    sha: process.env.PACK_GITHUB_SHA || '',
  });

  console.log(
    `pack-npm-workspace (${mode}/${result.channel}): verified ${result.packages.length} package(s) at ${result.version}.`,
  );

  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    const lines = [
      `channel=${result.channel}`,
      `version=${result.version}`,
      `tarballs_dir=${result.tarballsDir}`,
      `packages=${JSON.stringify(result.packages)}`,
    ];
    appendFileSync(outputFile, `${lines.join('\n')}\n`, 'utf8');
  }
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
