export const INSIDER_REGISTRY = 'https://insider-npm-registry.univer.work/';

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

export function hasGithubOidcEnv(env = process.env) {
  return Boolean(
    typeof env?.ACTIONS_ID_TOKEN_REQUEST_URL === 'string' &&
      env.ACTIONS_ID_TOKEN_REQUEST_URL.trim() &&
      typeof env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN === 'string' &&
      env.ACTIONS_ID_TOKEN_REQUEST_TOKEN.trim(),
  );
}

// Never leak request headers, server bodies, or tokens in error messages.
function redactTransportError(stage, error) {
  const code = error?.cause?.code ?? error?.code;
  const detail =
    error?.cause?.message === 'unexpected redirect'
      ? 'unexpected redirect'
      : SAFE_ERROR_CODES.has(code)
        ? code
        : 'fetch failed';
  return new Error(`${stage}: ${detail}`);
}

export async function mintGithubOidcToken({
  audience = new URL(INSIDER_REGISTRY).origin,
  env = process.env,
  fetcher = fetch,
  timeoutMs = 120_000,
  stage = 'GitHub Actions OIDC token',
} = {}) {
  if (!hasGithubOidcEnv(env)) {
    throw new Error('GitHub Actions OIDC (id-token: write) is required');
  }
  const oidcUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  oidcUrl.searchParams.set('audience', audience);

  let res;
  try {
    res = await fetcher(oidcUrl.href, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
        accept: 'application/json; api-version=2.0',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw redactTransportError(stage, error);
  }

  if (!res.ok) {
    await res.body?.cancel?.();
    throw new Error(`${stage}: HTTP ${res.status}`);
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(`${stage}: invalid JSON response`);
  }

  if (typeof body?.value !== 'string' || body.value.length === 0) {
    throw new Error(`${stage}: response did not contain a token value`);
  }
  return body.value;
}
