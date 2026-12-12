import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function normalizeRepoPath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

export function globToRegExp(glob) {
  const normalized = normalizeRepoPath(glob);
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regex += '[^/]';
      i += 1;
    } else if ('\\^$+?.()|[]{}'.includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

export function matchesAnyGlob(filePath, globs = []) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized || !Array.isArray(globs) || globs.length === 0) return false;
  return globs.some((glob) => globToRegExp(glob).test(normalized));
}

export function parseConfig(raw) {
  const config = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!config || typeof config !== 'object' || config.schemaVersion !== 1) {
    throw new Error('detect-changed-targets config must be a JSON object with schemaVersion: 1');
  }
  if (!config.targets || typeof config.targets !== 'object' || Object.keys(config.targets).length === 0) {
    throw new Error('detect-changed-targets config must declare at least one target');
  }
  const unmatchedPolicy = config.unmatchedPolicy ?? 'ignore';
  if (unmatchedPolicy !== 'ignore' && unmatchedPolicy !== 'fail-safe') {
    throw new Error(`Unsupported unmatchedPolicy: ${unmatchedPolicy}`);
  }
  const globalPaths = Array.isArray(config.globalPaths) ? config.globalPaths : [];
  const ignorePaths = Array.isArray(config.ignorePaths) ? config.ignorePaths : [];
  const coupledGroups = Array.isArray(config.coupledGroups) ? config.coupledGroups : [];
  const targets = {};
  for (const [name, def] of Object.entries(config.targets)) {
    if (!def || typeof def !== 'object' || !Array.isArray(def.paths) || def.paths.length === 0) {
      throw new Error(`Target "${name}" must define a non-empty paths array`);
    }
    targets[name] = {
      paths: def.paths,
      ignore: Array.isArray(def.ignore) ? def.ignore : [],
    };
  }
  for (const group of coupledGroups) {
    if (!Array.isArray(group) || group.length < 2) {
      throw new Error('Each coupledGroups entry must be an array of at least 2 target names');
    }
    for (const member of group) {
      if (!targets[member]) {
        throw new Error(`coupledGroups references unknown target "${member}"`);
      }
    }
  }
  return {
    schemaVersion: 1,
    unmatchedPolicy,
    globalPaths,
    ignorePaths,
    coupledGroups,
    targets,
  };
}

export function loadConfigFile(configPath) {
  return parseConfig(readFileSync(configPath, 'utf8'));
}

export function parseChangedFilesInput(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new Error('changed-files JSON input must be an array of paths');
    }
    return parsed.map(normalizeRepoPath).filter(Boolean);
  }
  return trimmed
    .split(/\r?\n/u)
    .map(normalizeRepoPath)
    .filter(Boolean);
}

export function createGitDiffResolver(cwd = process.cwd()) {
  const git = (args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  return {
    resolveCommit(ref) {
      try {
        return git(['rev-parse', '--verify', `${ref}^{commit}`]);
      } catch {
        return null;
      }
    },
    isAncestor(baseSha, headSha) {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', baseSha, headSha], {
          cwd,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        return true;
      } catch {
        return false;
      }
    },
    diffFiles(baseSha, headSha) {
      const out = git(['diff', '--name-only', `${baseSha}..${headSha}`]);
      if (!out) return [];
      return out
        .split(/\r?\n/u)
        .map(normalizeRepoPath)
        .filter(Boolean);
    },
  };
}

export function detectChangedTargets({
  config,
  headRef = 'HEAD',
  baseRef = '',
  targetBases = {},
  changedFiles = null,
  gitResolver = null,
}) {
  const normalizedConfig = parseConfig(config);
  const resolver = changedFiles === null ? (gitResolver ?? createGitDiffResolver()) : null;
  const headSha = resolver ? resolver.resolveCommit(headRef) : headRef;
  if (resolver && !headSha) {
    throw new Error(`Unable to resolve head-ref: ${headRef}`);
  }

  const diffCache = new Map();
  const resolveFilesForBase = (rawBase) => {
    if (changedFiles !== null) {
      return { ok: true, baseSha: rawBase || 'provided', files: changedFiles };
    }
    const base = String(rawBase ?? '').trim();
    if (!base) {
      return { ok: false, reason: 'base-missing', baseSha: '' };
    }
    if (diffCache.has(base)) return diffCache.get(base);

    const baseSha = resolver.resolveCommit(base);
    if (!baseSha) {
      const res = { ok: false, reason: 'base-unresolvable', baseSha: '' };
      diffCache.set(base, res);
      return res;
    }
    if (!resolver.isAncestor(baseSha, headSha)) {
      const res = { ok: false, reason: 'base-not-ancestor', baseSha };
      diffCache.set(base, res);
      return res;
    }
    const files = resolver.diffFiles(baseSha, headSha);
    const res = { ok: true, baseSha, files };
    diffCache.set(base, res);
    return res;
  };

  const results = {};
  const targetNames = Object.keys(normalizedConfig.targets);

  for (const name of targetNames) {
    const def = normalizedConfig.targets[name];
    const requestedBase =
      Object.prototype.hasOwnProperty.call(targetBases, name) && targetBases[name] !== undefined
        ? targetBases[name]
        : baseRef;

    const diff = resolveFilesForBase(requestedBase);
    if (!diff.ok) {
      results[name] = {
        changed: true,
        reason: diff.reason,
        base: diff.baseSha,
        matchedFiles: [],
      };
      continue;
    }

    const relevantFiles = diff.files.filter(
      (file) => !matchesAnyGlob(file, normalizedConfig.ignorePaths) && !matchesAnyGlob(file, def.ignore),
    );

    const matchedGlobal = relevantFiles.filter((file) => matchesAnyGlob(file, normalizedConfig.globalPaths));
    if (matchedGlobal.length > 0) {
      results[name] = {
        changed: true,
        reason: 'global-path',
        base: diff.baseSha,
        matchedFiles: matchedGlobal,
      };
      continue;
    }

    const matchedOwn = relevantFiles.filter((file) => matchesAnyGlob(file, def.paths));
    if (matchedOwn.length > 0) {
      results[name] = {
        changed: true,
        reason: 'target-path',
        base: diff.baseSha,
        matchedFiles: matchedOwn,
      };
      continue;
    }

    if (normalizedConfig.unmatchedPolicy === 'fail-safe' && relevantFiles.length > 0) {
      const unmatched = relevantFiles.filter((file) => {
        if (matchesAnyGlob(file, normalizedConfig.globalPaths)) return false;
        return !targetNames.some((tName) => matchesAnyGlob(file, normalizedConfig.targets[tName].paths));
      });
      if (unmatched.length > 0) {
        results[name] = {
          changed: true,
          reason: 'unmatched-fail-safe',
          base: diff.baseSha,
          matchedFiles: unmatched,
        };
        continue;
      }
    }

    results[name] = {
      changed: false,
      reason: 'unchanged',
      base: diff.baseSha,
      matchedFiles: [],
    };
  }

  // Propagate coupled groups until convergence
  let propagated = true;
  while (propagated) {
    propagated = false;
    for (const group of normalizedConfig.coupledGroups) {
      const trigger = group.find((member) => results[member].changed);
      if (!trigger) continue;
      for (const member of group) {
        if (!results[member].changed) {
          results[member] = {
            ...results[member],
            changed: true,
            reason: `coupled-with:${trigger}`,
          };
          propagated = true;
        }
      }
    }
  }

  const changedTargets = targetNames.filter((name) => results[name].changed);
  return {
    head: headSha,
    targets: results,
    changedTargets,
    anyChanged: changedTargets.length > 0,
  };
}
