import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRepoHygiene } from './check-repo-hygiene.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('release-actions repository passes repo hygiene guard', () => {
  const res = checkRepoHygiene({ repoRoot: REPO_ROOT });
  assert.equal(res.ok, true, `Unexpected hygiene violations: ${res.violations.join('; ')}`);
  assert.ok(res.filesChecked > 0);
});

test('checkRepoHygiene flags node_modules, binary extensions, NUL bytes, and size caps', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-hygiene-'));
  try {
    fs.mkdirSync(path.join(tmp, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'pkg', 'index.js'), 'export {};\n');
    fs.writeFileSync(path.join(tmp, 'tool.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    fs.writeFileSync(path.join(tmp, 'sneaky.txt'), Buffer.from([0x61, 0x00, 0x62]));
    fs.writeFileSync(path.join(tmp, 'big.txt'), 'a'.repeat(3000));

    const res = checkRepoHygiene({
      repoRoot: tmp,
      maxFileBytes: 1024,
      maxTotalBytes: 2048,
      trackedFiles: ['node_modules/pkg/index.js', 'tool.wasm', 'sneaky.txt', 'big.txt'],
    });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.includes('tracked node_modules')));
    assert.ok(res.violations.some((v) => v.includes('forbidden binary extension')));
    assert.ok(res.violations.some((v) => v.includes('NUL bytes')));
    assert.ok(res.violations.some((v) => v.includes('exceeds 1 KiB cap')));
    assert.ok(res.violations.some((v) => v.includes('total tracked size')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
