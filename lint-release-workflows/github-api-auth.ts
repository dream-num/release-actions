import { indentOf, type LintFinding } from './types.ts';

const ALLOW_PRAGMA_RE = /lint-release-workflows\s*:\s*allow-unauthenticated-github-api\b/iu;
const YAML_BLOCK_SCALAR_RE = /^[|>](?:[+-]?\d*|\d*[+-]?)?$/u;
const GITHUB_API_URL_RE =
  /(?:https?:\/\/api\.github\.com(?:\/|['"`\s)\]}]|$)|(?:\$\{?GITHUB_API_URL\}?|\$\{\s*process\.env\.GITHUB_API_URL\s*\}|process\.env\.GITHUB_API_URL|\$\{\{\s*github\.api_url\s*\}\})(?:\s*[/+,)'"`\]}]|\s|$))/iu;
const AUTH_HEADER_RE = /\bauthorization\s*:/iu;
const CURL_AUTH_LONG_RE =
  /(?:^|[\s"'=(])--(?:oauth2-bearer|netrc(?:-file|-optional)?|user|config)(?:[\s=)]|$)/u;
const WGET_AUTH_LONG_RE =
  /(?:^|[\s"'=(])--(?:http-user|http-password|user|password)(?:[\s=)]|$)/u;
const CURL_SHORT_ARG_FLAGS = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'o', 'Q', 'r', 't', 'T', 'u', 'U',
  'w', 'x', 'X', 'y', 'Y', 'z',
]);
const DATA_PAYLOAD_RE =
  /(?:^|\s)(?:-d|--data(?:-(?:raw|binary|urlencode|ascii))?|--json|--post-data|--body-data)(?:\s+|=)(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\S+)/gu;
const SHELL_KEYWORDS = new Set([
  'if', 'elif', 'then', 'else', 'do', 'while', 'until', '!', 'time', 'command', 'exec', 'env',
  'sudo', 'eval', 'builtin',
]);
const JS_INTERPRETER_RE = /\b(?:node|bun|deno)\b/u;
const SHELL_INTERPRETER_RE = /\b(?:bash|sh|zsh|dash|ksh)\b/u;

interface ExecutableBlock {
  kind: 'run' | 'script';
  folded: boolean;
  lines: Array<{ lineNo: number; raw: string }>;
  envAuthVars: Set<string>;
}

interface JsUnit {
  pragmaPrefix: '#' | '//';
  lines: Array<{ lineNo: number; raw: string }>;
}

function stripShellComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === '"') inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = true;
    else if (ch === '#' && !inDouble && (i === 0 || /\s/u.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unwrapYamlScalar(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/gu, "'");
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\"/gu, '"').replace(/\\\\/gu, '\\');
  }
  return t;
}

function keyColumnOf(code: string, keyName: string): number {
  return /^\s*-\s+/u.test(code) ? code.indexOf(keyName) : indentOf(code);
}

/**
 * Extract executable `run:` and `script:` blocks while skipping other YAML block scalars
 * and tracking workflow/job/step `env:` variables whose values contain `Authorization:`.
 */
function extractExecutableBlocks(lines: readonly string[]): ExecutableBlock[] {
  const blocks: ExecutableBlock[] = [];
  const envStack: Array<{ scopeIndent: number; vars: Set<string> }> = [];
  let inEnv = false;
  let envIndent = -1;
  let activeEnvVars: Set<string> | null = null;

  const currentEnvAuthVars = (): Set<string> => {
    const merged = new Set<string>();
    for (const frame of envStack) {
      for (const v of frame.vars) merged.add(v);
    }
    return merged;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const code = stripShellComment(raw);
    const trimmed = code.trim();
    if (!trimmed) continue;

    const lineIndent = indentOf(code);
    if (inEnv && lineIndent <= envIndent) {
      inEnv = false;
      envIndent = -1;
      activeEnvVars = null;
    }

    // Pop env scopes that have ended (a new step `- ` at <= scopeIndent or shallower key).
    while (envStack.length > 0 && lineIndent < envStack[envStack.length - 1].scopeIndent) {
      envStack.pop();
    }
    if (
      /^\s*-\s+/u.test(code) &&
      envStack.length > 0 &&
      lineIndent <= envStack[envStack.length - 1].scopeIndent
    ) {
      envStack.pop();
    }

    const anyKey = /^(?:-\s*)?([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(trimmed);
    if (!anyKey) continue;

    const keyName = anyKey[1];
    const rhs = anyKey[2].trim();
    const keyCol = keyColumnOf(code, keyName);

    if (inEnv && activeEnvVars) {
      if (AUTH_HEADER_RE.test(rhs)) activeEnvVars.add(keyName);
      if (YAML_BLOCK_SCALAR_RE.test(rhs)) {
        for (let j = i + 1; j < lines.length; j += 1) {
          if (lines[j].trim() && indentOf(lines[j]) <= keyCol) break;
          if (AUTH_HEADER_RE.test(lines[j])) activeEnvVars.add(keyName);
          i = j;
        }
      }
      continue;
    }

    if (keyName === 'env' && rhs === '') {
      inEnv = true;
      envIndent = keyCol;
      activeEnvVars = new Set<string>();
      envStack.push({ scopeIndent: keyCol, vars: activeEnvVars });
      continue;
    }

    if (YAML_BLOCK_SCALAR_RE.test(rhs)) {
      const blockLines: Array<{ lineNo: number; raw: string }> = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() && indentOf(lines[j]) <= keyCol) break;
        blockLines.push({ lineNo: j + 1, raw: lines[j] });
        i = j;
      }
      if ((keyName === 'run' || keyName === 'script') && blockLines.length > 0) {
        blocks.push({
          kind: keyName,
          folded: rhs.startsWith('>'),
          lines: blockLines,
          envAuthVars: currentEnvAuthVars(),
        });
      }
      continue;
    }

    if (keyName !== 'run' && keyName !== 'script') continue;

    if (rhs) {
      blocks.push({
        kind: keyName,
        folded: false,
        lines: [{ lineNo: i + 1, raw: unwrapYamlScalar(rhs) }],
        envAuthVars: currentEnvAuthVars(),
      });
      continue;
    }

    // Next-line plain scalar (`- run:\n    curl ...`), skipping YAML mappings like `jobs:\n  run:\n    runs-on:`.
    let firstChild = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].trim()) continue;
      if (indentOf(lines[j]) > keyCol) firstChild = j;
      break;
    }
    if (firstChild === -1) continue;
    const childTrimmed = stripShellComment(lines[firstChild]).trim();
    if (/^(?:-\s|[A-Za-z0-9_.-]+\s*:)/u.test(childTrimmed)) continue;

    const blockLines: Array<{ lineNo: number; raw: string }> = [];
    for (let j = firstChild; j < lines.length; j += 1) {
      if (lines[j].trim() && indentOf(lines[j]) <= keyCol) break;
      blockLines.push({ lineNo: j + 1, raw: unwrapYamlScalar(lines[j]) });
      i = j;
    }
    if (blockLines.length > 0) {
      blocks.push({
        kind: keyName,
        folded: true,
        lines: blockLines,
        envAuthVars: currentEnvAuthVars(),
      });
    }
  }
  return blocks;
}

function detectHeredocOpener(
  code: string,
): { delimiter: string; stripTabs: boolean; mode: 'skip' | 'js' | 'shell' } | null {
  let inSingle = false;
  let inDouble = false;
  let arithDepth = 0;

  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\' && i + 1 < code.length) {
      i += 1;
      continue;
    }
    if (ch === '"') inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = true;
    if (inDouble) continue;

    if (ch === '(' && code[i + 1] === '(') {
      arithDepth += 1;
      i += 1;
      continue;
    }
    if (arithDepth > 0 && ch === ')' && code[i + 1] === ')') {
      arithDepth -= 1;
      i += 1;
      continue;
    }
    if (arithDepth > 0) continue;

    if (ch === '<' && code[i + 1] === '<') {
      const prev = i > 0 ? code[i - 1] : '';
      const after = code[i + 2] ?? '';
      if (after === '<' || after === '=' || (prev && !/[\s0-9;&|()]/u.test(prev))) {
        i += 1;
        continue;
      }
      const m = /^(-?)\s*(?:\\?(['"])([A-Za-z_][A-Za-z0-9_]*)\2|\\?([A-Za-z_][A-Za-z0-9_]*))(?:\s|$|[;&|><)])/u.exec(
        code.slice(i + 2),
      );
      if (m) {
        const mode = JS_INTERPRETER_RE.test(code)
          ? 'js'
          : SHELL_INTERPRETER_RE.test(code)
            ? 'shell'
            : 'skip';
        return { delimiter: m[3] ?? m[4], stripTabs: m[1] === '-', mode };
      }
    }
  }
  return null;
}

function shellQuoteOrParenOpen(text: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let arrayParen = 0;
  const isArrayStart = /^\s*(?:export\s+|local\s+|readonly\s+)?[A-Za-z_][A-Za-z0-9_]*\+?=\s*\(/u.test(text);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === '"') inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = true;
    else if (!inDouble && isArrayStart) {
      if (ch === '(') arrayParen += 1;
      else if (ch === ')' && arrayParen > 0) arrayParen -= 1;
    }
  }
  return inSingle || inDouble || arrayParen > 0;
}

function splitShellInvocations(command: string, out: string[] = []): string[] {
  const segments: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;

  const findParen = (openIdx: number): number => {
    let depth = 0;
    let s = false;
    let d = false;
    for (let k = openIdx; k < command.length; k += 1) {
      const c = command[k];
      if (s) {
        if (c === "'") s = false;
        continue;
      }
      if (c === '\\' && k + 1 < command.length) {
        k += 1;
        continue;
      }
      if (c === '"') d = !d;
      else if (c === "'" && !d) s = true;
      else if (!d) {
        if (c === '(') depth += 1;
        else if (c === ')') {
          depth -= 1;
          if (depth === 0) return k;
        }
      }
    }
    return command.length - 1;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      cur += ch + command[i + 1];
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
      const end = findParen(i + 1);
      splitShellInvocations(command.slice(i + 2, end), out);
      cur += ' __SUBSHELL__ ';
      i = end;
      continue;
    }
    if (!inDouble && (ch === '<' || ch === '>') && command[i + 1] === '(') {
      const end = findParen(i + 1);
      splitShellInvocations(command.slice(i + 2, end), out);
      cur += ' __PROCSUB__ ';
      i = end;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      cur += ch;
      continue;
    }
    if (!inDouble) {
      const next = command[i + 1] ?? '';
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '|') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());

  for (let seg of segments) {
    while (seg.startsWith('(') && seg.endsWith(')')) seg = seg.slice(1, -1).trim();
    if (seg) out.push(seg);
  }
  return out;
}

function detectCommandWord(segment: string): string | null {
  const cleaned = segment.replace(/^[({\s]+/u, '');
  const parts = cleaned.split(/\s+/u);
  for (const raw of parts) {
    const word = raw.replace(/^['"]|['"]$/gu, '');
    if (!word || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word) || SHELL_KEYWORDS.has(word)) continue;
    return word.includes('/') ? word.slice(word.lastIndexOf('/') + 1) : word;
  }
  return null;
}

function hasCurlShortAuthFlag(segment: string): boolean {
  for (const m of segment.matchAll(/(?:^|\s)(-[A-Za-z0-9]+)(?=\s|$|['"])/gu)) {
    const cluster = m[1];
    for (let i = 1; i < cluster.length; i += 1) {
      const c = cluster[i];
      if (c === 'n' || c === 'u' || c === 'K') return true;
      if (CURL_SHORT_ARG_FLAGS.has(c)) break;
    }
  }
  return false;
}

function isAuthenticatedShellCmd(
  client: 'curl' | 'wget',
  segment: string,
  authVars: ReadonlySet<string>,
): boolean {
  if (AUTH_HEADER_RE.test(segment)) return true;
  if (client === 'curl') {
    if (CURL_AUTH_LONG_RE.test(segment) || hasCurlShortAuthFlag(segment)) return true;
  } else if (WGET_AUTH_LONG_RE.test(segment)) {
    return true;
  }
  for (const name of authVars) {
    if (new RegExp(`\\$\\{?${name}\\b`, 'u').test(segment)) return true;
  }
  return false;
}

function extractInlineJsSnippets(segment: string): string[] {
  const results: string[] = [];
  const re = /(?:^|\s)(?:-[a-zA-Z]*[ep][a-zA-Z]*|--eval=?|eval)\s*(?:'([^']*)'|"([^"\\]*(?:\\.[^"\\]*)*)")/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    const snippet = m[1] ?? m[2]?.replace(/\\"/gu, '"');
    if (snippet) results.push(snippet);
  }
  return results;
}

function stripJsComments(code: string): string {
  let out = '';
  let quote: "'" | '"' | '`' | null = null;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    const next = code[i + 1] ?? '';
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < code.length) {
        out += next;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 1;
      while (i + 1 < code.length && code[i + 1] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 1;
      while (i + 1 < code.length) {
        i += 1;
        if (code[i] === '*' && code[i + 1] === '/') {
          out += '  ';
          i += 1;
          break;
        }
        out += code[i] === '\n' ? '\n' : ' ';
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function extractBalancedCall(text: string, openIdx: number): { slice: string; endIdx: number } {
  let depth = 0;
  let quote: "'" | '"' | '`' | null = null;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { slice: text.slice(openIdx, i + 1), endIdx: i + 1 };
    }
  }
  return { slice: text.slice(openIdx), endIdx: text.length };
}

function buildMessage(relPath: string, pragmaPrefix: '#' | '//', viaFetch: boolean): string {
  const callDesc = viaFetch ? 'calls the GitHub REST API via fetch()' : 'calls the GitHub REST API';
  const altHint = viaFetch ? '' : ', use "gh api" with GH_TOKEN,';
  return `Workflow "${relPath}" ${callDesc} without visible authentication (shared runner egress IPs hit the 60 req/h anonymous 403 rate limit); pass an Authorization header (github.token or create-github-app-token@v1 for same-repo calls—note workflow_call tokens scope to the caller repo; for cross-repo calls use pure git on public repos or an explicitly target-scoped token)${altHint} or add "${pragmaPrefix} lint-release-workflows: allow-unauthenticated-github-api"`;
}

export function lintUnauthenticatedGithubApi(
  relPath: string,
  lines: readonly string[],
): LintFinding[] {
  const findings: LintFinding[] = [];

  for (const raw of lines) {
    if (/^jobs\s*:/u.test(raw.trim())) break;
    if (ALLOW_PRAGMA_RE.test(raw)) return findings;
  }

  const hasPragmaInRange = (startLine: number, endLine: number): boolean => {
    const from = Math.max(1, startLine - 1);
    const to = Math.min(lines.length, endLine);
    for (let ln = from; ln <= to; ln += 1) {
      if (ALLOW_PRAGMA_RE.test(lines[ln - 1])) return true;
    }
    return false;
  };

  for (const block of extractExecutableBlocks(lines)) {
    const reportedLines = new Set<number>();
    const shellLines: Array<{ lineNo: number; raw: string }> = [];
    const jsUnits: JsUnit[] = [];

    if (block.kind === 'script') {
      jsUnits.push({ pragmaPrefix: '//', lines: block.lines });
    } else {
      let minIndent = Infinity;
      for (const l of block.lines) {
        if (l.raw.trim()) minIndent = Math.min(minIndent, indentOf(l.raw));
      }
      const stripIndent = (s: string): string => (minIndent < Infinity && s.length >= minIndent ? s.slice(minIndent) : s);

      let hd: {
        delimiter: string;
        stripTabs: boolean;
        mode: 'skip' | 'js' | 'shell';
        jsBuf: Array<{ lineNo: number; raw: string }>;
      } | null = null;

      for (const entry of block.lines) {
        const stripped = stripIndent(entry.raw);
        if (hd) {
          const check = hd.stripTabs ? stripped.replace(/^\t+/u, '') : stripped;
          if (check.trimEnd() === hd.delimiter) {
            if (hd.mode === 'js' && hd.jsBuf.length > 0) {
              jsUnits.push({ pragmaPrefix: '//', lines: hd.jsBuf });
            }
            hd = null;
            continue;
          }
          if (hd.mode === 'js') hd.jsBuf.push(entry);
          else if (hd.mode === 'shell') shellLines.push(entry);
          continue;
        }
        shellLines.push(entry);
        const opener = detectHeredocOpener(stripShellComment(stripped));
        if (opener) hd = { ...opener, jsBuf: [] };
      }
      if (hd?.mode === 'js' && hd.jsBuf.length > 0) {
        jsUnits.push({ pragmaPrefix: '//', lines: hd.jsBuf });
      }
    }

    // 1. Shell HTTP client (`curl` / `wget`) check.
    if (shellLines.length > 0) {
      const authVars = new Set<string>(block.envAuthVars);
      const logicalLines: Array<{ startLine: number; endLine: number; text: string }> = [];

      for (let idx = 0; idx < shellLines.length; idx += 1) {
        const first = shellLines[idx];
        const trimmed = first.raw.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        let text = stripShellComment(first.raw).trimEnd();
        let endLine = first.lineNo;

        while (idx + 1 < shellLines.length) {
          const nextRaw = shellLines[idx + 1].raw;
          const nextTrimmed = nextRaw.trim();
          const shouldJoin = block.folded
            ? Boolean(nextTrimmed && !nextTrimmed.startsWith('#'))
            : text.endsWith('\\') || shellQuoteOrParenOpen(text);
          if (!shouldJoin) break;

          idx += 1;
          endLine = shellLines[idx].lineNo;
          const contCode = shellQuoteOrParenOpen(text) ? nextRaw.trim() : stripShellComment(nextRaw).trim();
          text = text.endsWith('\\') ? `${text.slice(0, -1)} ${contCode}`.trimEnd() : `${text} ${contCode}`.trimEnd();
        }

        logicalLines.push({ startLine: first.lineNo, endLine, text });

        const assign = /^\s*(?:export\s+|local\s+|readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\+?=\s*(.*)$/u.exec(text);
        if (
          assign &&
          (AUTH_HEADER_RE.test(assign[2]) ||
            CURL_AUTH_LONG_RE.test(assign[2]) ||
            WGET_AUTH_LONG_RE.test(assign[2]) ||
            hasCurlShortAuthFlag(assign[2].replace(/^\(/u, ' ')))
        ) {
          authVars.add(assign[1]);
        }
      }

      for (const entry of logicalLines) {
        if (hasPragmaInRange(entry.startLine, entry.endLine)) continue;
        for (const seg of splitShellInvocations(entry.text)) {
          const cmd = detectCommandWord(seg);
          if (cmd === 'node' || cmd === 'bun' || cmd === 'deno') {
            for (const snippet of extractInlineJsSnippets(seg)) {
              jsUnits.push({ pragmaPrefix: '#', lines: [{ lineNo: entry.startLine, raw: snippet }] });
            }
            continue;
          }
          if (cmd !== 'curl' && cmd !== 'wget') continue;

          const withoutPayloads = seg.replace(DATA_PAYLOAD_RE, ' ');
          if (!GITHUB_API_URL_RE.test(withoutPayloads)) continue;
          if (isAuthenticatedShellCmd(cmd, seg, authVars)) continue;

          if (!reportedLines.has(entry.startLine)) {
            reportedLines.add(entry.startLine);
            findings.push({
              file: relPath,
              line: entry.startLine,
              rule: 'no-unauthenticated-github-api',
              severity: 'warn',
              message: buildMessage(relPath, '#', false),
            });
          }
        }
      }
    }

    // 2. JavaScript/TypeScript `fetch(...)` check (isolated to `script:`, JS heredocs, and inline `-e`).
    for (const unit of jsUnits) {
      const clean = stripJsComments(unit.lines.map((l) => l.raw).join('\n'));
      const unitHasAuthHeader =
        /(?:['"`]?authorization['"`]?\s*:|(?:set|append)\s*\(\s*['"`]authorization['"`]|\[\s*['"`]authorization['"`]\s*\]\s*=|\.\s*authorization\s*=)/iu.test(
          clean,
        );
      const fetchRe = /(?:(?<![.\w$])|(?:globalThis|window|self)\.)fetch\s*\(/gu;
      let m: RegExpExecArray | null;
      while ((m = fetchRe.exec(clean)) !== null) {
        const openIdx = m.index + m[0].length - 1;
        const { slice, endIdx } = extractBalancedCall(clean, openIdx);
        if (!GITHUB_API_URL_RE.test(slice)) continue;

        const startOffset = clean.slice(0, m.index).split('\n').length - 1;
        const endOffset = clean.slice(0, endIdx).split('\n').length - 1;
        const startLine = unit.lines[startOffset]?.lineNo ?? unit.lines[0].lineNo;
        const endLine = unit.lines[endOffset]?.lineNo ?? startLine;
        if (hasPragmaInRange(startLine, endLine)) continue;

        const hasInlineAuth = /\bauthorization\b/iu.test(slice);
        const hasInitArg = slice.includes(',');
        if (hasInlineAuth || (hasInitArg && unitHasAuthHeader)) continue;

        if (!reportedLines.has(startLine)) {
          reportedLines.add(startLine);
          findings.push({
            file: relPath,
            line: startLine,
            rule: 'no-unauthenticated-github-api',
            severity: 'warn',
            message: buildMessage(relPath, unit.pragmaPrefix, true),
          });
        }
      }
    }
  }

  return findings;
}
