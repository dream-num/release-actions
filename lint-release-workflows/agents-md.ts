import { existsSync, globSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { IGNORED_DIRS, indentOf, type LintFinding } from './types.ts';

const AGENTS_MD_IGNORED_DIRS: ReadonlySet<string> = new Set([...IGNORED_DIRS, 'vendor']);
const PNPM_BUILTINS: ReadonlySet<string> = new Set(
  'install i add remove rm uninstall un update up deploy exec dlx run link unlink list ls why store outdated test start pack publish create env setup config patch audit licenses rebuild approve-builds self-update init import fetch prune'.split(
    ' ',
  ),
);
const WORKSPACE_DEFAULT_EXCLUDES = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
  '**/target/**',
];
const AGENTS_MD_IGNORE_RE = /<!--\s*lint-release-workflows\s*:\s*ignore-agents-ref\s*-->/iu;

interface ParsedAgentsLine {
  text: string;
  code: string[];
  ignored: boolean;
}

interface PnpmScriptRef {
  pkg: string | null;
  name: string;
  recursive: boolean;
}

async function collectAgentsMdFiles(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string): Promise<void> {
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

function readJsonSafe(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function scriptsOfManifest(
  file: string,
  cache: Map<string, Record<string, unknown>>,
): Record<string, unknown> {
  const cached = cache.get(file);
  if (cached) return cached;
  const parsed = existsSync(file) ? readJsonSafe(file) : null;
  const scripts =
    parsed?.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)
      ? (parsed.scripts as Record<string, unknown>)
      : {};
  cache.set(file, scripts);
  return scripts;
}

function loadWorkspacePackages(root: string): Map<string, string> | null {
  const wsPath = join(root, 'pnpm-workspace.yaml');
  if (!existsSync(wsPath)) return null;
  let yaml: string;
  try {
    yaml = readFileSync(wsPath, 'utf8');
  } catch {
    return null;
  }
  const globs: string[] = [];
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
  const map = new Map<string, string>();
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

function nearestManifest(dir: string, root: string): string | null {
  for (let current = dir; ; current = dirname(current)) {
    const candidate = join(current, 'package.json');
    if (existsSync(candidate)) return candidate;
    if (current === root || current === dirname(current)) return null;
  }
}

function cleanShellToken(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/^['"]+|['"]+$/gu, '')
    .replace(/[;,)&|]+$/gu, '')
    .replace(/^['"]+|['"]+$/gu, '');
}

function extractPnpmScripts(code: string): PnpmScriptRef[] {
  const refs: PnpmScriptRef[] = [];
  const words = code.trim().split(/\s+/u);
  for (let i = words.indexOf('pnpm'); i !== -1; i = words.indexOf('pnpm', i + 1)) {
    let idx = i + 1;
    let pkg: string | null = null;
    let recursive = false;
    while (idx < words.length) {
      const tok = words[idx];
      if (tok === '--filter' || tok === '-F') {
        pkg = cleanShellToken(words[idx + 1]);
        idx += 2;
        continue;
      }
      if (tok === '-r' || tok === '--recursive') {
        recursive = true;
        idx += 1;
        continue;
      }
      if (
        tok === '-w' ||
        tok === '--workspace-root' ||
        tok === '--silent' ||
        tok === '-s' ||
        tok === '--if-present'
      ) {
        idx += 1;
        continue;
      }
      break;
    }
    if (words[idx] === 'run') {
      idx += 1;
      while (idx < words.length && words[idx].startsWith('-')) idx += 1;
    }
    const name = cleanShellToken(words[idx]);
    if (!name || /^-|[<>${}*]/u.test(name) || PNPM_BUILTINS.has(name)) continue;
    if (pkg && /[<>${}*^[\]!]|^\.{1,2}\/|\.\.\./u.test(pkg)) continue;
    refs.push({ pkg, name, recursive });
  }
  return refs;
}

function extractNpmRunScripts(code: string): string[] {
  const refs: string[] = [];
  const words = code.trim().split(/\s+/u);
  for (let i = 0; i < words.length - 2; i += 1) {
    if (words[i] !== 'npm' || words[i + 1] !== 'run') continue;
    let idx = i + 2;
    while (idx < words.length && words[idx].startsWith('-')) idx += 1;
    const name = cleanShellToken(words[idx]);
    if (!name || /^-|[<>${}*]/u.test(name)) continue;
    refs.push(name);
  }
  return refs;
}

function parseAgentsMdLines(source: string): ParsedAgentsLine[] {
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
    const code: string[] = [];
    const prose: string[] = [];
    for (let idx = 0; idx < parts.length; idx += 1) {
      const isCode = idx % 2 === (open ? 0 : 1);
      if (isCode) code.push(parts[idx]);
      else prose.push(parts[idx]);
    }
    if (parts.length % 2 === 0) open = !open;
    return { text: prose.join(' '), code, ignored };
  });
}

function loadUninitializedSubmodules(root: string): string[] {
  const gitmodulesPath = join(root, '.gitmodules');
  if (!existsSync(gitmodulesPath)) return [];
  let content: string;
  try {
    content = readFileSync(gitmodulesPath, 'utf8');
  } catch {
    return [];
  }
  const uninitialized: string[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const m = /^\s*path\s*=\s*(.+?)\s*$/u.exec(rawLine);
    if (!m) continue;
    const subPath = m[1].replace(/^['"]|['"]$/gu, '').replace(/\/+$/u, '');
    if (!subPath) continue;
    if (!existsSync(join(root, subPath, '.git'))) {
      uninitialized.push(subPath);
    }
  }
  return uninitialized;
}

function isInsideUninitializedSubmodule(
  absPath: string,
  root: string,
  uninitializedSubmodules: readonly string[],
): boolean {
  if (uninitializedSubmodules.length === 0) return false;
  const rel = relative(root, absPath).split('\\').join('/');
  return uninitializedSubmodules.some((sub) => rel.startsWith(`${sub}/`));
}

/**
 * Validate relative Markdown links, inline code repository paths, and package
 * script references across all `AGENTS.md` files in a repository.
 */
export async function lintAgentsMdDirectory(rootDir: string): Promise<LintFinding[]> {
  const root = resolve(rootDir);
  const files = await collectAgentsMdFiles(root);
  if (files.length === 0) return [];

  const findings: LintFinding[] = [];
  const uninitializedSubmodules = loadUninitializedSubmodules(root);
  const scriptsCache = new Map<string, Record<string, unknown>>();
  let workspacePkgsLoaded = false;
  let workspacePkgs: Map<string, string> | null = null;
  const getWorkspacePkgs = (): Map<string, string> | null => {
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
    let source: string;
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
        if (
          !existsSync(resolved) &&
          !isInsideUninitializedSubmodule(resolved, root, uninitializedSubmodules)
        ) {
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
          const resolvedRel = resolve(fileDir, ref);
          if (
            !existsSync(resolvedRel) &&
            !isInsideUninitializedSubmodule(resolvedRel, root, uninitializedSubmodules)
          ) {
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
        if (
          bases.length > 0 &&
          !bases.some(
            (base) =>
              existsSync(join(base, ref)) ||
              isInsideUninitializedSubmodule(join(base, ref), root, uninitializedSubmodules),
          )
        ) {
          findings.push({
            file: relFile,
            line: lineNo,
            rule: 'agents-md-broken-ref',
            severity: 'error',
            message: `AGENTS.md reference not found: path "${ref}"`,
          });
        }
      }

      // 3. pnpm & npm run script references (only when package.json / pnpm-workspace.yaml exists)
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
