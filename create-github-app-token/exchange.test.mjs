import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  DEFAULT_AUDIENCE,
  exchangeGithubAppToken,
  parsePermissionsInput,
  revokeGithubAppToken,
  validateHttpsUrl,
  writeGithubEnvFile,
} from './exchange.mjs';

const execFileAsync = promisify(execFile);
const actionDir = dirname(fileURLToPath(import.meta.url));

function parseGithubEnvFile(content) {
  const result = {};
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const sep = line.indexOf('<<');
    assert.notEqual(sep, -1, `Expected delimiter syntax in line: ${line}`);
    const key = line.slice(0, sep);
    const delimiter = line.slice(sep + 2);
    assert.ok(delimiter.startsWith('ghadelimiter_'), `Unexpected delimiter: ${delimiter}`);
    const valueLines = [];
    for (i += 1; i < lines.length && lines[i] !== delimiter; i += 1) {
      valueLines.push(lines[i]);
    }
    result[key] = valueLines.join('\n');
  }
  return result;
}

test('validateHttpsUrl accepts https URLs and rejects http, empty, malformed, and embedded credentials', () => {
  assert.equal(
    validateHttpsUrl('https://broker.example.com/oidc/github-token', 'token-endpoint'),
    'https://broker.example.com/oidc/github-token',
  );
  assert.throws(
    () => validateHttpsUrl('', 'token-endpoint'),
    /token-endpoint must be a non-empty https:\/\/ URL/u,
  );
  assert.throws(
    () => validateHttpsUrl('   ', 'token-endpoint'),
    /token-endpoint must be a non-empty https:\/\/ URL/u,
  );
  assert.throws(
    () => validateHttpsUrl('not-a-url', 'token-endpoint'),
    /token-endpoint is not a valid URL/u,
  );
  assert.throws(
    () => validateHttpsUrl('http://broker.example.com/oidc/github-token', 'token-endpoint'),
    /token-endpoint must use https:\/\//u,
  );
  assert.throws(
    () => validateHttpsUrl('https://user:pass@broker.example.com/oidc', 'token-endpoint'),
    /token-endpoint must not contain embedded credentials/u,
  );
  assert.throws(
    () => validateHttpsUrl('https://user@broker.example.com/oidc', 'token-endpoint'),
    /token-endpoint must not contain embedded credentials/u,
  );
});

test('exchangeGithubAppToken fails closed when GitHub OIDC env is missing', async () => {
  await assert.rejects(
    () =>
      exchangeGithubAppToken({
        tokenEndpoint: 'https://broker.example.com/oidc/github-token',
        env: {},
      }),
    /GitHub Actions OIDC \(id-token: write\) is required/u,
  );
});

test('exchangeGithubAppToken exchanges OIDC JWT for installation token on happy path', async () => {
  const calls = [];
  const result = await exchangeGithubAppToken({
    tokenEndpoint: 'https://broker.example.com/oidc/github-token',
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc?api-version=2.0',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret-token',
    },
    fetcher: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) {
        return Response.json({ value: 'eyJ.oidc.jwt' });
      }
      return Response.json({
        token: 'ghs_shortlived_installation_token',
        expiresAt: '2026-12-15T15:30:00Z',
        repository: 'dream-num/univer',
      });
    },
  });

  assert.deepEqual(result, {
    token: 'ghs_shortlived_installation_token',
    expiresAt: '2026-12-15T15:30:00Z',
    repository: 'dream-num/univer',
  });
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    `https://token.actions.githubusercontent.com/oidc?api-version=2.0&audience=${DEFAULT_AUDIENCE}`,
  );
  assert.equal(calls[1].url, 'https://broker.example.com/oidc/github-token');
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.headers.authorization, 'Bearer eyJ.oidc.jwt');
  assert.equal(calls[1].init.headers.accept, 'application/json');
  assert.equal(calls[1].init.redirect, 'error');
});

test('exchangeGithubAppToken rejects redirects and redacts transport errors without leaking OIDC JWT', async () => {
  const secretJwt = 'eyJ.super.secret.oidc.jwt';
  await assert.rejects(
    () =>
      exchangeGithubAppToken({
        tokenEndpoint: 'https://broker.example.com/oidc/github-token',
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
        },
        fetcher: async (url) => {
          if (url.includes('token.actions.githubusercontent.com')) {
            return Response.json({ value: secretJwt });
          }
          throw new TypeError(`fetch failed for Bearer ${secretJwt}`, {
            cause: { message: 'unexpected redirect' },
          });
        },
      }),
    (err) => err.message.includes('unexpected redirect') && !err.message.includes(secretJwt),
  );
});

test('exchangeGithubAppToken rejects blank and control-char-injected tokens without leaking them', async () => {
  await assert.rejects(
    () =>
      exchangeGithubAppToken({
        tokenEndpoint: 'https://broker.example.com/oidc/github-token',
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
        },
        fetcher: async (url) => {
          if (url.includes('token.actions.githubusercontent.com')) {
            return Response.json({ value: 'eyJ.oidc.jwt' });
          }
          return Response.json({ token: '   ' });
        },
      }),
    /did not contain a token/u,
  );

  for (const badToken of [
    'ghs_abc\n::set-output::evil',
    'ghs_abc\revil',
    'ghs_abc\x00evil',
    'ghs_abc\tevil',
    'ghs_abc\x1bevil',
    'ghs_abc\x7fevil',
  ]) {
    await assert.rejects(
      () =>
        exchangeGithubAppToken({
          tokenEndpoint: 'https://broker.example.com/oidc/github-token',
          env: {
            ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
          },
          sleep: async () => {},
          fetcher: async (url) => {
            if (url.includes('token.actions.githubusercontent.com')) {
              return Response.json({ value: 'eyJ.oidc.jwt' });
            }
            return Response.json({ token: badToken });
          },
        }),
      (err) =>
        /invalid control characters/u.test(err.message) &&
        !err.message.includes('ghs_abc') &&
        !err.message.includes('evil'),
    );
  }
});

test('exchangeGithubAppToken sanitizes 401/403/429/502 error responses and never leaks OIDC JWT', async () => {
  const secretJwt = 'eyJ.secret.oidc.payload.signature';
  const cases = [
    {
      status: 401,
      body: { error: 'invalid_oidc\n\t', detail: `bad token ${secretJwt}` },
      expectCode: '401',
      expectFragment: 'invalid_oidc',
    },
    {
      status: 403,
      body: { error: 'repo_not_allowed', detail: 'x'.repeat(200) },
      expectCode: '403',
      expectFragment: 'repo_not_allowed',
    },
    {
      status: 429,
      body: { error: 'rate_limited', detail: 'slow\r\ndown' },
      expectCode: '429',
      expectFragment: 'rate_limited: slow down',
    },
    {
      status: 502,
      body: '<html>Bad Gateway</html>',
      expectCode: '502',
      expectFragment: 'HTTP 502',
    },
  ];

  for (const tc of cases) {
    await assert.rejects(
      () =>
        exchangeGithubAppToken({
          tokenEndpoint: 'https://broker.example.com/oidc/github-token',
          env: {
            ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
          },
          sleep: async () => {},
          fetcher: async (url) => {
            if (url.includes('token.actions.githubusercontent.com')) {
              return Response.json({ value: secretJwt });
            }
            if (typeof tc.body === 'string') {
              return new Response(tc.body, { status: tc.status });
            }
            return Response.json(tc.body, { status: tc.status });
          },
        }),
      (err) => {
        assert.ok(err.message.includes(tc.expectCode), `Expected ${tc.expectCode} in: ${err.message}`);
        assert.ok(
          err.message.includes(tc.expectFragment),
          `Expected "${tc.expectFragment}" in: ${err.message}`,
        );
        assert.ok(!err.message.includes(secretJwt), `Leaked OIDC JWT in: ${err.message}`);
        assert.ok(!/[\x00-\x1f\x7f]/u.test(err.message), `Control char in: ${err.message}`);
        assert.ok(err.message.length < 260, `Error too long (${err.message.length}): ${err.message}`);
        return true;
      },
    );
  }
});

test('revokeGithubAppToken sends DELETE /installation/token and handles 204/200/401/500/network errors', async () => {
  const seen = [];
  for (const status of [204, 200, 401]) {
    const res = await revokeGithubAppToken({
      token: 'ghs_test_token',
      githubApiUrl: 'https://api.github.com///',
      fetcher: async (url, init) => {
        seen.push({ url, init });
        return new Response(null, { status });
      },
    });
    assert.deepEqual(res, { revoked: true, status });
  }
  assert.equal(seen[0].url, 'https://api.github.com/installation/token');
  assert.equal(seen[0].init.method, 'DELETE');
  assert.equal(seen[0].init.headers.authorization, 'Bearer ghs_test_token');
  assert.equal(seen[0].init.headers.accept, 'application/vnd.github+json');
  assert.equal(seen[0].init.headers['x-github-api-version'], '2022-11-28');
  assert.equal(seen[0].init.headers['user-agent'], 'dream-num-release-actions');
  assert.equal(seen[0].init.redirect, 'error');

  const failHttp = await revokeGithubAppToken({
    token: 'ghs_test_token',
    fetcher: async () => new Response('err', { status: 500 }),
  });
  assert.deepEqual(failHttp, { revoked: false, status: 500, reason: 'HTTP 500' });

  const failNet = await revokeGithubAppToken({
    token: 'ghs_test_token',
    fetcher: async () => {
      throw new TypeError('leaked ghs_test_token', { cause: { code: 'ECONNRESET' } });
    },
  });
  assert.deepEqual(failNet, { revoked: false, status: 0, reason: 'ECONNRESET' });

  await assert.rejects(
    () => revokeGithubAppToken({ token: 'ghs_test_token', githubApiUrl: 'http://api.github.com' }),
    /github-api-url must use https:\/\//u,
  );
});

test('exchangeGithubAppToken retries transient 502/503/504 responses and reuses OIDC JWT with default backoff', async () => {
  const oidcEnv = {
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
  };
  let oidcCalls = 0;
  let brokerCalls = 0;
  const sleeps = [];

  const result = await exchangeGithubAppToken({
    tokenEndpoint: 'https://broker.example.com/oidc/github-token',
    env: oidcEnv,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetcher: async (url) => {
      if (url.includes('token.actions.githubusercontent.com')) {
        oidcCalls += 1;
        return Response.json({ value: 'eyJ.reused.oidc.jwt' });
      }
      brokerCalls += 1;
      if (brokerCalls === 1) return new Response('Bad Gateway', { status: 502 });
      if (brokerCalls === 2) return new Response('Service Unavailable', { status: 503 });
      return Response.json({
        token: 'ghs_recovered_after_503',
        expiresAt: '2026-12-15T16:30:00Z',
        repository: 'dream-num/univer',
      });
    },
  });

  assert.equal(result.token, 'ghs_recovered_after_503');
  assert.equal(oidcCalls, 1);
  assert.equal(brokerCalls, 3);
  assert.deepEqual(sleeps, [1000, 3000]);

  // Also verify 504 recovers on retry
  let calls504 = 0;
  const sleeps504 = [];
  const res504 = await exchangeGithubAppToken({
    tokenEndpoint: 'https://broker.example.com/oidc/github-token',
    env: oidcEnv,
    retryDelaysMs: [10, 20],
    sleep: async (ms) => {
      sleeps504.push(ms);
    },
    fetcher: async (url) => {
      if (url.includes('token.actions.githubusercontent.com')) {
        return Response.json({ value: 'eyJ.oidc.504' });
      }
      calls504 += 1;
      if (calls504 === 1) return new Response('Gateway Timeout', { status: 504 });
      return Response.json({ token: 'ghs_recovered_after_504' });
    },
  });
  assert.equal(res504.token, 'ghs_recovered_after_504');
  assert.equal(calls504, 2);
  assert.deepEqual(sleeps504, [10]);
});

test('exchangeGithubAppToken retries transient network/timeout errors and recovers', async () => {
  let brokerCalls = 0;
  const sleeps = [];
  const res = await exchangeGithubAppToken({
    tokenEndpoint: 'https://broker.example.com/oidc/github-token',
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
    },
    retryDelaysMs: [5, 15],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetcher: async (url) => {
      if (url.includes('token.actions.githubusercontent.com')) {
        return Response.json({ value: 'eyJ.oidc.net' });
      }
      brokerCalls += 1;
      if (brokerCalls === 1) {
        throw new TypeError('socket hang up', { cause: { code: 'ECONNRESET' } });
      }
      if (brokerCalls === 2) {
        const timeoutErr = new Error('aborted');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      return Response.json({ token: 'ghs_recovered_after_net' });
    },
  });
  assert.equal(res.token, 'ghs_recovered_after_net');
  assert.equal(brokerCalls, 3);
  assert.deepEqual(sleeps, [5, 15]);
});

test('exchangeGithubAppToken fails fast with 0 retries on 4xx, 500, and unexpected redirect', async () => {
  const oidcEnv = {
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
  };

  for (const status of [400, 401, 403, 404, 429, 500]) {
    let brokerCalls = 0;
    const sleeps = [];
    await assert.rejects(
      () =>
        exchangeGithubAppToken({
          tokenEndpoint: 'https://broker.example.com/oidc/github-token',
          env: oidcEnv,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          fetcher: async (url) => {
            if (url.includes('token.actions.githubusercontent.com')) {
              return Response.json({ value: 'eyJ.oidc.jwt' });
            }
            brokerCalls += 1;
            return Response.json({ error: `err_${status}` }, { status });
          },
        }),
      new RegExp(`HTTP ${status}`),
    );
    assert.equal(brokerCalls, 1, `Expected 0 retries for HTTP ${status}`);
    assert.deepEqual(sleeps, [], `Expected no sleep for HTTP ${status}`);
  }

  let redirectCalls = 0;
  const redirectSleeps = [];
  await assert.rejects(
    () =>
      exchangeGithubAppToken({
        tokenEndpoint: 'https://broker.example.com/oidc/github-token',
        env: oidcEnv,
        sleep: async (ms) => {
          redirectSleeps.push(ms);
        },
        fetcher: async (url) => {
          if (url.includes('token.actions.githubusercontent.com')) {
            return Response.json({ value: 'eyJ.oidc.jwt' });
          }
          redirectCalls += 1;
          throw new TypeError('fetch failed', { cause: { message: 'unexpected redirect' } });
        },
      }),
    /unexpected redirect/u,
  );
  assert.equal(redirectCalls, 1);
  assert.deepEqual(redirectSleeps, []);

  // Permanent/unknown TLS transport errors must fail fast on attempt 1 (0 retries)
  for (const tlsCode of ['ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED']) {
    let tlsCalls = 0;
    const tlsSleeps = [];
    await assert.rejects(
      () =>
        exchangeGithubAppToken({
          tokenEndpoint: 'https://broker.example.com/oidc/github-token',
          env: oidcEnv,
          sleep: async (ms) => {
            tlsSleeps.push(ms);
          },
          fetcher: async (url) => {
            if (url.includes('token.actions.githubusercontent.com')) {
              return Response.json({ value: 'eyJ.oidc.jwt' });
            }
            tlsCalls += 1;
            throw new TypeError('fetch failed', { cause: { code: tlsCode } });
          },
        }),
      /GitHub App token exchange:/u,
    );
    assert.equal(tlsCalls, 1, `Expected 0 retries for ${tlsCode}`);
    assert.deepEqual(tlsSleeps, [], `Expected no sleep for ${tlsCode}`);
  }
});

test('exchangeGithubAppToken throws redacted error cleanly after exhausting all 3 attempts', async () => {
  const secretJwt = 'eyJ.exhausted.secret.jwt';
  let brokerCalls = 0;
  const sleeps = [];

  await assert.rejects(
    () =>
      exchangeGithubAppToken({
        tokenEndpoint: 'https://broker.example.com/oidc/github-token',
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        fetcher: async (url) => {
          if (url.includes('token.actions.githubusercontent.com')) {
            return Response.json({ value: secretJwt });
          }
          brokerCalls += 1;
          return Response.json({ error: 'upstream_down', detail: `token=${secretJwt}` }, { status: 503 });
        },
      }),
    (err) =>
      err.message.includes('HTTP 503') &&
      err.message.includes('upstream_down') &&
      !err.message.includes(secretJwt),
  );
  assert.equal(brokerCalls, 3);
  assert.deepEqual(sleeps, [1000, 3000]);
});

test('writeGithubEnvFile writes delimiter-framed entries safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gh-env-test-'));
  try {
    const file = join(dir, 'output');
    await writeGithubEnvFile(file, { a: 'hello', b: 'line1\nline2' });
    const parsed = parseGithubEnvFile(await readFile(file, 'utf8'));
    assert.deepEqual(parsed, { a: 'hello', b: 'line1\nline2' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('main.mjs subprocess masks token and writes GITHUB_OUTPUT and GITHUB_STATE (revoke=true and revoke=false)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'app-token-main-'));
  try {
    const mockFetchPath = join(dir, 'mock-fetch.mjs');
    await writeFile(
      mockFetchPath,
      `
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://token.actions.githubusercontent.com/')) {
    return Response.json({ value: 'eyJ.mock.oidc.jwt' });
  }
  if (String(url) === 'https://broker.example.com/oidc/github-token' && init?.method === 'POST') {
    return Response.json({
      token: 'ghs_minted_test_token_123',
      expiresAt: '2026-12-15T16:00:00Z',
      repository: 'dream-num/univer',
    });
  }
  return new Response('unexpected', { status: 500 });
};
`,
      'utf8',
    );

    const mockUrl = pathToFileURL(mockFetchPath).href;

    // revoke=true
    const out1 = join(dir, 'out1');
    const state1 = join(dir, 'state1');
    await writeFile(out1, '', 'utf8');
    await writeFile(state1, '', 'utf8');
    const run1 = await execFileAsync(process.execPath, ['--import', mockUrl, join(actionDir, 'main.mjs')], {
      env: {
        ...process.env,
        'INPUT_TOKEN-ENDPOINT': 'https://broker.example.com/oidc/github-token',
        INPUT_AUDIENCE: 'custom-aud',
        INPUT_REVOKE: 'true',
        'INPUT_GITHUB-API-URL': 'https://api.github.com',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
        GITHUB_OUTPUT: out1,
        GITHUB_STATE: state1,
      },
    });
    assert.equal(
      run1.stdout,
      '::add-mask::eyJ.mock.oidc.jwt\n::add-mask::ghs_minted_test_token_123\n',
    );
    assert.deepEqual(parseGithubEnvFile(await readFile(out1, 'utf8')), {
      token: 'ghs_minted_test_token_123',
      'expires-at': '2026-12-15T16:00:00Z',
      repository: 'dream-num/univer',
    });
    assert.deepEqual(parseGithubEnvFile(await readFile(state1, 'utf8')), {
      token: 'ghs_minted_test_token_123',
      'github-api-url': 'https://api.github.com',
    });

    // revoke=false
    const out2 = join(dir, 'out2');
    const state2 = join(dir, 'state2');
    await writeFile(out2, '', 'utf8');
    await writeFile(state2, '', 'utf8');
    const run2 = await execFileAsync(process.execPath, ['--import', mockUrl, join(actionDir, 'main.mjs')], {
      env: {
        ...process.env,
        'INPUT_TOKEN-ENDPOINT': 'https://broker.example.com/oidc/github-token',
        INPUT_REVOKE: 'false',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
        GITHUB_OUTPUT: out2,
        GITHUB_STATE: state2,
      },
    });
    assert.equal(
      run2.stdout,
      '::add-mask::eyJ.mock.oidc.jwt\n::add-mask::ghs_minted_test_token_123\n',
    );
    assert.deepEqual(parseGithubEnvFile(await readFile(out2, 'utf8')), {
      token: 'ghs_minted_test_token_123',
      'expires-at': '2026-12-15T16:00:00Z',
      repository: 'dream-num/univer',
    });
    assert.equal(await readFile(state2, 'utf8'), '');

    // GITHUB_STATE is written BEFORE GITHUB_OUTPUT so an output write failure cannot orphan a live token
    const state3 = join(dir, 'state3');
    await writeFile(state3, '', 'utf8');
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, ['--import', mockUrl, join(actionDir, 'main.mjs')], {
          env: {
            ...process.env,
            'INPUT_TOKEN-ENDPOINT': 'https://broker.example.com/oidc/github-token',
            INPUT_REVOKE: 'true',
            'INPUT_GITHUB-API-URL': 'https://api.github.com',
            ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
            GITHUB_OUTPUT: dir, // directory -> EISDIR on appendFile
            GITHUB_STATE: state3,
          },
        }),
    );
    assert.deepEqual(parseGithubEnvFile(await readFile(state3, 'utf8')), {
      token: 'ghs_minted_test_token_123',
      'github-api-url': 'https://api.github.com',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('main.mjs fails closed on invalid github-api-url BEFORE calling OIDC or token endpoint when revoke=true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'app-token-preflight-'));
  try {
    const logFile = join(dir, 'fetch-calls.txt');
    const mockFetchPath = join(dir, 'mock-fetch.mjs');
    await writeFile(
      mockFetchPath,
      `
import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  appendFileSync(process.env.MOCK_LOG, String(url) + '\\n');
  throw new Error('fetch should not have been called');
};
`,
      'utf8',
    );
    const mockUrl = pathToFileURL(mockFetchPath).href;

    await assert.rejects(
      () =>
        execFileAsync(process.execPath, ['--import', mockUrl, join(actionDir, 'main.mjs')], {
          env: {
            ...process.env,
            MOCK_LOG: logFile,
            'INPUT_TOKEN-ENDPOINT': 'https://broker.example.com/oidc/github-token',
            INPUT_REVOKE: 'true',
            'INPUT_GITHUB-API-URL': 'http://api.github.com',
            ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
          },
        }),
      (err) => /github-api-url must use https:\/\//u.test(err.stderr),
    );
    await assert.rejects(() => readFile(logFile, 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('post.mjs subprocess revokes token, exits silently when empty, and warns non-fatally on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'app-token-post-'));
  try {
    const logFile = join(dir, 'calls.txt');
    const mockFetchPath = join(dir, 'mock-post-fetch.mjs');
    await writeFile(
      mockFetchPath,
      `
import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, init) => {
  appendFileSync(process.env.MOCK_LOG, JSON.stringify({ url: String(url), method: init?.method }) + '\\n');
  const status = Number(process.env.MOCK_STATUS || '204');
  return new Response(null, { status });
};
`,
      'utf8',
    );
    const mockUrl = pathToFileURL(mockFetchPath).href;

    // Empty STATE_token -> silent exit 0
    const emptyRun = await execFileAsync(process.execPath, ['--import', mockUrl, join(actionDir, 'post.mjs')], {
      env: {
        ...process.env,
        MOCK_LOG: logFile,
        STATE_token: '',
      },
    });
    assert.equal(emptyRun.stdout, '');

    // Successful revocation -> masks token, no warning
    const okRun = await execFileAsync(process.execPath, ['--import', mockUrl, join(actionDir, 'post.mjs')], {
      env: {
        ...process.env,
        MOCK_LOG: logFile,
        MOCK_STATUS: '204',
        STATE_token: 'ghs_post_token',
        'STATE_github-api-url': 'https://api.github.com',
      },
    });
    assert.equal(okRun.stdout, '::add-mask::ghs_post_token\n');
    const calls = (await readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(calls, [{ url: 'https://api.github.com/installation/token', method: 'DELETE' }]);

    // Failed revocation (500) -> emits warning, still exits 0
    const warnRun = await execFileAsync(process.execPath, ['--import', mockUrl, join(actionDir, 'post.mjs')], {
      env: {
        ...process.env,
        MOCK_LOG: logFile,
        MOCK_STATUS: '500',
        STATE_token: 'ghs_post_token_2',
        'STATE_github-api-url': 'https://api.github.com',
      },
    });
    assert.ok(warnRun.stdout.includes('::add-mask::ghs_post_token_2\n'));
    assert.ok(
      warnRun.stdout.includes('::warning::Failed to revoke GitHub App installation token (HTTP 500)'),
      `Expected warning in stdout, got: ${warnRun.stdout}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parsePermissionsInput parses multiline YAML, ignores comments, and fails closed on invalid input', () => {
  assert.equal(parsePermissionsInput(''), undefined);
  assert.equal(parsePermissionsInput('   \n# comment\n'), undefined);
  assert.deepEqual(
    parsePermissionsInput(`
      # minimal permissions
      contents: write
      pull_requests: "read" # inline comment
    `),
    { contents: 'write', pull_requests: 'read' },
  );
  assert.throws(() => parsePermissionsInput('contents: admin'), /level must be "read" or "write"/u);
  assert.throws(() => parsePermissionsInput('contents: read\ncontents: write'), /duplicate scope/u);
  assert.throws(() => parsePermissionsInput('not-a-mapping'), /expected "scope: read\|write"/u);
});

test('exchangeGithubAppToken sends JSON permissions body when permissions input is provided', async () => {
  let capturedInit = null;
  const fetcher = async (url, init) => {
    if (String(url).startsWith('https://token.actions.githubusercontent.com/')) {
      return new Response(JSON.stringify({ value: 'oidc-jwt-123' }), { status: 200 });
    }
    capturedInit = init;
    return new Response(
      JSON.stringify({
        token: 'ghs_downscoped_tok',
        expiresAt: '2026-12-18T13:00:00Z',
        repository: 'dream-num/univerkit',
      }),
      { status: 200 },
    );
  };

  const result = await exchangeGithubAppToken({
    tokenEndpoint: 'https://broker.example.com/oidc/github-token',
    permissions: 'contents: read\npull_requests: write',
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
    },
    fetcher,
  });

  assert.equal(result.token, 'ghs_downscoped_tok');
  assert.equal(capturedInit.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(capturedInit.body), {
    permissions: { contents: 'read', pull_requests: 'write' },
  });
});
