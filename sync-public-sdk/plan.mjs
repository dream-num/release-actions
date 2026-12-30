import { compareSemVer, parseSemVer as parseSharedSemVer } from '../_shared/semver.mjs';

export { compareSemVer };

export function parseSemVer(raw) {
  return parseSharedSemVer(raw, { stripPrefix: true });
}

export function planSyncRoute(input) {
  const mainBranch = input.mainBranch ?? 'main';
  const nextBranch = input.nextBranch ?? 'next';
  const manageNextBranch = Boolean(input.manageNextBranch);
  const isDistinctNext = nextBranch !== mainBranch;
  if (manageNextBranch && !isDistinctNext) {
    throw new Error(
      `manage-next-branch cannot be enabled when next-branch ("${nextBranch}") equals main-branch ("${mainBranch}").`,
    );
  }
  const version = parseSemVer(input.version);
  const isPrerelease = version.prerelease.length > 0;
  const mainVersion = input.mainVersion ? parseSemVer(input.mainVersion) : undefined;
  const nextVersion = input.nextVersion ? parseSemVer(input.nextVersion) : undefined;
  const explicit = input.explicitTargetBranch?.trim() || undefined;

  if (explicit) {
    if (isPrerelease && explicit === mainBranch && isDistinctNext) {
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

  if (manageNextBranch && isDistinctNext && !mainVersion) {
    throw new Error(
      `Cannot manage ephemeral prerelease branch "${nextBranch}" because "${mainBranch}" SDK version could not be resolved; configure version-manifest and version-package.`,
    );
  }

  if (isPrerelease) {
    if (isDistinctNext && mainVersion && compareSemVer(version, mainVersion) < 0) {
      return { action: 'skip', reason: 'older-than-main' };
    }
    if (!input.nextBranchExists) {
      if (!isDistinctNext || !manageNextBranch) {
        return { action: 'skip', reason: 'no-next-branch' };
      }
      return {
        action: 'sync',
        baseBranch: mainBranch,
        targetBranch: nextBranch,
        createNextBranch: true,
        reason: 'prerelease-create-next',
      };
    }
    if (manageNextBranch && isDistinctNext) {
      if (!nextVersion) {
        throw new Error(
          `Cannot verify whether "${nextBranch}" is stale against "${mainBranch}" because "${nextBranch}" SDK version could not be resolved; configure version-manifest and version-package.`,
        );
      }
      if (compareSemVer(mainVersion, nextVersion) > 0) {
        if (nextVersion.prerelease.length === 0 && input.nextIsAncestorOfMain) {
          return {
            action: 'sync',
            baseBranch: mainBranch,
            targetBranch: nextBranch,
            fastForwardNextBranch: true,
            reason: 'prerelease-fast-forward-next',
          };
        }
        throw new Error(
          `Stale prerelease branch "${nextBranch}" (${nextVersion.raw}) is behind "${mainBranch}" (${mainVersion.raw}). Delete "${nextBranch}" before syncing "${version.raw}" so the new prerelease cycle starts cleanly from "${mainBranch}".`,
        );
      }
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
  if (manageNextBranch && isDistinctNext && input.nextBranchExists && !nextVersion) {
    throw new Error(
      `Cannot verify whether "${nextBranch}" should graduate to "${mainBranch}" because "${nextBranch}" SDK version could not be resolved; configure version-manifest and version-package.`,
    );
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
