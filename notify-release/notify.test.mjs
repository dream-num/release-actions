import assert from 'node:assert/strict';
import test from 'node:test';

import { dispatchNotification, formatWeComMarkdown, readBatchStats } from './notify.mjs';

test('formatWeComMarkdown renders structured promotion summary with release report link', () => {
  const md = formatWeComMarkdown({
    event: 'public-promote',
    status: 'success',
    product: 'univer-cli-sdk',
    version: '1.7.0-alpha.1',
    channel: 'alpha',
    batchStats: { total: 27, published: 27, skipped: 0, failed: 0 },
    reportBaseUrl: 'https://insider-npm-registry.univer.work',
    runUrl: 'https://github.com/dream-num/univer-rs/actions/runs/123',
  });
  assert.match(md, /Public NPM Promotion/);
  assert.match(md, /total 27, published 27/);
  assert.match(md, /https:\/\/insider-npm-registry\.univer\.work\/\?version=1\.7\.0-alpha\.1/);
});

test('dispatchNotification routes public-promote vs insider-publish to distinct keys', async () => {
  const called = [];
  const fetcher = async (url) => {
    called.push(String(url));
    return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
  };

  await dispatchNotification(
    {
      NOTIFY_EVENT: 'public-promote',
      NOTIFY_STATUS: 'success',
      NOTIFY_PRODUCT: 'univer-cli-sdk',
      WECOM_PUBLIC_WEBHOOK_KEY: 'pub-k',
      WECOM_INSIDER_WEBHOOK_KEY: 'ins-k',
    },
    fetcher,
  );
  await dispatchNotification(
    {
      NOTIFY_EVENT: 'insider-publish',
      NOTIFY_STATUS: 'success',
      NOTIFY_PRODUCT: 'univer-cli-sdk',
      WECOM_PUBLIC_WEBHOOK_KEY: 'pub-k',
      WECOM_INSIDER_WEBHOOK_KEY: 'ins-k',
    },
    fetcher,
  );

  assert.ok(called[0].includes('key=pub-k'));
  assert.ok(called[1].includes('key=ins-k'));
});

test('dispatchNotification sends central OIDC release event when no webhook key is provided', async () => {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith('https://token.actions.githubusercontent.com/')) {
      return new Response(JSON.stringify({ value: 'eyJ.oidc.notify' }), { status: 200 });
    }
    return new Response(JSON.stringify({ status: 'delivered', delivered: true, channel: 'insider' }), { status: 200 });
  };

  const result = await dispatchNotification(
    {
      NOTIFY_EVENT: 'insider-publish',
      NOTIFY_STATUS: 'success',
      NOTIFY_PRODUCT: 'univer-pro',
      NOTIFY_VERSION: '0.18.0-insiders.20261211-abc1234',
      NOTIFY_CHANNEL: 'insiders',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc?api-version=2.0',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token',
    },
    fetcher,
  );

  assert.equal(result.mode, 'central-oidc');
  assert.equal(result.sent, true);
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    'https://token.actions.githubusercontent.com/oidc?api-version=2.0&audience=https%3A%2F%2Finsider-npm-registry.univer.work',
  );
  assert.equal(calls[1].url, 'https://insider-npm-registry.univer.work/-/insider/v1/release-events');
  assert.equal(calls[1].init.headers.authorization, 'Bearer eyJ.oidc.notify');
  const sentBody = JSON.parse(calls[1].init.body);
  assert.equal(sentBody.product, 'univer-pro');
  assert.equal(sentBody.event, 'insider-publish');
});

test('dispatchNotification auto-populates version and packageCount from insider-receipt.json when omitted', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'notify-receipt-'));
  try {
    const receiptPath = join(dir, 'insider-receipt.json');
    await writeFile(
      receiptPath,
      JSON.stringify({
        schema: 1,
        packages: [
          { name: '@univerkit/binding-engine', version: '0.2.0', integrity: 'sha512-a' },
          { name: '@univerkit/html-view', version: '0.2.0', integrity: 'sha512-b' },
          { name: '@univerkit/unit-comparison-viewer', version: '0.1.3', integrity: 'sha512-c' },
        ],
      }),
    );

    let sentBody;
    const fetcher = async (url, init) => {
      if (url.includes('oidc-token')) {
        return new Response(JSON.stringify({ value: 'oidc-jwt' }), { status: 200 });
      }
      sentBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    await dispatchNotification(
      {
        NOTIFY_EVENT: 'insider-publish',
        NOTIFY_STATUS: 'success',
        NOTIFY_PRODUCT: 'univerkit',
        NOTIFY_CHANNEL: 'candidate',
        NOTIFY_RECEIPT_PATH: receiptPath,
        NOTIFY_EVENTS_ENDPOINT: 'https://insider-npm-registry.univer.work/-/insider/v1/release-events',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc-token',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
      },
      fetcher,
    );

    assert.equal(sentBody.version, '0.2.0, 0.1.3');
    assert.equal(sentBody.packageCount, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readBatchStats counts reused packages alongside skipped_already_published', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'notify-batch-'));
  try {
    const batchPath = join(dir, 'batch-result.json');
    await writeFile(
      batchPath,
      JSON.stringify({
        packages: [
          { name: '@univerjs/a', status: 'submitted' },
          { name: '@univerjs/b', status: 'reused' },
          { name: '@univerjs/c', status: 'skipped_already_published' },
          { name: '@univerjs/d', status: 'failed_or_unknown' },
        ],
      }),
    );

    const stats = await readBatchStats(batchPath);
    assert.deepEqual(stats, { total: 4, published: 1, skipped: 2, failed: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dispatchNotification auto-populates bounded failure step summary when NOTIFY_SUMMARY is omitted', async () => {
  let sentBody = null;
  const fetcher = async (url, init) => {
    if (String(url).includes('/actions/runs/49310989272/jobs')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jobs: [
            { name: 'sync', conclusion: 'success', steps: [{ name: 'Sync', conclusion: 'success' }] },
            {
              name: 'publish_after_auto_merge / publish',
              status: 'in_progress',
              conclusion: null,
              steps: [
                { name: 'Checkout', conclusion: 'success' },
                { name: 'Build and gate exact package tarballs', conclusion: 'failure' },
              ],
            },
          ],
        }),
      };
    }
    if (String(url).includes('oidc-token')) {
      return { ok: true, status: 200, json: async () => ({ value: 'oidc-jwt' }) };
    }
    sentBody = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ delivered: true }) };
  };

  const res = await dispatchNotification(
    {
      NOTIFY_EVENT: 'insider-publish',
      NOTIFY_STATUS: 'failure',
      NOTIFY_PRODUCT: 'univer-collaboration-sdk',
      NOTIFY_VERSION: '1.7.0-insiders.20261214-987c6e7',
      NOTIFY_EVENTS_ENDPOINT: 'https://insider-npm-registry.univer.work/-/insider/v1/release-events',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc-token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_REPOSITORY: 'dream-num/univer-collaboration-sdk',
      GITHUB_RUN_ID: '49310989272',
    },
    fetcher,
  );

  assert.equal(res.sent, true);
  assert.equal(
    sentBody.summary,
    'Failed step: publish_after_auto_merge / publish → Build and gate exact package tarballs',
  );
  assert.ok(res.markdown.includes('Failed step: publish_after_auto_merge / publish → Build and gate exact package tarballs'));
});
