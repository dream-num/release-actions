import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PROMOTE_WORKFLOW_FILENAME_RE } from '../_shared/promote-context.mjs';
import { lintUnauthenticatedGithubApi } from './github-api-auth.ts';
import { REQUIRED_LINT_TRIGGER_PATHS, REQUIRED_PUBLIC_TRIGGER_PATHS } from './public-repo-files.ts';
import {
  indentOf,
  stripTrailingComment,
  type ActionInputSpec,
  type ActionSchemaMap,
  type LintFinding,
  type WorkflowDispatchInput,
  type WorkflowLintOptions,
} from './types.ts';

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
const REMOVED_ACTIONS = new Map<string, string>([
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
const LINT_WORKFLOW_ACTION_USES_RE =
  /^\s*(?:-\s*)?uses\s*:\s*['"]?dream-num\/(?:release-actions\/lint-release-workflows|private-actions\/lint-workflows)@[^\s'"]+['"]?/u;
const FORBIDDEN_PUBLIC_PR_TOKEN_RE =
  /\b(?:github(?:\.token|\[\s*['"]token['"]\s*\])|secrets(?:\.[A-Za-z0-9_]+|\[\s*['"][A-Za-z0-9_]+['"]\s*\]))/iu;
const YAML_BLOCK_SCALAR_RE = /^[|>](?:[+-]?\d*|\d*[+-]?)$/u;
const GITHUB_HOSTED_RUNNER_RE = /^(?:ubuntu|macos|windows)(?:-[A-Za-z0-9._-]+)?$/iu;
const SELF_HOSTED_RUNNER_RE = /^(?:self-hosted|spot)$/iu;
const HANDWRITTEN_PNPM_PACK_RE = /\bpnpm\b[^\n]*\bpack\b/u;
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

interface JobActionCall {
  line: number;
  actionName: string;
}

interface ProvidedInput {
  line: number;
  value: string;
}

function parseInlineRunsOnLabels(rawValue: string): string[] {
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

function isGithubHostedRunsOn(labels: string[]): boolean {
  if (!labels || labels.length === 0) return true;
  if (labels.some((l) => /\$\{\{/u.test(l))) return true;
  if (labels.some((l) => SELF_HOSTED_RUNNER_RE.test(l))) return false;
  return labels.some((l) => GITHUB_HOSTED_RUNNER_RE.test(l));
}

export function parseActionYmlInputs(content: string): Map<string, ActionInputSpec> {
  const lines = content.split(/\r?\n/u);
  const inputs = new Map<string, ActionInputSpec>();
  let inInputs = false;
  let inputsIndent = -1;
  let currentInput: string | null = null;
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
      if (!meta) continue;
      const key = prop[1];
      const val = prop[2].trim().replace(/^['"]|['"]$/gu, '');
      if (key === 'required' && val === 'true') meta.required = true;
      if (key === 'default') meta.hasDefault = true;
    }
  }

  return inputs;
}

export async function loadActionSchemas(actionsRoot: string): Promise<ActionSchemaMap> {
  const entries = await readdir(actionsRoot, { withFileTypes: true });
  const schemas: ActionSchemaMap = new Map();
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

/**
 * Extract `on.workflow_dispatch.inputs` keys (1-based line numbers) from a workflow file.
 */
export function parseWorkflowDispatchInputs(content: string): WorkflowDispatchInput[] {
  const lines = content.split(/\r?\n/u);
  const found: WorkflowDispatchInput[] = [];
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
        const entry: WorkflowDispatchInput = {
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

interface PullRequestTriggerPaths {
  hasPullRequest: boolean;
  paths: string[] | null;
  pathsLine: number;
  hasPathsIgnore: boolean;
  pathsIgnoreLine: number;
}

function normalizeTriggerPath(raw: string): string {
  return raw
    .trim()
    .replace(/^['"]|['"]$/gu, '')
    .trim()
    .replace(/^\.\//u, '');
}

function parseInlineYamlList(rhs: string): string[] {
  const trimmed = rhs.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return [];
  return trimmed
    .slice(1, -1)
    .split(',')
    .map(normalizeTriggerPath)
    .filter(Boolean);
}

function parseInlineFlowPullRequest(
  flowText: string,
  lineNo: number,
  result: PullRequestTriggerPaths,
): void {
  result.hasPullRequest = true;
  if (/\b['"]?paths-ignore['"]?\s*:/u.test(flowText)) {
    result.hasPathsIgnore = true;
    result.pathsIgnoreLine = lineNo;
  }
  const pathsArr = /\b['"]?paths['"]?\s*:\s*(\[[^\]]*\])/u.exec(flowText);
  if (pathsArr) {
    result.paths = parseInlineYamlList(pathsArr[1]);
    result.pathsLine = lineNo;
  }
}

/**
 * Extract `on.pull_request.paths` and `on.pull_request.paths-ignore` from a workflow file.
 */
export function parsePullRequestTriggerPaths(content: string): PullRequestTriggerPaths {
  const result: PullRequestTriggerPaths = {
    hasPullRequest: false,
    paths: null,
    pathsLine: 0,
    hasPathsIgnore: false,
    pathsIgnoreLine: 0,
  };
  const lines = content.split(/\r?\n/u);
  let inOn = false;
  let onIndent = -1;
  let inPr = false;
  let prIndent = -1;
  let inPathsList = false;
  let pathsIndent = -1;
  let inFlowPaths = false;
  let flowPathsBuffer = '';

  for (let i = 0; i < lines.length; i += 1) {
    const code = stripTrailingComment(lines[i]);
    const trimmed = code.trim();
    if (!trimmed) continue;
    const indent = indentOf(code);

    if (inFlowPaths) {
      flowPathsBuffer += ` ${trimmed}`;
      if (trimmed.includes(']')) {
        const bracketEnd = flowPathsBuffer.indexOf(']');
        result.paths = parseInlineYamlList(flowPathsBuffer.slice(0, bracketEnd + 1));
        inFlowPaths = false;
        flowPathsBuffer = '';
      }
      continue;
    }

    if (!inOn) {
      if (indent === 0) {
        const inlineOn = /^['"]?on['"]?\s*:\s*(.+)$/u.exec(trimmed);
        if (inlineOn) {
          const rhs = inlineOn[1].trim();
          if (rhs.startsWith('{')) {
            const prFlow = /\b['"]?pull_request['"]?\s*:\s*(\{[^}]*\})/u.exec(rhs);
            if (prFlow) {
              parseInlineFlowPullRequest(prFlow[1], i + 1, result);
            } else if (/\b['"]?pull_request['"]?\s*:/u.test(rhs)) {
              result.hasPullRequest = true;
            }
          } else if (rhs === 'pull_request' || parseInlineYamlList(rhs).includes('pull_request')) {
            result.hasPullRequest = true;
          }
          break;
        }
        if (/^['"]?on['"]?\s*:\s*$/u.test(trimmed)) {
          inOn = true;
          onIndent = indent;
        }
      }
      continue;
    }

    if (indent <= onIndent) break;

    if (inPathsList) {
      if (indent >= pathsIndent && trimmed.startsWith('-')) {
        const item = normalizeTriggerPath(trimmed.slice(1));
        if (item && result.paths) result.paths.push(item);
        continue;
      }
      inPathsList = false;
    }

    if (!inPr) {
      const prMatch = /^['"]?pull_request['"]?\s*:\s*(.*)$/u.exec(trimmed);
      if (prMatch) {
        const prRhs = prMatch[1].trim();
        if (prRhs.startsWith('{')) {
          parseInlineFlowPullRequest(prRhs, i + 1, result);
        } else {
          result.hasPullRequest = true;
          inPr = true;
          prIndent = indent;
        }
      }
      continue;
    }

    if (indent <= prIndent) {
      inPr = false;
      continue;
    }

    const pathsMatch = /^['"]?paths['"]?\s*:\s*(.*)$/u.exec(trimmed);
    if (pathsMatch) {
      result.pathsLine = i + 1;
      const rhs = pathsMatch[1].trim();
      if (rhs.startsWith('[')) {
        if (rhs.includes(']')) {
          result.paths = parseInlineYamlList(rhs);
        } else {
          result.paths = [];
          inFlowPaths = true;
          flowPathsBuffer = rhs;
        }
      } else if (rhs) {
        result.paths = parseInlineYamlList(rhs);
      } else {
        result.paths = [];
        inPathsList = true;
        pathsIndent = indent;
      }
      continue;
    }

    if (/^['"]?paths-ignore['"]?\s*:/u.test(trimmed)) {
      result.hasPathsIgnore = true;
      result.pathsIgnoreLine = i + 1;
    }
  }

  return result;
}

function isTriggerPathCovered(requiredPath: string, configuredPaths: readonly string[]): boolean {
  const normalized = new Set(configuredPaths.map(normalizeTriggerPath));
  if (normalized.has('**') || normalized.has('**/*')) {
    return true;
  }
  if (normalized.has(requiredPath)) {
    return true;
  }
  if (requiredPath === '**/AGENTS.md' && (normalized.has('**/*.md') || normalized.has('**.md'))) {
    return true;
  }
  return false;
}

export function lintWorkflowContent(
  relPath: string,
  content: string,
  schemas: ActionSchemaMap,
  { repoPrivate, hasReleaseUnits = false, hasPnpmWorkspace = true }: WorkflowLintOptions = {},
): LintFinding[] {
  const findings: LintFinding[] = [];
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
  let invokesOrgLintAction = false;
  const reusableReleaseCallLines: number[] = [];

  // Job-level runs-on, permissions & continue-on-error tracking for accurate per-job validation.
  let inJobs = false;
  let jobsIndent = -1;
  let jobKeyIndent = -1;
  let currentJobPropIndent = -1;
  let currentJobRunsOn: string[] = [];
  let inRunsOnList = false;
  let runsOnIndent = -1;
  let currentJobHasPermissions = false;
  let inJobPermissions = false;
  let jobPermissionsIndent = -1;
  let currentJobIdTokenWrite = false;
  let currentJobOidcCalls: JobActionCall[] = [];
  let currentJobContinueOnError = false;
  let currentJobContinueOnErrorLine = 0;
  let currentJobAllowContinueOnError = false;
  let currentJobCriticalActionCalls: JobActionCall[] = [];
  let currentJobPromoteSourceRepo = '';
  let currentJobTagReleaseWithoutRepoLines: number[] = [];
  let currentJobCheckoutLine = 0;
  let currentJobApiTagReleaseAfterCheckout = false;
  let currentJobUsesWorkspaceAfterCheckout = false;

  const flushJobChecks = (): void => {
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
    if (
      currentJobCheckoutLine > 0 &&
      currentJobApiTagReleaseAfterCheckout &&
      !currentJobUsesWorkspaceAfterCheckout
    ) {
      findings.push({
        file: relPath,
        line: currentJobCheckoutLine,
        rule: 'tag-release-redundant-checkout',
        severity: 'warn',
        message: `Workflow "${relPath}" runs actions/checkout before zero-checkout REST API dream-num/release-actions/tag-release with no subsequent workspace-reading steps; remove the redundant checkout step`,
      });
    }
    currentJobCheckoutLine = 0;
    currentJobApiTagReleaseAfterCheckout = false;
    currentJobUsesWorkspaceAfterCheckout = false;
  };

  const resetJobState = (): void => {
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

    if (LINT_WORKFLOW_ACTION_USES_RE.test(code)) {
      invokesOrgLintAction = true;
    }

    if (inJobs) {
      if (/^\s*(?:-\s*)?uses\s*:\s*['"]?actions\/checkout@/u.test(code)) {
        currentJobCheckoutLine = i + 1;
        currentJobApiTagReleaseAfterCheckout = false;
        currentJobUsesWorkspaceAfterCheckout = false;
      } else if (
        currentJobCheckoutLine > 0 &&
        (/^\s*(?:-\s*)?run\s*:/u.test(code) ||
          (/^\s*(?:-\s*)?uses\s*:/u.test(code) &&
            !/^\s*(?:-\s*)?uses\s*:\s*['"]?dream-num\/release-actions\/(?:tag-release|notify-release|emit-release-event)@/u.test(
              code,
            )))
      ) {
        currentJobUsesWorkspaceAfterCheckout = true;
      }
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

    const removedMessage = REMOVED_ACTIONS.get(actionName);
    if (removedMessage) {
      findings.push({
        file: relPath,
        line: usesLine,
        rule: 'release-actions-removed-action',
        severity: 'error',
        message: removedMessage,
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
    const providedInputs = new Map<string, ProvidedInput>();
    let inWith = false;
    let withIndent = -1;
    let withKeyIndent = -1;
    let activeMultilineKey: string | null = null;
    let stepContinueOnError = false;
    let stepContinueOnErrorLine = 0;
    let stepAllowContinueOnError = false;

    const recordStepContinueOnError = (lineIdx: number, text: string): void => {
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
          message: `Workflow "${relPath}" calls dream-num/release-actions/tag-release without "github-token"; pass "github-token: \${{ github.token }}" (or a minted App token) to use zero-checkout GitHub REST API mode without requiring actions/checkout or local git state`,
        });
      } else if (currentJobCheckoutLine > 0) {
        currentJobApiTagReleaseAfterCheckout = true;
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
      const rawMode = providedInputs.get('mode')?.value ?? '';
      const normalizedMode = rawMode.replace(/^['"]|['"]$/gu, '').trim().toLowerCase();
      const isCleanupNextMode = actionName === 'sync-public-sdk' && normalizedMode === 'cleanup-next';
      const requiresPrToken =
        actionName === 'sync-public-sdk' ? !isCleanupNextMode : normalizedCreatePr !== 'false';
      const tokenInput = providedInputs.get('token');
      const normalizedToken = tokenInput?.value.replace(/^['"]|['"]$/gu, '').trim() ?? '';
      if (requiresPrToken) {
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
      } else if (isCleanupNextMode) {
        const isMissingToken = !tokenInput || !normalizedToken;
        const usesStaticSecret =
          !isMissingToken &&
          /\bsecrets(?:\.(?!GITHUB_TOKEN\b)[A-Za-z0-9_]+|\[\s*['"](?!GITHUB_TOKEN['"]\s*\])[A-Za-z0-9_]+['"]\s*\])/iu.test(
            tokenInput.value,
          );
        if (isMissingToken || usesStaticSecret) {
          findings.push({
            file: relPath,
            line: tokenInput?.line ?? usesLine,
            rule: 'public-repo-pr-token',
            severity: 'error',
            message: isMissingToken
              ? `Public repository workflow "${relPath}" calls dream-num/release-actions/sync-public-sdk (mode: cleanup-next) without a token; pass built-in "\${{ github.token }}" (or a minted App token)`
              : `Public repository workflow "${relPath}" calls dream-num/release-actions/sync-public-sdk (mode: cleanup-next) with a static secret; use built-in "\${{ github.token }}" (or a minted App token) instead`,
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

  if (invokesOrgLintAction) {
    const prTrigger = parsePullRequestTriggerPaths(content);
    if (prTrigger.hasPathsIgnore) {
      findings.push({
        file: relPath,
        line: prTrigger.pathsIgnoreLine || 1,
        rule: 'lint-workflow-trigger-coverage',
        severity: 'error',
        message: `Lint workflow "${relPath}" uses "on.pull_request.paths-ignore", which can silently skip required lint targets; remove paths-ignore or list explicit paths`,
      });
    } else if (prTrigger.paths !== null) {
      const required =
        repoPrivate === false ? REQUIRED_PUBLIC_TRIGGER_PATHS : REQUIRED_LINT_TRIGGER_PATHS;
      const missing = required.filter((req) => !isTriggerPathCovered(req, prTrigger.paths!));
      if (missing.length > 0) {
        findings.push({
          file: relPath,
          line: prTrigger.pathsLine || 1,
          rule: 'lint-workflow-trigger-coverage',
          severity: 'error',
          message: `Lint workflow "${relPath}" has incomplete on.pull_request.paths (missing: ${missing.join(', ')}); add the missing path(s) or remove the paths filter so all lint targets are checked before merge`,
        });
      }
    }
  }

  findings.push(...lintUnauthenticatedGithubApi(relPath, lines));

  return findings;
}
