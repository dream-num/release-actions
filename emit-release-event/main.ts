import { randomBytes } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { emitReleaseEvent } from './emit.ts';

function readInput(name: string): string {
  const envKey = `INPUT_${name.replace(/ /gu, '_').toUpperCase()}`;
  return (process.env[envKey] ?? '').trim();
}

async function setOutput(name: string, value: string): Promise<void> {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const delimiter = `ghadelimiter_${randomBytes(12).toString('hex')}`;
  await appendFile(outputPath, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, 'utf8');
}

async function main(): Promise<void> {
  const result = await emitReleaseEvent({
    event: readInput('event'),
    product: readInput('product'),
    version: readInput('version'),
    endpoint: readInput('endpoint') || undefined,
    tokenEndpoint: readInput('token-endpoint') || undefined,
    audience: readInput('audience') || undefined,
    sourceRunUrl: readInput('source-run-url') || undefined,
    commit: readInput('commit') || undefined,
    targetBranchOverride: readInput('target-branch-override') || undefined,
    skip: readInput('skip').toLowerCase() === 'true',
    onMaskSecret: (secret) => {
      console.log(`::add-mask::${secret}`);
    },
  });

  await setOutput('matched', String(result.matched));
  await setOutput('dispatched', String(result.dispatched));
  await setOutput('channel', result.channel);
  await setOutput('results-json', JSON.stringify(result.results));

  if (result.skipped) {
    console.log('emit-release-event: skipped (skip=true)');
    return;
  }

  console.log(
    `emit-release-event: matched=${result.matched} dispatched=${result.dispatched} channel=${result.channel}`,
  );
  for (const r of result.results) {
    console.log(
      `  - ${r.targetRepo}/${r.workflow}@${r.ref}: ${r.status}${r.runUrl ? ` (${r.runUrl})` : ''}${r.error ? ` — ${r.error}` : ''}`,
    );
  }
}

main().catch((err) => {
  console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
