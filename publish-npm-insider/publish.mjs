import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, relative, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {INSIDER, validatePackageName, validateVersion} from '../promote-npm/engine.mjs';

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await publishInsiderBatch({
      packageDirs: process.env.PUBLISH_PACKAGES,
      channel: process.env.PUBLISH_CHANNEL,
      version: process.env.PUBLISH_VERSION,
      workingDirectory: process.env.PUBLISH_WORKING_DIRECTORY || '.',
      token: process.env.INSIDER_TOKEN,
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
      const rows = result.receipt.packages
        .map(p => `| \`${p.name}\` | \`${p.version}\` | \`${p.integrity.slice(0, 24)}...\` |`)
        .join('\n');
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `## Published to Insider NPM\n\n` +
        `- Channel: \`${process.env.PUBLISH_CHANNEL}\` (dist-tag: \`${result.distTag}\`)\n` +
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
