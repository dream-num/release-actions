import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, relative, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {INSIDER, validatePackageName, validateVersion} from '../promote-npm/engine.mjs';
import {loadReleaseUnits} from './units.mjs';

const require = (ok, message) => { if (!ok) throw Error(message); };
const shaPattern = /^[a-f0-9]{40}$/u;
const repoPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u;
const safePositiveInt = value => Number.isSafeInteger(value) && value > 0;

export function parsePackageDirs(raw) {
  require(typeof raw === 'string', 'packages input is required');
  const dirs = raw.split(/[\n,]+/u).map(s => s.trim()).filter(Boolean);
  require(dirs.length >= 1 && dirs.length <= 100, 'Provide 1 to 100 package directories');
  const unique = new Set();
  for (const dir of dirs) {
    require(!dir.startsWith('/') && !dir.includes('..') && !dir.includes('\0'),
      `Package directory must be a clean relative path: ${dir}`);
    require(!unique.has(dir), `Duplicate package directory: ${dir}`);
    unique.add(dir);
  }
  return dirs;
}

export function resolveChannelAndDistTag({channel, version, ref}) {
  validateVersion(version);
  require(typeof ref === 'string' && /^refs\/heads\/[A-Za-z0-9_./-]+$/u.test(ref),
    `Release must run from a Git branch ref; got ${ref ?? '<empty>'}`);
  if (channel === 'candidate') {
    require(ref === 'refs/heads/main' || ref.startsWith('refs/heads/release/'),
      `candidate releases must run from refs/heads/main or refs/heads/release/*; got ${ref}`);
    if (/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(version)) {
      return {mode: 'assert', distTag: 'latest'};
    }
    const pre = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(rc|beta|alpha)\.[0-9A-Za-z.-]+$/u.exec(version);
    require(pre, `Invalid candidate version "${version}": expected X.Y.Z or X.Y.Z-(rc|beta|alpha).<suffix>`);
    return {mode: 'assert', distTag: pre[4]};
  }
  if (channel === 'insiders') {
    require(ref === 'refs/heads/main', `insiders snapshots must run from refs/heads/main; got ${ref}`);
    require(/-insiders(?:\.[0-9A-Za-z.-]+)?$/u.test(version),
      `insiders channel requires a -insiders.<suffix> SemVer; got ${version}`);
    return {mode: 'override', distTag: 'insiders'};
  }
  if (channel === 'dev') {
    require(ref !== 'refs/heads/main', 'dev snapshots must run from a feature branch, not refs/heads/main');
    require(/-dev(?:\.[0-9A-Za-z.-]+)?$/u.test(version),
      `dev channel requires a -dev.<suffix> SemVer; got ${version}`);
    return {mode: 'override', distTag: 'dev'};
  }
  throw Error(`Unsupported channel "${channel}": expected candidate, insiders, or dev`);
}

function defaultExec(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw Error(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 600);
    throw Error(`${command} ${args[0] ?? ''} failed with exit code ${result.status}${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout ?? '';
}

export async function publishInsiderBatch({
  packageDirs,
  channel,
  version,
  workingDirectory = '.',
  token,
  repo,
  runId,
  attempt,
  ref,
  commit,
}, {exec = defaultExec} = {}) {
  const root = resolve(workingDirectory);
  const dirs = Array.isArray(packageDirs) ? packageDirs : parsePackageDirs(packageDirs);
  const {mode, distTag} = resolveChannelAndDistTag({channel, version, ref});
  require(typeof token === 'string' && token.trim().length > 0, 'INSIDER_TOKEN is required');
  require(typeof repo === 'string' && repoPattern.test(repo), 'Invalid GITHUB_REPOSITORY');
  const numericRunId = Number(runId);
  const numericAttempt = Number(attempt);
  require(safePositiveInt(numericRunId) && safePositiveInt(numericAttempt), 'Invalid GitHub run ID or attempt');
  require(typeof commit === 'string' && shaPattern.test(commit), 'Invalid GITHUB_SHA');

  const originals = [];
  const pkgEntries = [];
  const seenNames = new Set();

  for (const dir of dirs) {
    const absDir = resolve(root, dir);
    const rel = relative(root, absDir);
    require(rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`), `Package directory escapes workspace: ${dir}`);
    const manifestPath = join(absDir, 'package.json');
    const raw = await readFile(manifestPath, 'utf8');
    let manifest;
    try { manifest = JSON.parse(raw); } catch { throw Error(`Invalid package.json in ${dir}`); }
    require(manifest && typeof manifest === 'object' && !Array.isArray(manifest), `Invalid package.json in ${dir}`);
    require(manifest.private !== true, `Cannot publish private package in ${dir}`);
    validatePackageName(manifest.name);
    require(!seenNames.has(manifest.name), `Duplicate package name: ${manifest.name}`);
    seenNames.add(manifest.name);

    if (mode === 'assert') {
      require(manifest.version === version,
        `Version mismatch in ${dir} (${manifest.name}): package.json has "${manifest.version}", expected "${version}"`);
    } else {
      originals.push({manifestPath, raw});
    }
    pkgEntries.push({dir, absDir, manifestPath, manifest, name: manifest.name});
  }

  const workTmp = await mkdtemp(join(tmpdir(), 'publish-npm-insider-'));
  const tarballDir = join(workTmp, 'tarballs');
  const npmrcPath = join(workTmp, 'insider.npmrc');
  await mkdir(tarballDir, {recursive: true});

  try {
    if (mode === 'override') {
      for (const entry of pkgEntries) {
        const updated = {...entry.manifest, version};
        await writeFile(entry.manifestPath, JSON.stringify(updated, null, 2) + '\n', 'utf8');
      }
    }

    const packed = [];
    for (let i = 0; i < pkgEntries.length; i++) {
      const entry = pkgEntries[i];
      const pkgTmpDir = join(tarballDir, String(i));
      await mkdir(pkgTmpDir, {recursive: true});
      exec('pnpm', ['pack', '--pack-destination', pkgTmpDir], {cwd: entry.absDir, env: process.env});
      const files = (await readdir(pkgTmpDir)).filter(f => f.endsWith('.tgz'));
      require(files.length === 1, `Expected 1 tarball from pnpm pack in ${entry.dir}, found ${files.length}`);
      const tarballPath = join(pkgTmpDir, files[0]);
      const bytes = await readFile(tarballPath);
      require(bytes.length > 0, `Empty tarball produced for ${entry.name}`);
      const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
      packed.push({name: entry.name, version, integrity, tarballPath});
    }

    const registryHost = new URL(INSIDER).host;
    await writeFile(npmrcPath, `//${registryHost}/:_authToken=${token.trim()}\n`, {mode: 0o600});

    const publishEnv = {
      ...process.env,
      NPM_CONFIG_USERCONFIG: npmrcPath,
    };

    for (const item of packed) {
      exec('npm', [
        'publish',
        item.tarballPath,
        '--registry', INSIDER,
        '--tag', distTag,
        '--access', 'public',
        '--ignore-scripts',
      ], {cwd: root, env: publishEnv});
    }

    const receipt = {
      schema: 1,
      repo,
      runId: numericRunId,
      attempt: numericAttempt,
      ref,
      commit,
      packages: packed.map(({name, version: v, integrity}) => ({name, version: v, integrity})),
    };

    const receiptDir = join(root, '.release', 'receipt');
    await mkdir(receiptDir, {recursive: true});
    const receiptPath = join(receiptDir, 'insider-receipt.json');
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');

    return {receipt, receiptPath, distTag, version};
  } finally {
    for (const {manifestPath, raw} of originals) {
      await writeFile(manifestPath, raw, 'utf8');
    }
    await rm(workTmp, {recursive: true, force: true});
  }
}

export async function publishConfiguredUnits({
  configPath,
  inputsJson,
  channel: explicitChannel,
  workingDirectory = '.',
  token,
  repo,
  runId,
  attempt,
  ref,
  commit,
  now = new Date(),
}, {exec = defaultExec} = {}) {
  const root = resolve(workingDirectory);
  const units = await loadReleaseUnits(root, configPath);
  let inputs;
  try {
    inputs = typeof inputsJson === 'string' ? JSON.parse(inputsJson) : inputsJson;
  } catch (err) {
    throw Error(`Invalid inputs JSON: ${err.message}`);
  }
  require(inputs && typeof inputs === 'object' && !Array.isArray(inputs), 'inputs must be a JSON object');

  const channel = explicitChannel || inputs.channel;
  require(typeof channel === 'string' && channel.length > 0, 'channel is required');
  require(typeof commit === 'string' && shaPattern.test(commit), 'Invalid GITHUB_SHA');

  const shortSha = commit.slice(0, 7);
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/gu, '');

  if (channel === 'candidate') {
    for (const u of units) {
      const ov = String(inputs[`${u.id}_override`] ?? '').trim();
      require(!ov, `Version overrides are not allowed in candidate mode (${u.id}_override="${ov}")`);
    }
  }

  const selected = units.filter(u => inputs[u.id] === true || inputs[u.id] === 'true');
  require(selected.length > 0, 'Select at least one component to publish');

  const mergedPackages = [];
  const unitPlans = [];
  let lastDistTag = '';
  let lastVersion = '';

  for (const u of selected) {
    const primaryPkg = JSON.parse(await readFile(join(root, u.packages[0], 'package.json'), 'utf8'));
    const pkgVersion = primaryPkg.version;
    const baseMatch = /^(\d+\.\d+\.\d+)/u.exec(pkgVersion);
    require(baseMatch, `Invalid base SemVer in ${u.packages[0]}/package.json: ${pkgVersion}`);

    const override = String(inputs[`${u.id}_override`] ?? '').trim();
    let version;
    if (channel === 'candidate') {
      version = pkgVersion;
    } else if (override) {
      version = override;
    } else if (channel === 'insiders') {
      version = `${baseMatch[1]}-insiders.${dateStamp}-${shortSha}`;
    } else if (channel === 'dev') {
      version = `${baseMatch[1]}-dev.${dateStamp}-${shortSha}`;
    } else {
      throw Error(`Unsupported channel "${channel}"`);
    }

    const res = await publishInsiderBatch({
      packageDirs: u.packages,
      channel,
      version,
      workingDirectory: root,
      token,
      repo,
      runId,
      attempt,
      ref,
      commit,
    }, {exec});

    mergedPackages.push(...res.receipt.packages);
    unitPlans.push({name: u.name, version, distTag: res.distTag, packages: u.packages});
    lastDistTag = res.distTag;
    lastVersion = version;
  }

  const receipt = {
    schema: 1,
    repo,
    runId: Number(runId),
    attempt: Number(attempt),
    ref,
    commit,
    packages: mergedPackages,
  };
  const receiptDir = join(root, '.release', 'receipt');
  await mkdir(receiptDir, {recursive: true});
  const receiptPath = join(receiptDir, 'insider-receipt.json');
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');

  return {receipt, receiptPath, distTag: lastDistTag, version: lastVersion, channel, unitPlans};
}

export function topologicalSortTarballs(entries) {
  const byName = new Map(entries.map(e => [e.name, e]));
  const inDegree = new Map(entries.map(e => [e.name, 0]));
  const dependents = new Map(entries.map(e => [e.name, []]));

  for (const entry of entries) {
    const deps = new Set([
      ...Object.keys(entry.manifest.dependencies ?? {}),
      ...Object.keys(entry.manifest.peerDependencies ?? {}),
      ...Object.keys(entry.manifest.optionalDependencies ?? {}),
    ]);
    for (const dep of deps) {
      if (dep !== entry.name && byName.has(dep)) {
        dependents.get(dep).push(entry.name);
        inDegree.set(entry.name, inDegree.get(entry.name) + 1);
      }
    }
  }

  const ready = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([name]) => name)
    .sort();
  const ordered = [];

  while (ready.length > 0) {
    const name = ready.shift();
    ordered.push(byName.get(name));
    for (const next of dependents.get(name)) {
      const nextDeg = inDegree.get(next) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        ready.push(next);
        ready.sort();
      }
    }
  }

  // If a cycle exists, append remaining entries deterministically by name.
  if (ordered.length < entries.length) {
    const placed = new Set(ordered.map(e => e.name));
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!placed.has(entry.name)) ordered.push(entry);
    }
  }

  return ordered;
}

export function buildBatchPublishDocument({name, version, distTag, manifest, bytes, integrity}) {
  const unscoped = name.includes('/') ? name.split('/').pop() : name;
  const attachmentName = `${unscoped}-${version}.tgz`;
  const shasum = createHash('sha1').update(bytes).digest('hex');
  return {
    _id: name,
    name,
    'dist-tags': {[distTag]: version},
    versions: {
      [version]: {
        ...manifest,
        _id: `${name}@${version}`,
        name,
        version,
        dist: {
          integrity,
          shasum,
          tarball: `${INSIDER}${encodeURIComponent(name)}/-/${encodeURIComponent(attachmentName)}`,
        },
      },
    },
    _attachments: {
      [attachmentName]: {
        content_type: 'application/octet-stream',
        data: bytes.toString('base64'),
        length: bytes.byteLength,
      },
    },
  };
}

export async function publishPrepackedTarballs({
  tarballsDir,
  channel,
  version,
  workingDirectory = '.',
  token,
  repo,
  runId,
  attempt,
  ref,
  commit,
}, {exec = defaultExec, fetcher = fetch} = {}) {
  const root = resolve(workingDirectory);
  require(typeof tarballsDir === 'string' && tarballsDir.trim().length > 0, 'tarballs-dir is required');
  const trimmedDir = tarballsDir.trim();
  require(!trimmedDir.startsWith('/') && !trimmedDir.includes('..') && !trimmedDir.includes('\0'),
    `tarballs-dir must be a clean relative path: ${trimmedDir}`);
  const absTarballsDir = resolve(root, trimmedDir);
  const relDir = relative(root, absTarballsDir);
  require(relDir !== '' && relDir !== '..' && !relDir.startsWith(`..${sep}`),
    `tarballs-dir escapes workspace: ${trimmedDir}`);

  const {distTag} = resolveChannelAndDistTag({channel, version, ref});
  require(typeof token === 'string' && token.trim().length > 0, 'INSIDER_TOKEN is required');
  require(typeof repo === 'string' && repoPattern.test(repo), 'Invalid GITHUB_REPOSITORY');
  const numericRunId = Number(runId);
  const numericAttempt = Number(attempt);
  require(safePositiveInt(numericRunId) && safePositiveInt(numericAttempt), 'Invalid GitHub run ID or attempt');
  require(typeof commit === 'string' && shaPattern.test(commit), 'Invalid GITHUB_SHA');

  const files = (await readdir(absTarballsDir)).filter(f => f.endsWith('.tgz')).sort();
  require(files.length >= 1 && files.length <= 100,
    `Expected 1 to 100 .tgz files in ${trimmedDir}, found ${files.length}`);

  const seenNames = new Set();
  const inspected = [];
  for (const file of files) {
    const tarballPath = join(absTarballsDir, file);
    const bytes = await readFile(tarballPath);
    require(bytes.length > 0, `Empty tarball: ${file}`);
    const manifestRaw = exec('tar', ['-xOzf', tarballPath, 'package/package.json'], {cwd: root, env: process.env});
    let manifest;
    try { manifest = JSON.parse(manifestRaw); } catch { throw Error(`Invalid package/package.json in ${file}`); }
    require(manifest && typeof manifest === 'object' && !Array.isArray(manifest),
      `Invalid package/package.json in ${file}`);
    require(manifest.private !== true, `Cannot publish private package tarball: ${file}`);
    validatePackageName(manifest.name);
    require(!seenNames.has(manifest.name), `Duplicate package name in tarballs: ${manifest.name}`);
    seenNames.add(manifest.name);
    require(manifest.version === version,
      `Version mismatch in ${file} (${manifest.name}): tarball has "${manifest.version}", expected "${version}"`);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    inspected.push({name: manifest.name, version, integrity, tarballPath, manifest, bytes});
  }

  const ordered = topologicalSortTarballs(inspected);
  const documents = ordered.map(item =>
    buildBatchPublishDocument({
      name: item.name,
      version: item.version,
      distTag,
      manifest: item.manifest,
      bytes: item.bytes,
      integrity: item.integrity,
    }),
  );

  // Atomic batch publish via PUT /-/pnpm/v1/publish: commits the exact pre-packed
  // tarballs in a single OSS transaction so partial publication cannot occur and
  // stored SHA-512 integrity matches insider-receipt.json byte-for-byte.
  const response = await fetcher(`${INSIDER}-/pnpm/v1/publish`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token.trim()}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({packages: documents}),
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 600);
    throw Error(`Atomic batch publish failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }

  const receipt = {
    schema: 1,
    repo,
    runId: numericRunId,
    attempt: numericAttempt,
    ref,
    commit,
    packages: ordered.map(({name, version: v, integrity}) => ({name, version: v, integrity})),
  };

  const receiptDir = join(root, '.release', 'receipt');
  await mkdir(receiptDir, {recursive: true});
  const receiptPath = join(receiptDir, 'insider-receipt.json');
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');

  return {receipt, receiptPath, distTag, version, channel};
}

export async function resolvePublishToken(env = process.env, fetcher = fetch) {
  if (env.INSIDER_TOKEN && env.INSIDER_TOKEN.trim().length > 0) {
    if (env.GITHUB_ACTIONS === 'true') {
      console.warn(
        '::warning::INSIDER_TOKEN is deprecated in GitHub Actions; remove INSIDER_TOKEN and grant id-token: write to publish to insider-npm-registry via GitHub Actions OIDC.',
      );
    }
    return env.INSIDER_TOKEN.trim();
  }
  if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    const oidcUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    oidcUrl.searchParams.set('audience', new URL(INSIDER).origin);
    const res = await fetcher(oidcUrl.href, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
        accept: 'application/json; api-version=2.0',
      },
    });
    if (!res.ok) {
      throw Error(`GitHub Actions OIDC token request failed with HTTP ${res.status}`);
    }
    const body = await res.json();
    if (typeof body?.value !== 'string' || body.value.length === 0) {
      throw Error('GitHub Actions OIDC token response did not contain a token value');
    }
    return body.value;
  }
  throw Error('INSIDER_TOKEN or GitHub Actions OIDC (id-token: write) is required');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const useTarballsDir = Boolean(process.env.PUBLISH_TARBALLS_DIR && process.env.PUBLISH_TARBALLS_DIR.trim());
    const useConfig = Boolean(process.env.PUBLISH_CONFIG && process.env.PUBLISH_CONFIG.trim());
    require(!(useTarballsDir && useConfig), 'tarballs-dir cannot be combined with config');
    const resolvedToken = await resolvePublishToken(process.env);
    const result = useTarballsDir
      ? await publishPrepackedTarballs({
          tarballsDir: process.env.PUBLISH_TARBALLS_DIR.trim(),
          channel: process.env.PUBLISH_CHANNEL,
          version: process.env.PUBLISH_VERSION,
          workingDirectory: process.env.PUBLISH_WORKING_DIRECTORY || '.',
          token: resolvedToken,
          repo: process.env.GITHUB_REPOSITORY,
          runId: process.env.GITHUB_RUN_ID,
          attempt: process.env.GITHUB_RUN_ATTEMPT,
          ref: process.env.GITHUB_REF,
          commit: process.env.GITHUB_SHA,
        })
      : useConfig
      ? await publishConfiguredUnits({
          configPath: process.env.PUBLISH_CONFIG.trim(),
          inputsJson: process.env.PUBLISH_INPUTS,
          channel: process.env.PUBLISH_CHANNEL || undefined,
          workingDirectory: process.env.PUBLISH_WORKING_DIRECTORY || '.',
          token: resolvedToken,
          repo: process.env.GITHUB_REPOSITORY,
          runId: process.env.GITHUB_RUN_ID,
          attempt: process.env.GITHUB_RUN_ATTEMPT,
          ref: process.env.GITHUB_REF,
          commit: process.env.GITHUB_SHA,
        })
      : await publishInsiderBatch({
          packageDirs: process.env.PUBLISH_PACKAGES,
          channel: process.env.PUBLISH_CHANNEL,
          version: process.env.PUBLISH_VERSION,
          workingDirectory: process.env.PUBLISH_WORKING_DIRECTORY || '.',
          token: resolvedToken,
          repo: process.env.GITHUB_REPOSITORY,
          runId: process.env.GITHUB_RUN_ID,
          attempt: process.env.GITHUB_RUN_ATTEMPT,
          ref: process.env.GITHUB_REF,
          commit: process.env.GITHUB_SHA,
        });
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `receipt_path=${result.receiptPath}\ndist_tag=${result.distTag}\nversion=${result.version}\n`,
      );
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const channelLabel = result.channel ?? process.env.PUBLISH_CHANNEL;
      const rows = result.receipt.packages
        .map(p => `| \`${p.name}\` | \`${p.version}\` | \`${p.integrity.slice(0, 24)}...\` |`)
        .join('\n');
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `## Published to Insider NPM\n\n` +
        `- Channel: \`${channelLabel}\`\n` +
        `- Registry: \`${INSIDER}\`\n` +
        `- Commit: \`${result.receipt.commit}\`\n\n` +
        `| Package | Version | Integrity (SHA-512) |\n| :--- | :--- | :--- |\n${rows}\n`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
