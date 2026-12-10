const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemVer(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^[v^~]+/, '');
  const match = SEMVER_RE.exec(cleaned);
  if (!match) {
    throw new Error(`Invalid SemVer: "${raw}"`);
  }
  return {
    raw: cleaned,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function compareSemVer(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function planSyncRoute(input) {
  const mainBranch = input.mainBranch ?? 'main';
  const nextBranch = input.nextBranch ?? 'next';
  const version = parseSemVer(input.version);
  const isPrerelease = version.prerelease.length > 0;
  const mainVersion = input.mainVersion ? parseSemVer(input.mainVersion) : undefined;
  const nextVersion = input.nextVersion ? parseSemVer(input.nextVersion) : undefined;
  const explicit = input.explicitTargetBranch?.trim() || undefined;

  if (explicit) {
    if (isPrerelease && explicit === mainBranch) {
      throw new Error(
        `Prerelease version "${version.raw}" cannot target "${mainBranch}"; use "${nextBranch}" instead.`,
      );
    }
    return {
      action: 'sync',
      baseBranch: explicit,
      targetBranch: explicit,
      reason: 'explicit-target-branch',
    };
  }

  if (isPrerelease) {
    if (!input.nextBranchExists) {
      return { action: 'skip', reason: 'no-next-branch' };
    }
    if (nextVersion && compareSemVer(version, nextVersion) < 0) {
      return { action: 'skip', reason: 'older-than-next' };
    }
    return {
      action: 'sync',
      baseBranch: nextBranch,
      targetBranch: nextBranch,
      reason: 'prerelease-to-next',
    };
  }

  if (mainVersion && compareSemVer(version, mainVersion) < 0) {
    return { action: 'skip', reason: 'older-than-main-hotfix' };
  }
  if (mainVersion && version.major === mainVersion.major && version.minor === mainVersion.minor) {
    return {
      action: 'sync',
      baseBranch: mainBranch,
      targetBranch: mainBranch,
      reason: 'stable-patch-on-main',
    };
  }
  if (
    input.nextBranchExists &&
    nextVersion &&
    version.major === nextVersion.major &&
    version.minor === nextVersion.minor
  ) {
    return {
      action: 'sync',
      baseBranch: nextBranch,
      targetBranch: mainBranch,
      reason: 'graduate-next-to-main',
    };
  }
  return {
    action: 'sync',
    baseBranch: mainBranch,
    targetBranch: mainBranch,
    reason: 'stable-to-main',
  };
}
