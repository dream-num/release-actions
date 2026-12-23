import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { INSIDER_REGISTRY as INSIDER, mintGithubOidcToken } from "../_shared/oidc.mjs";
import { PROMOTE_WORKFLOW_FILENAME_RE } from "../_shared/promote-context.mjs";
import { compareSemVer, validateVersion } from "../_shared/semver.mjs";

const execute = promisify(execFile);
export { INSIDER, PROMOTE_WORKFLOW_FILENAME_RE, validateVersion };
export const PUBLIC = "https://registry.npmjs.org/";
const TARBALL = "original.tgz";
const RECORD = "promotion.json";

export function validatePackageName(name) {
  const part = "[a-z0-9][a-z0-9._-]*";
  if (
    typeof name !== "string" ||
    name !== name.trim() ||
    name.length > 214 ||
    !new RegExp(`^(?:@${part}/)?${part}$`, "u").test(name) ||
    ["node_modules", "favicon.ico"].includes(name)
  ) {
    throw new Error("A valid npm package name is required (unscoped or @scope/name).");
  }
  return name;
}

function validateSelection(packageName, version, latest) {
  validatePackageName(packageName);
  validateVersion(version);
  if (typeof latest !== "boolean") throw new Error("latest must be an explicit boolean.");
  if (latest && /[-+]/u.test(version)) throw new Error("latest requires a stable X.Y.Z version.");
}

const MAINTENANCE_TAG_RE = /^release-[A-Za-z0-9._-]+$/u;

export function isValidPromotionTag(tag) {
  return (
    typeof tag === "string" &&
    (["latest", "alpha", "beta", "rc"].includes(tag) || MAINTENANCE_TAG_RE.test(tag))
  );
}

export function isMaintenanceDistTag(tag) {
  return typeof tag === "string" && MAINTENANCE_TAG_RE.test(tag);
}

function isAllowedPromoteWorkflowRef(workflowRef, repository, baseBranch) {
  if (typeof workflowRef !== "string") return false;
  const prefix = `${repository}/.github/workflows/`;
  const suffix = `@refs/heads/${baseBranch}`;
  if (!workflowRef.startsWith(prefix) || !workflowRef.endsWith(suffix)) return false;
  const filename = workflowRef.slice(prefix.length, workflowRef.length - suffix.length);
  return PROMOTE_WORKFLOW_FILENAME_RE.test(filename);
}

export function assertPublishContext(env) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u.test(env.GITHUB_REPOSITORY ?? "") ||
    !env.BASE_BRANCH ||
    env.GITHUB_REF !== `refs/heads/${env.BASE_BRANCH}` ||
    !isAllowedPromoteWorkflowRef(env.GITHUB_WORKFLOW_REF, env.GITHUB_REPOSITORY, env.BASE_BRANCH) ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  ) {
    throw new Error(
      "Public publication requires manual dispatch of a promote-*.yml workflow on the default branch with OIDC.",
    );
  }
}

function packageUrl(registry, packageName, version) {
  return `${registry}${encodeURIComponent(packageName)}${version === undefined ? "" : `/${encodeURIComponent(version)}`}`;
}

function integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

// Never log request headers, server bodies, arbitrary error messages, or signed URLs.
function transportError(stage, error) {
  const code = error?.cause?.code ?? error?.code;
  const detail = error?.cause?.message === "unexpected redirect"
    ? "unexpected redirect"
    : new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]).has(code) ? code : "fetch failed";
  return new Error(`${stage}: ${detail}`);
}

async function response(url, options, fetcher, stage = "Registry request") {
  let result;
  try {
    result = await fetcher(url, { ...options, redirect: "error", signal: AbortSignal.timeout(120_000) });
  } catch (error) { throw transportError(stage, error); }
  if (!result.ok) {
    await result.body?.cancel();
    throw new Error(`${stage}: HTTP ${result.status}`);
  }
  return result;
}

async function responseJson(result, stage) {
  try { return await result.json(); }
  catch { throw new Error(`${stage}: invalid JSON response`); }
}

// Integrity is enforced by SHA-512 verification against both the CI receipt and packument;
// keep redirects credential-free and bounded without hardcoding storage origins.
export async function downloadInsiderTarball(initial, fetcher = fetch) {
  let url = new URL(initial);
  const visited = new Set();
  for (let hop = 0; hop <= 3; hop++) {
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new Error("Insider tarball: invalid redirect destination");
    if (visited.has(url.href)) throw new Error("Insider tarball: redirect loop");
    visited.add(url.href);
    let result;
    try {
      // No credentials, cookies, or caller options may cross this boundary.
      result = await fetcher(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(120_000) });
    } catch (error) { throw transportError("Insider tarball", error); }
    if ([301, 302, 303, 307, 308].includes(result.status)) {
      const location = result.headers.get("location");
      await result.body?.cancel();
      if (!location || hop === 3) throw new Error("Insider tarball: redirect limit or missing location");
      try { url = new URL(location, url); }
      catch { throw new Error("Insider tarball: invalid redirect destination"); }
      continue;
    }
    if (!result.ok) {
      await result.body?.cancel();
      throw new Error(`Insider tarball: HTTP ${result.status}`);
    }
    return Buffer.from(await result.arrayBuffer());
  }
}

function assertPlan(plan, packageName, version) {
  const selected = plan?.packages?.[0];
  if (
    plan?.status !== "completed" ||
    plan.dryRun !== true ||
    plan.publicRegistryWriteVerified !== false ||
    plan.packageCount !== 1 ||
    plan.packages?.length !== 1 ||
    selected?.name !== packageName ||
    selected.version !== version ||
    !["publish", "reuse"].includes(selected.publicVersion)
  ) {
    throw new Error("Promotion dry-run did not return the exact completed single-package plan.");
  }
}

async function readTarball(path, packageName, version) {
  const { stdout } = await execute("tar", ["-xOzf", path, "package/package.json"], {
    maxBuffer: 1024 * 1024,
  });
  const manifest = JSON.parse(stdout);
  if (manifest.name !== packageName || manifest.version !== version || manifest.private === true) {
    throw new Error("Original tarball manifest does not match the publishable selected version.");
  }
  return manifest;
}

async function resolveInsiderToken(env, fetcher) {
  return mintGithubOidcToken({
    audience: new URL(INSIDER).origin,
    env,
    fetcher,
  });
}

export async function planPromotion({ packages, env = process.env, fetcher = fetch }) {
  const token = await resolveInsiderToken(env, fetcher);
  return responseJson(
    await response(
      `${INSIDER}-/insider/v1/promotions?wait=true&dryRun=true`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ packages }),
      },
      fetcher,
      "Insider Promotion dry-run",
    ),
    "Insider Promotion dry-run",
  );
}

export async function retirePromoted({
  packages,
  env = process.env,
  fetcher = fetch,
  dryRun = false,
  retryDelaysMs = [3000, 6000, 10000],
}) {
  const token = await resolveInsiderToken(env, fetcher);
  const url = `${INSIDER}-/insider/v1/retire-promoted${dryRun ? "?dryRun=true" : ""}`;
  let lastError;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      return await responseJson(
        await response(
          url,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ packages }),
          },
          fetcher,
          "Insider retire-promoted",
        ),
        "Insider retire-promoted",
      );
    } catch (error) {
      lastError = error;
      if (attempt < retryDelaysMs.length) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelaysMs[attempt]));
      }
    }
  }
  throw lastError;
}

// Read the configured Insider registry's exact version metadata, without fetching a tarball.
export async function readInsiderMetadata({ packageName, version, targetTag, insiderTag, fetcher = fetch }) {
  validateSelection(packageName, version, targetTag === "latest");
  const expectedInsiderTag = insiderTag ?? targetTag;
  if (!isValidPromotionTag(expectedInsiderTag)) {
    throw new Error("Unsupported Insider dist-tag.");
  }
  const packument = await responseJson(
    await response(packageUrl(INSIDER, packageName), {}, fetcher, "Insider packument"),
    "Insider packument",
  );
  const metadata = Object.hasOwn(packument.versions ?? {}, version) ? packument.versions[version] : undefined;
  if (packument.name !== packageName || metadata?.name !== packageName || metadata.version !== version) {
    throw new Error("Insider metadata does not match the selected version.");
  }
  if (packument["dist-tags"]?.[expectedInsiderTag] !== version) {
    throw new Error(`${expectedInsiderTag} requires the selected version to be the current insider ${expectedInsiderTag}.`);
  }
  const tarballUrl = new URL(metadata.dist?.tarball);
  if (tarballUrl.origin !== new URL(INSIDER).origin || tarballUrl.username || tarballUrl.password) {
    throw new Error("The selected tarball must still be hosted by insider-npm.");
  }
  return { tarballUrl, expectedIntegrity: metadata.dist?.integrity };
}

// Download exactly once, verify the raw bytes, and keep that same archive for submission.
export async function readInsiderArtifact({ packageName, version, targetTag, insiderTag, directory, fetcher = fetch }) {
  const { tarballUrl, expectedIntegrity } = await readInsiderMetadata({
    packageName,
    version,
    targetTag,
    insiderTag,
    fetcher,
  });
  const bytes = await downloadInsiderTarball(tarballUrl, fetcher);
  const hash = integrity(bytes);
  if (hash !== expectedIntegrity) throw new Error("Original tarball integrity mismatch.");
  await mkdir(directory, { recursive: true });
  const tarballPath = join(directory, TARBALL);
  await writeFile(tarballPath, bytes);
  await readTarball(tarballPath, packageName, version);
  return { hash, tarballUrl };
}

export async function preparePromotion({
  packageName,
  version,
  latest,
  directory,
  env = process.env,
  fetcher = fetch,
  batchPlan,
  targetTag = "latest",
  insiderTag,
}) {
  validateSelection(packageName, version, latest);
  await mkdir(directory, { recursive: true });
  // Remove stale output first: a failed preparation must never leave a publishable record.
  await rm(join(directory, RECORD), { force: true });
  const plan = batchPlan ?? await planPromotion({ packages: [{ name: packageName, version }], env, fetcher });
  assertPlan(plan, packageName, version);
  const { hash, tarballUrl } = await readInsiderArtifact({
    packageName,
    version,
    targetTag,
    insiderTag,
    directory,
    fetcher,
  });
  const record = {
    package: packageName,
    version,
    registry: PUBLIC,
    latest,
    tag: targetTag,
    integrity: hash,
    tarball: TARBALL,
    sourceTarball: tarballUrl.href,
    repository: env.GITHUB_REPOSITORY ?? null,
    workflowRef: env.GITHUB_WORKFLOW_REF ?? null,
    sourceSha: env.GITHUB_SHA ?? null,
    runId: env.GITHUB_RUN_ID ?? null,
    runAttempt: env.GITHUB_RUN_ATTEMPT ?? null,
    plan,
  };
  await writeFile(join(directory, RECORD), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

// Explicit flags override publishConfig from the original manifest. No repacking.
export function npmPublishArguments(tarball, tag, registry = PUBLIC, { provenance = true } = {}) {
  if (!isValidPromotionTag(tag)) throw new Error("Unsupported promotion tag.");
  const args = [
    "publish",
    tarball,
    `--registry=${registry}`,
    `--tag=${tag}`,
    "--access=public",
    "--ignore-scripts",
  ];
  if (provenance !== false) {
    args.push("--provenance=true");
  }
  args.push("--userconfig=/dev/null");
  return args;
}

export function npmTagArguments(packageName, version, registry = PUBLIC, tag = "latest") {
  if (!isValidPromotionTag(tag)) throw new Error("Unsupported promotion tag.");
  validateSelection(packageName, version, tag === "latest");
  return [
    "dist-tag",
    "add",
    `${packageName}@${version}`,
    tag,
    `--registry=${registry}`,
    "--userconfig=/dev/null",
  ];
}

const MAX_OIDC_DIAGNOSTIC_LINES = 10;
const MAX_OIDC_DIAGNOSTIC_LINE_LENGTH = 300;
const OIDC_DIAGNOSTIC_ALLOWLIST = [
  /^\d+\s+http fetch POST \d{3} https:\/\/registry\.npmjs\.org\/-\/npm\/v1\/oidc\/token\/exchange\/[^\s]+/u,
  /^\d+\s+verbose oidc Failed token exchange request\b/u,
];

function sanitizeOidcDiagnosticLine(line) {
  const redacted = line
    .replace(/\?[^\s"']+/gu, "")
    .replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/gu, "[REDACTED_JWT]")
    .replace(/\bnpm_[A-Za-z0-9]{10,}\b/gu, "[REDACTED_TOKEN]")
    .replace(/(\b(?:_authToken|authorization|access_token|id_token|token)\b\s*[:=]\s*["']?)[^\s"',}]+/giu, "$1[REDACTED]")
    .trim();
  return redacted.length > MAX_OIDC_DIAGNOSTIC_LINE_LENGTH
    ? `${redacted.slice(0, MAX_OIDC_DIAGNOSTIC_LINE_LENGTH)}...`
    : redacted;
}

export function extractSanitizedOidcDiagnostics(logText) {
  if (typeof logText !== "string" || logText.length === 0) return [];
  const results = [];
  for (const rawLine of logText.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!OIDC_DIAGNOSTIC_ALLOWLIST.some((pattern) => pattern.test(trimmed))) continue;
    results.push(sanitizeOidcDiagnosticLine(trimmed));
    if (results.length >= MAX_OIDC_DIAGNOSTIC_LINES) break;
  }
  return results;
}

export function formatOidcRemediationHint(errorMessage, { packageName, repository, workflowRef } = {}) {
  const text = String(errorMessage || "");
  if (!/OIDC token exchange error|\/-\/npm\/v1\/oidc\/token\/exchange\//iu.test(text)) {
    return "";
  }
  const repo = String(repository || "<owner>/<repo>").trim() || "<owner>/<repo>";
  const wfMatch = String(workflowRef || "").match(/\.github\/workflows\/([^@/\s]+)(?:@|$)/u);
  const wfFile = wfMatch ? wfMatch[1] : "promote-public.yml";
  const pkg = String(packageName || "<package>").trim() || "<package>";
  const trustCmd = `npm trust github ${pkg} --file ${wfFile} --repository ${repo} --allow-publish --registry https://registry.npmjs.org/ --yes`;
  if (/package not found|POST\s+404\s+https?:\/\/[^\s]*\/-\/npm\/v1\/oidc\/token\/exchange\//iu.test(text)) {
    return [
      `OIDC remediation: "${pkg}" does not exist on registry.npmjs.org yet (or lacks Trusted Publisher config).`,
      `Run these CLI commands once with an npm account that has publish access, then re-run this workflow:`,
      `  1. Bootstrap initial package (if not yet on npmjs.org):`,
      `     npm publish --registry=https://registry.npmjs.org/ --access public --tag bootstrap`,
      `  2. Bind GitHub Actions OIDC Trusted Publisher:`,
      `     ${trustCmd}`,
    ].join("\n");
  }
  return [
    `OIDC remediation: verify GitHub Actions Trusted Publisher configuration for "${pkg}":`,
    `  ${trustCmd}`,
  ].join("\n");
}

export async function readSanitizedNpmOidcDiagnostics(cacheDirectory) {
  const logsDirectory = join(cacheDirectory, "_logs");
  let entries;
  try {
    entries = (await readdir(logsDirectory))
      .filter((name) => name.endsWith("-debug-0.log") || name.includes("-debug-"))
      .sort();
  } catch {
    return [];
  }
  const results = [];
  for (const name of entries) {
    try {
      const content = await readFile(join(logsDirectory, name), "utf8");
      for (const line of extractSanitizedOidcDiagnostics(content)) {
        results.push(line);
        if (results.length >= MAX_OIDC_DIAGNOSTIC_LINES) return results;
      }
    } catch {
      // Best-effort diagnostic read only; never mask the original npm failure.
    }
  }
  return results;
}

async function runPublicNpm(args, env) {
  const directory = await mkdtemp(join(tmpdir(), "insider-public-npm-"));
  const cacheDirectory = join(directory, "cache");
  try {
    // Only runner/OIDC context reaches npm; no checkout .npmrc or token credentials.
    const cleanEnv = Object.fromEntries(
      Object.entries(env).filter(
        ([key]) => ["PATH", "CI", "SYSTEMROOT", "RUNNER_ENVIRONMENT"].includes(key) || /^(GITHUB_|ACTIONS_)/u.test(key),
      ),
    );
    Object.assign(cleanEnv, {
      HOME: directory,
      NPM_CONFIG_CACHE: cacheDirectory,
      NPM_CONFIG_GLOBALCONFIG: join(directory, "empty-global.npmrc"),
    });
    const { stdout, stderr } = await execute("npm", args, {
      cwd: directory,
      env: cleanEnv,
      timeout: 300_000,
      maxBuffer: 1024 * 1024,
    });
    return { stdout, stderr };
  } catch (error) {
    const diagnostics = await readSanitizedNpmOidcDiagnostics(cacheDirectory);
    if (diagnostics.length > 0 && error instanceof Error) {
      error.message = `${error.message}\nOIDC diagnostics (redacted):\n${diagnostics.join("\n")}`;
    }
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function publishTarball(tarball, env, tag, { provenance = true } = {}) {
  return runPublicNpm(npmPublishArguments(resolve(tarball), tag, PUBLIC, { provenance }), env);
}

export function setDistTag(packageName, version, env, tag = "latest") {
  return runPublicNpm(npmTagArguments(packageName, version, PUBLIC, tag), env);
}

export function setLatest(packageName, version, env, tag = "latest") {
  return setDistTag(packageName, version, env, tag);
}

async function publicVersion(packageName, version, fetcher) {
  const headers = { "cache-control": "no-cache", "x-gateway-cache": "refresh" };
  if (version === undefined) {
    headers.accept = "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8";
  }
  const result = await fetcher(packageUrl(PUBLIC, packageName, version), {
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    headers,
  });
  if (result.status === 404) return undefined;
  if (!result.ok) throw new Error(`Public version readback failed (${result.status}).`);
  return responseJson(result, "Public readback");
}

async function publicTags(packageName, fetcher) {
  const packument = await publicVersion(packageName, undefined, fetcher);
  if (!packument) return {};
  if (
    packument.name !== packageName ||
    !packument["dist-tags"] ||
    typeof packument["dist-tags"] !== "object" ||
    Array.isArray(packument["dist-tags"])
  ) {
    throw new Error("Public dist-tag readback is invalid.");
  }
  return packument["dist-tags"];
}

function assertPublicVersion(metadata, record) {
  if (
    metadata?.name !== record.package ||
    metadata.version !== record.version ||
    metadata.dist?.integrity !== record.integrity
  ) {
    throw new Error("Public exact-version/integrity readback does not match the original tarball.");
  }
}

export async function readPublicLatestTag(packageName, fetcher = fetch) {
  validatePackageName(packageName);
  const tags = await publicTags(packageName, fetcher);
  return typeof tags.latest === "string" ? tags.latest : undefined;
}

export async function publishPromotion({
  packageName,
  version,
  latest,
  directory,
  env = process.env,
  fetcher = fetch,
  publisher = publishTarball,
  tagger = setLatest,
  targetTag = "latest",
  provenance = env.ACTION_PROVENANCE !== "false",
}) {
  // A failed new attempt must not leave a previous successful submission receipt.
  await rm(join(directory, "submission.json"), { force: true });
  validateSelection(packageName, version, latest);
  assertPublishContext(env);
  const record = JSON.parse(await readFile(join(directory, RECORD), "utf8"));
  assertPlan(record.plan, packageName, version);
  if (
    record.package !== packageName ||
    record.version !== version ||
    record.registry !== PUBLIC ||
    record.latest !== latest ||
    record.tag !== targetTag ||
    record.repository !== env.GITHUB_REPOSITORY ||
    record.workflowRef !== env.GITHUB_WORKFLOW_REF ||
    record.tarball !== TARBALL ||
    !env.GITHUB_SHA ||
    record.sourceSha !== env.GITHUB_SHA ||
    !env.GITHUB_RUN_ID ||
    record.runId !== env.GITHUB_RUN_ID ||
    !env.GITHUB_RUN_ATTEMPT ||
    record.runAttempt !== env.GITHUB_RUN_ATTEMPT
  )
    throw new Error("Prepared promotion must belong to this workflow run and exact version.");
  const path = join(directory, TARBALL);
  if (integrity(await readFile(path)) !== record.integrity)
    throw new Error("Prepared tarball integrity mismatch.");
  await readTarball(path, packageName, version);
  const existing = await publicVersion(packageName, version, fetcher);
  const before = await publicTags(packageName, fetcher);
  let action = "reused";
  let tagUpdated = false;
  if (existing) {
    assertPublicVersion(existing, record);
  } else {
    // Only retry when Sigstore transparency log (pre-upload provenance signing)
    // fails with a transient 5xx error; never blindly retry uncertain registry writes.
    const tlogDelaysMs = [5000, 10000];
    for (let attempt = 0; attempt <= tlogDelaysMs.length; attempt += 1) {
      try {
        if (provenance === false) {
          await publisher(path, env, record.tag, { provenance: false });
        } else {
          await publisher(path, env, record.tag);
        }
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTlogTransient =
          /TLOG_CREATE_ENTRY_ERROR|unexpected result from transparency log/u.test(msg);
        if (!isTlogTransient || attempt >= tlogDelaysMs.length) {
          const hint = formatOidcRemediationHint(msg, {
            packageName,
            repository: env.GITHUB_REPOSITORY,
            workflowRef: env.GITHUB_WORKFLOW_REF,
          });
          if (hint && err instanceof Error && !err.message.includes("OIDC remediation:")) {
            err.message = `${err.message}\n${hint}`;
          }
          throw err;
        }
        console.warn(
          `::warning::Transient Sigstore transparency log error during provenance signing (attempt ${attempt + 1}/${tlogDelaysMs.length + 1}); retrying in ${tlogDelaysMs[attempt] / 1000}s...`,
        );
        await new Promise((resolveDelay) => setTimeout(resolveDelay, tlogDelaysMs[attempt]));
      }
    }
    action = "submitted";
  }
  const currentTagVersion = before[record.tag];
  const canAdvanceTag = !currentTagVersion || compareSemVer(version, currentTagVersion) > 0;
  if (existing && currentTagVersion !== version && canAdvanceTag) {
    await tagger(packageName, version, env, record.tag);
    tagUpdated = true;
  }
  const submission = { ...record, action, tagUpdated, previousLatest: before.latest ?? null,
    latestVerified: false, publicRegistryWriteVerified: false };
  await writeFile(join(directory, "submission.json"), `${JSON.stringify(submission, null, 2)}\n`);
  return submission;
}
