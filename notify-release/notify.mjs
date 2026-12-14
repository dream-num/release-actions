import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const ALLOWED_EVENTS = ['prepare-release', 'insider-publish', 'public-promote'];
export const ALLOWED_STATUSES = ['success', 'failure', 'cancelled'];
export const DEFAULT_EVENTS_ENDPOINT = 'https://insider-npm-registry.univer.work/-/insider/v1/release-events';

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
      else if (pkg?.status === 'skipped_already_published' || pkg?.status === 'reused') skipped += 1;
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

export async function sendCentralReleaseEvent(endpoint, payload, env, fetcher = fetch) {
  const oidcUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  oidcUrl.searchParams.set('audience', new URL(endpoint).origin);
  const tokenRes = await fetcher(oidcUrl.href, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
      accept: 'application/json; api-version=2.0',
    },
  });
  if (!tokenRes.ok) {
    throw new Error(`GitHub Actions OIDC token request failed with HTTP ${tokenRes.status}`);
  }
  const tokenBody = await tokenRes.json();
  if (typeof tokenBody?.value !== 'string' || !tokenBody.value) {
    throw new Error('GitHub Actions OIDC token response did not contain a token value');
  }
  const eventRes = await fetcher(endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tokenBody.value}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!eventRes.ok) {
    const text = await eventRes.text().catch(() => '');
    throw new Error(`Central release events endpoint returned HTTP ${eventRes.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  return eventRes.json();
}

async function readReceiptSummary(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const data = JSON.parse(raw);
    const packages = Array.isArray(data?.packages) ? data.packages : [];
    if (packages.length === 0) return undefined;
    const versions = [...new Set(packages.map((p) => p?.version).filter((v) => typeof v === 'string' && v.trim()))];
    return {
      version: versions.length > 0 ? versions.join(', ') : undefined,
      packageCount: packages.length,
    };
  } catch {
    return undefined;
  }
}

export const MAX_AUTO_FAILURE_SUMMARY_CHARS = 240;

export function truncateSummary(text, maxChars = MAX_AUTO_FAILURE_SUMMARY_CHARS) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

export async function resolveFailureSummary(env = process.env, fetcher = fetch) {
  const token = (env.GITHUB_TOKEN ?? '').trim();
  const repo = (env.GITHUB_REPOSITORY ?? '').trim();
  const runId = (env.GITHUB_RUN_ID ?? '').trim();
  if (!token || !repo || !runId) return undefined;

  const apiBase = ((env.GITHUB_API_URL ?? 'https://api.github.com').trim() || 'https://api.github.com').replace(/\/+$/, '');
  try {
    const res = await fetcher(`${apiBase}/repos/${repo}/actions/runs/${encodeURIComponent(runId)}/jobs?per_page=50`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'release-actions-notify',
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return undefined;
    const data = await res.json();
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    const items = [];
    for (const job of jobs) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const failedSteps = steps
        .filter((s) => s?.conclusion === 'failure' || s?.conclusion === 'timed_out')
        .map((s) => String(s.name ?? '').trim())
        .filter(Boolean);
      if (failedSteps.length > 0) {
        const jobLabel = String(job?.name ?? '').trim();
        items.push(jobLabel ? `${jobLabel} → ${failedSteps.join(', ')}` : failedSteps.join(', '));
      } else if (job?.conclusion === 'failure' || job?.conclusion === 'timed_out') {
        const jobLabel = String(job?.name ?? '').trim();
        if (jobLabel) items.push(jobLabel);
      }
    }
    if (items.length === 0) return undefined;
    return truncateSummary(`Failed step: ${items.join('; ')}`, MAX_AUTO_FAILURE_SUMMARY_CHARS);
  } catch {
    return undefined;
  }
}

export async function dispatchNotification(env = process.env, fetcher = fetch) {
  const event = validateEvent((env.NOTIFY_EVENT ?? '').trim());
  const status = validateStatus((env.NOTIFY_STATUS ?? '').trim());
  const product = (env.NOTIFY_PRODUCT ?? '').trim();
  if (!product) throw new Error('notify-release product is required');

  const batchResultPath =
    (env.NOTIFY_BATCH_RESULT_PATH ?? '').trim() ||
    (event === 'public-promote' ? '.promotion/batch/batch-result.json' : '');
  const batchStats = batchResultPath ? await readBatchStats(batchResultPath) : undefined;

  const receiptPath =
    (env.NOTIFY_RECEIPT_PATH ?? '').trim() ||
    (event === 'insider-publish' ? '.release/receipt/insider-receipt.json' : '');
  const receiptSummary = receiptPath ? await readReceiptSummary(receiptPath) : undefined;

  const rawCount = (env.NOTIFY_PACKAGE_COUNT ?? '').trim();
  const parsedCount = rawCount ? Number(rawCount) : undefined;
  const packageCount =
    parsedCount !== undefined && Number.isInteger(parsedCount) && parsedCount >= 0
      ? parsedCount
      : receiptSummary?.packageCount;

  const version = (env.NOTIFY_VERSION ?? '').trim() || receiptSummary?.version || undefined;

  const explicitSummary = (env.NOTIFY_SUMMARY ?? '').trim() || undefined;
  const summary =
    explicitSummary ||
    (status === 'failure' ? await resolveFailureSummary(env, fetcher) : undefined);

  const payload = {
    event,
    status,
    product,
    version,
    channel: (env.NOTIFY_CHANNEL ?? '').trim() || undefined,
    packageCount,
    batchStats,
    summary,
    reportBaseUrl: (env.NOTIFY_REPORT_BASE_URL ?? 'https://insider-npm-registry.univer.work').trim() || undefined,
    runUrl: (env.NOTIFY_RUN_URL ?? '').trim() || undefined,
    actor: (env.NOTIFY_ACTOR ?? '').trim() || undefined,
  };
  const markdown = formatWeComMarkdown(payload);

  const wecomKey =
    event === 'public-promote'
      ? (env.WECOM_PUBLIC_WEBHOOK_KEY ?? '').trim() || (env.WECOM_WEBHOOK_KEY ?? '').trim()
      : (env.WECOM_INSIDER_WEBHOOK_KEY ?? '').trim() || (env.WECOM_WEBHOOK_KEY ?? '').trim();

  if (wecomKey) {
    console.warn(
      '::warning::Passing wecom-*-webhook-key in business workflows is deprecated; remove it and grant id-token: write to route release events centrally.',
    );
    await sendWeComMarkdown(wecomKey, markdown, fetcher);
    return { sent: true, mode: 'direct-wecom', markdown };
  }

  if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    const endpoint = (env.NOTIFY_EVENTS_ENDPOINT ?? DEFAULT_EVENTS_ENDPOINT).trim() || DEFAULT_EVENTS_ENDPOINT;
    const result = await sendCentralReleaseEvent(endpoint, payload, env, fetcher);
    return { sent: result?.delivered === true, mode: 'central-oidc', result, markdown };
  }

  console.warn('::warning::notify-release skipped: grant id-token: write for central OIDC routing (or provide a webhook secret)');
  return { sent: false, mode: 'skipped', markdown };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await dispatchNotification();
}
