import {access, glob, readdir, readFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';

const require = (ok, message) => { if (!ok) throw Error(message); };
const unitKeyPattern = /^[a-z][a-z0-9_]*$/u;

function normalizeRelDir(dir) {
  const cleaned = dir.trim().replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
  return cleaned === '' ? '.' : cleaned;
}

export function parsePnpmWorkspacePatterns(yamlText) {
  const patterns = [];
  let inPackages = false;
  for (const rawLine of String(yamlText ?? '').split(/\r?\n/u)) {
    const withoutComment = rawLine.replace(/\s+#.*$/u, '');
    if (!withoutComment.trim()) continue;
    if (!inPackages) {
      if (/^packages\s*:\s*$/u.test(withoutComment)) {
        inPackages = true;
      }
      continue;
    }
    // Stop when a new top-level key begins.
    if (/^[A-Za-z0-9_-]+\s*:/u.test(withoutComment)) {
      break;
    }
    const itemMatch = /^\s*-\s*(.+?)\s*$/u.exec(withoutComment);
    if (!itemMatch) continue;
    let value = itemMatch[1].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value) patterns.push(value);
  }
  return patterns;
}

async function expandManifestDirs(root, pattern) {
  const clean = pattern.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
  const manifestPattern = clean === '' || clean === '.' ? 'package.json' : `${clean}/package.json`;
  const dirs = [];
  for await (const match of glob(manifestPattern, {
    cwd: root,
    exclude: ['**/node_modules/**', '**/.git/**'],
  })) {
    const posix = match.replace(/\\/gu, '/');
    const dir = dirname(posix);
    dirs.push(dir === '.' ? '.' : dir);
  }
  return dirs;
}

export async function discoverWorkspacePackageDirs(root) {
  let workspaceText = null;
  for (const file of ['pnpm-workspace.yaml', 'pnpm-workspace.yml']) {
    try {
      workspaceText = await readFile(join(root, file), 'utf8');
      break;
    } catch {
      // Try next candidate.
    }
  }

  if (workspaceText !== null) {
    const patterns = parsePnpmWorkspacePatterns(workspaceText);
    const included = new Set();
    const excluded = new Set();
    for (const rawPattern of patterns) {
      if (rawPattern.startsWith('!')) {
        for (const dir of await expandManifestDirs(root, rawPattern.slice(1))) {
          excluded.add(dir);
        }
      } else {
        for (const dir of await expandManifestDirs(root, rawPattern)) {
          included.add(dir);
        }
      }
    }
    for (const dir of excluded) included.delete(dir);
    return [...included].sort();
  }

  // Fallback when no pnpm-workspace.yaml exists: check root package.json and packages/* if present.
  const fallback = new Set();
  try {
    await access(join(root, 'package.json'));
    fallback.add('.');
  } catch {
    // No root package.json.
  }
  const packagesRoot = join(root, 'packages');
  try {
    const entries = await readdir(packagesRoot, {withFileTypes: true});
    for (const entry of entries) {
      if (entry.isDirectory()) fallback.add(`packages/${entry.name}`);
    }
  } catch {
    // No packages/ directory.
  }
  return [...fallback].sort();
}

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
      const normalized = normalizeRelDir(dir);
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
  const candidateDirs = await discoverWorkspacePackageDirs(root);
  const unassigned = [];
  for (const rel of candidateDirs) {
    const pkgPath = rel === '.' ? join(root, 'package.json') : join(root, rel, 'package.json');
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
