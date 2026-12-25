import { mintGithubOidcToken } from '../_shared/oidc.mjs';

export const DEFAULT_AUDIENCE = 'spot-runner-release-events';
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];
export const DEFAULT_TIMEOUT_MS = 60_000;

const VALID_EVENTS = new Set(['insider-publish', 'public-promote']);
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/u;

export interface EmitReleaseEventOptions {
  event: string;
  product: string;
  version: string;
  endpoint?: string;
  tokenEndpoint?: string;
  audience?: string;
  sourceRunUrl?: string;
  commit?: string;
  targetBranchOverride?: string;
  skip?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  mintOidc?: (audience: string, env: NodeJS.ProcessEnv) => Promise<string>;
  onMaskSecret?: (secret: string) => void;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  retryDelaysMs?: number[];
  timeoutMs?: number;
}

export interface TargetDispatchResult {
  targetRepo: string;
  workflow: string;
  ref: string;
  status: 'dispatched' | 'failed';
  runId?: number | null;
  runUrl?: string | null;
  error?: string;
}

export interface EmitReleaseEventResult {
  skipped: boolean;
  matched: number;
  dispatched: number;
  failed: number;
  channel: string;
  results: TargetDispatchResult[];
}

function validateHttpsUrl(rawUrl: string, label: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(`${label} must be a non-empty https:// URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  return parsed;
}

/**
 * Resolve the release-events HTTPS endpoint.
 * When deriving from token-endpoint, preserve any reverse-proxy path prefix by replacing
 * the trailing `/github-token` segment with `/release-events` (e.g.
 * `/_spot-runner/oidc/github-token` -> `/_spot-runner/oidc/release-events`,
 * `/api/oidc/github-token` -> `/api/oidc/release-events`).
 */
export function resolveReleaseEventsEndpoint(endpoint?: string, tokenEndpoint?: string): string {
  if (endpoint && endpoint.trim()) {
    return validateHttpsUrl(endpoint, 'endpoint').href;
  }
  if (tokenEndpoint && tokenEndpoint.trim()) {
    const parsed = validateHttpsUrl(tokenEndpoint, 'token-endpoint');
    const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
    if (!normalizedPath.endsWith('/github-token')) {
      throw new Error(
        'token-endpoint path must end with "/github-token" to derive sibling "/release-events" path; otherwise pass explicit endpoint',
      );
    }
    const siblingPath = `${normalizedPath.slice(0, -'/github-token'.length)}/release-events`;
    return `${parsed.origin}${siblingPath}`;
  }
  throw new Error('Either endpoint or token-endpoint must be provided');
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Only pre-dispatch connection/DNS failures are safe to retry for the whole batch.
 * Post-send response read timeouts (`TimeoutError` / `ABORT_ERR`) are NOT retried
 * because the router may have already dispatched downstream workflows.
 */
function isRetryablePreDispatchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; cause?: { code?: string } };
  if (e.name === 'TimeoutError' || e.code === 'ABORT_ERR') {
    return false;
  }
  const code = e.cause?.code ?? e.code ?? '';
  return [
    'ECONNREFUSED',
    'EAI_AGAIN',
    'ENOTFOUND',
    'UND_ERR_CONNECT_TIMEOUT',
  ].includes(code);
}

export async function emitReleaseEvent(opts: EmitReleaseEventOptions): Promise<EmitReleaseEventResult> {
  if (opts.skip) {
    return { skipped: true, matched: 0, dispatched: 0, failed: 0, channel: '', results: [] };
  }

  const event = String(opts.event ?? '').trim();
  if (!VALID_EVENTS.has(event)) {
    throw new Error(`Invalid event "${event}": expected insider-publish or public-promote`);
  }

  const product = String(opts.product ?? '').trim();
  if (!product) {
    throw new Error('product is required');
  }

  const version = String(opts.version ?? '').trim();
  if (!version) {
    throw new Error('version is required');
  }

  const targetUrl = resolveReleaseEventsEndpoint(opts.endpoint, opts.tokenEndpoint);
  const audience = String(opts.audience || DEFAULT_AUDIENCE).trim() || DEFAULT_AUDIENCE;
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const mintOidc =
    opts.mintOidc ?? ((aud: string, e: NodeJS.ProcessEnv) => mintGithubOidcToken({ audience: aud, env: e }));
  const sleep = opts.sleep ?? defaultSleep;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const body: Record<string, string> = { event, product, version };
  if (opts.sourceRunUrl && opts.sourceRunUrl.trim()) {
    body.sourceRunUrl = opts.sourceRunUrl.trim();
  }
  if (opts.commit && COMMIT_SHA_RE.test(opts.commit.trim())) {
    body.commit = opts.commit.trim();
  }
  if (opts.targetBranchOverride && opts.targetBranchOverride.trim()) {
    body.targetBranchOverride = opts.targetBranchOverride.trim();
  }

  const oidcJwt = await mintOidc(audience, env);
  if (!oidcJwt) {
    throw new Error('Failed to mint GitHub Actions OIDC JWT (ensure id-token: write is granted)');
  }
  opts.onMaskSecret?.(oidcJwt);

  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(targetUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${oidcJwt}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'release-actions-emit-release-event',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const rawText = await res.text().catch(() => '');
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }

      if (res.ok) {
        const results = Array.isArray(parsed?.results) ? (parsed.results as TargetDispatchResult[]) : [];
        return {
          skipped: false,
          matched: typeof parsed?.matched === 'number' ? parsed.matched : results.length,
          dispatched: typeof parsed?.dispatched === 'number' ? parsed.dispatched : results.length,
          failed: typeof parsed?.failed === 'number' ? parsed.failed : 0,
          channel: typeof parsed?.channel === 'string' ? parsed.channel : '',
          results,
        };
      }

      const explicitlyNonRetryable = parsed?.retryable === false;
      const shouldRetry =
        !explicitlyNonRetryable && RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < maxAttempts;

      const detail =
        typeof parsed?.error === 'string'
          ? parsed.error
          : Array.isArray(parsed?.results)
            ? JSON.stringify(parsed.results)
            : rawText.slice(0, 300);

      lastError = new Error(`release-router returned HTTP ${res.status}: ${detail || 'request failed'}`);

      if (!shouldRetry) {
        throw lastError;
      }
    } catch (err) {
      if (err === lastError) {
        throw err;
      }
      if (!isRetryablePreDispatchError(err) || attempt >= maxAttempts) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    const delay = retryDelaysMs[attempt - 1] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 1000;
    await sleep(delay);
  }

  throw lastError ?? new Error('Failed to emit release event');
}
