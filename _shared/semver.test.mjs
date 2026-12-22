import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareSemVer,
  deriveCandidateDistTag,
  normalizePromotableVersion,
  normalizeReleaseBranchDistTag,
  parseSemVer,
  validateVersion,
} from './semver.mjs';

test('validateVersion and parseSemVer enforce exact SemVer 2.0.0', () => {
  assert.equal(validateVersion('1.2.3'), '1.2.3');
  assert.equal(validateVersion('1.2.3-rc.1+build.4'), '1.2.3-rc.1+build.4');
  assert.throws(() => validateVersion('v1.2.3'));
  assert.throws(() => validateVersion('1.2'));

  assert.deepEqual(parseSemVer('^1.2.3-beta.2', { stripPrefix: true }), {
    raw: '1.2.3-beta.2',
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: ['beta', '2'],
    build: '',
  });
});

test('compareSemVer follows SemVer precedence for stable and prerelease versions', () => {
  assert.equal(compareSemVer('1.2.3', '1.2.3'), 0);
  assert.equal(compareSemVer('1.2.3', '1.2.3-rc.1'), 1);
  assert.equal(compareSemVer('1.2.3-alpha.2', '1.2.3-alpha.10'), -1);
  assert.equal(compareSemVer('1.2.3-alpha.1', '1.2.3-beta.1'), -1);
});

test('normalizePromotableVersion and deriveCandidateDistTag handle main, release/*, and prereleases', () => {
  assert.equal(normalizePromotableVersion('v1.7.0-rc.1'), '1.7.0-rc.1');
  assert.equal(normalizePromotableVersion('1.7.0-alpha.0'), '1.7.0-alpha.0');
  assert.equal(normalizePromotableVersion('1.7.0-rc.20261222'), '1.7.0-rc.20261222');
  assert.throws(() => normalizePromotableVersion('1.7.0-insiders.1'), /Promotable version/);
  assert.throws(() => normalizePromotableVersion('1.7.0-alpha.1-insiders.1'), /Promotable version/);
  assert.throws(() => normalizePromotableVersion('1.7.0-alpha.1-dev.1'), /Promotable version/);
  assert.throws(() => normalizePromotableVersion('1.7.0-alpha.01'), /exact SemVer/);
  assert.throws(() => normalizePromotableVersion('1.6.3-fix-1'), /Promotable version/);
  assert.throws(() => normalizePromotableVersion('1.7.0-alpha.2-fix.1'), /Promotable version/);
  assert.equal(normalizeReleaseBranchDistTag('refs/heads/release/core/0.15'), 'release-core-0.15');
  assert.equal(deriveCandidateDistTag({ version: '1.7.0', ref: 'refs/heads/main' }), 'latest');
  assert.equal(deriveCandidateDistTag({ version: '1.7.0', ref: 'refs/heads/release/0.15' }), 'release-0.15');
  assert.equal(deriveCandidateDistTag({ version: '1.7.0-beta.2', ref: 'refs/heads/main' }), 'beta');
});
