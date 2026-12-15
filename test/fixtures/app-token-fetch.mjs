// Offline fetch fixture for exercising ./create-github-app-token main.mjs + post.mjs end-to-end in CI.
const oidcOrigin = 'https://token.actions.githubusercontent.com';
const brokerOrigin = 'https://broker.example.invalid';
const githubOrigin = 'https://api.github.invalid';

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  const method = (init.method || 'GET').toUpperCase();
  const auth = init.headers?.authorization ?? init.headers?.Authorization ?? '';

  if (url.origin === oidcOrigin && url.pathname === '/oidc' && method === 'GET') {
    if (auth !== 'Bearer synthetic-not-a-credential') {
      throw new Error('Unexpected OIDC request authorization header');
    }
    return Response.json({ value: 'synthetic-oidc-jwt' });
  }

  if (url.origin === brokerOrigin && url.pathname === '/oidc/github-token' && method === 'POST') {
    if (auth !== 'Bearer synthetic-oidc-jwt') {
      throw new Error('Unexpected token-endpoint authorization header');
    }
    return Response.json({
      token: 'ghs_synthetic_fixture_token',
      expiresAt: '2099-01-01T00:00:00Z',
      repository: 'synthetic/fixture-repo',
    });
  }

  if (url.origin === githubOrigin && url.pathname === '/installation/token' && method === 'DELETE') {
    if (auth !== 'Bearer ghs_synthetic_fixture_token') {
      throw new Error('Unexpected revocation authorization header');
    }
    return new Response(null, { status: 204 });
  }

  throw new Error(`Unexpected app-token fixture request: ${method} ${url.origin}${url.pathname}`);
};
