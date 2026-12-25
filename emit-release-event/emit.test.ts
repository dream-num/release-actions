import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emitReleaseEvent, resolveReleaseEventsEndpoint } from './emit.ts';

describe('resolveReleaseEventsEndpoint', () => {
  it('preserves reverse-proxy prefix when deriving sibling /release-events from /github-token', () => {
    assert.equal(
      resolveReleaseEventsEndpoint(undefined, 'https://broker.example.com/_proxy/oidc/github-token'),
      'https://broker.example.com/_proxy/oidc/release-events',
    );
    assert.equal(
      resolveReleaseEventsEndpoint(undefined, 'https://broker.example.com/api/oidc/github-token'),
      'https://broker.example.com/api/oidc/release-events',
    );
  });

  it('prefers explicit endpoint over token-endpoint', () => {
    assert.equal(
      resolveReleaseEventsEndpoint(
        'https://router.example.com/api/oidc/release-events',
        'https://broker.example.com/_proxy/oidc/github-token',
      ),
      'https://router.example.com/api/oidc/release-events',
    );
  });

  it('fails closed on non-https, embedded credentials, or non-/github-token derivation', () => {
    assert.throws(() => resolveReleaseEventsEndpoint('http://router.example.com/api/oidc/release-events'), /https:\/\//);
    assert.throws(
      () => resolveReleaseEventsEndpoint('https://user:pass@router.example.com/api/oidc/release-events'),
      /embedded credentials/,
    );
    assert.throws(
      () => resolveReleaseEventsEndpoint(undefined, 'https://broker.example.com/custom/path'),
      /\/github-token/,
    );
  });
});

describe('emitReleaseEvent', () => {
  it('retries 502/503/504 up to maxAttempts, masks OIDC JWT, and omits non-40-hex commit', async () => {
    let calls = 0;
    let masked = '';
    let sentBody: Record<string, unknown> | null = null;
    const result = await emitReleaseEvent({
      event: 'public-promote',
      product: 'example-sdk',
      version: '1.7.0',
      commit: 'not-a-sha',
      tokenEndpoint: 'https://broker.example.com/_proxy/oidc/github-token',
      mintOidc: async () => 'jwt-secret-token',
      onMaskSecret: (s) => {
        masked = s;
      },
      sleep: async () => {},
      fetchImpl: (async (_url, init) => {
        calls++;
        sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (calls < 3) {
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            matched: 1,
            dispatched: 1,
            failed: 0,
            channel: 'candidate',
            results: [
              {
                targetRepo: 'example-org/downstream-app',
                workflow: 'sync-public-release.yml',
                ref: 'main',
                status: 'dispatched',
                runId: 99,
                runUrl: 'https://github.com/example-org/downstream-app/actions/runs/99',
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    assert.equal(calls, 3);
    assert.equal(masked, 'jwt-secret-token');
    assert.equal('commit' in (sentBody ?? {}), false);
    assert.equal(result.dispatched, 1);
    assert.equal(result.channel, 'candidate');
  });

  it('does NOT retry non-retryable 500 partial failure or post-send TimeoutError', async () => {
    let calls500 = 0;
    await assert.rejects(
      () =>
        emitReleaseEvent({
          event: 'public-promote',
          product: 'example-sdk',
          version: '1.7.0',
          endpoint: 'https://router.example.com/api/oidc/release-events',
          mintOidc: async () => 'jwt-token',
          sleep: async () => {},
          fetchImpl: (async () => {
            calls500++;
            return new Response(
              JSON.stringify({
                ok: false,
                retryable: false,
                matched: 2,
                dispatched: 1,
                failed: 1,
                results: [
                  { targetRepo: 'example-org/a', workflow: 'w.yml', ref: 'main', status: 'dispatched' },
                  { targetRepo: 'example-org/b', workflow: 'w.yml', ref: 'main', status: 'failed', error: 'HTTP 422' },
                ],
              }),
              { status: 500 },
            );
          }) as typeof fetch,
        }),
      /HTTP 500/,
    );
    assert.equal(calls500, 1);

    let callsTimeout = 0;
    await assert.rejects(
      () =>
        emitReleaseEvent({
          event: 'public-promote',
          product: 'example-sdk',
          version: '1.7.0',
          endpoint: 'https://router.example.com/api/oidc/release-events',
          mintOidc: async () => 'jwt-token',
          sleep: async () => {},
          fetchImpl: (async () => {
            callsTimeout++;
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            throw err;
          }) as typeof fetch,
        }),
      /timeout/i,
    );
    assert.equal(callsTimeout, 1);
  });

  it('does NOT retry 400 or 403', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        emitReleaseEvent({
          event: 'public-promote',
          product: 'typo-product',
          version: '1.7.0',
          endpoint: 'https://router.example.com/api/oidc/release-events',
          mintOidc: async () => 'jwt-token',
          sleep: async () => {},
          fetchImpl: (async () => {
            calls++;
            return new Response(JSON.stringify({ ok: false, error: 'Unregistered product' }), { status: 400 });
          }) as typeof fetch,
        }),
      /Unregistered product/,
    );
    assert.equal(calls, 1);
  });

  it('short-circuits cleanly when skip=true', async () => {
    const res = await emitReleaseEvent({
      event: 'public-promote',
      product: 'example-sdk',
      version: '1.7.0',
      skip: true,
    });
    assert.equal(res.skipped, true);
    assert.equal(res.matched, 0);
  });
});
