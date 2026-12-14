import assert from 'node:assert/strict';
import test from 'node:test';
import { hasGithubOidcEnv, mintGithubOidcToken } from './oidc.mjs';

test('hasGithubOidcEnv detects valid OIDC env vars', () => {
  assert.equal(hasGithubOidcEnv({}), false);
  assert.equal(hasGithubOidcEnv({ ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid' }), false);
  assert.equal(
    hasGithubOidcEnv({
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
    }),
    true,
  );
});

test('mintGithubOidcToken exchanges request token with audience and redacts transport errors', async () => {
  const seen = [];
  const token = await mintGithubOidcToken({
    audience: 'https://insider-npm-registry.univer.work',
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc?api-version=2.0',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret-req-token',
    },
    fetcher: async (url, init) => {
      seen.push({ url, init });
      return Response.json({ value: 'eyJ.oidc.jwt' });
    },
  });
  assert.equal(token, 'eyJ.oidc.jwt');
  assert.equal(
    seen[0].url,
    'https://token.actions.githubusercontent.com/oidc?api-version=2.0&audience=https%3A%2F%2Finsider-npm-registry.univer.work',
  );
  assert.equal(seen[0].init.headers.authorization, 'Bearer secret-req-token');
  assert.equal(seen[0].init.redirect, 'error');

  await assert.rejects(
    () =>
      mintGithubOidcToken({
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'super-secret-token',
        },
        fetcher: async () => {
          throw new TypeError('leaked super-secret-token', { cause: { code: 'ECONNRESET' } });
        },
      }),
    (err) => err.message.includes('ECONNRESET') && !err.message.includes('super-secret-token'),
  );
});
