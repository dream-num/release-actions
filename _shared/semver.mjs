const SEMVER_NUM = '(0|[1-9]\\d*)';
const SEMVER_PRE = '(?:0|[1-9]\\d*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)';
const SEMVER_BUILD = '[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*';

export const SEMVER_RE = new RegExp(
  `^${SEMVER_NUM}\\.${SEMVER_NUM}\\.${SEMVER_NUM}(?:-(${SEMVER_PRE}(?:\\.${SEMVER_PRE})*))?(?:\\+(${SEMVER_BUILD}))?$`,
  'u',
);
export const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
export const PROMOTABLE_PRERELEASE_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(alpha|beta|rc)\.(0|[1-9]\d*)$/u;
export const ALLOWED_RELEASE_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.(0|[1-9]\d*))?$/u;
export const INSIDERS_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-insiders(?:\.[0-9A-Za-z.-]+)?$/u;
export const DEV_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-dev(?:\.[0-9A-Za-z.-]+)?$/u;
export const RELEASE_BRANCH_RE =
  /^refs\/heads\/release\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/u;

export function validateVersion(version) {
  if (
    typeof version !== 'string' ||
    version !== version.trim() ||
    version.length > 256 ||
    !SEMVER_RE.test(version)
  ) {
    throw new Error('An exact SemVer version is required.');
  }
  return version;
}

export function parseSemVer(raw, { stripPrefix = false } = {}) {
  const trimmed = String(raw ?? '').trim();
  const cleaned = stripPrefix ? trimmed.replace(/^[v^~]+/u, '') : trimmed;
  const match = SEMVER_RE.exec(cleaned);
  if (!match || cleaned.length > 256) {
    throw new Error(`Invalid SemVer: "${raw}"`);
  }
  return {
    raw: cleaned,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ?? '',
  };
}

export function compareSemVer(a, b) {
  const pa = typeof a === 'string' ? parseSemVer(validateVersion(a)) : a;
  const pb = typeof b === 'string' ? parseSemVer(validateVersion(b)) : b;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease ?? [];
  const bPre = pb.prerelease ?? [];
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^(0|[1-9]\d*)$/u.test(ai);
    const bNum = /^(0|[1-9]\d*)$/u.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

export function normalizeReleaseBranchDistTag(ref) {
  if (typeof ref !== 'string') return null;
  const match = RELEASE_BRANCH_RE.exec(ref);
  return match ? `release-${match[1].replace(/\//gu, '-')}` : null;
}

export function normalizePromotableVersion(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('version is required');
  }
  let version = raw.trim();
  if (/^v[0-9]/u.test(version)) version = version.slice(1);
  validateVersion(version);
  if (!STABLE_SEMVER_RE.test(version) && !PROMOTABLE_PRERELEASE_RE.test(version)) {
    throw new Error(`Promotable version must be X.Y.Z or X.Y.Z-(alpha|beta|rc).<n>; got ${raw}`);
  }
  return version;
}

export function deriveCandidateDistTag({ version, ref }) {
  const normalized = normalizePromotableVersion(version);
  const pre = PROMOTABLE_PRERELEASE_RE.exec(normalized);
  if (pre) return pre[4];
  return normalizeReleaseBranchDistTag(ref) ?? 'latest';
}

function assertCondition(ok, message) {
  if (!ok) throw new Error(message);
}

export function inferReleaseChannel(version) {
  validateVersion(version);
  if (STABLE_SEMVER_RE.test(version) || PROMOTABLE_PRERELEASE_RE.test(version)) {
    return 'candidate';
  }
  if (INSIDERS_SEMVER_RE.test(version)) {
    return 'insiders';
  }
  if (DEV_SEMVER_RE.test(version)) {
    return 'dev';
  }
  throw new Error(
    `Cannot infer release channel from "${version}": expected X.Y.Z, X.Y.Z-(alpha|beta|rc).<n>, X.Y.Z-insiders.<suffix>, or X.Y.Z-dev.<suffix>`,
  );
}

export function resolveChannelAndDistTag({ channel, version, ref }) {
  validateVersion(version);
  assertCondition(
    typeof ref === 'string' && /^refs\/heads\/[A-Za-z0-9_./-]+$/u.test(ref),
    `Release must run from a Git branch ref; got ${ref ?? '<empty>'}`,
  );
  const rawChannel = channel === undefined || channel === null ? '' : String(channel).trim();
  const resolvedChannel = rawChannel === '' ? inferReleaseChannel(version) : rawChannel;
  if (resolvedChannel === 'candidate') {
    const maintenanceTag = normalizeReleaseBranchDistTag(ref);
    assertCondition(
      ref === 'refs/heads/main' || Boolean(maintenanceTag),
      `candidate releases must run from refs/heads/main or refs/heads/release/*; got ${ref}`,
    );
    if (STABLE_SEMVER_RE.test(version)) {
      return { channel: 'candidate', distTag: maintenanceTag ?? 'latest' };
    }
    const pre = PROMOTABLE_PRERELEASE_RE.exec(version);
    assertCondition(
      pre,
      `Invalid candidate version "${version}": expected X.Y.Z or X.Y.Z-(rc|beta|alpha).<suffix>`,
    );
    return { channel: 'candidate', distTag: pre[4] };
  }
  if (resolvedChannel === 'insiders') {
    assertCondition(
      ref === 'refs/heads/main',
      `insiders snapshots must run from refs/heads/main; got ${ref}`,
    );
    assertCondition(
      INSIDERS_SEMVER_RE.test(version),
      `insiders channel requires a -insiders.<suffix> SemVer; got ${version}`,
    );
    return { channel: 'insiders', distTag: 'insiders' };
  }
  if (resolvedChannel === 'dev') {
    assertCondition(
      ref !== 'refs/heads/main',
      'dev snapshots must run from a feature branch, not refs/heads/main',
    );
    assertCondition(
      DEV_SEMVER_RE.test(version),
      `dev channel requires a -dev.<suffix> SemVer; got ${version}`,
    );
    return { channel: 'dev', distTag: 'dev' };
  }
  throw new Error(`Unsupported channel "${resolvedChannel}": expected candidate, insiders, or dev`);
}
