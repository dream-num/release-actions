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
export type PackChannelInput = ReleaseChannel | 'auto';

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
  channel?: PackChannelInput;
  version?: string;
  versionOverride?: string;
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

export function resolveChannelAndTargetVersion(params: {
  currentVersion: string;
  channel?: PackChannelInput;
  version?: string;
  versionOverride?: string;
  refName?: string;
  sha?: string;
  now?: Date;
}): { channel: ReleaseChannel; version: string } {
  const rawChannel = (params.channel ?? 'auto').trim() as PackChannelInput;
  const trimmedVersion = (params.version ?? '').trim().replace(/^v(?=\d)/u, '');
  const trimmedOverride = (params.versionOverride ?? '').trim();

  if (trimmedVersion && trimmedOverride) {
    fail('Pass either version or version-override, not both.');
  }

  if (rawChannel === 'auto') {
    if (trimmedOverride) {
      fail('version-override requires an explicit channel (candidate, insiders, or dev); use version for channel=auto.');
    }
    if (!trimmedVersion) {
      return {
        channel: 'candidate',
        version: resolveTargetVersion({
          currentVersion: params.currentVersion,
          channel: 'candidate',
        }),
      };
    }
    if (INSIDERS_SEMVER_RE.test(trimmedVersion)) {
      return { channel: 'insiders', version: trimmedVersion };
    }
    if (DEV_SEMVER_RE.test(trimmedVersion)) {
      return { channel: 'dev', version: trimmedVersion };
    }
    if (STABLE_SEMVER_RE.test(trimmedVersion) || PROMOTABLE_PRERELEASE_RE.test(trimmedVersion)) {
      if (trimmedVersion !== params.currentVersion) {
        fail(
          `Candidate version mismatch: input "${trimmedVersion}" does not match package.json "${params.currentVersion}".`,
        );
      }
      return { channel: 'candidate', version: params.currentVersion };
    }
    fail(
      `Invalid release version "${params.version ?? ''}" (expected X.Y.Z, X.Y.Z-(alpha|beta|rc).<n>, X.Y.Z-insiders.<id>, or X.Y.Z-dev.<id>).`,
    );
  }

  if (trimmedVersion) {
    fail('version input is only supported when channel is omitted or "auto" (use version-override for explicit channels).');
  }

  return {
    channel: rawChannel,
    version: resolveTargetVersion({
      currentVersion: params.currentVersion,
      channel: rawChannel,
      versionOverride: trimmedOverride,
      refName: params.refName,
      sha: params.sha,
      now: params.now,
    }),
  };
}

export function resolveTargetVersion(params: {
  currentVersion: string;
  channel: ReleaseChannel;
  versionOverride?: string;
  refName?: string;
  sha?: string;
  now?: Date;
}): string {
  const { currentVersion, channel, refName = '', sha = '', now } = params;
  const trimmedOverride = (params.versionOverride ?? '').trim();

  if (channel === 'candidate') {
    if (trimmedOverride) {
      fail('version-override is not allowed when channel=candidate.');
    }
    if (!STABLE_SEMVER_RE.test(currentVersion) && !PROMOTABLE_PRERELEASE_RE.test(currentVersion)) {
      fail(
        `Workspace version "${currentVersion}" is not a promotable candidate SemVer (expected X.Y.Z or X.Y.Z-(alpha|beta|rc).<suffix>).`,
      );
    }
    return currentVersion;
  }

  if (channel === 'insiders') {
    const target =
      trimmedOverride || deriveSnapshotVersion(currentVersion, 'insiders', refName, sha, now);
    if (!INSIDERS_SEMVER_RE.test(target)) {
      fail(`Insiders version must match X.Y.Z-insiders.<suffix>, got "${target}".`);
    }
    return target;
  }

  if (channel === 'dev') {
    const target =
      trimmedOverride || deriveSnapshotVersion(currentVersion, 'dev', refName, sha, now);
    if (!DEV_SEMVER_RE.test(target)) {
      fail(`Dev version must match X.Y.Z-dev.<suffix>, got "${target}".`);
    }
    return target;
  }

  fail(`Unsupported channel "${String(channel)}" (expected candidate, insiders, or dev).`);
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
    channel = 'auto',
    version = '',
    versionOverride = '',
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
      ? {
          channel: (channel === 'auto' ? 'candidate' : channel) as ReleaseChannel,
          version: currentVersion,
        }
      : resolveChannelAndTargetVersion({
          currentVersion,
          channel,
          version,
          versionOverride,
          refName,
          sha,
          now,
        });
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
  const channel = (process.env.PACK_CHANNEL || 'auto').trim() as PackChannelInput;
  const result = await runPackWorkspace({
    mode,
    channel,
    version: process.env.PACK_VERSION || '',
    versionOverride: process.env.PACK_VERSION_OVERRIDE || '',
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
