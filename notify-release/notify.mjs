import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const ALLOWED_EVENTS = ['prepare-release', 'insider-publish', 'public-promote'];
export const ALLOWED_STATUSES = ['success', 'failure', 'cancelled'];

const EVENT_LABELS = {
  'prepare-release': 'Prepare Release',
  'insider-publish': 'Insider Publish',
  'public-promote': 'Public NPM Promotion',
};

const STATUS_BADGES = {
  success: { color: 'info', text: 'SUCCESS' },
  failure: { color: 'warning', text: 'FAILED' },
  cancelled: { color: 'comment', text: 'CANCELLED' },
};

export function validateEvent(raw) {
  if (ALLOWED_EVENTS.includes(raw)) return raw;
  throw new Error(`Invalid notify-release event "${raw}". Expected one of: ${ALLOWED_EVENTS.join(', ')}`);
}

export function validateStatus(raw) {
  if (ALLOWED_STATUSES.includes(raw)) return raw;
  throw new Error(`Invalid notify-release status "${raw}". Expected one of: ${ALLOWED_STATUSES.join(', ')}`);
}

export async function readBatchStats(path) {
  if (!path || !path.trim()) return undefined;
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.packages)) return undefined;
    let published = 0;
    let skipped = 0;
    let failed = 0;
    for (const pkg of parsed.packages) {
      if (pkg?.status === 'published' || pkg?.status === 'submitted') published += 1;
      else if (pkg?.status === 'skipped_already_published') skipped += 1;
      else if (pkg?.status === 'failed_or_unknown') failed += 1;
    }
    return { total: parsed.packages.length, published, skipped, failed };
  } catch {
    return undefined;
  }
}

export function formatWeComMarkdown(payload) {
  const badge = STATUS_BADGES[payload.status];
  const eventLabel = EVENT_LABELS[payload.event];
  const lines = [
    `### ${eventLabel} — <font color="${badge.color}">${badge.text}</font>`,
    `> **Product**: \`${payload.product}\``,
  ];

  if (payload.version) {
    const channelSuffix = payload.channel ? ` (\`${payload.channel}\`)` : '';
    lines.push(`> **Version**: \`${payload.version}\`${channelSuffix}`);
  } else if (payload.channel) {
    lines.push(`> **Channel**: \`${payload.channel}\``);
  }

  if (payload.batchStats) {
    const s = payload.batchStats;
    const parts = [`total ${s.total}`];
    if (s.published > 0) parts.push(`published ${s.published}`);
    if (s.skipped > 0) parts.push(`skipped ${s.skipped}`);
    if (s.failed > 0) parts.push(`failed ${s.failed}`);
    lines.push(`> **Packages**: ${parts.join(', ')}`);
  } else if (payload.packageCount !== undefined) {
    lines.push(`> **Packages**: ${payload.packageCount}`);
  }

  if (payload.actor) lines.push(`> **Actor**: \`${payload.actor}\``);
  if (payload.summary) lines.push(`> **Note**: ${payload.summary}`);
  if (payload.version && payload.reportBaseUrl) {
    const base = payload.reportBaseUrl.replace(/\/+$/, '');
    lines.push(`> **Release Report**: [Package Sizes & Details](${base}/?version=${encodeURIComponent(payload.version)})`);
  }
  if (payload.runUrl) lines.push(`> **Workflow Run**: [View Actions Run](${payload.runUrl})`);

  return lines.join('\n');
}

export async function sendWeComMarkdown(webhookKey, markdown, fetcher = fetch) {
  const url = `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${encodeURIComponent(webhookKey)}`;
  const res = await fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { content: markdown } }),
  });
  if (!res.ok) throw new Error(`WeCom webhook returned HTTP ${res.status}`);
  const body = await res.json();
  if (typeof body?.errcode === 'number' && body.errcode !== 0) {
    throw new Error(`WeCom webhook error ${body.errcode}: ${body.errmsg ?? 'unknown'}`);
  }
}

export async function dispatchNotification(env = process.env, fetcher = fetch) {
  const event = validateEvent((env.NOTIFY_EVENT ?? '').trim());
  const status = validateStatus((env.NOTIFY_STATUS ?? '').trim());
  const product = (env.NOTIFY_PRODUCT ?? '').trim();
  if (!product) throw new Error('notify-release product is required');

  const batchStats = env.NOTIFY_BATCH_RESULT_PATH
    ? await readBatchStats(env.NOTIFY_BATCH_RESULT_PATH)
    : undefined;
  const rawCount = (env.NOTIFY_PACKAGE_COUNT ?? '').trim();
  const parsedCount = rawCount ? Number(rawCount) : undefined;
  const packageCount =
    parsedCount !== undefined && Number.isInteger(parsedCount) && parsedCount >= 0
      ? parsedCount
      : undefined;

  const markdown = formatWeComMarkdown({
    event,
    status,
    product,
    version: (env.NOTIFY_VERSION ?? '').trim() || undefined,
    channel: (env.NOTIFY_CHANNEL ?? '').trim() || undefined,
    packageCount,
    batchStats,
    summary: (env.NOTIFY_SUMMARY ?? '').trim() || undefined,
    reportBaseUrl: (env.NOTIFY_REPORT_BASE_URL ?? 'https://insider-npm-registry.univer.work').trim() || undefined,
    runUrl: (env.NOTIFY_RUN_URL ?? '').trim() || undefined,
    actor: (env.NOTIFY_ACTOR ?? '').trim() || undefined,
  });

  const wecomKey =
    event === 'public-promote'
      ? (env.WECOM_PUBLIC_WEBHOOK_KEY ?? '').trim() || (env.WECOM_WEBHOOK_KEY ?? '').trim()
      : (env.WECOM_INSIDER_WEBHOOK_KEY ?? '').trim() || (env.WECOM_WEBHOOK_KEY ?? '').trim();
  if (!wecomKey) {
    console.warn('::warning::notify-release skipped: no notification channel secret configured for this event');
    return { sent: false, markdown };
  }

  await sendWeComMarkdown(wecomKey, markdown, fetcher);
  return { sent: true, markdown };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await dispatchNotification();
}
