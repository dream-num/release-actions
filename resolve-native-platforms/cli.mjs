// @ts-check
import { appendFileSync } from 'node:fs';
import { loadPlatformConfig, resolveNativePlatforms } from './engine.mjs';

function main() {
    const env = process.env;
    const config = loadPlatformConfig(env.INPUT_CONFIG || '');
    const groupsRaw = String(env.INPUT_GROUPS ?? '').trim();
    let groups = null;
    if (groupsRaw) {
        const parsed = JSON.parse(groupsRaw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('INPUT_GROUPS must be a JSON object mapping group names to booleans');
        }
        groups = parsed;
    }

    const result = resolveNativePlatforms({
        config,
        unit: env.INPUT_UNIT || '',
        platforms: env.INPUT_PLATFORMS || '',
        groups,
        npmTag: env.INPUT_NPM_TAG || '',
        bindingVersion: env.INPUT_BINDING_VERSION || '',
        sourceSha: env.INPUT_SOURCE_SHA || env.GITHUB_SHA || '',
        reuseNonMusl: String(env.INPUT_REUSE_NON_MUSL ?? '').toLowerCase() === 'true',
        skipLoaderPackage: String(env.INPUT_SKIP_LOADER_PACKAGE ?? '').toLowerCase() === 'true',
    });

    const out = env.GITHUB_OUTPUT;
    if (out) {
        const write = (k, v) => appendFileSync(out, `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}\n`, 'utf8');
        write('matrix', result.matrix);
        write('non_linux_matrix', result.nonLinuxMatrix);
        write('linux_targets', result.linuxTargets);
        write('selected_platforms', result.selectedPlatforms);
        write('has_linux', result.hasLinux ? 'true' : 'false');
        write('has_non_linux', result.hasNonLinux ? 'true' : 'false');
        write('has_macos', result.hasMacos ? 'true' : 'false');
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main();
