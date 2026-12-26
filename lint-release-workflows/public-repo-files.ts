import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { IGNORED_DIRS, type DefaultBranchTargetOptions, type LintFinding } from './types.ts';

// Single source of truth for public-repo private NPM registry checks (reused by dream-num/private-actions).
const INTERNAL_NPM_REGISTRY_RE =
  /(?:https?:)?\/\/((?:[a-z0-9-]+\.)+univer\.work|[a-z0-9-]+-(?:vpc|internal)\.[a-z0-9.-]+\.aliyuncs\.com)(?::\d+)?(?:\/|$|[\s"'`,;)])/iu;
const IGNORED_PATH_SEGMENT_RE =
  /(?:^|\/)(?:\.git|node_modules|\.pnpm-store|dist|build|\.next|coverage|target|\.turbo|\.cache)\//iu;

export function isDefaultBranchTarget({
  eventName = '',
  baseRef = '',
  refName = '',
  defaultBranch = '',
}: DefaultBranchTargetOptions = {}): boolean {
  const normDefault = String(defaultBranch || '').trim().replace(/^refs\/heads\//u, '');
  const normEvent = String(eventName || '').trim().toLowerCase();
  const normBase = String(baseRef || '').trim().replace(/^refs\/heads\//u, '');
  const normRef = String(refName || '').trim().replace(/^refs\/heads\//u, '');
  if (!normDefault) return true;
  if (normEvent === 'pull_request' || normEvent === 'pull_request_target') {
    return !normBase || normBase === normDefault;
  }
  if (normEvent === 'merge_group') {
    if (normBase) return normBase === normDefault;
    return normRef.startsWith(`gh-readonly-queue/${normDefault}/`);
  }
  if (normRef) {
    return normRef === normDefault;
  }
  return true;
}

export function lintNpmrcContent(
  relPath: string,
  content: string,
  { defaultBranch = '' }: { defaultBranch?: string } = {},
): LintFinding[] {
  const findings: LintFinding[] = [];
  const lines = content.split(/\r?\n/u);
  const targetLabel = defaultBranch || 'the default branch';
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const match = INTERNAL_NPM_REGISTRY_RE.exec(trimmed);
    if (match) {
      findings.push({
        file: relPath,
        line: i + 1,
        rule: 'no-private-npm-registry-in-public-default-branch',
        severity: 'error',
        message: `Public repository default branch must not configure private/internal NPM registry "${match[1]}" in "${relPath}"; remove the private registry entry before merging to ${targetLabel} (allowed on feature branches only)`,
      });
    }
  }
  return findings;
}

export function lintDockerfileContent(relPath: string, content: string): LintFinding[] {
  const findings: LintFinding[] = [];
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = INTERNAL_NPM_REGISTRY_RE.exec(trimmed);
    if (match) {
      findings.push({
        file: relPath,
        line: i + 1,
        rule: 'no-private-npm-registry-in-public-dockerfile',
        severity: 'error',
        message: `Public repository Dockerfile must not hardcode private/internal NPM registry "${match[1]}" in "${relPath}"; use https://registry.npmjs.org/ by default and override via --build-arg when needed`,
      });
    }
  }
  return findings;
}

export function isNpmrcFilePath(filePath: string): boolean {
  const normalized = String(filePath || '').replace(/\\/gu, '/');
  if (IGNORED_PATH_SEGMENT_RE.test(normalized)) return false;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === '.npmrc' || base.endsWith('.npmrc');
}

export function isDockerfilePath(filePath: string): boolean {
  const normalized = String(filePath || '').replace(/\\/gu, '/');
  if (IGNORED_PATH_SEGMENT_RE.test(normalized)) return false;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile');
}

export function isPackageJsonPath(filePath: string): boolean {
  const normalized = String(filePath || '').replace(/\\/gu, '/');
  if (IGNORED_PATH_SEGMENT_RE.test(normalized)) return false;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === 'package.json';
}

/**
 * Minimum `on.pull_request.paths` entries required on any private or public lint
 * workflow when path-filtered triggers are used.
 */
export const REQUIRED_LINT_TRIGGER_PATHS: readonly string[] = Object.freeze([
  '.github/workflows/**',
  '**/AGENTS.md',
]);

/**
 * Single source of truth for `on.pull_request.paths` entries required when a
 * public repository's workflow uses path-filtered triggers to invoke
 * `dream-num/release-actions/lint-release-workflows`. Keep in sync with
 * `.github/workflows/**`, `isNpmrcFilePath`, `isDockerfilePath`,
 * `isPackageJsonPath`, and `AGENTS.md`.
 */
export const REQUIRED_PUBLIC_TRIGGER_PATHS: readonly string[] = Object.freeze([
  '.github/workflows/**',
  '**/*npmrc*',
  '**/Dockerfile*',
  '**/*.dockerfile',
  '**/package.json',
  '**/AGENTS.md',
]);

const FIRST_PARTY_DEV_SCOPES = [
  '@univerjs/',
  '@univerjs-pro/',
  '@univer-cli/',
  '@univerkit/',
  '@ooxml-inspector/',
  '@dream-num/',
  '@univerjs-labs/',
];
const INSIDERS_VERSION_SPEC_RE = /-insiders(?:\.|[\s,+]|$)|^insiders$/iu;
const DEV_VERSION_SPEC_RE = /-dev(?:\.|[\s,+]|$)|^dev$/iu;
const ORG_DEV_TIMESTAMP_RE = /-dev\.\d{8}-[0-9a-f]{7}(?:[^0-9a-f]|$)/iu;

function isForbiddenPublicDefaultDepSpec(pkgName: string, versionSpec: unknown): string | null {
  if (typeof versionSpec !== 'string') return null;
  const trimmed = versionSpec.trim();
  if (!trimmed) return null;
  if (INSIDERS_VERSION_SPEC_RE.test(trimmed)) {
    return 'insiders';
  }
  const lowerPkg = String(pkgName || '').trim().toLowerCase();
  const isFirstPartyScoped = FIRST_PARTY_DEV_SCOPES.some((scope) => lowerPkg.startsWith(scope));
  if (isFirstPartyScoped && DEV_VERSION_SPEC_RE.test(trimmed)) {
    return 'first-party dev';
  }
  if (ORG_DEV_TIMESTAMP_RE.test(trimmed)) {
    return 'org dev snapshot';
  }
  return null;
}

function findJsonKeyLine(lines: string[], key: string, value: string): number {
  const escapedKey = JSON.stringify(key);
  const escapedValue = JSON.stringify(value);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(escapedKey) && lines[i].includes(escapedValue)) {
      return i + 1;
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(escapedKey)) {
      return i + 1;
    }
  }
  return 1;
}

export function lintPackageJsonContent(
  relPath: string,
  content: string,
  { defaultBranch = '' }: { defaultBranch?: string } = {},
): LintFinding[] {
  const findings: LintFinding[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return findings;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return findings;
  }

  const record = parsed as Record<string, unknown>;
  const lines = content.split(/\r?\n/u);
  const targetLabel = defaultBranch || 'the default branch';
  const pnpmSection =
    record.pnpm && typeof record.pnpm === 'object' && !Array.isArray(record.pnpm)
      ? (record.pnpm as Record<string, unknown>).overrides
      : null;

  const sections: Array<[string, unknown]> = [
    ['dependencies', record.dependencies],
    ['devDependencies', record.devDependencies],
    ['optionalDependencies', record.optionalDependencies],
    ['peerDependencies', record.peerDependencies],
    ['overrides', record.overrides],
    ['resolutions', record.resolutions],
    ['pnpm.overrides', pnpmSection],
  ];

  const visitMap = (sectionName: string, obj: unknown): void => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const [pkgName, rawVal] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof rawVal === 'string') {
        const reason = isForbiddenPublicDefaultDepSpec(pkgName, rawVal);
        if (reason) {
          findings.push({
            file: relPath,
            line: findJsonKeyLine(lines, pkgName, rawVal),
            rule: 'no-prerelease-internal-deps-in-public-default-branch',
            severity: 'error',
            message: `Public repository default branch must not depend on ${reason} version "${pkgName}": "${rawVal}" in "${relPath}" (${sectionName}); replace with a public release version before merging to ${targetLabel} (allowed on feature branches only)`,
          });
        }
      } else if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        visitMap(sectionName, rawVal);
      }
    }
  };

  for (const [sectionName, sectionObj] of sections) {
    visitMap(sectionName, sectionObj);
  }
  return findings;
}

async function collectFilesMatching(
  rootDir: string,
  predicate: (name: string) => boolean,
  currentDir = rootDir,
  results: string[] = [],
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return results;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await collectFilesMatching(rootDir, predicate, join(currentDir, entry.name), results);
    } else if (entry.isFile() && predicate(entry.name)) {
      results.push(join(currentDir, entry.name));
    }
  }
  return results;
}

export function collectNpmrcFiles(rootDir: string): Promise<string[]> {
  return collectFilesMatching(rootDir, isNpmrcFilePath);
}

export function collectDockerfiles(rootDir: string): Promise<string[]> {
  return collectFilesMatching(rootDir, isDockerfilePath);
}

export function collectPackageJsonFiles(rootDir: string): Promise<string[]> {
  return collectFilesMatching(rootDir, isPackageJsonPath);
}
