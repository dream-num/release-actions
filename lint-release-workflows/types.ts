export type LintSeverity = 'error' | 'warn';

export interface LintFinding {
  file: string;
  line: number;
  rule: string;
  severity: LintSeverity;
  message: string;
}

export interface ActionInputSpec {
  required: boolean;
  hasDefault: boolean;
}

export type ActionSchemaMap = Map<string, Map<string, ActionInputSpec>>;

export interface WorkflowDispatchInput {
  name: string;
  line: number;
  allowPragma: boolean;
  required?: boolean;
  type?: string;
  defaultValue?: string;
  defaultLine?: number;
}

export interface WorkflowRunNameMetadata {
  workflowName: string;
  workflowNameLine: number;
  hasRunName: boolean;
  runNameLine: number;
  runNameValue: string;
}

export interface DefaultBranchTargetOptions {
  eventName?: string;
  baseRef?: string;
  refName?: string;
  defaultBranch?: string;
}

export interface WorkflowLintOptions {
  repoPrivate?: boolean;
  hasReleaseUnits?: boolean;
  hasPnpmWorkspace?: boolean;
}

export interface LintDirectoryOptions {
  workingDirectory?: string;
  workflowsDir?: string;
  actionsRoot?: string;
  repoPrivate?: boolean;
  eventName?: string;
  baseRef?: string;
  refName?: string;
  defaultBranch?: string;
}

export interface LintDirectoryResult {
  filesChecked: number;
  findings: LintFinding[];
}

export const IGNORED_DIRS: ReadonlySet<string> = new Set([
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

export function stripTrailingComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/u.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

export function indentOf(line: string): number {
  const idx = line.search(/\S/u);
  return idx === -1 ? line.length : idx;
}
