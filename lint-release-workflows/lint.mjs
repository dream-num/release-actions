import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PROMOTE_WORKFLOW_FILENAME_RE } from '../_shared/promote-context.mjs';

const OIDC_ACTIONS = new Set([
  'publish-npm-insider',
  'promote-npm',
  'notify-release',
  'sync-insiders-sdk',
  'create-github-app-token',
]);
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

export function lintWorkflowContent(relPath, content, schemas, { repoPrivate } = {}) {
  const findings = [];
  const lines = content.split(/\r?\n/u);
  const allowNoNotify = /lint-release-workflows\s*:\s*allow-no-notify/u.test(content);

  let usesOidcActionLine = 0;
  let usesOidcActionName = '';
  let hasIdTokenWrite = false;
  let firstReleasePublishLine = 0;
  let usesNotifyRelease = false;
  let usesSyncInsidersLine = 0;
  const reusableReleaseCallLines = [];

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const code = stripTrailingComment(raw);
    const trimmed = code.trim();
    if (!trimmed) continue;

    if (/\bid-token\s*:\s*write\b/u.test(trimmed)) {
      hasIdTokenWrite = true;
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
    const stepBaseIndent = isStepDash ? indentOf(code) : Math.max(0, indentOf(code) - 2);

    if (OIDC_ACTIONS.has(actionName) && usesOidcActionLine === 0) {
      usesOidcActionLine = usesLine;
      usesOidcActionName = actionName;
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

    // Scan sibling step properties (same step block) for `with:` inputs.
    const providedInputs = new Map();
    let inWith = false;
    let withIndent = -1;
    let withKeyIndent = -1;
    let activeMultilineKey = null;

    // Look forward until the next step (`- `) at <= stepBaseIndent or lower indent.
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextCode = stripTrailingComment(lines[j]);
      const nextTrimmed = nextCode.trim();
      if (!nextTrimmed) continue;
      const nextIndent = indentOf(nextCode);

      if (nextIndent < stepBaseIndent) break;
      if (nextIndent === stepBaseIndent && nextTrimmed.startsWith('-')) break;

      if (!inWith) {
        if (/^with\s*:\s*$/u.test(nextTrimmed)) {
          inWith = true;
          withIndent = nextIndent;
        }
        continue;
      }

      if (nextIndent <= withIndent) {
        inWith = false;
        break;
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

    // Validate promote-npm submit workflow filename matches assertPublishContext (promote-*.yml)
    if (actionName === 'promote-npm') {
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

  if (usesOidcActionLine > 0 && !hasIdTokenWrite) {
    findings.push({
      file: relPath,
      line: usesOidcActionLine,
      rule: 'release-actions-oidc-permission',
      severity: 'error',
      message: `Workflow "${relPath}" calls dream-num/release-actions/${usesOidcActionName} without declaring "id-token: write" permission`,
    });
  }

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

  return findings;
}

export async function lintWorkflowsDirectory({
  workingDirectory = '.',
  workflowsDir = '.github/workflows',
  actionsRoot,
  repoPrivate,
}) {
  const root = resolve(workingDirectory);
  const absWorkflowsDir = resolve(root, workflowsDir);
  const resolvedActionsRoot =
    actionsRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const schemas = await loadActionSchemas(resolvedActionsRoot);

  let files;
  try {
    files = (await readdir(absWorkflowsDir))
      .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
      .sort();
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { filesChecked: 0, findings: [] };
    }
    throw error;
  }

  const findings = [];
  for (const file of files) {
    const absPath = join(absWorkflowsDir, file);
    const relPath = relative(root, absPath);
    const content = await readFile(absPath, 'utf8');
    findings.push(...lintWorkflowContent(relPath, content, schemas, { repoPrivate }));
  }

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
