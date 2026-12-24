import { compareSemVer, parseSemVer as parseSharedSemVer } from '../_shared/semver.mjs';

export { compareSemVer };

export function parseSemVer(raw) {
  return parseSharedSemVer(raw, { stripPrefix: true });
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
    if (isPrerelease && explicit === mainBranch && nextBranch !== mainBranch) {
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
