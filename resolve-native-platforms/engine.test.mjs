import assert from 'node:assert/strict';
import test from 'node:test';
import {
    assertInsidersVersionMatchesCommit,
    parsePlatformList,
    platformsFromGroups,
    resolveNativePlatforms,
} from './engine.mjs';

const SAMPLE_CONFIG = {
    schemaVersion: 1,
    profiles: {
        minimal: ['linux-x64-gnu'],
        tier1: ['linux-x64-gnu', 'win32-x64', 'darwin-arm64'],
    },
    units: {
        rust: {
            aliases: { 'win32-x64': 'win32-x64-msvc' },
            groups: {
                linux_x64: ['linux-x64-gnu', 'linux-x64-musl'],
                linux_arm64: ['linux-arm64-gnu', 'linux-arm64-musl'],
                macos: ['darwin-arm64', 'darwin-x64'],
                windows: ['win32-x64-msvc'],
            },
            targets: [
                { id: 'darwin-arm64', platform: 'darwin', os: 'macos-15', target: 'aarch64-apple-darwin' },
                { id: 'darwin-x64', platform: 'darwin', os: 'macos-15', target: 'x86_64-apple-darwin' },
                { id: 'win32-x64-msvc', platform: 'win32', os: ['spot-win', '16c32g'], target: 'x86_64-pc-windows-msvc' },
                { id: 'linux-x64-gnu', platform: 'linux', target: 'x86_64-unknown-linux-gnu' },
                { id: 'linux-arm64-gnu', platform: 'linux', target: 'aarch64-unknown-linux-gnu' },
                { id: 'linux-x64-musl', platform: 'linux', target: 'x86_64-unknown-linux-musl' },
                { id: 'linux-arm64-musl', platform: 'linux', target: 'aarch64-unknown-linux-musl' },
            ],
        },
        pdf: {
            aliases: { 'win32-x64': 'win32-x64-gnu' },
            groups: {
                linux_x64: ['linux-x64-gnu', 'linux-x64-musl'],
                linux_arm64: ['linux-arm64-gnu', 'linux-arm64-musl'],
                macos: ['darwin-arm64', 'darwin-x64'],
                windows: ['win32-x64-gnu'],
            },
            targets: [
                { id: 'linux-x64-gnu', platform: 'linux', triple: 'x86_64-unknown-linux-gnu' },
                { id: 'darwin-arm64', platform: 'darwin', triple: 'aarch64-apple-darwin' },
                { id: 'darwin-x64', platform: 'darwin', triple: 'x86_64-apple-darwin' },
                { id: 'win32-x64-gnu', platform: 'win32', triple: 'x86_64-pc-windows-gnu' },
            ],
        },
    },
};

test('formal releases reject platform subsetting and skip-loader-package', () => {
    assert.throws(
        () => resolveNativePlatforms({ config: SAMPLE_CONFIG, unit: 'rust', platforms: 'tier1', npmTag: 'latest' }),
        /only allowed for dev\/insiders/,
    );
    assert.throws(
        () => resolveNativePlatforms({ config: SAMPLE_CONFIG, unit: 'pdf', skipLoaderPackage: true, npmTag: 'alpha' }),
        /only allowed for dev\/insiders/,
    );
});

test('tier1 profile expands logical win32-x64 alias per unit', () => {
    const rust = resolveNativePlatforms({ config: SAMPLE_CONFIG, unit: 'rust', platforms: 'tier1', npmTag: 'insiders' });
    assert.deepEqual(rust.selectedPlatforms, ['darwin-arm64', 'win32-x64-msvc', 'linux-x64-gnu']);
    assert.deepEqual(rust.linuxTargets, ['x86_64-unknown-linux-gnu']);
    assert.equal(rust.nonLinuxMatrix.include.length, 2);
    assert.equal(rust.hasMacos, true);
    assert.equal(rust.hasLinux, true);

    const pdf = resolveNativePlatforms({ config: SAMPLE_CONFIG, unit: 'pdf', platforms: 'tier1', npmTag: 'insiders' });
    assert.deepEqual(pdf.selectedPlatforms, ['linux-x64-gnu', 'darwin-arm64', 'win32-x64-gnu']);
    assert.equal(pdf.matrix.include.length, 3);
    assert.equal(pdf.hasMacos, true);
});

test('groups resolve to subset or empty when all enabled, and reject all-false', () => {
    assert.equal(
        platformsFromGroups(SAMPLE_CONFIG.units.rust, {
            linux_x64: true,
            linux_arm64: true,
            macos: true,
            windows: true,
        }),
        '',
    );
    assert.equal(
        platformsFromGroups(SAMPLE_CONFIG.units.pdf, {
            linux_x64: false,
            linux_arm64: false,
            macos: false,
            windows: true,
        }),
        'win32-x64-gnu',
    );
    assert.throws(
        () => platformsFromGroups(SAMPLE_CONFIG.units.rust, { linux_x64: false, linux_arm64: false, macos: false, windows: false }),
        /At least one platform group/,
    );
});

test('reuse-non-musl filters to musl linux targets only', () => {
    const rust = resolveNativePlatforms({ config: SAMPLE_CONFIG, unit: 'rust', npmTag: 'latest', reuseNonMusl: true });
    assert.deepEqual(rust.selectedPlatforms, ['linux-x64-musl', 'linux-arm64-musl']);
    assert.equal(rust.hasNonLinux, false);
    assert.equal(rust.hasMacos, false);
});

test('assertInsidersVersionMatchesCommit enforces SHA suffix match on insiders', () => {
    assert.doesNotThrow(() =>
        assertInsidersVersionMatchesCommit({
            bindingVersion: '1.4.0-insiders.20261222-4facb4a',
            sourceSha: '4facb4abb88faaed3e4533aac66746457f8a9ef6',
            npmTag: 'insiders',
        }),
    );
    assert.throws(
        () =>
            assertInsidersVersionMatchesCommit({
                bindingVersion: '1.4.0-insiders.20261222-4facb4a',
                sourceSha: 'deadbeef00000000000000000000000000000000',
                npmTag: 'insiders',
            }),
        /encodes commit "4facb4a"/,
    );
});

test('parsePlatformList deduplicates and rejects unknown platform IDs', () => {
    assert.deepEqual(parsePlatformList('all'), []);
    assert.throws(
        () => resolveNativePlatforms({ config: SAMPLE_CONFIG, unit: 'rust', platforms: 'solaris-x64', npmTag: 'dev' }),
        /Unknown rust platform/,
    );
});
