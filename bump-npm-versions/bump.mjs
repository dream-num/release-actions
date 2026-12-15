import {appendFile, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {commitAndDirectPush, commitAndPushBranch, mergePullRequest, upsertPullRequest} from '../_shared/git-pr.mjs';
import {ALLOWED_RELEASE_SEMVER_RE, STABLE_SEMVER_RE} from '../_shared/semver.mjs';
import {discoverWorkspacePackageDirs, loadReleaseUnits} from './units.mjs';

const require = (ok, message) => { if (!ok) throw Error(message); };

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
    require(ALLOWED_RELEASE_SEMVER_RE.test(target),
      `Invalid custom version "${target}" (expected X.Y.Z or X.Y.Z-(alpha|beta|rc).N)`);
    require(!(unique.length === 1 && unique[0] === target),
      `Target version "${target}" equals current version`);
    return target;
  }

  require(!String(customVersion ?? '').trim(),
    `Custom version "${customVersion}" was provided, but bump mode is "${mode}" (select "custom" to apply it)`);
  require(unique.length === 1,
    `Cannot auto-bump "${mode}" when unit packages have mismatched versions (${unique.join(', ')}); use "custom" to align them`);

  const match = STABLE_SEMVER_RE.exec(unique[0]);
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
  const modifiedFiles = [];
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
      modifiedFiles.push(item.dir === '.' ? 'package.json' : join(item.dir, 'package.json'));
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
  const uniqueTargets = [...new Set(changed.map(c => c.to))];
  return {changed, summary, version: uniqueTargets.length === 1 ? uniqueTargets[0] : '', modifiedFiles};
}

export async function bumpWorkspaceVersion({
  version,
  workingDirectory = '.',
}) {
  const root = resolve(workingDirectory);
  const raw = String(version ?? '').trim();
  const target = /^v[0-9]/u.test(raw) ? raw.slice(1) : raw;
  require(ALLOWED_RELEASE_SEMVER_RE.test(target),
    `Invalid target version "${raw}" (expected X.Y.Z or X.Y.Z-(alpha|beta|rc).N)`);

  const candidateDirs = await discoverWorkspacePackageDirs(root);
  const manifests = [];
  for (const rel of candidateDirs) {
    const pkgPath = rel === '.' ? join(root, 'package.json') : join(root, rel, 'package.json');
    let manifest;
    try {
      manifest = JSON.parse(await readFile(pkgPath, 'utf8'));
    } catch {
      continue;
    }
    if (manifest?.private === true) continue;
    require(manifest?.version, `${rel}/package.json is missing "version"`);
    manifests.push({dir: rel, pkgPath, manifest});
  }

  require(manifests.length > 0, 'No non-private workspace packages found to bump');
  const currentVersions = manifests.map(item => String(item.manifest.version));
  const uniqueFrom = [...new Set(currentVersions)];
  require(!(uniqueFrom.length === 1 && uniqueFrom[0] === target),
    `Target version "${target}" equals current version`);

  const modifiedFiles = [];
  for (const item of manifests) {
    item.manifest.version = target;
    await writeFile(item.pkgPath, `${JSON.stringify(item.manifest, null, 2)}\n`, 'utf8');
    modifiedFiles.push(item.dir === '.' ? 'package.json' : join(item.dir, 'package.json'));
  }

  const changed = [
    {
      id: 'workspace',
      name: 'workspace',
      from: uniqueFrom.length === 1 ? uniqueFrom[0] : uniqueFrom.join('/'),
      to: target,
      packages: manifests.map(item => item.manifest.name ?? item.dir),
    },
  ];
  return {changed, summary: `workspace -> ${target}`, version: target, modifiedFiles};
}

export async function runBump({
  configPath = '',
  rawInputs = '',
  version = '',
  workingDirectory = '.',
  createPr = false,
  deliveryMode = 'pr',
  branch = 'automation/bump-release-version',
  base = 'main',
  env = process.env,
  exec,
}) {
  const normalizedDeliveryMode = String(deliveryMode ?? 'pr').trim() || 'pr';
  require(
    normalizedDeliveryMode === 'pr' || normalizedDeliveryMode === 'direct-push',
    `Unsupported delivery-mode "${deliveryMode}" (expected "pr" or "direct-push")`,
  );
  require(
    !(normalizedDeliveryMode === 'direct-push' && !createPr),
    'delivery-mode "direct-push" cannot be combined with create-pr: false',
  );

  const trimmedVersion = String(version ?? '').trim();
  const trimmedConfig = String(configPath ?? '').trim();
  const trimmedInputs = typeof rawInputs === 'string' ? rawInputs.trim() : rawInputs;

  let result;
  if (trimmedVersion) {
    require(
      !trimmedConfig && (!trimmedInputs || trimmedInputs === '{}'),
      'Cannot combine "version" with "config" or "inputs" (use either fixed-version workspace mode or multi-unit config mode)',
    );
    result = await bumpWorkspaceVersion({version: trimmedVersion, workingDirectory});
  } else {
    require(
      trimmedConfig && trimmedInputs,
      'Provide either "version" (for repo-wide workspace bump) or both "config" and "inputs" (for multi-unit bump)',
    );
    result = await bumpConfiguredUnits({
      configPath: trimmedConfig,
      rawInputs: trimmedInputs,
      workingDirectory,
    });
  }

  let prUrl = '';
  let commit = '';
  if (createPr) {
    const cwd = resolve(workingDirectory);
    const title = `chore(release): bump ${result.summary}`;
    if (normalizedDeliveryMode === 'direct-push') {
      ({commit} = commitAndDirectPush({
        base,
        message: title,
        files: result.modifiedFiles,
        cwd,
        env,
        exec,
      }));
      console.log(`Direct-pushed commit: ${commit}`);
    } else {
      const body = `Automated version bump: ${result.summary}.`;
      commitAndPushBranch({
        branch,
        message: title,
        cwd,
        env,
        exec,
      });
      prUrl = upsertPullRequest({
        base,
        head: branch,
        title,
        body,
        cwd,
        env,
        exec,
      });
      console.log(`PR: ${prUrl}`);
      mergePullRequest({
        prUrl,
        mode: 'auto-squash',
        deleteBranch: true,
        bestEffort: true,
        cwd,
        env,
        exec,
      });
    }
  }

  return {
    changed: result.changed,
    summary: result.summary,
    version: result.version,
    prUrl,
    commit,
  };
}

async function runCli() {
  const {changed, summary, version, prUrl, commit} = await runBump({
    configPath: process.env.BUMP_CONFIG || '',
    rawInputs: process.env.BUMP_INPUTS || '',
    version: process.env.BUMP_VERSION || '',
    workingDirectory: process.env.BUMP_WORKDIR || '.',
    createPr: process.env.BUMP_CREATE_PR === 'true',
    deliveryMode: process.env.BUMP_DELIVERY_MODE || 'pr',
    branch: process.env.BUMP_BRANCH || 'automation/bump-release-version',
    base: process.env.BUMP_BASE || 'main',
    env: process.env,
  });

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `summary=${summary}\nchanged=${JSON.stringify(changed)}\nversion=${version}\npr_url=${prUrl}\ncommit=${commit}\n`,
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
