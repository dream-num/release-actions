import assert from 'node:assert/strict';
import test from 'node:test';
import { detectChangedTargets, globToRegExp, matchesAnyGlob, parseChangedFilesInput } from './engine.mjs';

const SAMPLE_CONFIG = {
  schemaVersion: 1,
  unmatchedPolicy: 'ignore',
  globalPaths: ['Cargo.toml', 'Cargo.lock', '.cargo/**', 'rust-toolchain*'],
  coupledGroups: [['office_binding', 'pdf_binding']],
  targets: {
    formula_binding: {
      paths: ['crates/univer-formula/**'],
    },
    office_binding: {
      paths: ['crates/univer-exchange-rust/**', 'crates/univer-formula/src/**'],
    },
    pdf_binding: {
      paths: ['packages/exchange-pdf-node-binding/**', 'crates/univer-license/**'],
    },
  },
};

function makeFakeGit(commits, diffs) {
  return {
    resolveCommit(ref) {
      return commits[ref] ?? null;
    },
    isAncestor(baseSha, headSha) {
      return Boolean(diffs[`${baseSha}..${headSha}`]);
    },
    diffFiles(baseSha, headSha) {
      return diffs[`${baseSha}..${headSha}`] ?? [];
    },
  };
}

test('globToRegExp handles **, *, ? and nested paths', () => {
  assert.equal(matchesAnyGlob('crates/univer-formula/src/lib.rs', ['crates/univer-formula/**']), true);
  assert.equal(matchesAnyGlob('crates/univer-formula/Cargo.toml', ['crates/univer-formula/**']), true);
  assert.equal(matchesAnyGlob('rust-toolchain.toml', ['rust-toolchain*']), true);
  assert.equal(matchesAnyGlob('docs/readme.md', ['crates/**']), false);
  assert.ok(globToRegExp('a/**/b.txt').test('a/b.txt'));
  assert.ok(globToRegExp('a/**/b.txt').test('a/x/y/b.txt'));
});

test('per-target bases detect only actually changed target and propagate coupledGroups', () => {
  const git = makeFakeGit(
    { HEAD: 'aaaa', sha1: '1111', sha2: '2222', sha3: '3333' },
    {
      '1111..aaaa': ['docs/notes.md'],
      '2222..aaaa': ['crates/univer-exchange-rust/xlsx/src/lib.rs'],
      '3333..aaaa': ['README.md'],
    },
  );
  const res = detectChangedTargets({
    config: SAMPLE_CONFIG,
    headRef: 'HEAD',
    targetBases: {
      formula_binding: 'sha1',
      office_binding: 'sha2',
      pdf_binding: 'sha3',
    },
    gitResolver: git,
  });

  assert.equal(res.targets.formula_binding.changed, false);
  assert.equal(res.targets.formula_binding.reason, 'unchanged');
  assert.equal(res.targets.office_binding.changed, true);
  assert.equal(res.targets.office_binding.reason, 'target-path');
  assert.equal(res.targets.pdf_binding.changed, true);
  assert.equal(res.targets.pdf_binding.reason, 'coupled-with:office_binding');
  assert.deepEqual(res.changedTargets, ['office_binding', 'pdf_binding']);
  assert.equal(res.anyChanged, true);
});

test('missing or non-ancestor base fails safe to changed=true', () => {
  const git = makeFakeGit(
    { HEAD: 'aaaa', sha_ok: '1111', sha_orphan: '9999' },
    { '1111..aaaa': ['README.md'] },
  );
  const res = detectChangedTargets({
    config: SAMPLE_CONFIG,
    headRef: 'HEAD',
    targetBases: {
      formula_binding: '',
      office_binding: 'sha_ok',
      pdf_binding: 'sha_orphan',
    },
    gitResolver: git,
  });

  assert.equal(res.targets.formula_binding.changed, true);
  assert.equal(res.targets.formula_binding.reason, 'base-missing');
  assert.equal(res.targets.pdf_binding.changed, true);
  assert.equal(res.targets.pdf_binding.reason, 'base-not-ancestor');
  // office_binding is coupled with pdf_binding
  assert.equal(res.targets.office_binding.changed, true);
  assert.equal(res.targets.office_binding.reason, 'coupled-with:pdf_binding');
});

test('globalPaths trigger all targets', () => {
  const res = detectChangedTargets({
    config: SAMPLE_CONFIG,
    changedFiles: ['Cargo.lock'],
  });
  assert.deepEqual(res.changedTargets, ['formula_binding', 'office_binding', 'pdf_binding']);
  assert.equal(res.targets.formula_binding.reason, 'global-path');
});

test('unmatchedPolicy fail-safe triggers targets on unknown files', () => {
  const res = detectChangedTargets({
    config: { ...SAMPLE_CONFIG, unmatchedPolicy: 'fail-safe', ignorePaths: ['docs/**'] },
    changedFiles: ['scripts/new-build-step.mjs'],
  });
  assert.equal(res.anyChanged, true);
  assert.equal(res.targets.formula_binding.reason, 'unmatched-fail-safe');

  const docsOnly = detectChangedTargets({
    config: { ...SAMPLE_CONFIG, unmatchedPolicy: 'fail-safe', ignorePaths: ['docs/**'] },
    changedFiles: ['docs/guide.md'],
  });
  assert.equal(docsOnly.anyChanged, false);
});

test('parseChangedFilesInput supports newline list and JSON array', () => {
  assert.deepEqual(parseChangedFilesInput('a/b.ts\n./c/d.ts\n'), ['a/b.ts', 'c/d.ts']);
  assert.deepEqual(parseChangedFilesInput('["/x/y.rs", "z.rs"]'), ['x/y.rs', 'z.rs']);
  assert.equal(parseChangedFilesInput('   '), null);
});
