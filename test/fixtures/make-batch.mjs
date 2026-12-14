import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';

const base = process.env.FIXTURE_DIRECTORY;
const packages = [];
const version = '1.0.0-rc.1';
const tag = 'rc';
const repo = 'synthetic/sdk-fixture';
const commit = 'a'.repeat(40);
const runId = 4242;
const attempt = 1;

for (const [i, name] of ['@synthetic/cli-sdk', '@synthetic/collab-sdk'].entries()) {
  const dir = join(base, 'src' + i);
  await mkdir(join(dir, 'package'), { recursive: true });
  await writeFile(join(dir, 'package', 'package.json'), JSON.stringify({ name, version }));
  const file = join(base, 'pkg' + i + '.tgz');
  execFileSync('tar', ['-czf', file, '-C', dir, 'package']);
  const integrity = 'sha512-' + createHash('sha512').update(await readFile(file)).digest('base64');
  packages.push({ name, version, tag, integrity });
  if (i === 1) {
    await writeFile(join(dir, 'package', 'changed.txt'), 'Insider slot now points to different bytes');
    execFileSync('tar', ['-czf', join(base, 'pkg1-changed.tgz'), '-C', dir, 'package']);
  }
}

const receipt = {
  schema: 1,
  repo,
  runId,
  attempt,
  ref: 'refs/heads/main',
  commit,
  packages: packages.map(({ name, version: v, integrity }) => ({ name, version: v, integrity })),
};

const py = `
import io, sys, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("insider-receipt.json", sys.stdin.read())
sys.stdout.buffer.write(buf.getvalue())
`;
const zipRes = spawnSync('python3', ['-c', py], {
  input: JSON.stringify(receipt),
  maxBuffer: 1024 * 1024,
});
if (zipRes.status !== 0) throw Error('Failed to build fixture receipt ZIP');
await writeFile(join(base, 'receipt.zip'), zipRes.stdout);
await writeFile(join(base, 'entries.json'), JSON.stringify(packages));

const selection = {
  batchId: 'cross-repo-sdk-ci',
  packages: packages.map(({ name, version: v, tag: t }) => ({ name, version: v, tag: t })),
};
if (process.env.GITHUB_OUTPUT) {
  await writeFile(process.env.GITHUB_OUTPUT, 'selection=' + JSON.stringify(selection) + '\n');
}
