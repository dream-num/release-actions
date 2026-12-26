import { existsSync, globSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PROMOTE_WORKFLOW_FILENAME_RE } from '../_shared/promote-context.mjs';

const OIDC_ACTIONS = new Set([
  'publish-npm-insider',
  'promote-npm',
  'finalize-public-promotion',
  'notify-release',
  'sync-insiders-sdk',
  'create-github-app-token',
]);
const CRITICAL_FAIL_FAST_ACTIONS = new Set([
  'publish-npm-insider',
  'promote-npm',
  'finalize-public-promotion',
  'tag-release',
]);
const ALLOW_CONTINUE_ON_ERROR_RE = /lint-release-workflows\s*:\s*allow-continue-on-error\b/iu;
const CONTINUE_ON_ERROR_TRUE_RE = /^(?:-\s*)?continue-on-error\s*:\s*['"]?true['"]?\s*$/iu;
const REMOVED_ACTIONS = new Map([
  [
    'resolve-npm-source-run',
    'Action "dream-num/release-actions/resolve-npm-source-run" has been removed; call dream-num/release-actions/promote-npm@v1 directly with version',
  ],
  [
    'check-npm-public',
    'Action "dream-num/release-actions/check-npm-public" has been removed; promote-npm already verifies public registry readback and exact SHA-512 integrity',
  ],
  [
    'assemble-npm-batch',
    'Action "dream-num/release-actions/assemble-npm-batch" has been removed; call dream-num/release-actions/promote-npm@v1 directly with version',
  ],
]);
const RELEASE_ACTIONS_USES_RE =
  /^\s*(?:-\s*)?uses\s*:\s*['"]?dream-num\/release-actions\/([A-Za-z0-9_.-]+)@([^\s'"]+)['"]?/u;
const FORBIDDEN_PUBLIC_PR_TOKEN_RE =
  /\b(?:github(?:\.token|\[\s*['"]token['"]\s*\])|secrets(?:\.[A-Za-z0-9_]+|\[\s*['"][A-Za-z0-9_]+['"]\s*\]))/iu;
const YAML_BLOCK_SCALAR_RE = /^[|>](?:[+-]?\d*|\d*[+-]?)$/u;
const GITHUB_HOSTED_RUNNER_RE = /^(?:ubuntu|macos|windows)(?:-[A-Za-z0-9._-]+)?$/iu;
const SELF_HOSTED_RUNNER_RE = /^(?:self-hosted|spot)$/iu;
const HANDWRITTEN_PNPM_PACK_RE = /\bpnpm\b[^\n]*\bpack\b/u;
// Single source of truth for public-repo private NPM registry checks (reused by dream-num/private-actions).
const INTERNAL_NPM_REGISTRY_RE =
  /(?:https?:)?\/\/((?:[a-z0-9-]+\.)+univer\.work|[a-z0-9-]+-(?:vpc|internal)\.[a-z0-9.-]+\.aliyuncs\.com)(?::\d+)?(?:\/|$|[\s"'`,;)])/iu;
const IGNORED_PATH_SEGMENT_RE =
  /(?:^|\/)(?:\.git|node_modules|\.pnpm-store|dist|build|\.next|coverage|target|\.turbo|\.cache)\//iu;
const NPMRC_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.pnpm-store',
  'dist',
  'build',
  '.next',
  'coverage',
  'target',
  '.turbo',
  '.cache',
]);

export function isDefaultBranchTarget({ eventName = '', baseRef = '', refName = '', defaultBranch = '' } = {}) {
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

export function lintNpmrcContent(relPath, content, { defaultBranch = '' } = {}) {
  const findings = [];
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

export function lintDockerfileContent(relPath, content) {
  const findings = [];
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

export function isNpmrcFilePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/gu, '/');
  if (IGNORED_PATH_SEGMENT_RE.test(normalized)) return false;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === '.npmrc' || base.endsWith('.npmrc');
}

export function isDockerfilePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/gu, '/');
  if (IGNORED_PATH_SEGMENT_RE.test(normalized)) return false;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile');
}

export function isPackageJsonPath(filePath) {
  const normalized = String(filePath || '').replace(/\\/gu, '/');
  if (IGNORED_PATH_SEGMENT_RE.test(normalized)) return false;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === 'package.json';
}

/**
 * Single source of truth for `on.pull_request.paths` entries required when a
 * public repository's workflow uses path-filtered triggers to invoke
 * `dream-num/release-actions/lint-release-workflows`. Keep in sync with
 * `.github/workflows/**`, `isNpmrcFilePath`, `isDockerfilePath`, and
 * `isPackageJsonPath`.
 */
export const REQUIRED_PUBLIC_TRIGGER_PATHS = Object.freeze([
  '.github/workflows/**',
  '**/*npmrc*',
  '**/Dockerfile*',
  '**/*.dockerfile',
  '**/package.json',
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

function isForbiddenPublicDefaultDepSpec(pkgName, versionSpec) {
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

function findJsonKeyLine(lines, key, value) {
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

export function lintPackageJsonContent(relPath, content, { defaultBranch = '' } = {}) {
  const findings = [];
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return findings;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return findings;
  }

  const lines = content.split(/\r?\n/u);
  const targetLabel = defaultBranch || 'the default branch';
  const sections = [
    ['dependencies', parsed.dependencies],
    ['devDependencies', parsed.devDependencies],
    ['optionalDependencies', parsed.optionalDependencies],
    ['peerDependencies', parsed.peerDependencies],
    ['overrides', parsed.overrides],
    ['resolutions', parsed.resolutions],
    ['pnpm.overrides', parsed.pnpm && typeof parsed.pnpm === 'object' ? parsed.pnpm.overrides : null],
  ];

  const visitMap = (sectionName, obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const [pkgName, rawVal] of Object.entries(obj)) {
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

async function collectFilesMatching(rootDir, predicate, currentDir = rootDir, results = []) {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return results;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (NPMRC_IGNORED_DIRS.has(entry.name)) continue;
      await collectFilesMatching(rootDir, predicate, join(currentDir, entry.name), results);
    } else if (entry.isFile() && predicate(entry.name)) {
      results.push(join(currentDir, entry.name));
    }
  }
  return results;
}

async function collectNpmrcFiles(rootDir) {
  return collectFilesMatching(rootDir, isNpmrcFilePath);
}

async function collectDockerfiles(rootDir) {
  return collectFilesMatching(rootDir, isDockerfilePath);
}

async function collectPackageJsonFiles(rootDir) {
  return collectFilesMatching(rootDir, isPackageJsonPath);
}

function parseInlineRunsOnLabels(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/gu, ''))
      .filter(Boolean);
  }
  return [trimmed.replace(/^['"]|['"]$/gu, '')].filter(Boolean);
}

function isGithubHostedRunsOn(labels) {
  if (!labels || labels.length === 0) return true;
  if (labels.some((l) => /\$\{\{/u.test(l))) return true;
  if (labels.some((l) => SELF_HOSTED_RUNNER_RE.test(l))) return false;
  return labels.some((l) => GITHUB_HOSTED_RUNNER_RE.test(l));
}

function stripTrailingComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/u.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function indentOf(line) {
  const idx = line.search(/\S/u);
  return idx === -1 ? line.length : idx;
}

export function parseActionYmlInputs(content) {
  const lines = content.split(/\r?\n/u);
  const inputs = new Map();
  let inInputs = false;
  let inputsIndent = -1;
  let currentInput = null;
  let currentInputIndent = -1;

  for (const rawLine of lines) {
    const code = stripTrailingComment(rawLine);
    if (!code.trim()) continue;
    const indent = indentOf(code);

    if (!inInputs) {
      if (/^inputs\s*:\s*$/u.test(code.trim()) && indent === 0) {
        inInputs = true;
        inputsIndent = indent;
      }
      continue;
    }

    if (indent <= inputsIndent) {
      break;
    }

    if (currentInput === null || indent <= currentInputIndent) {
      const m = /^([A-Za-z0-9_.-]+)\s*:\s*$/u.exec(code.trim());
      if (m) {
        currentInput = m[1];
        currentInputIndent = indent;
        inputs.set(currentInput, { required: false, hasDefault: false });
      }
      continue;
    }

    const prop = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(code.trim());
    if (prop && currentInput) {
      const meta = inputs.get(currentInput);
      const key = prop[1];
      const val = prop[2].trim().replace(/^['"]|['"]$/gu, '');
      if (key === 'required' && val === 'true') meta.required = true;
      if (key === 'default') meta.hasDefault = true;
    }
  }

  return inputs;
}

export async function loadActionSchemas(actionsRoot) {
  const entries = await readdir(actionsRoot, { withFileTypes: true });
  const schemas = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    const actionYmlPath = join(actionsRoot, entry.name, 'action.yml');
    try {
      const content = await readFile(actionYmlPath, 'utf8');
      schemas.set(entry.name, parseActionYmlInputs(content));
    } catch {
      // Directory is not an action (e.g., test/)
    }
  }
  return schemas;
}

export function lintWorkflowContent(
  relPath,
  content,
  schemas,
  { repoPrivate, hasReleaseUnits = false, hasPnpmWorkspace = true } = {},
) {
  const findings = [];
  const lines = content.split(/\r?\n/u);
  const allowNoNotify = /lint-release-workflows\s*:\s*allow-no-notify/u.test(content);

  let workflowIdTokenWrite = false;
  let inWorkflowPermissions = false;
  let firstReleasePublishLine = 0;
  let usesNotifyRelease = false;
  let usesSyncInsidersLine = 0;
  let usesPublishInsiderLine = 0;
  let publishInsiderPassesUnit = false;
  let usesPackNpmWorkspace = false;
  let usesManagedReleaseInputGuardAction = false;
  let handwrittenPnpmPackLine = 0;
  let promoteSubmitSkipRetireLine = 0;
  let usesFinalizePublicPromotion = false;
  const reusableReleaseCallLines = [];

  // Job-level runs-on, permissions & continue-on-error tracking for accurate per-job validation.
  let inJobs = false;
  let jobsIndent = -1;
  let jobKeyIndent = -1;
  let currentJobPropIndent = -1;
  let currentJobRunsOn = [];
  let inRunsOnList = false;
  let runsOnIndent = -1;
  let currentJobHasPermissions = false;
  let inJobPermissions = false;
  let jobPermissionsIndent = -1;
  let currentJobIdTokenWrite = false;
  let currentJobOidcCalls = [];
  let currentJobContinueOnError = false;
  let currentJobContinueOnErrorLine = 0;
  let currentJobAllowContinueOnError = false;
  let currentJobCriticalActionCalls = [];
  let currentJobPromoteSourceRepo = '';
  let currentJobTagReleaseWithoutRepoLines = [];

  const flushJobChecks = () => {
    if (currentJobOidcCalls.length > 0) {
      const effectiveIdTokenWrite = currentJobHasPermissions
        ? currentJobIdTokenWrite
        : workflowIdTokenWrite;
      if (!effectiveIdTokenWrite) {
        for (const { line, actionName } of currentJobOidcCalls) {
          findings.push({
            file: relPath,
            line,
            rule: 'release-actions-oidc-permission',
            severity: 'error',
            message: `Workflow "${relPath}" calls dream-num/release-actions/${actionName} without effective "id-token: write" permission on that job`,
          });
        }
      }
      currentJobOidcCalls = [];
    }
    if (
      currentJobCriticalActionCalls.length > 0 &&
      currentJobContinueOnError &&
      !currentJobAllowContinueOnError
    ) {
      for (const { line, actionName } of currentJobCriticalActionCalls) {
        findings.push({
          file: relPath,
          line: currentJobContinueOnErrorLine || line,
          rule: 'release-actions-no-continue-on-error',
          severity: 'warn',
          message: `Workflow "${relPath}" sets job-level "continue-on-error: true" around critical release action dream-num/release-actions/${actionName}; remove it to fail fast (or add "# lint-release-workflows: allow-continue-on-error")`,
        });
      }
    }
    currentJobCriticalActionCalls = [];
    if (currentJobPromoteSourceRepo && currentJobTagReleaseWithoutRepoLines.length > 0) {
      for (const line of currentJobTagReleaseWithoutRepoLines) {
        findings.push({
          file: relPath,
          line,
          rule: 'cross-repo-tag-release-repository',
          severity: 'error',
          message: `Workflow "${relPath}" promotes cross-repo source "${currentJobPromoteSourceRepo}" and calls dream-num/release-actions/tag-release without "repository"; pass "repository: ${currentJobPromoteSourceRepo}" so the tag is created on the source repository instead of github.repository`,
        });
      }
    }
    currentJobPromoteSourceRepo = '';
    currentJobTagReleaseWithoutRepoLines = [];
  };

  const resetJobState = () => {
    flushJobChecks();
    currentJobPropIndent = -1;
    currentJobRunsOn = [];
    currentJobHasPermissions = false;
    inJobPermissions = false;
    jobPermissionsIndent = -1;
    currentJobIdTokenWrite = false;
    currentJobContinueOnError = false;
    currentJobContinueOnErrorLine = 0;
    currentJobAllowContinueOnError = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const code = stripTrailingComment(raw);
    const trimmed = code.trim();
    if (!trimmed) continue;
    const indent = indentOf(code);

    if (inRunsOnList) {
      if (indent > runsOnIndent && trimmed.startsWith('-')) {
        const item = trimmed.slice(1).trim().replace(/^['"]|['"]$/gu, '');
        if (item) currentJobRunsOn.push(item);
        continue;
      }
      inRunsOnList = false;
    }

    if (inWorkflowPermissions) {
      if (indent > 0) {
        if (/\bid-token\s*:\s*write\b/u.test(trimmed)) {
          workflowIdTokenWrite = true;
        }
      } else {
        inWorkflowPermissions = false;
      }
    }

    if (indent === 0 && /^permissions\s*:/u.test(trimmed)) {
      const rhs = trimmed.replace(/^permissions\s*:\s*/u, '').trim();
      if (rhs === 'write-all') {
        workflowIdTokenWrite = true;
      } else if (rhs === '') {
        inWorkflowPermissions = true;
      } else if (/\bid-token\s*:\s*write\b/u.test(rhs)) {
        workflowIdTokenWrite = true;
      }
    }

    if (inJobPermissions) {
      if (indent > jobPermissionsIndent) {
        if (/\bid-token\s*:\s*write\b/u.test(trimmed)) {
          currentJobIdTokenWrite = true;
        }
      } else {
        inJobPermissions = false;
        jobPermissionsIndent = -1;
      }
    }

    if (indent === 0 && /^jobs\s*:\s*$/u.test(trimmed)) {
      inJobs = true;
      jobsIndent = 0;
      jobKeyIndent = -1;
      resetJobState();
    } else if (inJobs && indent <= jobsIndent) {
      inJobs = false;
      jobKeyIndent = -1;
      resetJobState();
    } else if (inJobs) {
      if (jobKeyIndent === -1 && indent > jobsIndent && /^[A-Za-z0-9_.-]+\s*:\s*$/u.test(trimmed)) {
        jobKeyIndent = indent;
        resetJobState();
      } else if (indent === jobKeyIndent && /^[A-Za-z0-9_.-]+\s*:\s*$/u.test(trimmed)) {
        resetJobState();
      } else if (jobKeyIndent !== -1 && indent > jobKeyIndent) {
        if (currentJobPropIndent === -1) {
          currentJobPropIndent = indent;
        }
        if (indent === currentJobPropIndent && !trimmed.startsWith('-')) {
          const runsOnMatch = /^runs-on\s*:\s*(.*)$/u.exec(trimmed);
          if (runsOnMatch) {
            const rhs = runsOnMatch[1].trim();
            if (rhs) {
              currentJobRunsOn = parseInlineRunsOnLabels(rhs);
            } else {
              currentJobRunsOn = [];
              inRunsOnList = true;
              runsOnIndent = indent;
            }
          }
          if (/^permissions\s*:/u.test(trimmed)) {
            currentJobHasPermissions = true;
            currentJobIdTokenWrite = false;
            const rhs = trimmed.replace(/^permissions\s*:\s*/u, '').trim();
            if (rhs === 'write-all' || /\bid-token\s*:\s*write\b/u.test(rhs)) {
              currentJobIdTokenWrite = true;
            } else if (rhs === '') {
              inJobPermissions = true;
              jobPermissionsIndent = indent;
            }
          }
          if (CONTINUE_ON_ERROR_TRUE_RE.test(trimmed)) {
            currentJobContinueOnError = true;
            currentJobContinueOnErrorLine = i + 1;
            const prevRaw = i > 0 ? lines[i - 1] : '';
            if (ALLOW_CONTINUE_ON_ERROR_RE.test(raw) || ALLOW_CONTINUE_ON_ERROR_RE.test(prevRaw)) {
              currentJobAllowContinueOnError = true;
            }
          }
        }
      }
    }

    if (handwrittenPnpmPackLine === 0 && HANDWRITTEN_PNPM_PACK_RE.test(code)) {
      handwrittenPnpmPackLine = i + 1;
    }

    if (/^\s*INSIDER_TOKEN\s*:/u.test(code)) {
      findings.push({
        file: relPath,
        line: i + 1,
        rule: 'prefer-insider-oidc',
        severity: 'error',
        message: `Workflow "${relPath}" passes a static token to INSIDER_TOKEN; remove INSIDER_TOKEN and grant "id-token: write" to authenticate via GitHub Actions OIDC`,
      });
    }

    if (/^\s*(?:-\s*)?uses\s*:\s*['"]?actions\/upload-artifact@v4(?:\b|$)/u.test(code)) {
      findings.push({
        file: relPath,
        line: i + 1,
        rule: 'no-deprecated-node20-actions',
        severity: 'error',
        message: `Workflow "${relPath}" uses deprecated Node 20 action "actions/upload-artifact@v4"; upgrade to "actions/upload-artifact@v7"`,
      });
    }

    if (
      repoPrivate === false &&
      /^\s*(?:-\s*)?uses\s*:\s*['"]?dream-num\/(?:private-actions|agent-actions|setup-actions)\//u.test(code)
    ) {
      findings.push({
        file: relPath,
        line: i + 1,
        rule: 'no-private-actions-in-public-repo',
        severity: 'error',
        message: `Public repository workflow "${relPath}" must not reference private organization actions (dream-num/private-actions, agent-actions, or setup-actions)`,
      });
    }

    if (/\bwecom(?:-(?:public|insider))?-webhook-key\s*:/u.test(trimmed)) {
      findings.push({
        file: relPath,
        line: i + 1,
        rule: 'no-workflow-wecom-webhook-key',
        severity: 'error',
        message: `Workflow "${relPath}" passes a WeCom webhook key; remove it and rely on central OIDC routing via dream-num/release-actions/notify-release@v1`,
      });
    }

    if (/\bdream-num\/release-actions\/notify-release@/u.test(trimmed)) {
      usesNotifyRelease = true;
    }

    if (
      firstReleasePublishLine === 0 &&
      /\bdream-num\/release-actions\/(?:publish-npm-insider|promote-npm)@/u.test(trimmed)
    ) {
      firstReleasePublishLine = i + 1;
    }

    if (/^uses\s*:\s*['"]?\.\/\.github\/workflows\/[^\s'"]*release[^\s'"]*\.ya?ml['"]?\s*$/u.test(trimmed)) {
      reusableReleaseCallLines.push(i + 1);
    }

    const usesMatch = RELEASE_ACTIONS_USES_RE.exec(code);
    if (!usesMatch) continue;

    const actionName = usesMatch[1];
    const usesLine = i + 1;
    const isStepDash = /^\s*-\s+/u.test(code);
    const stepPropIndent = isStepDash ? code.indexOf('uses') : indentOf(code);
    let stepBaseIndent = isStepDash ? indentOf(code) : Math.max(0, stepPropIndent - 2);
    if (!isStepDash) {
      for (let k = i - 1; k >= 0; k -= 1) {
        const prevCode = stripTrailingComment(lines[k]);
        const prevTrimmed = prevCode.trim();
        if (!prevTrimmed) continue;
        const prevIndent = indentOf(prevCode);
        if (prevIndent < stepPropIndent) {
          if (prevTrimmed.startsWith('-')) {
            stepBaseIndent = prevIndent;
          }
          break;
        }
      }
    }

    if (OIDC_ACTIONS.has(actionName)) {
      currentJobOidcCalls.push({ line: usesLine, actionName });
    }

    if (actionName === 'sync-insiders-sdk' && usesSyncInsidersLine === 0) {
      usesSyncInsidersLine = usesLine;
    }

    if (REMOVED_ACTIONS.has(actionName)) {
      findings.push({
        file: relPath,
        line: usesLine,
        rule: 'release-actions-removed-action',
        severity: 'error',
        message: REMOVED_ACTIONS.get(actionName),
      });
      continue;
    }

    const schema = schemas.get(actionName);
    if (!schema) {
      findings.push({
        file: relPath,
        line: usesLine,
        rule: 'release-actions-unknown-action',
        severity: 'error',
        message: `Unknown action "dream-num/release-actions/${actionName}" (no ${actionName}/action.yml found in dream-num/release-actions)`,
      });
      continue;
    }

    // Scan sibling step properties (same step block) for `with:` inputs and `continue-on-error: true`.
    const providedInputs = new Map();
    let inWith = false;
    let withIndent = -1;
    let withKeyIndent = -1;
    let activeMultilineKey = null;
    let stepContinueOnError = false;
    let stepContinueOnErrorLine = 0;
    let stepAllowContinueOnError = false;

    const recordStepContinueOnError = (lineIdx, text) => {
      if (!CONTINUE_ON_ERROR_TRUE_RE.test(text)) return;
      stepContinueOnError = true;
      stepContinueOnErrorLine = lineIdx + 1;
      const lineRaw = lines[lineIdx];
      const prevRaw = lineIdx > 0 ? lines[lineIdx - 1] : '';
      if (ALLOW_CONTINUE_ON_ERROR_RE.test(lineRaw) || ALLOW_CONTINUE_ON_ERROR_RE.test(prevRaw)) {
        stepAllowContinueOnError = true;
      }
    };

    if (!isStepDash) {
      // Look backward to the step start (`- ` at stepBaseIndent) for `continue-on-error: true` before `uses:`.
      for (let k = i - 1; k >= 0; k -= 1) {
        const prevCode = stripTrailingComment(lines[k]);
        const prevTrimmed = prevCode.trim();
        if (!prevTrimmed) continue;
        const prevIndent = indentOf(prevCode);
        if (prevIndent < stepBaseIndent) break;
        if (prevIndent === stepBaseIndent && prevTrimmed.startsWith('-')) {
          recordStepContinueOnError(k, prevTrimmed);
          break;
        }
        if (prevIndent === stepPropIndent) {
          recordStepContinueOnError(k, prevTrimmed);
        }
      }
    }

    // Look forward until the next step (`- `) at <= stepBaseIndent or lower indent.
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextCode = stripTrailingComment(lines[j]);
      const nextTrimmed = nextCode.trim();
      if (!nextTrimmed) continue;
      const nextIndent = indentOf(nextCode);

      if (nextIndent < stepBaseIndent) break;
      if (nextIndent === stepBaseIndent && nextTrimmed.startsWith('-')) break;

      if (inWith && nextIndent <= withIndent) {
        inWith = false;
      }

      if (!inWith) {
        if (nextIndent === stepPropIndent) {
          recordStepContinueOnError(j, nextTrimmed);
        }
        if (/^with\s*:\s*$/u.test(nextTrimmed)) {
          inWith = true;
          withIndent = nextIndent;
        }
        continue;
      }

      if (withKeyIndent === -1) {
        withKeyIndent = nextIndent;
      }
      if (nextIndent === withKeyIndent) {
        activeMultilineKey = null;
        const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(nextTrimmed);
        if (kv) {
          const val = kv[2].trim();
          if (val === '' || YAML_BLOCK_SCALAR_RE.test(val)) {
            providedInputs.set(kv[1], { line: j + 1, value: '' });
            activeMultilineKey = kv[1];
          } else {
            providedInputs.set(kv[1], { line: j + 1, value: val });
          }
        }
      } else if (nextIndent > withKeyIndent && activeMultilineKey) {
        const entry = providedInputs.get(activeMultilineKey);
        if (entry) {
          entry.value = entry.value ? `${entry.value} ${nextTrimmed}` : nextTrimmed;
        }
      }
    }

    if (CRITICAL_FAIL_FAST_ACTIONS.has(actionName)) {
      if (stepContinueOnError && !stepAllowContinueOnError) {
        findings.push({
          file: relPath,
          line: stepContinueOnErrorLine || usesLine,
          rule: 'release-actions-no-continue-on-error',
          severity: 'error',
          message: `Workflow "${relPath}" sets "continue-on-error: true" on critical release action dream-num/release-actions/${actionName}; remove it to fail fast (or add "# lint-release-workflows: allow-continue-on-error")`,
        });
      } else if (!stepAllowContinueOnError) {
        currentJobCriticalActionCalls.push({ line: usesLine, actionName });
      }
    }

    // Validate unknown inputs and forbid static secrets in promote-npm token
    const validNames = [...schema.keys()].sort();
    for (const [key, { line: keyLine, value: keyValue }] of providedInputs.entries()) {
      if (!schema.has(key)) {
        findings.push({
          file: relPath,
          line: keyLine,
          rule: 'release-actions-input-contract',
          severity: 'error',
          message: `Unknown input "${key}" for dream-num/release-actions/${actionName}; valid inputs: [${validNames.join(', ')}]`,
        });
      }
      if (
        actionName === 'promote-npm' &&
        key === 'token' &&
        /\$\{\{\s*secrets\./u.test(keyValue)
      ) {
        findings.push({
          file: relPath,
          line: keyLine,
          rule: 'promote-npm-no-static-token',
          severity: 'error',
          message: `Workflow "${relPath}" passes a static secret to promote-npm "token"; omit "token" for same-repo promotion or use a short-lived OIDC token for the temporary npm/cli#9969 bridge`,
        });
      }
    }

    if (actionName === 'pack-npm-workspace') {
      usesPackNpmWorkspace = true;
    }
    if (MANAGED_RELEASE_INPUT_GUARD_ACTIONS.has(actionName)) {
      usesManagedReleaseInputGuardAction = true;
    }
    if (actionName === 'publish-npm-insider') {
      if (usesPublishInsiderLine === 0) usesPublishInsiderLine = usesLine;
      if (providedInputs.has('unit')) publishInsiderPassesUnit = true;
    }
    if (actionName === 'finalize-public-promotion') {
      const retireInsiderInput = providedInputs.get('retire-insider');
      const normalizedRetireInsider =
        retireInsiderInput?.value.replace(/^['"]|['"]$/gu, '').trim().toLowerCase() ?? '';
      if (normalizedRetireInsider !== 'false') {
        usesFinalizePublicPromotion = true;
      }
    }

    if (actionName === 'tag-release') {
      const tokenInput = providedInputs.get('github-token');
      const normalizedToken = tokenInput?.value.replace(/^['"]|['"]$/gu, '').trim() ?? '';
      if (!tokenInput || !normalizedToken) {
        findings.push({
          file: relPath,
          line: tokenInput?.line ?? usesLine,
          rule: 'tag-release-prefer-api-mode',
          severity: 'error',
          message: `Workflow "${relPath}" calls dream-num/release-actions/tag-release without "github-token"; pass "github-token: \${{ github.token }}" (or a minted App token) to use zero-checkout GitHub REST API mode and avoid git push rejections when the tagged commit touches .github/workflows/*`,
        });
      }
      const repoInput = providedInputs.get('repository');
      const normalizedRepo = repoInput?.value.replace(/^['"]|['"]$/gu, '').trim() ?? '';
      if (!repoInput || !normalizedRepo) {
        currentJobTagReleaseWithoutRepoLines.push(usesLine);
      }
    }

    if (actionName === 'notify-release') {
      const statusVal = providedInputs.get('status')?.value ?? '';
      const summaryInput = providedInputs.get('summary');
      if (/\bjob\.status\b/u.test(statusVal) && summaryInput) {
        const strippedSummary = summaryInput.value.replace(/^['"]|['"]$/gu, '').trim();
        if (strippedSummary && !/^\$\{\{[\s\S]*\}\}$/u.test(strippedSummary)) {
          findings.push({
            file: relPath,
            line: summaryInput.line,
            rule: 'notify-release-conditional-summary',
            severity: 'error',
            message: `Workflow "${relPath}" passes an unconditional static summary to notify-release when status uses job.status; guard summary with a pure "\${{ job.status == 'success' && ... || '' }}" expression so failure notifications do not emit misleading success text or suppress automatic failure diagnostics`,
          });
        }
      }
    }

    // Validate promote-npm submit workflow filename matches assertPublishContext (promote-*.yml)
    if (actionName === 'promote-npm') {
      const sourceRepoInput = providedInputs.get('source-repo');
      const normalizedSourceRepo =
        sourceRepoInput?.value.replace(/^['"]|['"]$/gu, '').trim() ?? '';
      if (normalizedSourceRepo) {
        currentJobPromoteSourceRepo = normalizedSourceRepo;
      }
      const rawMode = providedInputs.get('mode')?.value ?? '';
      const normalizedMode = rawMode.replace(/^['"]|['"]$/gu, '').trim();
      if (normalizedMode !== 'validate' && !PROMOTE_WORKFLOW_FILENAME_RE.test(basename(relPath))) {
        findings.push({
          file: relPath,
          line: usesLine,
          rule: 'promote-npm-workflow-filename',
          severity: 'error',
          message: `Workflow "${relPath}" calls dream-num/release-actions/promote-npm without explicit "mode: validate"; filename must match "promote-*.yml" to satisfy assertPublishContext`,
        });
      }

      // Public repos submitting to npmjs must not disable provenance and must run on GitHub-hosted runners.
      const isSubmitLike = normalizedMode !== '' && normalizedMode !== 'validate';
      if (isSubmitLike) {
        const skipRetireInput = providedInputs.get('skip-retire');
        const normalizedSkipRetire =
          skipRetireInput?.value.replace(/^['"]|['"]$/gu, '').trim().toLowerCase() ?? '';
        if (normalizedSkipRetire !== 'true') {
          findings.push({
            file: relPath,
            line: skipRetireInput?.line ?? usesLine,
            rule: 'promote-npm-decouple-finalize',
            severity: 'error',
            message: `Workflow "${relPath}" calls promote-npm in submit mode without skip-retire: "true"; decouple public npm visibility confirmation and Insider retirement into dream-num/release-actions/finalize-public-promotion@v1 so internal Insider packages are only retired after public npmjs review/visibility completes`,
          });
        } else if (promoteSubmitSkipRetireLine === 0) {
          promoteSubmitSkipRetireLine = usesLine;
        }
      }
      if (repoPrivate === false && isSubmitLike) {
        const provInput = providedInputs.get('provenance');
        if (provInput) {
          const normalizedProv = provInput.value.replace(/^['"]|['"]$/gu, '').trim().toLowerCase();
          if (normalizedProv !== 'true' && !/\$\{\{/u.test(normalizedProv)) {
            findings.push({
              file: relPath,
              line: provInput.line,
              rule: 'public-promote-provenance',
              severity: 'error',
              message: `Public repository workflow "${relPath}" must not disable SLSA provenance on promote-npm (got provenance: "${normalizedProv}"); set provenance: "true" or omit it to use the default`,
            });
          }
        }
        if (currentJobRunsOn.length > 0 && !isGithubHostedRunsOn(currentJobRunsOn)) {
          findings.push({
            file: relPath,
            line: usesLine,
            rule: 'public-promote-provenance',
            severity: 'error',
            message: `Public repository workflow "${relPath}" calls promote-npm in submit mode on non-GitHub-hosted runner [${currentJobRunsOn.join(', ')}]; use a GitHub-hosted runner (e.g. ubuntu-latest) for npm OIDC provenance`,
          });
        }
      }
    }

    // Enforce public-repo PR actions use a short-lived App token rather than github.token or static secrets.
    if (
      repoPrivate === false &&
      (actionName === 'bump-npm-versions' || actionName === 'sync-public-sdk')
    ) {
      const rawCreatePr = providedInputs.get('create-pr')?.value ?? '';
      const normalizedCreatePr = rawCreatePr.replace(/^['"]|['"]$/gu, '').trim().toLowerCase();
      const requiresPrToken = actionName === 'sync-public-sdk' || normalizedCreatePr !== 'false';
      if (requiresPrToken) {
        const tokenInput = providedInputs.get('token');
        const normalizedToken = tokenInput?.value.replace(/^['"]|['"]$/gu, '').trim() ?? '';
        const usesForbiddenToken =
          !tokenInput ||
          !normalizedToken ||
          FORBIDDEN_PUBLIC_PR_TOKEN_RE.test(tokenInput.value);
        if (usesForbiddenToken) {
          findings.push({
            file: relPath,
            line: tokenInput?.line ?? usesLine,
            rule: 'public-repo-pr-token',
            severity: 'error',
            message: `Public repository workflow "${relPath}" calls dream-num/release-actions/${actionName} without a short-lived App token; mint one via dream-num/release-actions/create-github-app-token@v1 and pass "\${{ steps.<id>.outputs.token }}" to "token"`,
          });
        }
      }
    }

    // Validate required inputs (required: true and no default)
    for (const [name, meta] of schema.entries()) {
      if (meta.required && !meta.hasDefault && !providedInputs.has(name)) {
        findings.push({
          file: relPath,
          line: usesLine,
          rule: 'release-actions-input-contract',
          severity: 'error',
          message: `Missing required input "${name}" for dream-num/release-actions/${actionName}`,
        });
      }
    }
  }

  flushJobChecks();

  if (firstReleasePublishLine > 0 && !usesNotifyRelease && !allowNoNotify) {
    findings.push({
      file: relPath,
      line: firstReleasePublishLine,
      rule: 'release-workflow-notify-release',
      severity: 'error',
      message: `Release workflow "${relPath}" publishes or promotes npm packages without invoking dream-num/release-actions/notify-release@v1`,
    });
  }

  if (usesSyncInsidersLine > 0 && reusableReleaseCallLines.length > 1) {
    findings.push({
      file: relPath,
      line: reusableReleaseCallLines[1],
      rule: 'sync-insiders-single-publish-path',
      severity: 'error',
      message: `Workflow "${relPath}" calls dream-num/release-actions/sync-insiders-sdk and invokes a reusable release workflow ${reusableReleaseCallLines.length} times; App-token PR merges already emit pull_request: closed, so converge to a single post-merge publish job to prevent duplicate publishes`,
    });
  }

  if (usesSyncInsidersLine === 0 && reusableReleaseCallLines.length > 0) {
    for (const line of reusableReleaseCallLines) {
      findings.push({
        file: relPath,
        line,
        rule: 'no-reusable-release-workflow-call',
        severity: 'error',
        message: `Workflow "${relPath}" calls a reusable release workflow directly; candidate publishes must run as an independent workflow_dispatch of release.yml (e.g. via "gh workflow run release.yml --ref ...") so promote-npm receipt verification sees release.yml + workflow_dispatch`,
      });
    }
  }

  if (promoteSubmitSkipRetireLine > 0 && !usesFinalizePublicPromotion) {
    findings.push({
      file: relPath,
      line: promoteSubmitSkipRetireLine,
      rule: 'promote-npm-decouple-finalize',
      severity: 'error',
      message: `Workflow "${relPath}" sets skip-retire: "true" on promote-npm without invoking dream-num/release-actions/finalize-public-promotion@v1; add a finalize job to confirm public npm visibility before retiring Insider artifacts`,
    });
  }

  if (
    usesPublishInsiderLine > 0 &&
    !usesPackNpmWorkspace &&
    !publishInsiderPassesUnit &&
    !hasReleaseUnits &&
    hasPnpmWorkspace &&
    handwrittenPnpmPackLine > 0
  ) {
    findings.push({
      file: relPath,
      line: handwrittenPnpmPackLine,
      rule: 'prefer-pack-npm-workspace',
      severity: 'warn',
      message: `Workflow "${relPath}" runs a hand-written "pnpm pack" step before publish-npm-insider; single/fixed pnpm workspaces should prefer dream-num/release-actions/pack-npm-workspace@v1 for zero-JS workspace packing`,
    });
  }

  const dispatchInputs = parseWorkflowDispatchInputs(content);
  for (const input of dispatchInputs) {
    if (DRY_RUN_INPUT_NAME_RE.test(input.name) && input.defaultValue?.toLowerCase() === 'true') {
      findings.push({
        file: relPath,
        line: input.defaultLine ?? input.line,
        rule: 'workflow-dispatch-dry-run-default',
        severity: 'error',
        message: `Workflow "${relPath}" sets workflow_dispatch input "${input.name}" default to true (checked by default); dry-run inputs must default to false (unchecked by default) to prevent accidental no-op runs`,
      });
    }
  }

  if (usesManagedReleaseInputGuardAction) {
    for (const input of dispatchInputs) {
      if (FORBIDDEN_RELEASE_DISPATCH_INPUTS.has(input.name) && !input.allowPragma) {
        findings.push({
          file: relPath,
          line: input.line,
          rule: 'release-workflow-no-branch-override-input',
          severity: 'error',
          message: `Workflow "${relPath}" exposes "${input.name}" in workflow_dispatch.inputs; branch/ref selection belongs to GitHub's top-level ref or internal SemVer derivation (use "version" for release versions, or add "# lint-release-workflows: allow-branch-input")`,
        });
      }
    }
  }

  return findings;
}

const DRY_RUN_INPUT_NAME_RE = /^dry[_-]?run$/iu;
const MANAGED_RELEASE_INPUT_GUARD_ACTIONS = new Set([
  'sync-public-sdk',
  'sync-insiders-sdk',
  'emit-release-event',
  'promote-npm',
  'finalize-public-promotion',
]);
const FORBIDDEN_RELEASE_DISPATCH_INPUTS = new Set([
  'target_branch',
  'target_branch_override',
  'target_version',
  'source_ref',
]);

/**
 * Extract `on.workflow_dispatch.inputs` keys (1-based line numbers) from a workflow file.
 */
export function parseWorkflowDispatchInputs(content) {
  const lines = content.split(/\r?\n/u);
  const found = [];
  let inOn = false;
  let onIndent = -1;
  let inDispatch = false;
  let dispatchIndent = -1;
  let inInputs = false;
  let inputsIndent = -1;
  let keyIndent = -1;
  let propIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const code = stripTrailingComment(raw);
    const trimmed = code.trim();
    if (!trimmed) continue;
    const indent = indentOf(code);

    if (!inOn) {
      if (indent === 0 && /^['"]?on['"]?\s*:\s*$/u.test(trimmed)) {
        inOn = true;
        onIndent = indent;
      }
      continue;
    }

    if (indent <= onIndent) {
      break;
    }

    if (!inDispatch) {
      if (/^['"]?workflow_dispatch['"]?\s*:\s*$/u.test(trimmed)) {
        inDispatch = true;
        dispatchIndent = indent;
      }
      continue;
    }

    if (indent <= dispatchIndent) {
      break;
    }

    if (!inInputs) {
      if (/^['"]?inputs['"]?\s*:\s*$/u.test(trimmed)) {
        inInputs = true;
        inputsIndent = indent;
      }
      continue;
    }

    if (indent <= inputsIndent) {
      break;
    }

    if (keyIndent === -1 || indent === keyIndent) {
      const m = /^['"]?([A-Za-z0-9_.-]+)['"]?\s*:\s*(.*)$/u.exec(trimmed);
      if (m) {
        keyIndent = indent;
        propIndent = -1;
        const entry = {
          name: m[1],
          line: i + 1,
          allowPragma: /#\s*lint-release-workflows\s*:\s*allow-branch-input\b/iu.test(raw),
        };
        const inlineRest = m[2].trim();
        if (inlineRest.startsWith('{') && inlineRest.endsWith('}')) {
          const inlineDefault = /\bdefault\s*:\s*([^,}]+)/u.exec(inlineRest);
          if (inlineDefault) {
            entry.defaultValue = inlineDefault[1].trim().replace(/^['"]|['"]$/gu, '').trim();
            entry.defaultLine = i + 1;
          }
        }
        found.push(entry);
      }
      continue;
    }

    if (indent > keyIndent && found.length > 0) {
      if (propIndent === -1) {
        propIndent = indent;
      }
      if (indent === propIndent) {
        const dm = /^default\s*:\s*(.*)$/u.exec(trimmed);
        if (dm) {
          const val = dm[1].trim().replace(/^['"]|['"]$/gu, '').trim();
          const current = found[found.length - 1];
          current.defaultValue = val;
          current.defaultLine = i + 1;
        }
      }
    }
  }
  return found;
}

const AGENTS_MD_IGNORED_DIRS = new Set([...NPMRC_IGNORED_DIRS, 'vendor']);
const PNPM_BUILTINS = new Set(
  'install i add remove rm uninstall un update up deploy exec dlx run link unlink list ls why store outdated test start pack publish create env setup config patch audit licenses rebuild approve-builds self-update init import fetch prune'.split(
    ' ',
  ),
);

async function collectAgentsMdFiles(rootDir) {
  const results = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (AGENTS_MD_IGNORED_DIRS.has(entry.name)) continue;
        await walk(join(dir, entry.name));
      } else if (entry.isFile() && entry.name === 'AGENTS.md') {
        results.push(join(dir, entry.name));
      }
    }
  }
  await walk(rootDir);
  return results;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function scriptsOfManifest(file, cache) {
  if (cache.has(file)) return cache.get(file);
  const parsed = existsSync(file) ? readJsonSafe(file) : null;
  const scripts = parsed && typeof parsed.scripts === 'object' && parsed.scripts ? parsed.scripts : {};
  cache.set(file, scripts);
  return scripts;
}

const WORKSPACE_DEFAULT_EXCLUDES = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
  '**/target/**',
];

function loadWorkspacePackages(root) {
  const wsPath = join(root, 'pnpm-workspace.yaml');
  if (!existsSync(wsPath)) return null;
  let yaml;
  try {
    yaml = readFileSync(wsPath, 'utf8');
  } catch {
    return null;
  }
  const globs = [];
  let inPackages = false;
  for (const rawLine of yaml.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!inPackages) {
      if (/^packages\s*:\s*(?:#.*)?$/u.test(trimmed) && indentOf(rawLine) === 0) {
        inPackages = true;
      }
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (indentOf(rawLine) === 0 && !trimmed.startsWith('-')) break;
    const m = /^-\s+['"]?([^'"\s#]+)['"]?/u.exec(trimmed);
    if (m) globs.push(m[1]);
  }
  const exclude = [
    ...WORKSPACE_DEFAULT_EXCLUDES,
    ...globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1)),
  ];
  const map = new Map();
  for (const g of globs.filter((item) => !item.startsWith('!'))) {
    for (const dir of globSync(g, { cwd: root, exclude })) {
      const pkgFile = join(root, dir, 'package.json');
      if (!existsSync(pkgFile)) continue;
      const pkg = readJsonSafe(pkgFile);
      if (pkg && typeof pkg.name === 'string' && pkg.name) {
        map.set(pkg.name, pkgFile);
      }
    }
  }
  return map;
}

function nearestManifest(dir, root) {
  for (let current = dir; ; current = dirname(current)) {
    const candidate = join(current, 'package.json');
    if (existsSync(candidate)) return candidate;
    if (current === root || current === dirname(current)) return null;
  }
}

function cleanShellToken(raw) {
  if (!raw) return '';
  return raw
    .replace(/^['"]+|['"]+$/gu, '')
    .replace(/[;,)&|]+$/gu, '')
    .replace(/^['"]+|['"]+$/gu, '');
}

function extractPnpmScripts(code) {
  const refs = [];
  const words = code.trim().split(/\s+/u);
  for (let i = words.indexOf('pnpm'); i !== -1; i = words.indexOf('pnpm', i + 1)) {
    let idx = i + 1;
    let pkg = null;
    let recursive = false;
    while (idx < words.length) {
      const tok = words[idx];
      if (tok === '--filter' || tok === '-F') {
        pkg = cleanShellToken(words[idx + 1] ?? '');
        idx += 2;
        continue;
      }
      if (tok === '-r' || tok === '--recursive') {
        recursive = true;
        idx += 1;
        continue;
      }
      if (tok === '-w' || tok === '--workspace-root' || tok === '--silent' || tok === '-s' || tok === '--if-present') {
        idx += 1;
        continue;
      }
      break;
    }
    if (words[idx] === 'run') {
      idx += 1;
      while (idx < words.length && words[idx].startsWith('-')) idx += 1;
    }
    const name = cleanShellToken(words[idx] ?? '');
    if (!name || /^-|[<>${}*]/u.test(name) || PNPM_BUILTINS.has(name)) continue;
    if (pkg && /[<>${}*^[\]!]|^\.{1,2}\/|\.\.\./u.test(pkg)) continue;
    refs.push({ pkg, name, recursive });
  }
  return refs;
}

function extractNpmRunScripts(code) {
  const refs = [];
  const words = code.trim().split(/\s+/u);
  for (let i = 0; i < words.length - 2; i += 1) {
    if (words[i] !== 'npm' || words[i + 1] !== 'run') continue;
    let idx = i + 2;
    while (idx < words.length && words[idx].startsWith('-')) idx += 1;
    const name = cleanShellToken(words[idx] ?? '');
    if (!name || /^-|[<>${}*]/u.test(name)) continue;
    refs.push(name);
  }
  return refs;
}

const AGENTS_MD_IGNORE_RE = /<!--\s*lint-release-workflows\s*:\s*ignore-agents-ref\s*-->/iu;

function parseAgentsMdLines(source) {
  let fenceChar = '';
  let fenceLen = 0;
  let open = false;
  return source.split(/\r?\n/u).map((text) => {
    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/u.exec(text);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = fenceMatch[2].trim();
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        return { text: '', code: [], ignored: false };
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && rest === '') {
        fenceChar = '';
        fenceLen = 0;
        return { text: '', code: [], ignored: false };
      }
    }
    if (fenceChar) return { text: '', code: [], ignored: false };
    if (!text.trim()) open = false;
    const ignored = AGENTS_MD_IGNORE_RE.test(text);
    const parts = text.split('`');
    const code = [];
    const prose = [];
    for (let idx = 0; idx < parts.length; idx += 1) {
      const isCode = idx % 2 === (open ? 0 : 1);
      if (isCode) code.push(parts[idx]);
      else prose.push(parts[idx]);
    }
    if (parts.length % 2 === 0) open = !open;
    return { text: prose.join(' '), code, ignored };
  });
}

/**
 * Validate relative Markdown links, inline code repository paths, and package
 * script references across all `AGENTS.md` files in a repository.
 */
export async function lintAgentsMdDirectory(rootDir) {
  const root = resolve(rootDir);
  const files = await collectAgentsMdFiles(root);
  if (files.length === 0) return [];

  const findings = [];
  const scriptsCache = new Map();
  let workspacePkgsLoaded = false;
  let workspacePkgs = null;
  const getWorkspacePkgs = () => {
    if (!workspacePkgsLoaded) {
      workspacePkgs = loadWorkspacePackages(root);
      workspacePkgsLoaded = true;
    }
    return workspacePkgs;
  };
  const rootPkgPath = join(root, 'package.json');
  const hasRootPkg = existsSync(rootPkgPath);

  for (const absFile of files) {
    const relFile = relative(root, absFile).split('\\').join('/');
    const fileDir = dirname(absFile);
    const nearestPkgPath = nearestManifest(fileDir, root);
    let source;
    try {
      source = await readFile(absFile, 'utf8');
    } catch {
      continue;
    }

    const parsedLines = parseAgentsMdLines(source);
    for (let idx = 0; idx < parsedLines.length; idx += 1) {
      const lineNo = idx + 1;
      const { text, code, ignored } = parsedLines[idx];
      if (ignored) continue;

      // 1. Markdown links: [label](target)
      for (const m of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)) {
        const rawTarget = m[1].split('#')[0].split('?')[0];
        if (!rawTarget || /^(?:https?|mailto|tel):/iu.test(rawTarget) || /[<>${}*]/u.test(rawTarget)) {
          continue;
        }
        let target = rawTarget;
        try {
          target = decodeURIComponent(rawTarget);
        } catch {
          // keep rawTarget if malformed percent-encoding
        }
        const resolved = target.startsWith('/')
          ? join(root, target.slice(1))
          : resolve(fileDir, target);
        if (!existsSync(resolved)) {
          findings.push({
            file: relFile,
            line: lineNo,
            rule: 'agents-md-broken-ref',
            severity: 'error',
            message: `AGENTS.md reference not found: link "${rawTarget}"`,
          });
        }
      }

      // 2. Inline code repository paths
      for (const span of code) {
        const token = span.trim();
        if (
          !token ||
          !token.includes('/') ||
          /[\s<>*{$}|,;]|:\/\/|^(?:@|~|-|https?:)/iu.test(token)
        ) {
          continue;
        }
        const ref = token
          .replace(/#L\d+(?:-L?\d+)?$/u, '')
          .replace(/:\d+(?:[:-]\d+)?$/u, '')
          .replace(/\/+$/u, '');
        if (!ref || ref === '.' || ref === '..') continue;

        if (ref.startsWith('./') || ref.startsWith('../')) {
          if (!existsSync(resolve(fileDir, ref))) {
            findings.push({
              file: relFile,
              line: lineNo,
              rule: 'agents-md-broken-ref',
              severity: 'error',
              message: `AGENTS.md reference not found: path "${ref}"`,
            });
          }
          continue;
        }

        const first = ref.split('/')[0];
        const bases = [fileDir, root].filter((base) => first && existsSync(join(base, first)));
        if (bases.length > 0 && !bases.some((base) => existsSync(join(base, ref)))) {
          findings.push({
            file: relFile,
            line: lineNo,
            rule: 'agents-md-broken-ref',
            severity: 'error',
            message: `AGENTS.md reference not found: path "${ref}"`,
          });
        }
      }

      // 3. pnpm script references (only when package.json / pnpm-workspace.yaml exists)
      for (const span of code) {
        for (const { pkg, name, recursive } of extractPnpmScripts(span)) {
          if (pkg) {
            const wsMap = getWorkspacePkgs();
            if (!wsMap) continue;
            const manifest = wsMap.get(pkg);
            if (!manifest || !(name in scriptsOfManifest(manifest, scriptsCache))) {
              findings.push({
                file: relFile,
                line: lineNo,
                rule: 'agents-md-broken-ref',
                severity: 'error',
                message: `AGENTS.md reference not found: pnpm-script "${pkg} ${name}"`,
              });
            }
          } else if (recursive) {
            const wsMap = getWorkspacePkgs();
            const inAnyWorkspace = wsMap
              ? [...wsMap.values()].some((m) => name in scriptsOfManifest(m, scriptsCache))
              : false;
            const inNearest = nearestPkgPath ? name in scriptsOfManifest(nearestPkgPath, scriptsCache) : false;
            const inRoot = hasRootPkg ? name in scriptsOfManifest(rootPkgPath, scriptsCache) : false;
            if ((wsMap || nearestPkgPath || hasRootPkg) && !inAnyWorkspace && !inNearest && !inRoot) {
              findings.push({
                file: relFile,
                line: lineNo,
                rule: 'agents-md-broken-ref',
                severity: 'error',
                message: `AGENTS.md reference not found: pnpm-script "${name}"`,
              });
            }
          } else if (hasRootPkg || nearestPkgPath) {
            const inNearest = nearestPkgPath ? name in scriptsOfManifest(nearestPkgPath, scriptsCache) : false;
            const inRoot = hasRootPkg ? name in scriptsOfManifest(rootPkgPath, scriptsCache) : false;
            if (!inNearest && !inRoot) {
              findings.push({
                file: relFile,
                line: lineNo,
                rule: 'agents-md-broken-ref',
                severity: 'error',
                message: `AGENTS.md reference not found: pnpm-script "${name}"`,
              });
            }
          }
        }

        // 4. npm run script references
        for (const name of extractNpmRunScripts(span)) {
          if (nearestPkgPath && !(name in scriptsOfManifest(nearestPkgPath, scriptsCache))) {
            findings.push({
              file: relFile,
              line: lineNo,
              rule: 'agents-md-broken-ref',
              severity: 'error',
              message: `AGENTS.md reference not found: npm-script "${name}"`,
            });
          }
        }
      }
    }
  }

  return findings;
}

export async function lintWorkflowsDirectory({
  workingDirectory = '.',
  workflowsDir = '.github/workflows',
  actionsRoot,
  repoPrivate,
  eventName = '',
  baseRef = '',
  refName = '',
  defaultBranch = '',
}) {
  const root = resolve(workingDirectory);
  const absWorkflowsDir = resolve(root, workflowsDir);
  const resolvedActionsRoot =
    actionsRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const schemas = await loadActionSchemas(resolvedActionsRoot);

  let files = [];
  try {
    files = (await readdir(absWorkflowsDir))
      .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
      .sort();
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }

  const findings = [];
  let hasReleaseUnits = false;
  try {
    const rawUnits = await readFile(join(root, '.github', 'release-units.json'), 'utf8');
    hasReleaseUnits = true;
    const parsedUnits = JSON.parse(rawUnits);
    const unitsObj =
      parsedUnits && typeof parsedUnits === 'object' && !Array.isArray(parsedUnits)
        ? parsedUnits.units && typeof parsedUnits.units === 'object' && !Array.isArray(parsedUnits.units)
          ? parsedUnits.units
          : parsedUnits
        : null;
    if (unitsObj && Object.keys(unitsObj).length === 1) {
      findings.push({
        file: '.github/release-units.json',
        line: 1,
        rule: 'redundant-single-release-unit',
        severity: 'warn',
        message:
          '.github/release-units.json defines only 1 release unit; fixed-version workspaces can remove it and let bump-npm-versions@v1 / pack-npm-workspace@v1 discover packages from pnpm-workspace.yaml automatically',
      });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // Ignore malformed JSON here; release-units schema validation belongs to bump-npm-versions.
    }
  }

  let hasPnpmWorkspace = false;
  try {
    await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8');
    hasPnpmWorkspace = true;
  } catch {
    hasPnpmWorkspace = false;
  }

  for (const file of files) {
    const absPath = join(absWorkflowsDir, file);
    const relPath = relative(root, absPath);
    const content = await readFile(absPath, 'utf8');
    findings.push(
      ...lintWorkflowContent(relPath, content, schemas, {
        repoPrivate,
        hasReleaseUnits,
        hasPnpmWorkspace,
      }),
    );
  }

  if (repoPrivate === false) {
    const dockerfiles = await collectDockerfiles(root);
    for (const absPath of dockerfiles) {
      const relPath = relative(root, absPath).split('\\').join('/');
      const content = await readFile(absPath, 'utf8');
      findings.push(...lintDockerfileContent(relPath, content));
    }

    if (isDefaultBranchTarget({ eventName, baseRef, refName, defaultBranch })) {
      const npmrcFiles = await collectNpmrcFiles(root);
      for (const absPath of npmrcFiles) {
        const relPath = relative(root, absPath).split('\\').join('/');
        const content = await readFile(absPath, 'utf8');
        findings.push(...lintNpmrcContent(relPath, content, { defaultBranch }));
      }
      const pkgFiles = await collectPackageJsonFiles(root);
      for (const absPath of pkgFiles) {
        const relPath = relative(root, absPath).split('\\').join('/');
        const content = await readFile(absPath, 'utf8');
        findings.push(...lintPackageJsonContent(relPath, content, { defaultBranch }));
      }
    }
  }

  findings.push(...(await lintAgentsMdDirectory(root)));

  return { filesChecked: files.length, findings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const rawPrivate = (process.env.LINT_REPO_PRIVATE ?? '').trim().toLowerCase();
    const repoPrivate = rawPrivate === 'false' ? false : rawPrivate === 'true' ? true : undefined;
    const { filesChecked, findings } = await lintWorkflowsDirectory({
      workingDirectory: process.env.LINT_WORKING_DIRECTORY || '.',
      workflowsDir: process.env.LINT_WORKFLOWS_DIR || '.github/workflows',
      actionsRoot: process.env.RELEASE_ACTIONS_ROOT || undefined,
      repoPrivate,
      eventName: process.env.LINT_EVENT_NAME || '',
      baseRef: process.env.LINT_BASE_REF || '',
      refName: process.env.LINT_REF_NAME || '',
      defaultBranch: process.env.LINT_DEFAULT_BRANCH || '',
    });

    for (const f of findings) {
      const level = f.severity === 'warn' ? 'warning' : 'error';
      console.log(`::${level} file=${f.file},line=${f.line}::[${f.rule}] ${f.message}`);
    }

    const errors = findings.filter((f) => f.severity === 'error');
    if (errors.length > 0) {
      console.error(`lint-release-workflows: ${errors.length} error(s) found across ${filesChecked} workflow file(s).`);
      process.exitCode = 1;
    } else {
      console.log(`lint-release-workflows: passed (${filesChecked} workflow file(s) checked, 0 errors).`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
