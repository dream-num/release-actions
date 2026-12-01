import {access, readdir, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';

const require = (ok, message) => { if (!ok) throw Error(message); };
const unitKeyPattern = /^[a-z][a-z0-9_]*$/u;

export async function loadReleaseUnits(root, configPath) {
  const absConfig = resolve(root, configPath);
  let raw;
  try {
    raw = JSON.parse(await readFile(absConfig, 'utf8'));
  } catch (err) {
    throw Error(`Failed to read release units config "${configPath}": ${err.message}`);
  }
  require(raw && typeof raw === 'object' && !Array.isArray(raw),
    `Release units config "${configPath}" must be a JSON object mapping unit_id -> packageDirs[]`);

  const entries = Object.entries(raw);
  require(entries.length >= 1 && entries.length <= 50,
    `Release units config "${configPath}" must define 1 to 50 units`);

  const units = [];
  const assigned = new Map();
  for (const [id, dirs] of entries) {
    require(unitKeyPattern.test(id),
      `Invalid release unit key "${id}" (expected lowercase snake_case, e.g. html_binding)`);
    require(Array.isArray(dirs) && dirs.length >= 1 && dirs.length <= 100,
      `Release unit "${id}" must map to a non-empty array of package directories`);
    const cleanDirs = [];
    for (const dir of dirs) {
      require(typeof dir === 'string' && dir.trim().length > 0 && !dir.startsWith('/') && !dir.includes('..'),
        `Invalid package directory "${dir}" in release unit "${id}"`);
      const normalized = dir.trim().replace(/\/+$/u, '');
      require(!assigned.has(normalized),
        `Package directory "${normalized}" is assigned to multiple units ("${assigned.get(normalized)}" and "${id}")`);
      assigned.set(normalized, id);
      cleanDirs.push(normalized);
    }
    units.push({
      id,
      name: id.replaceAll('_', '-'),
      tagPrefix: `${id.replaceAll('_', '-')}-v`,
      packages: cleanDirs,
    });
  }

  await verifyAllPublicPackagesAssigned(root, assigned);
  return units;
}

export async function verifyAllPublicPackagesAssigned(root, assignedMap) {
  const packagesRoot = join(root, 'packages');
  try {
    await access(packagesRoot);
  } catch {
    return;
  }
  const entries = await readdir(packagesRoot, {withFileTypes: true});
  const unassigned = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const rel = `packages/${entry.name}`;
    const pkgPath = join(packagesRoot, entry.name, 'package.json');
    let manifest;
    try {
      manifest = JSON.parse(await readFile(pkgPath, 'utf8'));
    } catch {
      continue;
    }
    if (manifest?.private === true) continue;
    if (!assignedMap.has(rel)) {
      unassigned.push(rel);
    }
  }
  require(unassigned.length === 0,
    `Unassigned public package(s) missing from release-units config: ${unassigned.sort().join(', ')} (assign them to a unit or mark "private": true)`);
}
