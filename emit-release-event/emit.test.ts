import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emitReleaseEvent, resolveReleaseEventsEndpoint } from './emit.ts';

describe('resolveReleaseEventsEndpoint', () => {
  it('derives /api/oidc/release-events from token-endpoint origin', () => {
    assert.equal(
      resolveReleaseEventsEndpoint(undefined, 'https://spot-runner.univer.work/api/oidc/github-token'),
      'https://spot-runner.univer.work/api/oidc/release-events',
    );
  });

  it('prefers explicit endpoint over token-endpoint', () => {
    assert.equal(
      resolveReleaseEventsEndpoint(
        'https://router.example.com/api/oidc/release-events',
        'https://spot-runner.univer.work/api/oidc/github-token',
      ),
      'https://router.example.com/api/oidc/release-events',
    );
  });

  it('rejects non-https endpoints', () => {
    assert.throws(() => resolveReleaseEventsEndpoint('http://example.com/api/oidc/release-events'), /https:\/\//);
  });
});

describe('emitReleaseEvent', () => {
  it('retries 502/503/504 up to maxAttempts and succeeds on recovery', async () => {
    let calls = 0;
    const result = await emitReleaseEvent({
      event: 'public-promote',
      product: 'univer-collaboration-sdk',
      version: '1.7.0',
      tokenEndpoint: 'https://spot-runner.univer.work/api/oidc/github-token',
      mintOidc: async () => 'jwt-token',
      sleep: async () => {},
      fetchImpl: (async () => {
        calls++;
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
            results: [{ targetRepo: 'dream-num/openworkspace', workflow: 'sync-public-release.yml', ref: 'main', status: 'dispatched', runId: 99, runUrl: 'https://github.com/dream-num/openworkspace/actions/runs/99' }],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    assert.equal(calls, 3);
    assert.equal(result.dispatched, 1);
    assert.equal(result.channel, 'candidate');
  });

  it('does NOT retry non-retryable 500 partial failure (prevents duplicate fan-out)', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        emitReleaseEvent({
          event: 'public-promote',
          product: 'univer-collaboration-sdk',
          version: '1.7.0',
          endpoint: 'https://spot-runner.univer.work/api/oidc/release-events',
          mintOidc: async () => 'jwt-token',
          sleep: async () => {},
          fetchImpl: (async () => {
            calls++;
            return new Response(
              JSON.stringify({
                ok: false,
                retryable: false,
                matched: 2,
                dispatched: 1,
                failed: 1,
                results: [
                  { targetRepo: 'dream-num/a', workflow: 'w.yml', ref: 'main', status: 'dispatched' },
                  { targetRepo: 'dream-num/b', workflow: 'w.yml', ref: 'main', status: 'failed', error: 'HTTP 422' },
                ],
              }),
              { status: 500 },
            );
          }) as typeof fetch,
        }),
      /HTTP 500/,
    );
    assert.equal(calls, 1);
  });

  it('does NOT retry 400 or 403', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        emitReleaseEvent({
          event: 'public-promote',
          product: 'typo-product',
          version: '1.7.0',
          endpoint: 'https://spot-runner.univer.work/api/oidc/release-events',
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
      product: 'univer-collaboration-sdk',
      version: '1.7.0',
      skip: true,
    });
    assert.equal(res.skipped, true);
    assert.equal(res.matched, 0);
  });
});
