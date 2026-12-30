import { indentOf, stripTrailingComment, type LintFinding } from './types.ts';

const ALLOW_UNAUTH_GITHUB_API_RE =
  /lint-release-workflows\s*:\s*allow-unauthenticated-github-api\b/iu;
const YAML_BLOCK_SCALAR_RE = /^[|>](?:[+-]?\d*|\d*[+-]?)?$/u;
const GITHUB_API_URL_RE =
  /(?:https?:\/\/api\.github\.com(?:\/|['"`\s)\]}]|$)|(?:\$\{?GITHUB_API_URL\}?|\$\{\s*process\.env\.GITHUB_API_URL\s*\}|process\.env\.GITHUB_API_URL|\$\{\{\s*github\.api_url\s*\}\})(?:\s*[/+,)'"`\]}]|\s|$))/iu;
const SHELL_AUTH_HEADER_RE = /\bauthorization\s*:/iu;
const CURL_AUTH_FLAGS_RE =
  /(?:--oauth2-bearer\b|--netrc(?:-file)?\b|(?:^|\s)(?:-n|-u|--user|-K|--config)(?:\s|=|$))/u;
const WGET_AUTH_FLAGS_RE = /(?:^|\s)--(?:http-user|http-password|user|password)(?:\s|=)/u;
const SHELL_WRAPPER_KEYWORDS = new Set([
  'if',
  'elif',
  'then',
  'else',
  'do',
  'while',
  'until',
  '!',
  'time',
  'command',
  'exec',
  'env',
  'sudo',
  'eval',
  'builtin',
]);
const HEREDOC_RE = /<<(-?)\s*(?:\\?['"]?)([A-Za-z_][A-Za-z0-9_]*)(?:['"]?)/u;
const JS_INTERPRETER_RE = /\b(?:node|bun|deno)\b/u;
const SHELL_INTERPRETER_RE = /\b(?:bash|sh|zsh|dash|ksh)\b/u;

interface ExecutableBlock {
  kind: 'run' | 'script';
  folded: boolean;
  lines: Array<{ lineNo: number; raw: string }>;
}

function unwrapYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/gu, '"')
      .replace(/\\\\/gu, '\\');
  }
  return trimmed;
}

function extractExecutableBlocks(lines: readonly string[]): ExecutableBlock[] {
  const blocks: ExecutableBlock[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const code = stripTrailingComment(raw);
    const trimmed = code.trim();
    if (!trimmed) continue;

    // Skip ANY non-executable YAML block scalar (e.g., `body: |`, `description: |`)
    // so text inside multiline strings is never misparsed as a step `run:`/`script:`.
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
        if (indentOf(nextRaw) <= baseIndent) {
          break;
        }
        blockLines.push({ lineNo: j + 1, raw: nextRaw });
        i = j;
      }
      if ((keyName === 'run' || keyName === 'script') && blockLines.length > 0) {
        blocks.push({
          kind: keyName,
          folded: rhs.startsWith('>'),
          lines: blockLines,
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
      });
      continue;
    }

    // Empty RHS: distinguish a YAML mapping (e.g., `jobs:\n  run:\n    runs-on: ...`)
    // from a next-line plain scalar (`- run:\n    curl ...`).
    let firstChildIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].trim()) continue;
      if (indentOf(lines[j]) > baseIndent) {
        firstChildIdx = j;
      }
      break;
    }
    if (firstChildIdx === -1) continue;
    const firstChildTrimmed = stripTrailingComment(lines[firstChildIdx]).trim();
    if (/^(?:-\s|[A-Za-z0-9_.-]+\s*:)/u.test(firstChildTrimmed)) {
      continue;
    }

    const blockLines: Array<{ lineNo: number; raw: string }> = [];
    for (let j = firstChildIdx; j < lines.length; j += 1) {
      const nextRaw = lines[j];
      if (!nextRaw.trim()) {
        blockLines.push({ lineNo: j + 1, raw: nextRaw });
        continue;
      }
      if (indentOf(nextRaw) <= baseIndent) {
        break;
      }
      blockLines.push({ lineNo: j + 1, raw: unwrapYamlScalar(nextRaw) });
      i = j;
    }
    if (blockLines.length > 0) {
      blocks.push({
        kind: keyName,
        folded: true,
        lines: blockLines,
      });
    }
  }
  return blocks;
}

function splitUnquotedShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const prev = i > 0 ? command[i - 1] : '';
    if (ch === "'" && !inDouble && prev !== '\\') {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle && prev !== '\\') {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const next = command[i + 1] ?? '';
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (current.trim()) segments.push(current);
        current = '';
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '|') {
        if (current.trim()) segments.push(current);
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) segments.push(current);
  return segments;
}

function commandWordClient(words: readonly string[]): 'curl' | 'wget' | null {
  for (const word of words) {
    if (!word) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word)) continue;
    if (SHELL_WRAPPER_KEYWORDS.has(word)) continue;
    const base = word.includes('/') ? word.slice(word.lastIndexOf('/') + 1) : word;
    if (base === 'curl') return 'curl';
    if (base === 'wget') return 'wget';
    return null;
  }
  return null;
}

/**
 * Determine whether `curl` or `wget` appears in an executable command position
 * (top-level segment command or inside a `$(...)` / backtick command substitution),
 * ignoring quoted arguments to non-HTTP commands such as `echo "curl https://..."`.
 */
function detectShellHttpClient(segment: string): 'curl' | 'wget' | null {
  const candidates: string[] = [segment];
  // Extract command substitutions $(...) and `...` (even when nested inside double quotes).
  let inSingle = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    const prev = i > 0 ? segment[i - 1] : '';
    if (ch === "'" && prev !== '\\') {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '$' && segment[i + 1] === '(') {
      let depth = 0;
      for (let j = i + 1; j < segment.length; j += 1) {
        if (segment[j] === '(') depth += 1;
        else if (segment[j] === ')') {
          depth -= 1;
          if (depth === 0) {
            candidates.push(segment.slice(i + 2, j));
            break;
          }
        }
      }
      if (depth > 0) {
        candidates.push(segment.slice(i + 2));
      }
    } else if (ch === '`' && prev !== '\\') {
      const end = segment.indexOf('`', i + 1);
      if (end !== -1) {
        candidates.push(segment.slice(i + 1, end));
        i = end;
      }
    }
  }

  for (const candidate of candidates) {
    for (const sub of splitUnquotedShellSegments(candidate)) {
      const tokens: string[] = [];
      let cur = '';
      let qSingle = false;
      let qDouble = false;
      for (let i = 0; i < sub.length; i += 1) {
        const ch = sub[i];
        const prev = i > 0 ? sub[i - 1] : '';
        if (ch === "'" && !qDouble && prev !== '\\') {
          qSingle = !qSingle;
          continue;
        }
        if (ch === '"' && !qSingle && prev !== '\\') {
          qDouble = !qDouble;
          continue;
        }
        if (!qSingle && !qDouble && /\s/u.test(ch)) {
          if (cur) {
            tokens.push(cur);
            cur = '';
          }
          continue;
        }
        cur += ch;
      }
      if (cur) tokens.push(cur);
      const hit = commandWordClient(tokens);
      if (hit) return hit;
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
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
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
    firstTopLevelComma !== -1 ? text.slice(firstTopLevelComma + 1, Math.max(firstTopLevelComma + 1, endIndex - 1)) : null;
  return { slice, restArgs };
}

function extractJsInitializerExpr(cleanCode: string, startIndex: number): string {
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

function collectJsAuthIdentifiers(cleanCode: string): Set<string> {
  const authIds = new Set<string>();
  const declRe = /(?:^|[\n;])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)/gu;
  const assignments: Array<{ name: string; expr: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = declRe.exec(cleanCode)) !== null) {
    const name = match[1];
    const exprStart = match.index + match[0].length;
    assignments.push({ name, expr: extractJsInitializerExpr(cleanCode, exprStart) });
  }

  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const { name, expr } of assignments) {
      if (authIds.has(name)) continue;
      let hasAuth = /\bauthorization\b/iu.test(expr);
      if (!hasAuth) {
        for (const id of authIds) {
          if (new RegExp(`\\b${id}\\b`, 'u').test(expr)) {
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

function hasUnclosedParen(text: string): boolean {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : '';
    if (ch === "'" && !inDouble && prev !== '\\') {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && prev !== '\\') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
    }
  }
  return depth > 0;
}

function buildRemediationMessage(
  relPath: string,
  kind: 'run' | 'script',
  viaFetch: boolean,
): string {
  const pragmaPrefix = kind === 'script' ? '//' : '#';
  const callDesc = viaFetch ? 'calls the GitHub REST API via fetch()' : 'calls the GitHub REST API';
  const altHint = viaFetch ? '' : ', use "gh api" with GH_TOKEN,';
  return `Workflow "${relPath}" ${callDesc} without authentication (shared runner egress IPs hit the 60 req/h anonymous 403 rate limit); pass an Authorization header (github.token or create-github-app-token@v1 for same-repo calls; for cross-repo calls use pure git on public repos or an explicitly target-scoped token)${altHint} or add "${pragmaPrefix} lint-release-workflows: allow-unauthenticated-github-api"`;
}

export function lintUnauthenticatedGithubApi(
  relPath: string,
  lines: readonly string[],
): LintFinding[] {
  const findings: LintFinding[] = [];

  // Allow workflow-level opt-out pragma in leading header comments before `jobs:`.
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^jobs\s*:/u.test(trimmed)) break;
    if (ALLOW_UNAUTH_GITHUB_API_RE.test(raw)) {
      return findings;
    }
  }

  const hasLineOrPrevPragma = (lineNo: number, rawText: string): boolean => {
    if (ALLOW_UNAUTH_GITHUB_API_RE.test(rawText)) return true;
    if (lineNo >= 1 && lineNo <= lines.length && ALLOW_UNAUTH_GITHUB_API_RE.test(lines[lineNo - 1])) {
      return true;
    }
    if (lineNo >= 2 && ALLOW_UNAUTH_GITHUB_API_RE.test(lines[lineNo - 2])) {
      return true;
    }
    return false;
  };

  const blocks = extractExecutableBlocks(lines);
  for (const block of blocks) {
    const reportedLines = new Set<number>();

    // Partition lines in `run:` blocks so non-executable heredocs (e.g. `cat <<'EOF' > Dockerfile`)
    // are skipped, while `node <<'EOF'` heredocs go to JS scanning and `bash <<'EOF'` go to shell scanning.
    const shellLines: Array<{ lineNo: number; raw: string }> = [];
    const jsLines: Array<{ lineNo: number; raw: string }> = [];

    if (block.kind === 'script') {
      jsLines.push(...block.lines);
    } else {
      let minIndent = Infinity;
      for (const l of block.lines) {
        if (l.raw.trim()) {
          minIndent = Math.min(minIndent, indentOf(l.raw));
        }
      }
      const stripMinIndent = (raw: string): string =>
        minIndent < Infinity && raw.length >= minIndent ? raw.slice(minIndent) : raw;

      let activeHeredoc: { delimiter: string; stripTabs: boolean; mode: 'skip' | 'js' | 'shell' } | null =
        null;

      for (const entry of block.lines) {
        const stripped = stripMinIndent(entry.raw);
        if (activeHeredoc) {
          const check = activeHeredoc.stripTabs ? stripped.replace(/^\t+/u, '') : stripped;
          if (check.trimEnd() === activeHeredoc.delimiter) {
            activeHeredoc = null;
            continue;
          }
          if (activeHeredoc.mode === 'js') {
            jsLines.push(entry);
          } else if (activeHeredoc.mode === 'shell') {
            shellLines.push(entry);
          }
          continue;
        }

        shellLines.push(entry);
        jsLines.push(entry);

        const code = stripTrailingComment(stripped);
        const hdMatch = HEREDOC_RE.exec(code);
        if (hdMatch) {
          const stripTabs = hdMatch[1] === '-';
          const delimiter = hdMatch[2];
          let mode: 'skip' | 'js' | 'shell' = 'skip';
          if (JS_INTERPRETER_RE.test(code)) mode = 'js';
          else if (SHELL_INTERPRETER_RE.test(code)) mode = 'shell';
          activeHeredoc = { delimiter, stripTabs, mode };
        }
      }
    }

    // 1. Shell HTTP client (`curl` / `wget`) check.
    if (shellLines.length > 0) {
      const authVars = new Set<string>();
      const logicalLines: Array<{ startLine: number; text: string; rawText: string }> = [];

      for (let idx = 0; idx < shellLines.length; idx += 1) {
        const first = shellLines[idx];
        const firstTrimmed = first.raw.trim();
        if (!firstTrimmed || firstTrimmed.startsWith('#') || firstTrimmed.startsWith('//')) {
          continue;
        }

        let joinedCode = stripTrailingComment(first.raw).trimEnd();
        let joinedRaw = first.raw;

        if (block.folded) {
          while (idx + 1 < shellLines.length) {
            const nextTrimmed = shellLines[idx + 1].raw.trim();
            if (!nextTrimmed || nextTrimmed.startsWith('#')) break;
            idx += 1;
            const cont = shellLines[idx];
            joinedRaw += `\n${cont.raw}`;
            const contCode = stripTrailingComment(cont.raw).trim();
            joinedCode = joinedCode.endsWith('\\')
              ? `${joinedCode.slice(0, -1)} ${contCode}`.trimEnd()
              : `${joinedCode} ${contCode}`.trimEnd();
          }
        } else {
          while (joinedCode.endsWith('\\') && idx + 1 < shellLines.length) {
            idx += 1;
            const cont = shellLines[idx];
            joinedRaw += `\n${cont.raw}`;
            const contCode = stripTrailingComment(cont.raw).trim();
            joinedCode = `${joinedCode.slice(0, -1)} ${contCode}`.trimEnd();
          }

          // Fold multi-line Bash array assignments: `CURL_ARGS=(\n  -H "Authorization: ..."\n)`
          const arrayAssign =
            /^\s*(?:export\s+|local\s+|readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\+?=\s*\(/u.exec(
              joinedCode,
            );
          if (arrayAssign && hasUnclosedParen(joinedCode)) {
            while (hasUnclosedParen(joinedCode) && idx + 1 < shellLines.length) {
              idx += 1;
              const cont = shellLines[idx];
              joinedRaw += `\n${cont.raw}`;
              const contCode = stripTrailingComment(cont.raw).trim();
              if (contCode) {
                joinedCode = `${joinedCode} ${contCode}`.trimEnd();
              }
            }
          }
        }

        logicalLines.push({ startLine: first.lineNo, text: joinedCode, rawText: joinedRaw });

        const assignMatch =
          /^\s*(?:export\s+|local\s+|readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\+?=\s*(.*)$/u.exec(
            joinedCode,
          );
        if (assignMatch && /\bauthorization\b/iu.test(assignMatch[2])) {
          authVars.add(assignMatch[1]);
        }
      }

      const usesAuthVar = (segment: string): boolean => {
        for (const name of authVars) {
          if (new RegExp(`\\$\\{?${name}\\b`, 'u').test(segment)) {
            return true;
          }
        }
        return false;
      };

      for (const entry of logicalLines) {
        if (hasLineOrPrevPragma(entry.startLine, entry.rawText)) continue;
        for (const segment of splitUnquotedShellSegments(entry.text)) {
          const client = detectShellHttpClient(segment);
          if (!client) continue;
          if (!GITHUB_API_URL_RE.test(segment)) continue;

          const hasClientAuthFlag =
            client === 'curl' ? CURL_AUTH_FLAGS_RE.test(segment) : WGET_AUTH_FLAGS_RE.test(segment);
          if (SHELL_AUTH_HEADER_RE.test(segment) || hasClientAuthFlag || usesAuthVar(segment)) {
            continue;
          }

          if (!reportedLines.has(entry.startLine)) {
            reportedLines.add(entry.startLine);
            findings.push({
              file: relPath,
              line: entry.startLine,
              rule: 'no-unauthenticated-github-api',
              severity: 'error',
              message: buildRemediationMessage(relPath, block.kind, false),
            });
          }
        }
      }
    }

    // 2. JavaScript/TypeScript `fetch(...)` check.
    if (jsLines.length > 0) {
      const rawBlockText = jsLines.map((l) => l.raw).join('\n');
      const cleanBlockText = stripJsComments(rawBlockText);
      const jsAuthIds = collectJsAuthIdentifiers(cleanBlockText);
      const fetchRe = /\bfetch\s*\(/gu;
      let fetchMatch: RegExpExecArray | null;
      while ((fetchMatch = fetchRe.exec(cleanBlockText)) !== null) {
        const openParen = fetchMatch.index + fetchMatch[0].length - 1;
        const call = extractBalancedParenCall(cleanBlockText, openParen);
        if (!GITHUB_API_URL_RE.test(call.slice)) continue;

        const lineOffset = cleanBlockText.slice(0, fetchMatch.index).split('\n').length - 1;
        const lineNo = jsLines[lineOffset]?.lineNo ?? jsLines[0].lineNo;
        const rawLine = lines[lineNo - 1] ?? '';
        if (hasLineOrPrevPragma(lineNo, `${rawLine}\n${call.slice}`)) continue;

        let authenticated = false;
        if (call.restArgs !== null) {
          if (/\bauthorization\b/iu.test(call.restArgs)) {
            authenticated = true;
          } else {
            for (const id of jsAuthIds) {
              if (new RegExp(`\\b${id}\\b`, 'u').test(call.restArgs)) {
                authenticated = true;
                break;
              }
            }
          }
        }

        if (!authenticated && !reportedLines.has(lineNo)) {
          reportedLines.add(lineNo);
          findings.push({
            file: relPath,
            line: lineNo,
            rule: 'no-unauthenticated-github-api',
            severity: 'error',
            message: buildRemediationMessage(relPath, block.kind, true),
          });
        }
      }
    }
  }

  return findings;
}
