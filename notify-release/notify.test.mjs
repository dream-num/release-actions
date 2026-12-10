import assert from 'node:assert/strict';
import test from 'node:test';

import { dispatchNotification, formatWeComMarkdown } from './notify.mjs';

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
