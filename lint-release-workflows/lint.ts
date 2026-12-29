import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lintAgentsMdDirectory } from './agents-md.ts';
import {
  REQUIRED_LINT_TRIGGER_PATHS,
  REQUIRED_PUBLIC_TRIGGER_PATHS,
  collectDockerfiles,
  collectNpmrcFiles,
  collectPackageJsonFiles,
  isDefaultBranchTarget,
  isDockerfilePath,
  isNpmrcFilePath,
  isPackageJsonPath,
  lintDockerfileContent,
  lintNpmrcContent,
  lintPackageJsonContent,
} from './public-repo-files.ts';
import type { LintDirectoryOptions, LintDirectoryResult, LintFinding } from './types.ts';
import {
  lintWorkflowContent,
  loadActionSchemas,
  parseActionYmlInputs,
  parsePullRequestTriggerPaths,
  parseWorkflowDispatchInputs,
  parseWorkflowRunNameMetadata,
} from './workflow-rules.ts';

export {
  REQUIRED_LINT_TRIGGER_PATHS,
  REQUIRED_PUBLIC_TRIGGER_PATHS,
  isDefaultBranchTarget,
  isDockerfilePath,
  isNpmrcFilePath,
  isPackageJsonPath,
  lintAgentsMdDirectory,
  lintDockerfileContent,
  lintNpmrcContent,
  lintPackageJsonContent,
  lintWorkflowContent,
  loadActionSchemas,
  parseActionYmlInputs,
  parsePullRequestTriggerPaths,
  parseWorkflowDispatchInputs,
  parseWorkflowRunNameMetadata,
};
export type {
  ActionInputSpec,
  ActionSchemaMap,
  DefaultBranchTargetOptions,
  LintDirectoryOptions,
  LintDirectoryResult,
  LintFinding,
  LintSeverity,
  WorkflowDispatchInput,
  WorkflowLintOptions,
  WorkflowRunNameMetadata,
} from './types.ts';

export async function lintWorkflowsDirectory({
  workingDirectory = '.',
  workflowsDir = '.github/workflows',
  actionsRoot,
  repoPrivate,
  eventName = '',
  baseRef = '',
  refName = '',
  defaultBranch = '',
}: LintDirectoryOptions = {}): Promise<LintDirectoryResult> {
  const root = resolve(workingDirectory);
  const absWorkflowsDir = resolve(root, workflowsDir);
  const resolvedActionsRoot =
    actionsRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const schemas = await loadActionSchemas(resolvedActionsRoot);

  let files: string[] = [];
  try {
    files = (await readdir(absWorkflowsDir))
      .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw error;
    }
  }

  const findings: LintFinding[] = [];
  let hasReleaseUnits = false;
  try {
    const rawUnits = await readFile(join(root, '.github', 'release-units.json'), 'utf8');
    hasReleaseUnits = true;
    const parsedUnits: unknown = JSON.parse(rawUnits);
    const unitsObj =
      parsedUnits && typeof parsedUnits === 'object' && !Array.isArray(parsedUnits)
        ? (parsedUnits as Record<string, unknown>).units &&
          typeof (parsedUnits as Record<string, unknown>).units === 'object' &&
          !Array.isArray((parsedUnits as Record<string, unknown>).units)
          ? ((parsedUnits as Record<string, unknown>).units as Record<string, unknown>)
          : (parsedUnits as Record<string, unknown>)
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
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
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
      console.error(
        `lint-release-workflows: ${errors.length} error(s) found across ${filesChecked} workflow file(s).`,
      );
      process.exitCode = 1;
    } else {
      console.log(`lint-release-workflows: passed (${filesChecked} workflow file(s) checked, 0 errors).`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
