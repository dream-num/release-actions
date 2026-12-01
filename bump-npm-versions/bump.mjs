import {appendFile, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadReleaseUnits} from '../publish-npm-insider/units.mjs';

const require = (ok, message) => { if (!ok) throw Error(message); };
const stableSemver = /^(\d+)\.(\d+)\.(\d+)$/u;
const allowedCustomSemver = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/u;

export function normalizeBumpMode(raw) {
  const value = String(raw ?? 'unchanged').trim().toLowerCase();
  if (!value || value === 'unchanged') return 'unchanged';
  if (value === 'custom' || value.startsWith('custom ')) return 'custom';
  if (value === 'patch' || value.startsWith('patch ')) return 'patch';
  if (value === 'minor' || value.startsWith('minor ')) return 'minor';
  if (value === 'major' || value.startsWith('major ')) return 'major';
  throw Error(`Unsupported bump mode "${raw}" (expected unchanged, patch, minor, major, or custom)`);
}

export function computeNextVersion(currentVersions, mode, customVersion) {
  const unique = [...new Set(currentVersions)];
  if (mode === 'custom') {
    const target = String(customVersion ?? '').trim();
    require(allowedCustomSemver.test(target),
      `Invalid custom version "${target}" (expected X.Y.Z or X.Y.Z-(alpha|beta|rc).N)`);
    require(!(unique.length === 1 && unique[0] === target),
      `Target version "${target}" equals current version`);
    return target;
  }

  require(!String(customVersion ?? '').trim(),
    `Custom version "${customVersion}" was provided, but bump mode is "${mode}" (select "custom" to apply it)`);
  require(unique.length === 1,
    `Cannot auto-bump "${mode}" when unit packages have mismatched versions (${unique.join(', ')}); use "custom" to align them`);

  const match = stableSemver.exec(unique[0]);
  require(match,
    `Cannot auto-bump "${mode}" from prerelease version "${unique[0]}"; use "custom" to specify the exact next version`);

  const [major, minor, patch] = match.slice(1).map(Number);
  if (mode === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (mode === 'minor') return `${major}.${minor + 1}.0`;
  if (mode === 'major') return `${major + 1}.0.0`;
  throw Error(`Unexpected bump mode "${mode}"`);
}

export async function bumpConfiguredUnits({
  configPath,
  rawInputs,
  workingDirectory = '.',
}) {
  const root = resolve(workingDirectory);
  const units = await loadReleaseUnits(root, configPath);
  const inputs = typeof rawInputs === 'string' ? JSON.parse(rawInputs) : rawInputs;
  require(inputs && typeof inputs === 'object' && !Array.isArray(inputs),
    'inputs must be a JSON object');

  const changed = [];
  for (const unit of units) {
    const mode = normalizeBumpMode(inputs[unit.id]);
    const custom = String(inputs[`${unit.id}_custom`] ?? '').trim();
    if (mode === 'unchanged') {
      require(!custom,
        `Unit "${unit.id}" has custom version "${custom}" set, but bump mode is "unchanged" (select "custom" to apply it)`);
      continue;
    }

    const manifests = [];
    for (const dir of unit.packages) {
      const pkgPath = join(root, dir, 'package.json');
      const manifest = JSON.parse(await readFile(pkgPath, 'utf8'));
      require(manifest?.version, `${dir}/package.json is missing "version"`);
      manifests.push({dir, pkgPath, manifest});
    }

    const currentVersions = manifests.map(item => String(item.manifest.version));
    const nextVersion = computeNextVersion(currentVersions, mode, custom);

    for (const item of manifests) {
      item.manifest.version = nextVersion;
      await writeFile(item.pkgPath, `${JSON.stringify(item.manifest, null, 2)}\n`, 'utf8');
    }

    const uniqueFrom = [...new Set(currentVersions)];
    changed.push({
      id: unit.id,
      name: unit.name,
      from: uniqueFrom.length === 1 ? uniqueFrom[0] : uniqueFrom.join('/'),
      to: nextVersion,
      packages: manifests.map(item => item.manifest.name ?? item.dir),
    });
  }

  require(changed.length > 0, 'Select at least one release unit to bump (all units are "unchanged")');
  const summary = changed.map(c => `${c.name} -> ${c.to}`).join(', ');
  return {changed, summary};
}

async function runCli() {
  const {changed, summary} = await bumpConfiguredUnits({
    configPath: process.env.BUMP_CONFIG,
    rawInputs: process.env.BUMP_INPUTS,
    workingDirectory: process.env.BUMP_WORKDIR || '.',
  });

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `summary=${summary}\nchanged=${JSON.stringify(changed)}\n`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = changed.map(c => `| \`${c.name}\` | \`${c.from}\` | \`${c.to}\` | ${c.packages.map(p => `\`${p}\``).join(', ')} |`);
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      [
        '### Version Bump',
        '',
        '| Unit | From | To | Packages |',
        '| --- | --- | --- | --- |',
        ...rows,
        '',
      ].join('\n'),
    );
  }
  console.log(`Bumped: ${summary}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runCli().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
