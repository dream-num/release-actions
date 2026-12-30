import { indentOf, type LintFinding, type LintSeverity } from './types.ts';

const ALLOW_UNAUTH_GITHUB_API_RE =
  /lint-release-workflows\s*:\s*allow-unauthenticated-github-api\b/iu;
const YAML_BLOCK_SCALAR_RE = /^[|>](?:[+-]?\d*|\d*[+-]?)?$/u;
const GITHUB_API_URL_RE =
  /(?:https?:\/\/api\.github\.com(?:\/|['"`\s)\]}]|$)|(?:\$\{?GITHUB_API_URL\}?|\$\{\s*process\.env\.GITHUB_API_URL\s*\}|process\.env\.GITHUB_API_URL|\$\{\{\s*github\.api_url\s*\}\})(?:\s*[/+,)'"`\]}]|\s|$))/iu;
const SHELL_AUTH_HEADER_RE = /\bauthorization\s*:/iu;
const SHELL_AUTH_ASSIGN_RE =
  /\bauthorization\b|--oauth2-bearer\b|--netrc(?:-file)?\b|(?:^|\s)(?:-u|--user|-K|--config|--http-user|--http-password|--password)(?:\s|=)/iu;
const CURL_ARG_SHORT_FLAGS = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'o', 'Q', 'r', 't', 'T', 'u', 'U',
  'w', 'x', 'X', 'y', 'Y', 'z',
]);
const CURL_DATA_VALUE_FLAGS = new Set([
  '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json',
  '-F', '--form', '--form-string', '-A', '--user-agent', '-e', '--referer', '-o', '--output',
  '-w', '--write-out', '-b', '--cookie', '-c', '--cookie-jar', '-X', '--request', '-m', '--max-time',
  '--connect-timeout', '-U', '--proxy-user', '-x', '--proxy',
]);
const WGET_DATA_VALUE_FLAGS = new Set([
  '--post-data', '--post-file', '--body-data', '--body-file', '-U', '--user-agent', '-O',
  '--output-document', '-o', '--output-file', '--referer',
]);
const SHELL_WRAPPER_KEYWORDS = new Set([
  'if', 'elif', 'then', 'else', 'do', 'while', 'until', '!', 'time', 'command', 'exec', 'env',
  'sudo', 'eval', 'builtin', '(', '{',
]);
const JS_INTERPRETER_RE = /\b(?:node|bun|deno)\b/u;
const SHELL_INTERPRETER_RE = /\b(?:bash|sh|zsh|dash|ksh)\b/u;

interface ExecutableBlock {
  kind: 'run' | 'script';
  folded: boolean;
  lines: Array<{ lineNo: number; raw: string }>;
}

interface JsUnit {
  pragmaPrefix: '#' | '//';
  lines: Array<{ lineNo: number; raw: string }>;
}

interface ShellToken {
  value: string;
  raw: string;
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
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      continue;
    }
    if (ch === '#' && !inDouble && (i === 0 || /\s/u.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unwrapYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/gu, '"').replace(/\\\\/gu, '\\');
  }
  return trimmed;
}

function collectYamlEnvAuthVars(lines: readonly string[]): Set<string> {
  const envAuthVars = new Set<string>();
  let inEnv = false;
  let envIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const code = stripShellComment(lines[i]);
    const trimmed = code.trim();
    if (!trimmed) continue;
    const indent = indentOf(code);

    if (inEnv && indent <= envIndent) {
      inEnv = false;
      envIndent = -1;
    }
    if (!inEnv) {
      if (/^(?:-\s*)?env\s*:\s*$/u.test(trimmed)) {
        inEnv = true;
        envIndent = indent;
      }
      continue;
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/u.exec(trimmed);
    if (kv && /\bauthorization\b/iu.test(kv[2])) {
      envAuthVars.add(kv[1]);
    }
  }
  return envAuthVars;
}

function extractExecutableBlocks(lines: readonly string[]): ExecutableBlock[] {
  const blocks: ExecutableBlock[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const code = stripShellComment(raw);
    const trimmed = code.trim();
    if (!trimmed) continue;

    const anyKeyMatch = /^(?:-\s*)?([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(trimmed);
    if (!anyKeyMatch) continue;

    const keyName = anyKeyMatch[1];
    const rhs = anyKeyMatch[2].trim();
    const baseIndent = indentOf(code);

    if (YAML_BLOCK_SCALAR_RE.test(rhs)) {
      const blockLines: Array<{ lineNo: number; raw: string }> = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextRaw = lines[j];
        if (!nextRaw.trim()) {
          blockLines.push({ lineNo: j + 1, raw: nextRaw });
          continue;
        }
        if (indentOf(nextRaw) <= baseIndent) break;
        blockLines.push({ lineNo: j + 1, raw: nextRaw });
        i = j;
      }
      if ((keyName === 'run' || keyName === 'script') && blockLines.length > 0) {
        blocks.push({ kind: keyName, folded: rhs.startsWith('>'), lines: blockLines });
      }
      continue;
    }

    if (keyName !== 'run' && keyName !== 'script') continue;

    if (rhs) {
      blocks.push({
        kind: keyName,
        folded: false,
        lines: [{ lineNo: i + 1, raw: unwrapYamlScalar(rhs) }],
      });
      continue;
    }

    // Empty RHS: skip YAML mappings (`jobs:\n  run:\n    runs-on: ...`), capture next-line plain scalars.
    let firstChildIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].trim()) continue;
      if (indentOf(lines[j]) > baseIndent) firstChildIdx = j;
      break;
    }
    if (firstChildIdx === -1) continue;
    const firstChildTrimmed = stripShellComment(lines[firstChildIdx]).trim();
    if (/^(?:-\s|[A-Za-z0-9_.-]+\s*:)/u.test(firstChildTrimmed)) continue;

    const blockLines: Array<{ lineNo: number; raw: string }> = [];
    for (let j = firstChildIdx; j < lines.length; j += 1) {
      const nextRaw = lines[j];
      if (!nextRaw.trim()) {
        blockLines.push({ lineNo: j + 1, raw: nextRaw });
        continue;
      }
      if (indentOf(nextRaw) <= baseIndent) break;
      blockLines.push({ lineNo: j + 1, raw: unwrapYamlScalar(nextRaw) });
      i = j;
    }
    if (blockLines.length > 0) {
      blocks.push({ kind: keyName, folded: true, lines: blockLines });
    }
  }
  return blocks;
}

/**
 * Detect a shell heredoc opener (`<<EOF`, `<<'EOF'`, `<<-EOF`) outside quotes and
 * `$(( ... ))` / `(( ... ))` arithmetic expressions, rejecting `<<<` and `<<=`.
 */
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
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      continue;
    }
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
      if (prev === '<' || after === '<' || after === '=') {
        i += 1;
        continue;
      }
      const rest = code.slice(i + 2);
      const m = /^(-?)\s*(?:\\?(['"])([A-Za-z_][A-Za-z0-9_]*)\2|\\?([A-Za-z_][A-Za-z0-9_]*))(?:\s|$|[;&|><)])/u.exec(
        rest,
      );
      if (m) {
        const delimiter = m[3] ?? m[4];
        const stripTabs = m[1] === '-';
        const mode = JS_INTERPRETER_RE.test(code)
          ? 'js'
          : SHELL_INTERPRETER_RE.test(code)
            ? 'shell'
            : 'skip';
        return { delimiter, stripTabs, mode };
      }
    }
  }
  return null;
}

/**
 * Advance past a balanced `(...)` expression starting at `openIdx` (which points to `(`),
 * handling nested shell quotes and nested `$(...)`.
 */
function findMatchingShellParen(text: string, openIdx: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      continue;
    }
    if (!inDouble && (ch === '$' || ch === '<' || ch === '>') && text[i + 1] === '(') {
      const end = findMatchingShellParen(text, i + 1);
      i = end;
      continue;
    }
    if (inDouble && ch === '$' && text[i + 1] === '(') {
      const end = findMatchingShellParen(text, i + 1);
      i = end;
      continue;
    }
    if (!inDouble) {
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return text.length - 1;
}

function splitTopLevelShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += ch + command[i + 1];
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      const end = findMatchingShellParen(command, i + 1);
      current += command.slice(i, end + 1);
      i = end;
      continue;
    }
    if (!inDouble && (ch === '<' || ch === '>') && command[i + 1] === '(') {
      const end = findMatchingShellParen(command, i + 1);
      current += command.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      current += ch;
      continue;
    }
    if (!inDouble) {
      const next = command[i + 1] ?? '';
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '|') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

/**
 * Recursively extract individual shell commands from top-level segments, subshells `(...)`,
 * command substitutions `$(...)` / `` `...` ``, and process substitutions `<(...)` / `>(...)`.
 */
function extractLeafShellCommands(command: string, out: string[] = []): string[] {
  for (let seg of splitTopLevelShellSegments(command)) {
    while (seg.startsWith('(') && seg.endsWith(')') && findMatchingShellParen(seg, 0) === seg.length - 1) {
      seg = seg.slice(1, -1).trim();
    }
    if (!seg) continue;

    let strippedOuter = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < seg.length; i += 1) {
      const ch = seg[i];
      if (inSingle) {
        strippedOuter += ch;
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === '\\' && i + 1 < seg.length) {
        strippedOuter += ch + seg[i + 1];
        i += 1;
        continue;
      }
      if (ch === '$' && seg[i + 1] === '(' && seg[i + 2] !== '(') {
        const end = findMatchingShellParen(seg, i + 1);
        extractLeafShellCommands(seg.slice(i + 2, end), out);
        strippedOuter += ' __SUBSHELL__ ';
        i = end;
        continue;
      }
      if (!inDouble && (ch === '<' || ch === '>') && seg[i + 1] === '(') {
        const end = findMatchingShellParen(seg, i + 1);
        extractLeafShellCommands(seg.slice(i + 2, end), out);
        strippedOuter += ' __PROCSUB__ ';
        i = end;
        continue;
      }
      if (ch === '`' && !inSingle) {
        const end = seg.indexOf('`', i + 1);
        if (end !== -1) {
          extractLeafShellCommands(seg.slice(i + 1, end), out);
          strippedOuter += ' __BACKTICK__ ';
          i = end;
          continue;
        }
      }
      if (ch === '"') inDouble = !inDouble;
      else if (ch === "'" && !inDouble) inSingle = true;
      strippedOuter += ch;
    }

    if (strippedOuter.trim()) out.push(strippedOuter.trim());
  }
  return out;
}

function tokenizeShellCommand(cmd: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let value = '';
  let raw = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (inSingle) {
      raw += ch;
      if (ch === "'") inSingle = false;
      else value += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      raw += ch + cmd[i + 1];
      value += cmd[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      raw += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      raw += ch;
      hasToken = true;
      continue;
    }
    if (!inDouble && /\s/u.test(ch)) {
      if (hasToken) {
        tokens.push({ value, raw });
        value = '';
        raw = '';
        hasToken = false;
      }
      continue;
    }
    value += ch;
    raw += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push({ value, raw });
  return tokens;
}

function isCurlShortAuthCluster(flag: string): { isAuth: boolean; takesNextArg: boolean } {
  if (!flag.startsWith('-') || flag.startsWith('--') || flag.length < 2) {
    return { isAuth: false, takesNextArg: false };
  }
  for (let i = 1; i < flag.length; i += 1) {
    const c = flag[i];
    if (c === 'n') return { isAuth: true, takesNextArg: false };
    if (c === 'u' || c === 'K') {
      return { isAuth: true, takesNextArg: i === flag.length - 1 };
    }
    if (CURL_ARG_SHORT_FLAGS.has(c)) {
      return { isAuth: false, takesNextArg: i === flag.length - 1 };
    }
  }
  return { isAuth: false, takesNextArg: false };
}

function tokenReferencesAuthVar(text: string, authVars: ReadonlySet<string>): boolean {
  for (const name of authVars) {
    if (new RegExp(`\\$\\{?${name}\\b`, 'u').test(text)) return true;
  }
  return false;
}

function evaluateShellCommand(
  cmd: string,
  authVars: ReadonlySet<string>,
): { flagged: boolean; severity: LintSeverity } {
  const tokens = tokenizeShellCommand(cmd);
  let clientIdx = -1;
  let client: 'curl' | 'wget' | null = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const val = tokens[i].value.replace(/^[({]+/u, '');
    if (!val) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(val)) continue;
    if (SHELL_WRAPPER_KEYWORDS.has(val)) continue;
    const base = val.includes('/') ? val.slice(val.lastIndexOf('/') + 1) : val;
    if (base === 'curl' || base === 'wget') {
      client = base;
      clientIdx = i;
    }
    break;
  }

  if (!client || clientIdx === -1) return { flagged: false, severity: 'error' };

  let hasGithubApiUrl = false;
  let hasAuth = false;
  let hasIndirect = false;

  for (let i = clientIdx + 1; i < tokens.length; i += 1) {
    const { value, raw } = tokens[i];

    // Check explicit array expansion (`"${ARGS[@]}"`)
    const arrayExpand = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\[[@*]\]\}$/u.exec(value);
    if (arrayExpand) {
      if (authVars.has(arrayExpand[1])) hasAuth = true;
      else hasIndirect = true;
      continue;
    }

    if (client === 'curl') {
      if (value === '-H' || value === '--header') {
        const headerVal = tokens[i + 1]?.value ?? '';
        i += 1;
        if (SHELL_AUTH_HEADER_RE.test(headerVal) || tokenReferencesAuthVar(headerVal, authVars)) {
          hasAuth = true;
        } else if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/u.test(headerVal)) {
          hasIndirect = true;
        }
        continue;
      }
      if (value.startsWith('--header=')) {
        const headerVal = value.slice('--header='.length);
        if (SHELL_AUTH_HEADER_RE.test(headerVal) || tokenReferencesAuthVar(headerVal, authVars)) {
          hasAuth = true;
        } else if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/u.test(headerVal)) {
          hasIndirect = true;
        }
        continue;
      }
      if (
        value === '--oauth2-bearer' ||
        value === '--user' ||
        value === '--config' ||
        value === '--netrc-file'
      ) {
        hasAuth = true;
        i += 1;
        continue;
      }
      if (
        value === '--netrc' ||
        value.startsWith('--oauth2-bearer=') ||
        value.startsWith('--user=') ||
        value.startsWith('--config=') ||
        value.startsWith('--netrc-file=')
      ) {
        hasAuth = true;
        continue;
      }
      if (value === '--url') {
        const urlVal = tokens[i + 1]?.value ?? '';
        i += 1;
        if (GITHUB_API_URL_RE.test(urlVal)) hasGithubApiUrl = true;
        continue;
      }
      if (value.startsWith('--url=')) {
        if (GITHUB_API_URL_RE.test(value.slice('--url='.length))) hasGithubApiUrl = true;
        continue;
      }
      if (CURL_DATA_VALUE_FLAGS.has(value)) {
        i += 1;
        continue;
      }
      if (
        value.startsWith('--data') ||
        value.startsWith('--json=') ||
        value.startsWith('--form=') ||
        value.startsWith('--user-agent=')
      ) {
        continue;
      }
      if (value.startsWith('-') && !value.startsWith('--')) {
        const shortCheck = isCurlShortAuthCluster(value);
        if (shortCheck.isAuth) hasAuth = true;
        if (shortCheck.takesNextArg) i += 1;
        continue;
      }
      if (value.startsWith('--')) continue;
    } else {
      // wget
      if (value === '--header') {
        const headerVal = tokens[i + 1]?.value ?? '';
        i += 1;
        if (SHELL_AUTH_HEADER_RE.test(headerVal) || tokenReferencesAuthVar(headerVal, authVars)) {
          hasAuth = true;
        } else if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/u.test(headerVal)) {
          hasIndirect = true;
        }
        continue;
      }
      if (value.startsWith('--header=')) {
        const headerVal = value.slice('--header='.length);
        if (SHELL_AUTH_HEADER_RE.test(headerVal) || tokenReferencesAuthVar(headerVal, authVars)) {
          hasAuth = true;
        } else if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/u.test(headerVal)) {
          hasIndirect = true;
        }
        continue;
      }
      if (
        value === '--http-user' ||
        value === '--http-password' ||
        value === '--user' ||
        value === '--password'
      ) {
        hasAuth = true;
        i += 1;
        continue;
      }
      if (
        value.startsWith('--http-user=') ||
        value.startsWith('--http-password=') ||
        value.startsWith('--user=') ||
        value.startsWith('--password=')
      ) {
        hasAuth = true;
        continue;
      }
      if (WGET_DATA_VALUE_FLAGS.has(value)) {
        i += 1;
        continue;
      }
      if (value.startsWith('-')) continue;
    }

    if (GITHUB_API_URL_RE.test(value) || GITHUB_API_URL_RE.test(raw)) {
      hasGithubApiUrl = true;
    }
  }

  if (!hasGithubApiUrl || hasAuth) return { flagged: false, severity: 'error' };
  return { flagged: true, severity: hasIndirect ? 'warn' : 'error' };
}

/**
 * Extract inline JS string argument passed to `node -e '...'` / `bun -e "..."` / `deno eval '...'`.
 */
function extractInlineJsArg(shellCode: string): string | null {
  for (const cmd of extractLeafShellCommands(shellCode)) {
    const tokens = tokenizeShellCommand(cmd);
    let interpIdx = -1;
    for (let i = 0; i < tokens.length; i += 1) {
      const val = tokens[i].value.replace(/^[({]+/u, '');
      if (!val || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(val) || SHELL_WRAPPER_KEYWORDS.has(val)) continue;
      const base = val.includes('/') ? val.slice(val.lastIndexOf('/') + 1) : val;
      if (base === 'node' || base === 'bun' || base === 'deno') interpIdx = i;
      break;
    }
    if (interpIdx === -1) continue;
    for (let i = interpIdx + 1; i < tokens.length; i += 1) {
      const t = tokens[i].value;
      if (t === '-e' || t === '--eval' || t === '-p' || t === '--print' || t === 'eval') {
        return tokens[i + 1]?.value ?? null;
      }
      if (t.startsWith('--eval=')) return t.slice('--eval='.length);
    }
  }
  return null;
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

function maskJsStrings(cleanCode: string): string {
  let out = '';
  let quote: "'" | '"' | '`' | null = null;
  for (let i = 0; i < cleanCode.length; i += 1) {
    const ch = cleanCode[i];
    if (quote) {
      if (ch === '\\' && i + 1 < cleanCode.length) {
        out += cleanCode[i + 1] === '\n' ? ' \n' : '  ';
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ch;
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function extractBalancedParenCall(
  text: string,
  openParenIndex: number,
): { slice: string; restArgs: string | null } {
  let depth = 0;
  let quote: "'" | '"' | '`' | null = null;
  let firstTopLevelComma = -1;
  let endIndex = text.length;
  for (let i = openParenIndex; i < text.length; i += 1) {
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
      if (depth === 0) {
        endIndex = i + 1;
        break;
      }
    } else if (ch === ',' && depth === 1 && firstTopLevelComma === -1) {
      firstTopLevelComma = i;
    }
  }
  const slice = text.slice(openParenIndex, endIndex);
  const restArgs =
    firstTopLevelComma !== -1
      ? text.slice(firstTopLevelComma + 1, Math.max(firstTopLevelComma + 1, endIndex - 1)).trim()
      : null;
  return { slice, restArgs };
}

function extractJsScopeExpr(cleanCode: string, startIndex: number): string {
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let quote: "'" | '"' | '`' | null = null;
  for (let i = startIndex; i < cleanCode.length; i += 1) {
    const ch = cleanCode[i];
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
    if (ch === '(') depthParen += 1;
    else if (ch === ')' && depthParen > 0) depthParen -= 1;
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}' && depthBrace > 0) depthBrace -= 1;
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']' && depthBracket > 0) depthBracket -= 1;
    else if (depthParen === 0 && depthBrace === 0 && depthBracket === 0 && (ch === ';' || ch === '\n')) {
      return cleanCode.slice(startIndex, i);
    }
  }
  return cleanCode.slice(startIndex);
}

function matchesJsIdentifier(text: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'u').test(text);
}

function collectJsAuthIdentifiers(cleanCode: string): Set<string> {
  const authIds = new Set<string>();
  const assignments: Array<{ name: string; expr: string }> = [];

  // Track variable initializers (`const/let/var/$id = ...`) and `function authHeaders() { ... }`.
  const declRe = /(?:^|[\n;])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)/gu;
  let match: RegExpExecArray | null;
  while ((match = declRe.exec(cleanCode)) !== null) {
    assignments.push({ name: match[1], expr: extractJsScopeExpr(cleanCode, match.index + match[0].length) });
  }
  const fnRe = /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*(?=\{)/gu;
  while ((match = fnRe.exec(cleanCode)) !== null) {
    assignments.push({ name: match[1], expr: extractJsScopeExpr(cleanCode, match.index + match[0].length) });
  }

  // Track `headers.set("Authorization", ...)`, `headers.append("Authorization", ...)`,
  // `headers["Authorization"] = ...`, and `headers.Authorization = ...`.
  const mutateRe =
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\.\s*(?:set|append)\s*\(\s*['"`]authorization['"`]|\[\s*['"`]authorization['"`]\s*\]\s*=|\.\s*authorization\s*=)/giu;
  while ((match = mutateRe.exec(cleanCode)) !== null) {
    authIds.add(match[1]);
  }

  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const { name, expr } of assignments) {
      if (authIds.has(name)) continue;
      let hasAuth = /\bauthorization\b/iu.test(expr);
      if (!hasAuth) {
        for (const id of authIds) {
          if (matchesJsIdentifier(expr, id)) {
            hasAuth = true;
            break;
          }
        }
      }
      if (hasAuth) {
        authIds.add(name);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return authIds;
}

function isDirectUnauthFetchInit(restArgs: string): boolean {
  const trimmed = restArgs.trim();
  if (!trimmed.startsWith('{')) return false;
  if (trimmed.includes('...')) return false;
  const headersProp = /\bheaders\s*(?::\s*([^,}]+)|(?=[,}]))/u.exec(trimmed);
  if (!headersProp) return true;
  const headersVal = (headersProp[1] ?? '').trim();
  return headersVal.startsWith('{');
}

function hasUnclosedParen(text: string): boolean {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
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
    else if (!inDouble) {
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
    }
  }
  return depth > 0;
}

function buildRemediationMessage(
  relPath: string,
  pragmaPrefix: '#' | '//',
  viaFetch: boolean,
): string {
  const callDesc = viaFetch ? 'calls the GitHub REST API via fetch()' : 'calls the GitHub REST API';
  const altHint = viaFetch ? '' : ', use "gh api" with GH_TOKEN,';
  return `Workflow "${relPath}" ${callDesc} without authentication (shared runner egress IPs hit the 60 req/h anonymous 403 rate limit); pass an Authorization header (github.token or create-github-app-token@v1 for same-repo calls; for cross-repo calls use pure git on public repos or an explicitly target-scoped token)${altHint} or add "${pragmaPrefix} lint-release-workflows: allow-unauthenticated-github-api"`;
}

export function lintUnauthenticatedGithubApi(
  relPath: string,
  lines: readonly string[],
): LintFinding[] {
  const findings: LintFinding[] = [];

  for (const raw of lines) {
    if (/^jobs\s*:/u.test(raw.trim())) break;
    if (ALLOW_UNAUTH_GITHUB_API_RE.test(raw)) return findings;
  }

  const hasLineOrPrevPragma = (lineNo: number, rawText: string): boolean => {
    if (ALLOW_UNAUTH_GITHUB_API_RE.test(rawText)) return true;
    if (lineNo >= 1 && lineNo <= lines.length && ALLOW_UNAUTH_GITHUB_API_RE.test(lines[lineNo - 1])) {
      return true;
    }
    if (lineNo >= 2 && ALLOW_UNAUTH_GITHUB_API_RE.test(lines[lineNo - 2])) return true;
    return false;
  };

  const envAuthVars = collectYamlEnvAuthVars(lines);
  const blocks = extractExecutableBlocks(lines);

  for (const block of blocks) {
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
      const stripMinIndent = (raw: string): string =>
        minIndent < Infinity && raw.length >= minIndent ? raw.slice(minIndent) : raw;

      let activeHeredoc: {
        delimiter: string;
        stripTabs: boolean;
        mode: 'skip' | 'js' | 'shell';
        jsBuf: Array<{ lineNo: number; raw: string }>;
      } | null = null;

      for (const entry of block.lines) {
        const stripped = stripMinIndent(entry.raw);
        if (activeHeredoc) {
          const check = activeHeredoc.stripTabs ? stripped.replace(/^\t+/u, '') : stripped;
          if (check.trimEnd() === activeHeredoc.delimiter) {
            if (activeHeredoc.mode === 'js' && activeHeredoc.jsBuf.length > 0) {
              jsUnits.push({ pragmaPrefix: '//', lines: activeHeredoc.jsBuf });
            }
            activeHeredoc = null;
            continue;
          }
          if (activeHeredoc.mode === 'js') activeHeredoc.jsBuf.push(entry);
          else if (activeHeredoc.mode === 'shell') shellLines.push(entry);
          continue;
        }

        shellLines.push(entry);

        const code = stripShellComment(stripped);
        const hd = detectHeredocOpener(code);
        if (hd) {
          activeHeredoc = { ...hd, jsBuf: [] };
        }
      }
      if (activeHeredoc?.mode === 'js' && activeHeredoc.jsBuf.length > 0) {
        jsUnits.push({ pragmaPrefix: '//', lines: activeHeredoc.jsBuf });
      }
    }

    // 1. Shell HTTP client (`curl` / `wget`) check + extract inline `node/bun/deno -e` JS units.
    if (shellLines.length > 0) {
      const authVars = new Set<string>(envAuthVars);
      const logicalLines: Array<{ startLine: number; text: string; rawText: string }> = [];

      for (let idx = 0; idx < shellLines.length; idx += 1) {
        const first = shellLines[idx];
        const firstTrimmed = first.raw.trim();
        if (!firstTrimmed || firstTrimmed.startsWith('#')) continue;

        let joinedCode = stripShellComment(first.raw).trimEnd();
        let joinedRaw = first.raw;

        if (block.folded) {
          while (idx + 1 < shellLines.length) {
            const nextTrimmed = shellLines[idx + 1].raw.trim();
            if (!nextTrimmed || nextTrimmed.startsWith('#')) break;
            idx += 1;
            const cont = shellLines[idx];
            joinedRaw += `\n${cont.raw}`;
            const contCode = stripShellComment(cont.raw).trim();
            joinedCode = joinedCode.endsWith('\\')
              ? `${joinedCode.slice(0, -1)} ${contCode}`.trimEnd()
              : `${joinedCode} ${contCode}`.trimEnd();
          }
        } else {
          while (joinedCode.endsWith('\\') && idx + 1 < shellLines.length) {
            idx += 1;
            const cont = shellLines[idx];
            joinedRaw += `\n${cont.raw}`;
            const contCode = stripShellComment(cont.raw).trim();
            joinedCode = `${joinedCode.slice(0, -1)} ${contCode}`.trimEnd();
          }

          const arrayAssign =
            /^\s*(?:export\s+|local\s+|readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\+?=\s*\(/u.exec(
              joinedCode,
            );
          if (arrayAssign && hasUnclosedParen(joinedCode)) {
            while (hasUnclosedParen(joinedCode) && idx + 1 < shellLines.length) {
              idx += 1;
              const cont = shellLines[idx];
              joinedRaw += `\n${cont.raw}`;
              const contCode = stripShellComment(cont.raw).trim();
              if (contCode) joinedCode = `${joinedCode} ${contCode}`.trimEnd();
            }
          }
        }

        logicalLines.push({ startLine: first.lineNo, text: joinedCode, rawText: joinedRaw });

        const assignMatch =
          /^\s*(?:export\s+|local\s+|readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\+?=\s*(.*)$/u.exec(
            joinedCode,
          );
        if (assignMatch && SHELL_AUTH_ASSIGN_RE.test(assignMatch[2])) {
          authVars.add(assignMatch[1]);
        }

        if (JS_INTERPRETER_RE.test(joinedCode)) {
          const inlineJs = extractInlineJsArg(joinedCode);
          if (inlineJs) {
            jsUnits.push({ pragmaPrefix: '#', lines: [{ lineNo: first.lineNo, raw: inlineJs }] });
          }
        }
      }

      for (const entry of logicalLines) {
        if (hasLineOrPrevPragma(entry.startLine, entry.rawText)) continue;
        for (const leafCmd of extractLeafShellCommands(entry.text)) {
          const result = evaluateShellCommand(leafCmd, authVars);
          if (!result.flagged) continue;
          if (!reportedLines.has(entry.startLine)) {
            reportedLines.add(entry.startLine);
            findings.push({
              file: relPath,
              line: entry.startLine,
              rule: 'no-unauthenticated-github-api',
              severity: result.severity,
              message: buildRemediationMessage(relPath, '#', false),
            });
          }
        }
      }
    }

    // 2. JavaScript/TypeScript `fetch(...)` check on isolated JS units only (never raw Bash).
    for (const unit of jsUnits) {
      const rawBlockText = unit.lines.map((l) => l.raw).join('\n');
      const cleanBlockText = stripJsComments(rawBlockText);
      const maskedBlockText = maskJsStrings(cleanBlockText);
      const jsAuthIds = collectJsAuthIdentifiers(cleanBlockText);
      const fetchRe = /\bfetch\s*\(/gu;
      let fetchMatch: RegExpExecArray | null;
      while ((fetchMatch = fetchRe.exec(maskedBlockText)) !== null) {
        const openParen = fetchMatch.index + fetchMatch[0].length - 1;
        const call = extractBalancedParenCall(cleanBlockText, openParen);
        if (!GITHUB_API_URL_RE.test(call.slice)) continue;

        const lineOffset = cleanBlockText.slice(0, fetchMatch.index).split('\n').length - 1;
        const lineNo = unit.lines[lineOffset]?.lineNo ?? unit.lines[0].lineNo;
        const rawLine = lines[lineNo - 1] ?? '';
        if (hasLineOrPrevPragma(lineNo, `${rawLine}\n${call.slice}`)) continue;

        let authenticated = false;
        if (call.restArgs !== null) {
          if (/\bauthorization\b/iu.test(call.restArgs)) {
            authenticated = true;
          } else {
            for (const id of jsAuthIds) {
              if (matchesJsIdentifier(call.restArgs, id)) {
                authenticated = true;
                break;
              }
            }
          }
        }

        if (!authenticated && !reportedLines.has(lineNo)) {
          const severity: LintSeverity =
            call.restArgs === null || isDirectUnauthFetchInit(call.restArgs) ? 'error' : 'warn';
          reportedLines.add(lineNo);
          findings.push({
            file: relPath,
            line: lineNo,
            rule: 'no-unauthenticated-github-api',
            severity,
            message: buildRemediationMessage(relPath, unit.pragmaPrefix, true),
          });
        }
      }
    }
  }

  return findings;
}
