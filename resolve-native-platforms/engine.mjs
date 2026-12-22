// @ts-check
import { readFileSync } from 'node:fs';

const NON_FORMAL_TAGS = new Set(['dev', 'insiders']);

/**
 * @typedef {{ id: string, platform?: string, os?: string | string[], target?: string, [key: string]: unknown }} TargetSpec
 * @typedef {{ targets: TargetSpec[], aliases?: Record<string, string>, groups?: Record<string, string[]> }} UnitSpec
 * @typedef {{ schemaVersion: number, profiles?: Record<string, string[]>, units: Record<string, UnitSpec> }} PlatformConfig
 */

/**
 * Load and validate a Schema 1 native platform manifest.
 * @param {string} configPath
 * @returns {PlatformConfig}
 */
export function loadPlatformConfig(configPath) {
    if (!configPath) throw new Error('config path is required');
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    if (raw?.schemaVersion !== 1 || !raw.units || typeof raw.units !== 'object') {
        throw new Error(`Invalid native platform config (${configPath}): expected schemaVersion=1 and units object`);
    }
    return raw;
}

/**
 * Parse comma/whitespace-separated platform tokens, expanding profiles and unit aliases.
 * @param {string} raw
 * @param {{ profiles?: Record<string, string[]>, aliases?: Record<string, string> }} [options]
 * @returns {string[]}
 */
export function parsePlatformList(raw, { profiles = {}, aliases = {} } = {}) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || trimmed.toLowerCase() === 'all') return [];
    const profileMap = new Map(Object.entries(profiles).map(([k, v]) => [k.toLowerCase(), v]));
    const seen = new Set();
    const list = [];
    for (const entry of trimmed.split(/[\s,]+/u)) {
        const value = entry.trim();
        if (!value) continue;
        const expanded = profileMap.get(value.toLowerCase()) ?? [value];
        for (const item of expanded) {
            const concrete = Object.hasOwn(aliases, item) ? aliases[item] : item;
            if (!seen.has(concrete)) {
                seen.add(concrete);
                list.push(concrete);
            }
        }
    }
    return list;
}

/**
 * Convert boolean group toggles (e.g. { linux_x64: true, macos: false }) into a platform list string.
 * @param {UnitSpec} unitSpec
 * @param {Record<string, boolean | string | undefined> | null | undefined} groupsInput
 * @returns {string}
 */
export function platformsFromGroups(unitSpec, groupsInput) {
    if (groupsInput === undefined || groupsInput === null) return '';
    if (typeof groupsInput !== 'object' || Array.isArray(groupsInput)) {
        throw new Error('groups must be a JSON object mapping group names to booleans');
    }
    const entries = Object.entries(groupsInput).filter(([, v]) => v !== undefined && v !== '');
    if (entries.length === 0) return '';
    const declared = unitSpec.groups ?? {};
    const parseBool = (key, v) => {
        if (typeof v === 'boolean') return v;
        const lower = String(v).trim().toLowerCase();
        if (lower === 'true') return true;
        if (lower === 'false') return false;
        throw new Error(`Invalid boolean value for platform group "${key}": ${JSON.stringify(v)}`);
    };

    let allOn = true;
    const selected = [];
    const seen = new Set();
    for (const [groupKey, rawVal] of entries) {
        if (!Object.hasOwn(declared, groupKey)) {
            throw new Error(`Unknown platform group "${groupKey}". Valid: ${Object.keys(declared).join(', ')}`);
        }
        if (parseBool(groupKey, rawVal)) {
            for (const id of declared[groupKey]) {
                if (!seen.has(id)) {
                    seen.add(id);
                    selected.push(id);
                }
            }
        } else {
            allOn = false;
        }
    }
    if (allOn && entries.length === Object.keys(declared).length) return '';
    if (selected.length === 0) {
        throw new Error('At least one platform group must be selected.');
    }
    return selected.join(',');
}

/**
 * Enforce that an insiders binding version's -<sha> suffix matches the dispatching commit.
 * @param {{ bindingVersion?: string, sourceSha?: string, npmTag?: string }} params
 */
export function assertInsidersVersionMatchesCommit({ bindingVersion = '', sourceSha = '', npmTag = '' }) {
    if (String(npmTag ?? '').trim() !== 'insiders') return;
    const version = String(bindingVersion ?? '').trim();
    if (!version) return;
    const match = /-([0-9a-f]{7,40})$/i.exec(version);
    if (!match) return;
    const sha = String(sourceSha ?? '').trim().toLowerCase();
    if (!sha) {
        throw new Error(`Insiders binding version "${version}" requires a non-empty sourceSha for commit verification.`);
    }
    const expectedPrefix = match[1].toLowerCase();
    if (!sha.startsWith(expectedPrefix)) {
        throw new Error(
            `Insiders binding version "${version}" encodes commit "${expectedPrefix}", but dispatching HEAD is "${sha.slice(0, 12)}". ` +
                'Do not backfill an older commit from a newer main; roll forward or checkout the matching commit.',
        );
    }
}

/**
 * Resolve build matrices for a unit from a declarative Schema 1 config.
 * @param {{
 *   config: PlatformConfig,
 *   unit: string,
 *   platforms?: string,
 *   groups?: Record<string, boolean | string | undefined> | null,
 *   npmTag?: string,
 *   bindingVersion?: string,
 *   sourceSha?: string,
 *   reuseNonMusl?: boolean,
 *   skipLoaderPackage?: boolean,
 * }} params
 */
export function resolveNativePlatforms({
    config,
    unit,
    platforms = '',
    groups = null,
    npmTag = '',
    bindingVersion = '',
    sourceSha = '',
    reuseNonMusl = false,
    skipLoaderPackage = false,
}) {
    if (!config?.units || !Object.hasOwn(config.units, unit)) {
        throw new Error(`Unknown native platform unit "${unit}". Valid: ${Object.keys(config?.units ?? {}).join(', ')}`);
    }
    const unitSpec = config.units[unit];
    if (!Array.isArray(unitSpec.targets) || unitSpec.targets.length === 0) {
        throw new Error(`Unit "${unit}" must define a non-empty targets array`);
    }

    const normalizedTag = String(npmTag ?? '').trim();
    assertInsidersVersionMatchesCommit({ bindingVersion, sourceSha, npmTag: normalizedTag });

    if (skipLoaderPackage && !NON_FORMAL_TAGS.has(normalizedTag)) {
        throw new Error(
            `skip-loader-package=true is only allowed for dev/insiders channels, got npmTag="${normalizedTag}". Formal releases must include the loader package and all platforms.`,
        );
    }

    const validIds = new Set();
    for (const t of unitSpec.targets) {
        if (typeof t?.id !== 'string' || !t.id.trim()) {
            throw new Error(`Unit "${unit}" contains a target with a missing or non-string id`);
        }
        if (validIds.has(t.id)) {
            throw new Error(`Unit "${unit}" defines duplicate target id "${t.id}"`);
        }
        validIds.add(t.id);
    }

    const effectiveRaw = String(platforms ?? '').trim() || platformsFromGroups(unitSpec, groups);
    const requested = parsePlatformList(effectiveRaw, {
        profiles: config.profiles ?? {},
        aliases: unitSpec.aliases ?? {},
    });

    if (requested.length > 0 && !NON_FORMAL_TAGS.has(normalizedTag)) {
        throw new Error(
            `Restricting platforms (${requested.join(', ')}) is only allowed for dev/insiders channels, got npmTag="${normalizedTag}". Formal releases must build all platforms.`,
        );
    }

    const unknown = requested.filter((id) => !validIds.has(id));
    if (unknown.length > 0) {
        throw new Error(`Unknown ${unit} platform(s): ${unknown.join(', ')}. Valid: ${[...validIds].join(', ')}`);
    }

    const selectedSet = requested.length > 0 ? new Set(requested) : validIds;
    const isLinux = (t) => t.platform === 'linux' || t.id.startsWith('linux-');
    const isDarwin = (t) => t.platform === 'darwin' || t.id.startsWith('darwin-');

    const selected = unitSpec.targets.filter((t) => {
        if (!selectedSet.has(t.id)) return false;
        if (reuseNonMusl) return isLinux(t) && t.id.endsWith('-musl');
        return true;
    });

    if (selected.length === 0) {
        throw new Error(
            `No targets matched for unit "${unit}" (platforms="${effectiveRaw}", reuseNonMusl=${reuseNonMusl}).`,
        );
    }

    const nonLinux = selected.filter((t) => !isLinux(t));
    const linux = selected.filter((t) => isLinux(t));
    const hasMacos = nonLinux.some((t) => isDarwin(t));

    return {
        unit,
        selectedPlatforms: selected.map((t) => t.id),
        matrix: { include: selected },
        nonLinuxMatrix: { include: nonLinux },
        linuxTargets: linux.map((t) => t.target ?? t.id),
        hasLinux: linux.length > 0,
        hasNonLinux: nonLinux.length > 0,
        hasMacos,
    };
}
