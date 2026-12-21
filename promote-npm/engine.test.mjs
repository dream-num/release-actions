import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  assertPublishContext,
  downloadInsiderTarball,
  extractSanitizedOidcDiagnostics,
  formatOidcRemediationHint,
  INSIDER,
  npmPublishArguments,
  npmTagArguments,
  planPromotion,
  preparePromotion,
  PUBLIC,
  publishPromotion,
  publishTarball,
  readInsiderMetadata,
  readPublicLatestTag,
  readSanitizedNpmOidcDiagnostics,
  retirePromoted,
  setLatest,
  validatePackageName,
  validateVersion,
} from "./engine.mjs";

const execute = promisify(execFile);
const PACKAGE = "univer-workspace-cli";
const version = "0.7.0";
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: "dream-num/univer-workspace",
  BASE_BRANCH: "main",
  GITHUB_REF: "refs/heads/main",
  GITHUB_WORKFLOW_REF:
    "dream-num/univer-workspace/.github/workflows/promote-public.yml@refs/heads/main",
  GITHUB_SHA: "a".repeat(40),
  GITHUB_RUN_ID: "12",
  GITHUB_RUN_ATTEMPT: "1",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-oidc",
};

async function fixture(
  t,
  {
    packageName = PACKAGE,
    selectedVersion = version,
    latest = false,
    targetTag = latest ? "latest" : "release-0.7",
    manifest = {},
    context = env,
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "promotion-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "source");
  await mkdir(join(source, "package"), { recursive: true });
  await writeFile(
    join(source, "package/package.json"),
    JSON.stringify({
      name: packageName,
      version: selectedVersion,
      publishConfig: { registry: INSIDER, tag: "latest" },
      scripts: { prepublishOnly: "exit 91", publish: "exit 92", postpublish: "exit 93" },
      ...manifest,
    }),
  );
  const tarball = join(directory, "source.tgz");
  await execute("tar", ["-czf", tarball, "-C", source, "package"]);
  const bytes = await readFile(tarball);
  const hash = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const metadata = {
    name: packageName,
    version: selectedVersion,
    dist: { tarball: `${INSIDER}artifact.tgz`, integrity: hash },
  };
  const plan = {
    status: "completed",
    dryRun: true,
    publicRegistryWriteVerified: false,
    packageCount: 1,
    packages: [{ name: packageName, version: selectedVersion, publicVersion: "publish" }],
  };
  const state = {
    exists: true,
    packageExists: true,
    sourceLatest: selectedVersion,
    tags: { latest: "0.6.0" },
    writes: [],
  };
  const calls = [];
  const encoded = encodeURIComponent(packageName);
  const fetcher = async (url, options) => {
    const value = String(url);
    calls.push({ url: value, options });
    if (value.startsWith("https://example.invalid/oidc"))
      return Response.json({ value: "synthetic-oidc-jwt" });
    if (value === `${INSIDER}-/insider/v1/promotions?wait=true&dryRun=true`)
      return Response.json(plan);
    if (value === `${INSIDER}artifact.tgz`) return new Response(bytes);
    if (value === `${INSIDER}${encoded}`)
      return Response.json({
        name: packageName,
        versions: { [selectedVersion]: metadata },
        "dist-tags": { [targetTag]: selectedVersion, latest: state.sourceLatest, rc: selectedVersion },
      });
    if (value === `${PUBLIC}${encoded}/${selectedVersion}`)
      return state.exists ? Response.json(metadata) : new Response(null, { status: 404 });
    if (value === `${PUBLIC}${encoded}`)
      return state.packageExists
        ? Response.json({ name: packageName, "dist-tags": state.tags })
        : new Response(null, { status: 404 });
    assert.fail(`Unexpected URL ${value}`);
  };
  const publisher = async (path, ignoredEnv, tag) => {
    assert.deepEqual(await readFile(path), bytes);
    state.writes.push(`publish:${tag}`);
    state.exists = true;
    state.packageExists = true;
    state.tags[tag] = selectedVersion;
  };
  const tagger = async (name, exactVersion, _env, tag = "latest") => {
    assert.equal(name, packageName);
    assert.equal(exactVersion, selectedVersion);
    state.writes.push(tag);
    state.tags[tag] = selectedVersion;
  };
  return {
    packageName,
    version: selectedVersion,
    latest,
    targetTag,
    directory,
    env: context,
    fetcher,
    publisher,
    tagger,
    state,
    calls,
    metadata,
    plan,
    bytes,
    hash,
    tarball,
  };
}

async function prepared(t, options) {
  const f = await fixture(t, options);
  await preparePromotion(f);
  return f;
}

test("validates package names, exact SemVer, and matching default-branch workflow context", () => {
  for (const name of [PACKAGE, "@another-scope/tool", "another.tool"])
    assert.equal(validatePackageName(name), name);
  for (const name of [
    undefined,
    "",
    "../x",
    "@scope/../x",
    "pkg/path",
    "@scope/name/extra",
    "https://evil",
    "foo%2fbar",
    "a?x=1",
    "a#b",
    "A",
    "a\n",
    "--flag",
    "@scope/.hidden",
    "node_modules",
    "x".repeat(215),
  ]) {
    assert.throws(() => validatePackageName(name), /valid npm package/u);
  }
  for (const value of [version, "1.2.3-rc.1", "1.2.3+build.2"])
    assert.equal(validateVersion(value), value);
  for (const value of [
    undefined,
    "latest",
    "^0.7.0",
    "v0.7.0",
    "01.7.0",
    "1.2.3-01",
    "0.7.0\n",
    "1.2.3/../../x",
  ])
    assert.throws(() => validateVersion(value), /exact SemVer/u);
  assert.doesNotThrow(() => assertPublishContext(env));
  for (const change of [
    { GITHUB_ACTIONS: "false" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_REF: "refs/tags/v0.7.0" },
    { GITHUB_REPOSITORY: "another/repo" },
    { GITHUB_REPOSITORY: "../repo" },
    {
      GITHUB_WORKFLOW_REF: "dream-num/univer-workspace/.github/workflows/other.yml@refs/heads/main",
    },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" },
  ])
    assert.throws(() => assertPublishContext({ ...env, ...change }), /manual dispatch/u);
});

test("dry-run validates only one package and retains bytes without public registry writes", async (t) => {
  for (const latest of [true, false]) {
    const f = await fixture(t, { latest });
    const record = await preparePromotion(f);
    assert.equal(record.integrity, f.hash);
    assert.equal(record.tag, latest ? "latest" : "release-0.7");
    assert.deepEqual(await readFile(join(f.directory, record.tarball)), f.bytes);
    assert.deepEqual(f.state.writes, []);
    assert.equal(record.plan.publicRegistryWriteVerified, false);
    assert.ok(f.calls.every(({ url }) => url.startsWith(INSIDER) || url.startsWith("https://example.invalid/oidc")));
    const request = f.calls[1];
    assert.deepEqual(JSON.parse(request.options.body), { packages: [{ name: PACKAGE, version }] });
    assert.equal(request.options.headers.authorization, "Bearer synthetic-oidc-jwt");
    assert.ok(!JSON.stringify(record).includes("synthetic-oidc"));
    assert.equal(f.calls.at(-1).options.headers, undefined);
  }
});

test("copies to another repository and scoped package without code changes", async (t) => {
  const context = {
    ...env,
    GITHUB_REPOSITORY: "other-org/other-repo",
    BASE_BRANCH: "trunk",
    GITHUB_REF: "refs/heads/trunk",
    GITHUB_WORKFLOW_REF:
      "other-org/other-repo/.github/workflows/promote-public.yml@refs/heads/trunk",
  };
  const f = await prepared(t, { packageName: "@other-scope/tool", context, latest: true });
  f.state.exists = false;
  const result = await publishPromotion(f);
  assert.equal(result.package, "@other-scope/tool");
  assert.equal(result.latestVerified, false);
  assert.deepEqual(f.state.writes, ["publish:latest"]);
  assert.ok(f.calls.some(({ url }) => url === `${PUBLIC}%40other-scope%2Ftool/${version}`));
  await assert.rejects(publishPromotion({ ...f, env }), /this workflow run/u);
});

test("rejects malicious input before any registry request and binds latest intent", async (t) => {
  const f = await prepared(t);
  for (const change of [{ packageName: "../../bad" }, { version: "../x" }, { latest: undefined }]) {
    await assert.rejects(
      preparePromotion({ ...f, ...change, fetcher: () => assert.fail("no request") }),
    );
  }
  await assert.rejects(publishPromotion({ ...f, latest: true }), /this workflow run/u);
});

test("latest requires a stable version matching insider latest; non-latest can use a policy-approved prerelease", async (t) => {
  const f = await fixture(t, { latest: true });
  f.state.sourceLatest = "0.8.0";
  await assert.rejects(preparePromotion(f), /current insider latest/u);
  assert.ok(f.calls.every(({ url }) => !url.endsWith(".tgz")));
  const prerelease = await fixture(t, { selectedVersion: "1.2.3-rc.1", latest: true, targetTag: "latest" });
  await assert.rejects(preparePromotion(prerelease), /stable X.Y.Z/u);
  await preparePromotion({ ...prerelease, latest: false, targetTag: "rc" });
});

test("policy, dependency and auth rejection stops immediately without retry and deletes stale record", async (t) => {
  for (const status of [401, 403, 409, 500]) {
    const f = await fixture(t);
    await writeFile(join(f.directory, "promotion.json"), "stale");
    let calls = 0;
    await assert.rejects(
      preparePromotion({
        ...f,
        fetcher: async (url) => {
          if (String(url).startsWith("https://example.invalid/oidc")) {
            return Response.json({ value: "synthetic-oidc-jwt" });
          }
          calls += 1;
          return Response.json(
            { error: "REJECTED", message: "policy or public dependency rejected" },
            { status },
          );
        },
      }),
      new RegExp(`Insider Promotion dry-run: HTTP ${status}`, "u"),
    );
    assert.equal(calls, 1);
    await assert.rejects(readFile(join(f.directory, "promotion.json")), /ENOENT/u);
  }
});

test("rejects missing credentials, expanded plans, corrupt bytes, and wrong source manifests", async (t) => {
  const f = await fixture(t);
  await assert.rejects(preparePromotion({ ...f, env: {} }), /GitHub Actions OIDC/u);
  await assert.rejects(
    preparePromotion({ ...f, env: { INSIDER_TOKEN: "static-should-be-ignored" } }),
    /GitHub Actions OIDC/u,
  );
  for (const change of [
    { status: "running" },
    { dryRun: false },
    { publicRegistryWriteVerified: true },
    { packageCount: 2 },
    { packages: [{ name: "other", version, publicVersion: "publish" }] },
    { packages: [{ name: PACKAGE, version: "0.8.0", publicVersion: "publish" }] },
  ])
    await assert.rejects(
      preparePromotion({
        ...f,
        fetcher: async (url) =>
          String(url).startsWith("https://example.invalid/oidc")
            ? Response.json({ value: "synthetic-oidc-jwt" })
            : Response.json({ ...f.plan, ...change }),
      }),
      /exact completed single-package plan/u,
    );
  f.metadata.dist.integrity = "sha512-wrong";
  await assert.rejects(preparePromotion(f), /integrity mismatch/u);
  f.metadata.dist.tarball = `${PUBLIC}original.tgz`;
  await assert.rejects(preparePromotion(f), /still be hosted/u);
  for (const manifest of [{ name: "other" }, { version: "0.9.0" }, { private: true }]) {
    await assert.rejects(preparePromotion(await fixture(t, { manifest })), /tarball manifest/u);
  }
});

test("new versions and first publication submit an explicit tag without claiming verification", async (t) => {
  for (const latest of [true, false])
    for (const newPackage of [true, false]) {
      const f = await prepared(t, { latest });
      f.state.exists = false;
      if (newPackage) {
        f.state.packageExists = false;
        f.state.tags = {};
      }
      const result = await publishPromotion(f);
      assert.equal(result.action, "submitted");
      assert.equal(result.latestVerified, false);
      assert.equal(result.publicRegistryWriteVerified, false);
      assert.deepEqual(f.state.writes, [`publish:${latest ? "latest" : "release-0.7"}`]);
      assert.equal(f.state.tags.latest, latest ? version : newPackage ? undefined : "0.6.0");
    }
});

test("existing identical version backfills targetTag (latest or non-latest) only when needed", async (t) => {
  for (const [selectedVersion, latest, targetTag] of [
    [version, true, "latest"],
    [version, false, "release-0.7"],
    ["1.2.3-rc.1", false, "rc"],
    ["1.2.3-alpha.1", false, "alpha"],
    ["1.2.3-beta.1", false, "beta"],
  ]) {
    for (const alreadyTagged of [true, false]) {
      const f = await prepared(t, { selectedVersion, latest, targetTag });
      f.state.tags = { latest: "0.6.0", ...(alreadyTagged ? { [targetTag]: selectedVersion } : {}) };
      const result = await publishPromotion(f);
      const shouldWrite = !alreadyTagged;
      assert.equal(result.action, "reused");
      assert.equal(result.tagUpdated, shouldWrite);
      assert.equal(result.publicRegistryWriteVerified, false);
      assert.deepEqual(f.state.writes, shouldWrite ? [targetTag] : []);
      assert.equal(f.state.tags[targetTag], selectedVersion);
      if (!latest) {
        assert.equal(f.state.tags.latest, "0.6.0");
      }
    }
  }
});

test("existing identical version never rolls back a dist-tag pointing to a higher SemVer", async (t) => {
  // Retrying an older version must NOT regress rc, release-*, or latest dist-tags.
  for (const [selectedVersion, latest, targetTag, higherVersion] of [
    ["1.2.3-rc.1", false, "rc", "1.2.3-rc.2"],
    ["1.2.3-alpha.1", false, "alpha", "1.2.3-alpha.2"],
    ["0.7.0", false, "release-0.7", "0.7.2"],
    ["0.7.0", true, "latest", "0.8.0"],
  ]) {
    const f = await prepared(t, { selectedVersion, latest, targetTag });
    f.state.tags = { latest: "0.8.0", [targetTag]: higherVersion };
    const result = await publishPromotion(f);
    assert.equal(result.action, "reused");
    assert.equal(result.tagUpdated, false);
    assert.deepEqual(f.state.writes, []);
    assert.equal(f.state.tags[targetTag], higherVersion);
  }

  // Retrying a strictly higher version DOES advance the dist-tag.
  const f = await prepared(t, { selectedVersion: "1.2.3-rc.2", latest: false, targetTag: "rc" });
  f.state.tags = { latest: "1.2.2", rc: "1.2.3-rc.1" };
  const result = await publishPromotion(f);
  assert.equal(result.action, "reused");
  assert.equal(result.tagUpdated, true);
  assert.deepEqual(f.state.writes, ["rc"]);
  assert.equal(f.state.tags.rc, "1.2.3-rc.2");
  assert.equal(f.state.tags.latest, "1.2.2");
});

test("rejects context/run/version/hash/public conflicts before any write", async (t) => {
  const f = await prepared(t);
  for (const change of [
    { GITHUB_RUN_ID: "13" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_SHA: "b".repeat(40) },
  ]) {
    await assert.rejects(
      publishPromotion({ ...f, env: { ...env, ...change } }),
      /this workflow run/u,
    );
  }
  await assert.rejects(publishPromotion({ ...f, version: "0.8.0" }), /exact completed/u);
  f.metadata.dist.integrity = "sha512-conflict";
  await assert.rejects(publishPromotion(f), /readback does not match/u);
  await writeFile(join(f.directory, "original.tgz"), "tampered");
  await assert.rejects(publishPromotion(f), /integrity mismatch/u);
  assert.deepEqual(f.state.writes, []);
});

test("tag write failure fails submission", async (t) => {
  const f = await prepared(t, { latest: true });
  let writes = 0;
  await assert.rejects(publishPromotion({ ...f, tagger: async () => {
    writes += 1;
    throw new Error("tag denied");
  } }), /tag denied/u);
  assert.equal(writes, 1);
});

test("public read failures and uncertain upload failures stop without retry", async (t) => {
  const f = await prepared(t);
  await assert.rejects(
    publishPromotion({ ...f, fetcher: async () => new Response(null, { status: 403 }) }),
    /readback failed \(403\)/u,
  );
  f.state.exists = false;
  let calls = 0;
  await assert.rejects(
    publishPromotion({
      ...f,
      publisher: async () => {
        calls += 1;
        throw new Error("uncertain upload");
      },
    }),
    /uncertain upload/u,
  );
  assert.equal(calls, 1);
});

test("public npm upload and dist-tag subprocesses keep OIDC without token/config credentials", async (t) => {
  const f = await fixture(t);
  const bin = join(f.directory, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "npm"),
    `#!${process.execPath}\nconsole.log(JSON.stringify({env:process.env,args:process.argv.slice(2),cwd:process.cwd()}));\n`,
  );
  await chmod(join(bin, "npm"), 0o755);
  const context = {
    ...env,
    PATH: bin,
    RUNNER_ENVIRONMENT: "github-hosted",
    RUNNER_SECRET: "synthetic-runner-secret",
    NPM_TOKEN: "synthetic-secret",
    NODE_AUTH_TOKEN: "synthetic-secret",
    NPM_CONFIG_REGISTRY: INSIDER,
    NPM_CONFIG_USERCONFIG: "/private/npmrc",
  };
  for (const [result, args] of [
    [
      await publishTarball(f.tarball, context, "release-0.7"),
      npmPublishArguments(f.tarball, "release-0.7"),
    ],
    [await setLatest(PACKAGE, version, context), npmTagArguments(PACKAGE, version)],
  ]) {
    const observed = JSON.parse(result.stdout);
    for (const key of [
      "RUNNER_SECRET",
      "INSIDER_TOKEN",
      "NPM_TOKEN",
      "NODE_AUTH_TOKEN",
      "NPM_CONFIG_REGISTRY",
      "NPM_CONFIG_USERCONFIG",
    ])
      assert.equal(observed.env[key], undefined);
    assert.equal(observed.env.RUNNER_ENVIRONMENT, "github-hosted");
    assert.equal(observed.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
    assert.deepEqual(observed.args, args);
    assert.notEqual(observed.cwd, process.cwd());
  }
});

test("real npm uploads unchanged tarball to loopback, overriding insider registry and manifest latest tag", async (t) => {
  const f = await fixture(t, { packageName: "@loopback/tool" });
  const requests = [];
  const server = createServer(async (request, reply) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({
      method: request.method,
      url: request.url,
      body: Buffer.concat(chunks).toString(),
    });
    reply.setHeader("content-type", "application/json");
    if (request.method === "GET" && request.url.endsWith("/dist-tags")) {
      reply.end(JSON.stringify({ latest: "0.6.0" }));
    } else if (request.method === "PUT") reply.end(JSON.stringify({ ok: true }));
    else {
      reply.statusCode = 404;
      reply.end(JSON.stringify({ error: "not_found" }));
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  const port = server.address().port;
  const registry = `http://127.0.0.1:${port}/`;
  for (const tag of ["release-0.7", "latest"]) {
    await execute(
      "npm",
      [
        ...npmPublishArguments(f.tarball, tag, registry),
        // This fixture verifies upload bytes/tags only, not Sigstore signing.
        "--provenance=false",
        `--//127.0.0.1:${port}/:_authToken=synthetic-loopback-only`,
      ],
      {
        cwd: f.directory,
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          HOME: f.directory,
          NPM_CONFIG_CACHE: join(f.directory, "cache"),
          NPM_CONFIG_GLOBALCONFIG: join(f.directory, "empty-global.npmrc"),
        },
      },
    );
    const document = JSON.parse(requests.filter(({ method }) => method === "PUT").at(-1).body);
    assert.deepEqual(document["dist-tags"], { [tag]: version });
    assert.deepEqual(Buffer.from(Object.values(document._attachments)[0].data, "base64"), f.bytes);
    assert.equal(document.versions[version].dist.integrity, f.hash);
    assert.equal(document.versions[version].publishConfig.registry, INSIDER);
  }
  await execute(
    "npm",
    [
      ...npmTagArguments(f.packageName, version, registry),
      `--//127.0.0.1:${port}/:_authToken=synthetic-loopback-only`,
    ],
    {
      cwd: f.directory,
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: f.directory,
        NPM_CONFIG_CACHE: join(f.directory, "cache"),
        NPM_CONFIG_GLOBALCONFIG: join(f.directory, "empty-global.npmrc"),
      },
    },
  );
  const tagWrite = requests.find(
    ({ method, url }) => method === "PUT" && url.endsWith("/dist-tags/latest"),
  );
  assert.equal(JSON.parse(tagWrite.body), version);
  assert.match(decodeURIComponent(tagWrite.url), /@loopback\/tool/u);
  assert.deepEqual(await readFile(f.tarball), f.bytes);
});

test("real insider protocol selects versions from one packument and follows trusted OSS without credentials", async (t) => {
  for (const packageName of [PACKAGE, "@scope/tool"]) {
    const f = await fixture(t, { packageName, latest: true });
    const oss = "https://insider-npm.oss-cn-shenzhen.aliyuncs.com/insider-npm-registry/v1/packages/example/versions/0.7.0/package.tgz";
    const calls = [];
    const record = await preparePromotion({ ...f, fetcher: async (url, options) => {
      calls.push({url:String(url), options});
      if (String(url) === f.metadata.dist.tarball) return new Response(null,{status:302,headers:{location:oss}});
      if (String(url) === oss) return new Response(f.bytes);
      return f.fetcher(url, options);
    }});
    assert.equal(record.integrity, f.hash);
    assert.equal(calls.filter(c=>c.url===`${INSIDER}${encodeURIComponent(packageName)}`).length,1);
    assert.ok(!calls.some(c=>c.url===`${INSIDER}${encodeURIComponent(packageName)}/${version}`));
    for (const call of calls.filter(c=>c.url===oss||c.url===f.metadata.dist.tarball)) {
      assert.equal(call.options.headers,undefined);
      assert.equal(call.options.method,"GET");
      assert.equal(call.options.redirect,"manual");
      assert.ok(!JSON.stringify(call).includes(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN));
      assert.ok(!JSON.stringify(call).includes("synthetic-oidc-jwt"));
    }
  }
});

test("tarball rejects non-http(s) and loop redirects before following", async () => {
  for (const target of ["file:///etc/passwd", "ftp://example.invalid/a", `${INSIDER}artifact.tgz`]) {
    let calls=0;
    await assert.rejects(downloadInsiderTarball(`${INSIDER}artifact.tgz`,async()=>{calls++;return new Response(null,{status:302,headers:{location:target}})}),/invalid redirect destination|loop/u);
    assert.equal(calls,1);
  }
});

test("tarball redirect limit and missing location stop without credentialed retries", async () => {
  let calls=0;
  await assert.rejects(downloadInsiderTarball(`${INSIDER}artifact.tgz`,async()=>new Response(null,{status:302,headers:{location:`${INSIDER}next-${++calls}`}})),/redirect limit/u);
  assert.equal(calls,4);
  await assert.rejects(downloadInsiderTarball(`${INSIDER}artifact.tgz`,async()=>new Response(null,{status:302})),/missing location/u);
});

test("packument redirects, missing version, and corrupted redirected tarball cannot produce a plan", async(t)=>{
  const f=await fixture(t);const packument=`${INSIDER}${PACKAGE}`;
  await assert.rejects(preparePromotion({...f,fetcher:async(url,opts)=>String(url)===packument?new Response(null,{status:302,headers:{location:PUBLIC}}):f.fetcher(url,opts)}),/Insider packument: HTTP 302/u);
  await assert.rejects(preparePromotion({...f,fetcher:async(url,opts)=>String(url)===packument?Response.json({name:PACKAGE,versions:{}}):f.fetcher(url,opts)}),/metadata does not match/u);
  const oss="https://insider-npm.oss-cn-shenzhen.aliyuncs.com/insider-npm-registry/v1/packages/a";
  await assert.rejects(preparePromotion({...f,fetcher:async(url,opts)=>String(url)===f.metadata.dist.tarball?new Response(null,{status:302,headers:{location:oss}}):String(url)===oss?new Response("corrupt"):f.fetcher(url,opts)}),/integrity mismatch/u);
  await assert.rejects(readFile(join(f.directory,"promotion.json")),/ENOENT/u);
});

test("safe transport diagnostics identify stage and code without echoing tokens, URLs or bodies", async(t)=>{
  const f=await fixture(t);
  const secretToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  for (const [cause,pattern] of [[{message:"unexpected redirect"},/unexpected redirect/u],[{code:"ENOTFOUND",message:secretToken},/ENOTFOUND/u],[{message:`secret ${secretToken}`},/fetch failed/u]]) {
    await assert.rejects(preparePromotion({...f,fetcher:async(url)=>{if (String(url).startsWith("https://example.invalid/oidc")) return Response.json({value:"synthetic-oidc-jwt"}); throw new TypeError(`secret ${secretToken}`,{cause})}}),e=>{assert.match(e.message,/Insider Promotion dry-run/u);assert.match(e.message,pattern);assert.ok(!e.message.includes(secretToken));return true});
  }
  await assert.rejects(preparePromotion({...f,fetcher:async(url)=>String(url).startsWith("https://example.invalid/oidc")?Response.json({value:"synthetic-oidc-jwt"}):new Response(secretToken,{status:403})}),e=>!e.message.includes(secretToken)&&e.message.includes("HTTP 403"));
});

test("HTTP 200 invalid JSON never echoes sensitive response prefixes", async (t) => {
  const secret="synthetic-sensitive-example";
  for (const stage of ["dry-run", "packument"]) {
    const f=await fixture(t);
    await assert.rejects(preparePromotion({...f,fetcher:async(url,opts)=>
      (stage==="dry-run"&&String(url).includes("promotions?"))||(stage==="packument"&&String(url)===`${INSIDER}${PACKAGE}`)
        ?new Response(secret):f.fetcher(url,opts)
    }),e=>{assert.match(e.message,/Insider .*: invalid JSON response/u);assert.ok(!e.message.includes("synthetic"));return true});
    await assert.rejects(readFile(join(f.directory,"promotion.json")),/ENOENT/u);
  }
  const f=await prepared(t);
  await assert.rejects(publishPromotion({...f,fetcher:async()=>new Response(secret)}),e=>e.message==="Public readback: invalid JSON response");
  assert.deepEqual(f.state.writes,[]);
});


test("tarball follows storage redirects across public, internal, http, and presigned URLs without credentials", async () => {
  for (const target of [
    `${INSIDER}new-layout/original.tgz`,
    "https://insider-npm.oss-cn-shenzhen.aliyuncs.com/changed-layout/object-123",
    "https://insider-npm.oss-cn-shenzhen-internal.aliyuncs.com/insider-npm-registry/v1/object-123",
    "http://insider-npm.oss-cn-shenzhen-internal.aliyuncs.com/insider-npm-registry/v1/object-123",
    "https://storage.example.com/tarballs/object-123?Expires=1800000000&Signature=abc",
  ]) {
    const calls=[];
    const bytes=await downloadInsiderTarball(`${INSIDER}original.tgz`,async (url,options)=>{
      calls.push(String(url));
      assert.equal(options.headers,undefined);
      return calls.length===1?new Response(null,{status:302,headers:{location:target}}):new Response("original");
    });
    assert.deepEqual(calls,[`${INSIDER}original.tgz`,target]);
    assert.equal(bytes.toString(),"original");
  }
});

test("delayed public availability does not fail submission or cause a post-upload registry read", async (t) => {
  const f = await prepared(t, { latest: true });
  f.state.exists = false;
  let submitted = false;
  let writes = 0;
  const result = await publishPromotion({ ...f, publisher: async () => { submitted = true; writes++; }, fetcher: async (url, options) => {
    assert.equal(submitted, false, "submission must not perform post-upload reads");
    return f.fetcher(url, options);
  }});
  assert.equal(result.action, "submitted");
  assert.equal(result.publicRegistryWriteVerified, false);
  assert.equal(writes, 1);
});

test("a failed new submission clears a previous receipt without deleting the prepared artifact", async (t) => {
  const f = await prepared(t);
  await publishPromotion(f);
  await assert.rejects(publishPromotion({ ...f, env: {} }), /manual dispatch/u);
  await assert.rejects(readFile(join(f.directory, "submission.json")), /ENOENT/u);
  assert.deepEqual(await readFile(join(f.directory, "original.tgz")), f.bytes);
  assert.equal(JSON.parse(await readFile(join(f.directory, "promotion.json"), "utf8")).version, version);
});

test("public publication explicitly requests provenance by default and omits it when disabled for private repos", () => {
  const pubArgs = npmPublishArguments("original.tgz", "latest");
  assert.ok(pubArgs.includes("--provenance=true"));
  assert.ok(!pubArgs.includes("--provenance=false"));

  const alphaArgs = npmPublishArguments("original.tgz", "alpha", undefined, { provenance: false });
  assert.ok(alphaArgs.includes("--tag=alpha"));
  assert.ok(!alphaArgs.some((a) => a.startsWith("--provenance")));
});

test("assertPublishContext accepts any promote-*.yml workflow and rejects non-matching filenames", () => {
  for (const wf of [
    "promote-public.yml",
    "promote-office-sdk-public.yml",
    "promote-cli-public.yml",
    "promote-doc-typst.yml",
  ]) {
    assertPublishContext({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "dream-num/univer-cli-sdk",
      BASE_BRANCH: "main",
      GITHUB_REF: "refs/heads/main",
      GITHUB_WORKFLOW_REF: `dream-num/univer-cli-sdk/.github/workflows/${wf}@refs/heads/main`,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
    });
  }
  for (const badWf of [
    "promote.yml",
    "promote-.yml",
    "promote-public.yaml",
    "promote-sub/public.yml",
    "release.yml",
  ]) {
    assert.throws(
      () =>
        assertPublishContext({
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY: "dream-num/univer-cli",
          BASE_BRANCH: "main",
          GITHUB_REF: "refs/heads/main",
          GITHUB_WORKFLOW_REF: `dream-num/univer-cli/.github/workflows/${badWf}@refs/heads/main`,
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
        }),
      /manual dispatch/u,
    );
  }
  assert.throws(() => npmPublishArguments("original.tgz", "promoted"), /Unsupported promotion tag/u);
  assert.deepEqual(
    npmTagArguments(PACKAGE, "1.2.3-rc.1", PUBLIC, "rc"),
    ["dist-tag", "add", `${PACKAGE}@1.2.3-rc.1`, "rc", `--registry=${PUBLIC}`, "--userconfig=/dev/null"],
  );
  assert.throws(() => npmTagArguments(PACKAGE, "1.2.3-rc.1", PUBLIC, "latest"), /stable X.Y.Z/u);
  assert.throws(() => npmTagArguments(PACKAGE, version, PUBLIC, "promoted"), /Unsupported promotion tag/u);
});

test("planPromotion mints a GitHub Actions OIDC JWT when INSIDER_TOKEN is omitted", async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    if (String(url).startsWith("https://token.actions.githubusercontent.com/oidc")) {
      return new Response(JSON.stringify({ value: "eyJ.oidc.jwt" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      status: "completed",
      dryRun: true,
      publicRegistryWriteVerified: false,
      packageCount: 1,
      packages: [{ name: "@univer-cli/api-reference", version: "1.7.0-alpha.1", publicVersion: "publish" }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const plan = await planPromotion({
    packages: [{ name: "@univer-cli/api-reference", version: "1.7.0-alpha.1" }],
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/oidc?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-secret",
    },
    fetcher,
  });

  assert.equal(plan.status, "completed");
  assert.equal(calls.length, 2);
  assert.ok(String(calls[0].url).includes("audience=https%3A%2F%2Finsider-npm-registry.univer.work"));
  assert.equal(calls[0].init.headers.authorization, "Bearer req-secret");
  assert.equal(calls[1].init.headers.authorization, "Bearer eyJ.oidc.jwt");
});

test("retirePromoted authenticates via OIDC and retries transient failures", async () => {
  const calls = [];
  let postAttempts = 0;
  const fetcher = async (url, init = {}) => {
    calls.push({ url, init });
    if (String(url).startsWith("https://token.actions.githubusercontent.com/")) {
      return new Response(JSON.stringify({ value: "eyJ.oidc.retire" }), { status: 200 });
    }
    postAttempts += 1;
    if (postAttempts === 1) {
      return new Response(JSON.stringify({ error: "Public Registry lag" }), { status: 409 });
    }
    return new Response(JSON.stringify({
      status: "completed",
      dryRun: false,
      packageCount: 1,
      retiredCount: 1,
      alreadyRetiredCount: 0,
    }), { status: 200 });
  };

  const result = await retirePromoted({
    packages: [{ name: "@univer-cli/api-reference", version: "1.7.0-alpha.1" }],
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/oidc?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-secret",
    },
    fetcher,
    retryDelaysMs: [1, 1],
  });

  assert.equal(result.retiredCount, 1);
  assert.equal(postAttempts, 2);
  assert.equal(calls[1].url, `${INSIDER}-/insider/v1/retire-promoted`);
  assert.equal(calls[1].init.headers.authorization, "Bearer eyJ.oidc.retire");
});

test("extractSanitizedOidcDiagnostics keeps only allowlisted OIDC failure lines and redacts secrets", () => {
  const fakeJwt = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJyZXBvOmRyZWFtLW51bSJ9.sig1234567890";
  const sampleLog = [
    "29 http fetch GET https://token.actions.githubusercontent.com/idtoken?sig=supersecret&audience=npm 200 120ms",
    "30 http fetch POST 404 https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@univerjs-pro%2fcollaboration-service?debug=1&token=leak 526ms",
    `31 verbose oidc Failed token exchange request with body message: OIDC token exchange error - package not found Bearer secret-bearer ${fakeJwt} npm_abcdefghijklmno _authToken=rawsecret token="quotedsecret"`,
    "32 verbose oidc Successfully retrieved and set token",
    "33 silly config _authToken=should-never-appear",
    "34 http fetch PUT 404 https://registry.npmjs.org/@univerjs-pro%2fcollaboration-service 301ms",
  ].join("\n");

  const lines = extractSanitizedOidcDiagnostics(sampleLog);
  assert.equal(lines.length, 2);
  assert.equal(
    lines[0],
    "30 http fetch POST 404 https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@univerjs-pro%2fcollaboration-service 526ms",
  );
  assert.match(lines[1], /^31 verbose oidc Failed token exchange request with body message: OIDC token exchange error - package not found/);
  assert.doesNotMatch(lines.join("\n"), /supersecret|secret-bearer|eyJhbGci|npm_abcdefghijklmno|rawsecret|quotedsecret|should-never-appear|debug=1/);
  assert.match(lines[1], /Bearer \[REDACTED\]/);
  assert.match(lines[1], /\[REDACTED_JWT\]/);
  assert.match(lines[1], /\[REDACTED_TOKEN\]/);
});

test("extractSanitizedOidcDiagnostics enforces line count and line length bounds", () => {
  const longMessage = "x".repeat(400);
  const logText = Array.from(
    { length: 15 },
    (_, i) => `${i + 1} verbose oidc Failed token exchange request ${longMessage}`,
  ).join("\n");

  const lines = extractSanitizedOidcDiagnostics(logText);
  assert.equal(lines.length, 10);
  assert.equal(lines[0].length, 303);
  assert.ok(lines[0].endsWith("..."));
});

test("readSanitizedNpmOidcDiagnostics reads cache _logs safely and handles missing directories", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "promote-npm-oidc-diag-"));
  try {
    assert.deepEqual(await readSanitizedNpmOidcDiagnostics(join(tempRoot, "missing")), []);

    const logsDir = join(tempRoot, "_logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, "2026-12-11T00_00_00_000Z-debug-0.log"),
      [
        "10 http fetch POST 404 https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/demo-pkg 400ms",
        "11 verbose oidc Failed token exchange request with body message: OIDC token exchange error - package not found",
      ].join("\n"),
    );

    const lines = await readSanitizedNpmOidcDiagnostics(tempRoot);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /POST 404/);
    assert.match(lines[1], /package not found/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("formatOidcRemediationHint outputs actionable npm trust github CLI command on OIDC failures", () => {
  assert.equal(formatOidcRemediationHint("plain network timeout"), "");

  const notFoundHint = formatOidcRemediationHint(
    "OIDC token exchange error - package not found",
    {
      packageName: "@univerkit/html-view",
      repository: "dream-num/univerkit",
      workflowRef: "dream-num/univerkit/.github/workflows/promote-public.yml@refs/heads/main",
    },
  );
  assert.match(notFoundHint, /npm publish --registry=https:\/\/registry\.npmjs\.org\/ --access public --tag bootstrap/);
  assert.match(
    notFoundHint,
    /npm trust github @univerkit\/html-view --file promote-public\.yml --repository dream-num\/univerkit --allow-publish --registry https:\/\/registry\.npmjs\.org\/ --yes/,
  );

  const genericOidcHint = formatOidcRemediationHint(
    "OIDC token exchange error - invalid claims",
    {
      packageName: "@univerkit/html-view",
      repository: "dream-num/univerkit",
      workflowRef: "dream-num/univerkit/.github/workflows/promote-public.yml@refs/heads/main",
    },
  );
  assert.doesNotMatch(genericOidcHint, /Bootstrap initial package/);
  assert.match(genericOidcHint, /npm trust github @univerkit\/html-view --file promote-public\.yml/);
});

test("publishPromotion appends OIDC remediation hint once when publisher fails on OIDC exchange", async (t) => {
  const f = await prepared(t, { latest: true });
  f.state.exists = false;
  f.state.packageExists = false;

  await assert.rejects(
    publishPromotion({
      ...f,
      publisher: async () => {
        throw new Error(
          "npm publish failed\nOIDC diagnostics (redacted):\n30 http fetch POST 404 https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@dream-num%2fdemo 526ms",
        );
      },
    }),
    (err) => {
      assert.match(err.message, /OIDC remediation:/);
      assert.match(err.message, /npm publish --registry=https:\/\/registry\.npmjs\.org\/ --access public --tag bootstrap/);
      assert.match(
        err.message,
        /npm trust github univer-workspace-cli --file promote-public\.yml --repository dream-num\/univer-workspace --allow-publish --registry https:\/\/registry\.npmjs\.org\/ --yes/,
      );
      assert.equal((err.message.match(/OIDC remediation:/g) || []).length, 1);
      return true;
    },
  );
});

test("B5 & perf: readInsiderMetadata decouples insiderTag from targetTag and readPublicLatestTag uses abbreviated packument header", async (t) => {
  const f = await fixture(t, {
    selectedVersion: "0.15.1",
    latest: true,
    targetTag: "latest",
  });
  let seenPublicAccept;
  const customFetcher = async (url, options = {}) => {
    const value = String(url);
    if (value === `${INSIDER}${encodeURIComponent(PACKAGE)}`) {
      return Response.json({
        name: PACKAGE,
        versions: { "0.15.1": f.metadata },
        "dist-tags": { "release-0.15": "0.15.1", latest: "0.16.0" },
      });
    }
    if (value === `${PUBLIC}${encodeURIComponent(PACKAGE)}`) {
      seenPublicAccept = options.headers?.accept;
      return Response.json({ name: PACKAGE, "dist-tags": { latest: "0.15.0" } });
    }
    return f.fetcher(url, options);
  };
  await assert.rejects(
    readInsiderMetadata({ packageName: PACKAGE, version: "0.15.1", targetTag: "latest", fetcher: customFetcher }),
    /latest requires the selected version to be the current insider latest/,
  );
  const ok = await readInsiderMetadata({
    packageName: PACKAGE,
    version: "0.15.1",
    targetTag: "latest",
    insiderTag: "release-0.15",
    fetcher: customFetcher,
  });
  assert.equal(ok.expectedIntegrity, f.hash);
  const latestTag = await readPublicLatestTag(PACKAGE, customFetcher);
  assert.equal(latestTag, "0.15.0");
  assert.match(seenPublicAccept ?? "", /application\/vnd\.npm\.install-v1\+json/u);
});
