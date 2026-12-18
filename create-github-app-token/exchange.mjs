import { randomBytes } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { mintGithubOidcToken } from '../_shared/oidc.mjs';

export const DEFAULT_AUDIENCE = 'spot-runner-public-token-broker';
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];

const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);
const RETRYABLE_TRANSPORT_DETAILS = new Set([
  'request timed out',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SAFE_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

// Never leak request headers, server bodies, or tokens in error messages.
function redactTransportDetail(error) {
  if (error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') {
    return 'request timed out';
  }
  const code = error?.cause?.code ?? error?.code;
  if (
    error?.cause?.message === 'unexpected redirect' ||
    (typeof error?.message === 'string' && /redirect/iu.test(error.message))
  ) {
    return 'unexpected redirect';
  }
  return SAFE_ERROR_CODES.has(code) ? code : 'fetch failed';
}

function sanitizeErrorFragment(value, secretToRedact = '', maxLength = 120) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/gu, ' ').trim();
  if (!cleaned) return '';
  if (secretToRedact && cleaned.includes(secretToRedact)) return '';
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}...` : cleaned;
}

export function validateHttpsUrl(rawUrl, label = 'URL') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`${label} must be a non-empty https:// URL`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  return parsed.href;
}

export function parsePermissionsInput(raw) {
  if (raw == null) return undefined;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const scope = String(k).trim();
      const level = String(v ?? '').trim();
      if (!/^[a-z][a-z0-9_-]*$/u.test(scope)) {
        throw new Error(`permissions: invalid scope "${scope}"`);
      }
      if (level !== 'read' && level !== 'write') {
        throw new Error(`permissions.${scope}: level must be "read" or "write"`);
      }
      out[scope] = level;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  if (typeof raw !== 'string') {
    throw new Error('permissions must be a multiline YAML string or object');
  }
  const lines = raw.split(/\r?\n/u);
  const out = {};
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      throw new Error(`permissions: expected "scope: read|write", got "${line.slice(0, 60)}"`);
    }
    const scope = line.slice(0, colonIdx).trim();
    const level = line
      .slice(colonIdx + 1)
      .replace(/\s+#.*$/u, '')
      .trim()
      .replace(/^['"]|['"]$/gu, '');
    if (!/^[a-z][a-z0-9_-]*$/u.test(scope)) {
      throw new Error(`permissions: invalid scope "${scope}"`);
    }
    if (level !== 'read' && level !== 'write') {
      throw new Error(`permissions.${scope}: level must be "read" or "write"`);
    }
    if (Object.prototype.hasOwnProperty.call(out, scope)) {
      throw new Error(`permissions: duplicate scope "${scope}"`);
    }
    out[scope] = level;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function exchangeGithubAppToken({
  tokenEndpoint,
  audience = DEFAULT_AUDIENCE,
  permissions,
  env = process.env,
  fetcher = fetch,
  timeoutMs = 30_000,
  onOidcToken,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  sleep = defaultSleep,
} = {}) {
  const endpointUrl = validateHttpsUrl(tokenEndpoint, 'token-endpoint');
  const parsedPermissions = parsePermissionsInput(permissions);
  const resolvedAudience =
    typeof audience === 'string' && audience.trim() ? audience.trim() : DEFAULT_AUDIENCE;
  const attempts = Math.max(1, Math.floor(Number(maxAttempts) || 1));

  const oidcToken = await mintGithubOidcToken({
    audience: resolvedAudience,
    env,
    fetcher,
    timeoutMs,
    stage: 'GitHub Actions OIDC token',
  });
  onOidcToken?.(oidcToken);

  const requestHeaders = {
    authorization: `Bearer ${oidcToken}`,
    accept: 'application/json',
    ...(parsedPermissions ? { 'content-type': 'application/json' } : {}),
  };
  const requestBody = parsedPermissions ? JSON.stringify({ permissions: parsedPermissions }) : undefined;

  let res;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      res = await fetcher(endpointUrl, {
        method: 'POST',
        headers: requestHeaders,
        ...(requestBody !== undefined ? { body: requestBody } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const detail = redactTransportDetail(error);
      if (attempt < attempts && RETRYABLE_TRANSPORT_DETAILS.has(detail)) {
        const delayMs = retryDelaysMs[attempt - 1] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }
      throw new Error(`GitHub App token exchange: ${detail}`);
    }

    if (res.ok) {
      break;
    }

    if (attempt < attempts && RETRYABLE_HTTP_STATUSES.has(res.status)) {
      await res.body?.cancel?.().catch(() => {});
      const delayMs = retryDelaysMs[attempt - 1] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
      if (delayMs > 0) await sleep(delayMs);
      continue;
    }

    let detail = '';
    try {
      const errBody = await res.json();
      const parts = [
        sanitizeErrorFragment(errBody?.error, oidcToken),
        sanitizeErrorFragment(errBody?.detail, oidcToken),
      ].filter(Boolean);
      if (parts.length > 0) {
        detail = ` (${parts.join(': ')})`;
      }
    } catch {
      await res.body?.cancel?.().catch(() => {});
    }
    throw new Error(`GitHub App token exchange: HTTP ${res.status}${detail}`);
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('GitHub App token exchange: invalid JSON response');
  }

  if (typeof body?.token !== 'string' || body.token.trim().length === 0) {
    throw new Error('GitHub App token exchange: response did not contain a token');
  }
  if (/[\x00-\x1f\x7f]/u.test(body.token)) {
    throw new Error('GitHub App token exchange: response token contains invalid control characters');
  }

  return {
    token: body.token,
    expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : '',
    repository: typeof body.repository === 'string' ? body.repository : '',
  };
}

export async function revokeGithubAppToken({
  token,
  githubApiUrl = 'https://api.github.com',
  fetcher = fetch,
  timeoutMs = 15_000,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    return { revoked: false, status: 0, reason: 'missing token' };
  }
  const baseUrl = validateHttpsUrl(githubApiUrl, 'github-api-url');
  const revokeUrl = `${baseUrl.replace(/\/+$/u, '')}/installation/token`;

  let res;
  try {
    res = await fetcher(revokeUrl, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'dream-num-release-actions',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { revoked: false, status: 0, reason: redactTransportDetail(error) };
  }

  await res.body?.cancel?.().catch(() => {});

  if (res.status === 204 || res.status === 200 || res.status === 401) {
    return { revoked: true, status: res.status };
  }
  return { revoked: false, status: res.status, reason: `HTTP ${res.status}` };
}

export async function writeGithubEnvFile(filePath, entries) {
  const pairs = Array.isArray(entries) ? entries : Object.entries(entries);
  let payload = '';
  for (const [key, rawValue] of pairs) {
    const value = rawValue == null ? '' : String(rawValue);
    const delimiter = `ghadelimiter_${randomBytes(16).toString('hex')}`;
    payload += `${key}<<${delimiter}\n${value}\n${delimiter}\n`;
  }
  await appendFile(filePath, payload, 'utf8');
}
