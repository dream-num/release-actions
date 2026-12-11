import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const INSIDER = "https://insider-npm-registry.univer.work/";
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

export function validateVersion(version) {
  const number = "(0|[1-9]\\d*)";
  const pre = "(?:0|[1-9]\\d*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)";
  const pattern = `^${number}\\.${number}\\.${number}(?:-${pre}(?:\\.${pre})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$`;
  if (
    typeof version !== "string" ||
    version !== version.trim() ||
    !new RegExp(pattern, "u").test(version) ||
    version.length > 256
  )
    throw new Error("An exact SemVer version is required.");
  return version;
}

function validateSelection(packageName, version, latest) {
  validatePackageName(packageName);
  validateVersion(version);
  if (typeof latest !== "boolean") throw new Error("latest must be an explicit boolean.");
  if (latest && /[-+]/u.test(version)) throw new Error("latest requires a stable X.Y.Z version.");
}

export function assertPublishContext(env) {
  const allowedWorkflowRefs = [
    `${env.GITHUB_REPOSITORY}/.github/workflows/promote-public.yml@refs/heads/${env.BASE_BRANCH}`,
    `${env.GITHUB_REPOSITORY}/.github/workflows/promote-cli-public.yml@refs/heads/${env.BASE_BRANCH}`,
    `${env.GITHUB_REPOSITORY}/.github/workflows/promote-office-sdk-public.yml@refs/heads/${env.BASE_BRANCH}`,
  ];
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u.test(env.GITHUB_REPOSITORY ?? "") ||
    !env.BASE_BRANCH ||
    env.GITHUB_REF !== `refs/heads/${env.BASE_BRANCH}` ||
    !allowedWorkflowRefs.includes(env.GITHUB_WORKFLOW_REF) ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  ) {
    throw new Error(
      "Public publication requires manual dispatch of promote-public.yml or promote-cli-public.yml on the default branch with OIDC.",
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

// Trust policy only: the download target always comes from the registry's Location.
// Entries are HTTPS origins, not destination templates or assumed storage paths.
// New origins require review; seeing a redirect must not expand the allowlist.
const TRUSTED_TARBALL_ORIGINS = new Set([
  new URL(INSIDER).origin,
  "https://insider-npm.oss-cn-shenzhen.aliyuncs.com",
]);
export async function downloadInsiderTarball(initial, fetcher = fetch) {
  let url = new URL(initial);
  const visited = new Set();
  for (let hop = 0; hop <= 3; hop++) {
    const trusted = TRUSTED_TARBALL_ORIGINS.has(url.origin);
    if (!trusted || url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      throw new Error("Insider tarball: untrusted redirect destination");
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
  if (env.INSIDER_TOKEN) {
    if (env.GITHUB_ACTIONS === "true") {
      console.warn(
        "::warning::INSIDER_TOKEN is deprecated in GitHub Actions; remove INSIDER_TOKEN and grant id-token: write to authenticate to insider-npm-registry via GitHub Actions OIDC.",
      );
    }
    return env.INSIDER_TOKEN;
  }
  if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    const oidcUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    oidcUrl.searchParams.set("audience", new URL(INSIDER).origin);
    const body = await responseJson(
      await response(
        oidcUrl.href,
        {
          method: "GET",
          headers: {
            authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
            accept: "application/json; api-version=2.0",
          },
        },
        fetcher,
        "GitHub Actions OIDC token",
      ),
      "GitHub Actions OIDC token",
    );
    if (typeof body?.value !== "string" || body.value.length === 0) {
      throw new Error("GitHub Actions OIDC token response did not contain a token value.");
    }
    return body.value;
  }
  throw new Error("INSIDER_TOKEN or GitHub Actions OIDC (id-token: write) is required for Promotion dry-run.");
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
export async function readInsiderMetadata({ packageName, version, targetTag, fetcher = fetch }) {
  validateSelection(packageName, version, targetTag === "latest");
  const packument = await responseJson(
    await response(packageUrl(INSIDER, packageName), {}, fetcher, "Insider packument"),
    "Insider packument",
  );
  const metadata = Object.hasOwn(packument.versions ?? {}, version) ? packument.versions[version] : undefined;
  if (packument.name !== packageName || metadata?.name !== packageName || metadata.version !== version) {
    throw new Error("Insider metadata does not match the selected version.");
  }
  if (targetTag !== "promoted" && packument["dist-tags"]?.[targetTag] !== version) {
    throw new Error(`${targetTag} requires the selected version to be the current insider ${targetTag}.`);
  }
  const tarballUrl = new URL(metadata.dist?.tarball);
  if (tarballUrl.origin !== new URL(INSIDER).origin || tarballUrl.username || tarballUrl.password) {
    throw new Error("The selected tarball must still be hosted by insider-npm.");
  }
  return { tarballUrl, expectedIntegrity: metadata.dist?.integrity };
}

// Download exactly once, verify the raw bytes, and keep that same archive for submission.
export async function readInsiderArtifact({ packageName, version, targetTag, directory, fetcher = fetch }) {
  const { tarballUrl, expectedIntegrity } = await readInsiderMetadata({ packageName, version, targetTag, fetcher });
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
  targetTag = latest ? "latest" : "promoted",
}) {
  validateSelection(packageName, version, latest);
  await mkdir(directory, { recursive: true });
  // Remove stale output first: a failed preparation must never leave a publishable record.
  await rm(join(directory, RECORD), { force: true });
  const plan = batchPlan ?? await planPromotion({ packages: [{ name: packageName, version }], env, fetcher });
  assertPlan(plan, packageName, version);
  const { hash, tarballUrl } = await readInsiderArtifact({ packageName, version, targetTag, directory, fetcher });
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
  if (!["latest", "promoted", "alpha", "beta", "rc"].includes(tag)) throw new Error("Unsupported promotion tag.");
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

export function npmTagArguments(packageName, version, registry = PUBLIC) {
  validateSelection(packageName, version, true);
  return [
    "dist-tag",
    "add",
    `${packageName}@${version}`,
    "latest",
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

export function setLatest(packageName, version, env) {
  return runPublicNpm(npmTagArguments(packageName, version), env);
}

async function publicVersion(packageName, version, fetcher) {
  const result = await fetcher(packageUrl(PUBLIC, packageName, version), {
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    headers: { "cache-control": "no-cache" },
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

export async function publishPromotion({
  packageName,
  version,
  latest,
  directory,
  env = process.env,
  fetcher = fetch,
  publisher = publishTarball,
  tagger = setLatest,
  targetTag = latest ? "latest" : "promoted",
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
  if (latest && existing && before.latest !== version) {
    await tagger(packageName, version, env);
    tagUpdated = true;
  }
  const submission = { ...record, action, tagUpdated, previousLatest: before.latest ?? null,
    latestVerified: false, publicRegistryWriteVerified: false };
  await writeFile(join(directory, "submission.json"), `${JSON.stringify(submission, null, 2)}\n`);
  return submission;
}

async function main() {
  const args = process.argv.slice(2);
  const options = { directory: resolve(".promotion") };
  const keys = { package: "packageName", version: "version", latest: "latest" };
  let publish = false;
  const seen = new Set();
  for (const arg of args) {
    if (arg === "--publish" && !publish) {
      publish = true;
      continue;
    }
    const match = /^--(package|version|latest)=(.+)$/u.exec(arg);
    if (!match || seen.has(match[1]))
      throw new Error(
        "Expected --package=<name> --version=<exact> --latest=true|false [--publish].",
      );
    seen.add(match[1]);
    options[keys[match[1]]] =
      match[1] === "latest"
        ? match[2] === "true"
          ? true
          : match[2] === "false"
            ? false
            : undefined
        : match[2];
  }
  const result = await (publish ? publishPromotion(options) : preparePromotion(options));
  let retirement;
  if (publish) {
    try {
      const retired = await retirePromoted({
        packages: [{ name: result.package, version: result.version }],
      });
      retirement = {
        status: "completed",
        retiredCount: retired?.retiredCount ?? 0,
        alreadyRetiredCount: retired?.alreadyRetiredCount ?? 0,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`::warning::Public npm promotion succeeded, but Insider retirement failed: ${message}`);
      retirement = { status: "failed", error: message };
    }
  }
  const insiderSourceRetained = !publish || retirement?.status !== "completed";
  const report = {
    package: result.package,
    version: result.version,
    integrity: result.integrity,
    latest: result.latest,
    tag: result.tag,
    tagUpdated: result.tagUpdated ?? false,
    latestVerified: result.latestVerified ?? false,
    mode: publish ? result.action : "validation-only",
    publicRegistryWriteVerified: result.publicRegistryWriteVerified === true,
    insiderSourceRetained,
    ...(retirement ? { retirement } : {}),
  };
  await writeFile(join(options.directory, "result.json"), `${JSON.stringify(report, null, 2)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `## Insider package public promotion\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n\nSubmission is not public availability. Public availability is outside promotion; do not retry publication to resolve pending review. ${insiderSourceRetained ? "Insider source is retained." : "Insider source has been retired to the read-only promoted archive."}\n`,
    );
  }
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
