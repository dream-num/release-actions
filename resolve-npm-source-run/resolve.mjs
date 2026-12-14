import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFile} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseBatch} from '../promote-npm/batch.mjs';
import {INSIDER,validatePackageName,validateVersion} from '../promote-npm/engine.mjs';

const api = 'https://api.github.com';
const receiptLimit = 64 * 1024;
const safeID = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u;
const sha = /^[a-f0-9]{40}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const hash = data => 'sha256:' + createHash('sha256').update(data).digest('hex');
const require = (ok, message) => { if (!ok) throw Error(message); };
const keysAre = (value, keys) => value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

async function body(response, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    require(bytes <= limit,'GitHub response is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const workflowPath = /^\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)$/u;
const producerFilePath = /^\.github\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.json$/u;
const exactTag = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u;
const allowedBranchPattern = /^refs\/heads\/(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)(?:\/\*)?$/u;
const stableSemverPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
const promotablePrereleasePattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(alpha|beta|rc)\.[0-9A-Za-z.-]+$/u;

export function derivePromotableDistTag(version) {
  if (stableSemverPattern.test(version)) return 'latest';
  const pre = promotablePrereleasePattern.exec(version);
  if (pre) return pre[4];
  throw Error(`Promotable version must be X.Y.Z or X.Y.Z-(alpha|beta|rc).<n>; got ${version}`);
}

function matchesAllowedRef(ref, allowedRefs) {
  return allowedRefs.some(pattern =>
    pattern.endsWith('/*')
      ? ref.startsWith(pattern.slice(0, -1))
      : ref === pattern,
  );
}

async function resolveBranchVersionRun({root, policy, source, version, json, request, headers, now}) {
  const runsPath = root + '/actions/workflows/' + source.workflowId + '/runs?' +
    new URLSearchParams({event: policy.event, per_page: '30'});
  async function candidates() {
    const result = await json(runsPath);
    require(Array.isArray(result?.workflow_runs), 'Branch run list is invalid');
    const found = new Map();
    for (const run of result.workflow_runs) {
      if (typeof run?.head_branch !== 'string') continue;
      const fullRef = 'refs/heads/' + run.head_branch;
      if (!matchesAllowedRef(fullRef, policy.allowedRefs)) continue;
      require(safeID(run.id) && safeID(run.run_attempt) &&
        typeof run.head_sha === 'string' && sha.test(run.head_sha) &&
        run.path === policy.workflow && run.workflow_id === source.workflowId && run.event === policy.event &&
        run.repository?.id === source.repositoryId && run.repository.full_name === policy.repository &&
        run.head_repository?.id === source.repositoryId && run.head_repository.full_name === policy.repository &&
        validDate(run.created_at) && !found.has(run.id),
        'Branch run list contains unverified or duplicate candidates');
      found.set(run.id, run);
    }
    return [...found.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }

  const seen = await candidates();
  const eligible = seen.filter(run => !(run.status === 'completed' && run.conclusion === 'cancelled'));
  const titleMentionsVersion = run =>
    typeof run.display_title === 'string' &&
    new RegExp(`(^|[^0-9A-Za-z._-])${version.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}($|[^0-9A-Za-z._-])`, 'u')
      .test(run.display_title);

  const titledMatches = eligible.filter(titleMentionsVersion);
  const toInspect = titledMatches.length > 0 ? titledMatches : eligible.slice(0, 10);

  let chosen;
  for (const run of toInspect) {
    if (run.status !== 'completed' || run.conclusion !== 'success') {
      if (titleMentionsVersion(run)) {
        throw Error('Newest release run for this version did not succeed; no older release selected');
      }
      continue;
    }
    const name = 'insider-release-v1-' + run.run_attempt;
    const artifacts = await json(root + '/actions/runs/' + run.id + '/artifacts?per_page=100&name=' + name);
    const artifact = artifacts?.artifacts?.[0];
    if (!(artifacts?.total_count === 1 && artifact?.name === name && safeID(artifact.id) &&
        artifact.expired === false && validDate(artifact.expires_at) && Date.parse(artifact.expires_at) > now &&
        safeID(artifact.size_in_bytes) && artifact.size_in_bytes <= receiptLimit &&
        typeof artifact.digest === 'string' && digestPattern.test(artifact.digest))) {
      if (titleMentionsVersion(run)) {
        throw Error('Newest release run for this version has no valid receipt; no older release selected');
      }
      continue;
    }
    const dlRes = await request(api + root + '/actions/artifacts/' + artifact.id + '/zip', {headers});
    require(dlRes.status === 302, 'GitHub did not return a receipt download URL');
    let location;
    try { location = new URL(dlRes.headers.get('location')); } catch { throw Error('Invalid receipt download URL'); }
    require(location.protocol === 'https:' && !location.username && !location.password && !location.hash && !location.port &&
      /^(?:[a-z0-9]+\.blob\.core\.windows\.net|[a-z0-9-]+\.actions\.githubusercontent\.com)$/u.test(location.hostname),
      'Untrusted receipt storage origin');
    const download = await request(location.href, {});
    require(download.status === 200, 'Receipt download failed');
    const zip = await body(download, receiptLimit);
    require(zip.length === artifact.size_in_bytes && hash(zip) === artifact.digest, 'Receipt archive digest mismatch');
    const receipt = readReceipt(zip);
    if (Array.isArray(receipt?.packages) &&
        receipt.packages.some(item => item?.name === policy.versionPackage && item?.version === version)) {
      chosen = run;
      break;
    }
  }

  require(chosen, `No successful publishing run matched version ${version} on allowed branches`);
  const expectedRef = 'refs/heads/' + chosen.head_branch;
  return {
    runId: String(chosen.id),
    commit: chosen.head_sha,
    attempt: chosen.run_attempt,
    expectedRef,
    assertUnchanged: async () => {
      const finalRuns = await candidates();
      const idx = finalRuns.findIndex(r => r.id === chosen.id);
      require(idx !== -1, 'Selected branch run disappeared during verification');
      const newerConflict = finalRuns.slice(0, idx).some(r =>
        !(r.status === 'completed' && r.conclusion === 'cancelled') && titleMentionsVersion(r));
      require(!newerConflict, 'A newer release run for this version appeared during verification');
    },
  };
}

async function resolveTaggedRun({root, policy, source, tag, json}) {
  const refPath = root+'/git/ref/tags/'+encodeURIComponent(tag);
  const exactRef = 'refs/tags/'+tag;
  const tagRef = await json(refPath);
  function refIdentity(ref) {
    require(ref?.ref === exactRef && ['tag','commit'].includes(ref.object?.type) &&
      typeof ref.object.sha === 'string' && sha.test(ref.object.sha),'Git tag identity is not verifiable');
    return ref.object;
  }
  const pointer = refIdentity(tagRef);
  let object = pointer;
  for(let depth=0;object.type==='tag';depth++){
    require(depth < 5,'Git tag nesting is too deep');
    const sub = await json(root+'/git/tags/'+object.sha);
    require(sub?.sha === object.sha && ['tag','commit'].includes(sub.object?.type) &&
      typeof sub.object.sha === 'string' && sha.test(sub.object.sha),'Annotated Git tag is not verifiable');
    object = sub.object;
  }
  const commit = object.sha;
  const runsPath = root+'/actions/workflows/'+source.workflowId+'/runs?'+
    new URLSearchParams({head_sha:commit,event:policy.event,per_page:'100'});
  async function candidates() {
    const result = await json(runsPath);
    require(Array.isArray(result?.workflow_runs) && result.workflow_runs.length === result.total_count &&
      result.workflow_runs.length <= 100,'Tag run list is incomplete; use an exact run ID');
    const found = new Map();
    for (const run of result.workflow_runs) {
      // A SHA can be shared by tag and branch workflow runs.
      if (run?.head_branch !== tag) continue;
      require(safeID(run.id) && safeID(run.run_attempt) && run.head_sha === commit &&
        run.path === policy.workflow && run.workflow_id === source.workflowId && run.event === policy.event &&
        run.repository?.id === source.repositoryId && run.repository.full_name === policy.repository &&
        run.head_repository?.id === source.repositoryId && run.head_repository.full_name === policy.repository &&
        validDate(run.created_at) && !found.has(run.id),'Tag run list contains unverified or duplicate candidates');
      found.set(run.id,run);
    }
    return [...found.values()].sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at));
  }
  const seen = await candidates();
  const eligible = seen.filter(run=>!(run.status==='completed' && run.conclusion==='cancelled'));
  let chosen;
  for(let i=0;i<eligible.length;i++){
    const run = eligible[i];
    require(!eligible[i+1] || Date.parse(run.created_at) !== Date.parse(eligible[i+1].created_at),
      'Multiple tag runs have the same creation time; select an exact run ID');
    require(run.status === 'completed','Newest tag run has not completed; no older release selected');
    // The reviewed workflow may declare one trusted build-only signature. Without
    // that contract (or complete latest-attempt job data), never skip a candidate.
    if (policy.prepareJob && run.conclusion === 'success') {
      const jobs = await json(root+'/actions/runs/'+run.id+'/attempts/'+run.run_attempt+'/jobs?per_page=100');
      require(Array.isArray(jobs?.jobs) && jobs.jobs.length === jobs.total_count &&
        jobs.jobs.length <= 100,'Latest tag run job list is incomplete');
      const publish = jobs.jobs.filter(j=>j.name===policy.publishJob);
      const prepare = jobs.jobs.filter(j=>j.name===policy.prepareJob);
      require(publish.length===1 && publish[0].run_attempt===run.run_attempt &&
        publish[0].status==='completed','Latest tag run has no conclusive publish job; no older release selected');
      if (publish[0].conclusion==='skipped') {
        require(prepare.length===1 && prepare[0].run_attempt===run.run_attempt &&
          prepare[0].status==='completed' && prepare[0].conclusion==='success',
          'Cannot prove that latest tag run is build-only');
        continue;
      }
    }
    chosen = run;
    break;
  }
  require(chosen,'No publishing run matched the exact Git tag');
  return {runId:String(chosen.id),commit,attempt:chosen.run_attempt,assertUnchanged:async()=>{
    const current = refIdentity(await json(refPath));
    require(current.type===pointer.type && current.sha===pointer.sha,'Git tag moved during resolution');
    const finalRuns = await candidates();
    const prefix = list=>list.slice(0,list.findIndex(r=>r.id===chosen.id)+1)
      .map(r=>[r.id,r.run_attempt,r.status,r.conclusion,r.created_at]);
    require(finalRuns.some(r=>r.id===chosen.id) &&
      JSON.stringify(prefix(seen))===JSON.stringify(prefix(finalRuns)),
      'Latest tag run changed during resolution; retry without falling back');
  }};
}

function readReceipt(zip) {
  const child = spawnSync('python3', ['-I',fileURLToPath(new URL('./read-receipt.py',import.meta.url))], {
    input:zip, encoding:'utf8', maxBuffer:receiptLimit, timeout:5000, stdio:['pipe','pipe','ignore'],
    env:{PATH:process.env.PATH},
  });
  require(child.status === 0,'Invalid receipt ZIP');
  try { return JSON.parse(child.stdout); } catch { throw Error('Invalid receipt JSON'); }
}

export async function resolveRun({repository, runId, producer, producerFile, token, workflow, tag, version}, {fetcher=fetch, now=Date.now(), callerRepository, callerRepositoryId}={}) {
  const byVersion = version !== undefined && version !== '';
  const byTag = byVersion || !!tag || !!workflow;
  require(byTag ? (!runId && typeof workflow==='string' && workflowPath.test('.github/workflows/'+workflow) &&
    (byVersion ? !tag : typeof tag==='string' && exactTag.test(tag) && !tag.includes('..')))
    : (typeof runId==='string' && /^[1-9][0-9]*$/u.test(runId) && safeID(Number(runId))),
    'Provide either an exact run ID or a workflow filename and Git tag or version');
  if (byVersion) {
    if (typeof version === 'string' && /^v[0-9]/u.test(version)) version = version.slice(1);
    validateVersion(version);
  }
  require(typeof repository === 'string' && repositoryPattern.test(repository) && !/\/(?:\.|\.\.)$/u.test(repository) && repository.length <= 150, 'Invalid source repository');
  const hasProducer = producer !== undefined && producer !== '';
  const hasProducerFile = producerFile !== undefined && producerFile !== '';
  require(hasProducer !== hasProducerFile, 'Provide either producer JSON or producer-file');
  const root = '/repos/' + repository;
  const sourceOwner = repository.split('/')[0];
  const headers = {accept:'application/vnd.github+json','x-github-api-version':'2022-11-28',
    ...(token ? {authorization:'Bearer '+token} : {})};
  async function request(url, options) {
    try { return await fetcher(url,{...options,redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(10000)}); }
    catch { throw Error('GitHub source request failed'); }
  }
  async function json(path) {
    const result = await request(api + path,{headers});
    require(result.status === 200,'GitHub source API did not return the requested record');
    const bytes = await body(result,1024*1024);
    try { return JSON.parse(bytes); } catch { throw Error('Invalid GitHub source metadata'); }
  }
  function verifyRepositoryRecord(repo) {
    require(repo?.full_name === repository && safeID(repo.id) && repo.owner?.login === sourceOwner &&
      safeID(repo.owner.id), 'GitHub did not confirm the exact source repository and owner');
    if (callerRepository === repository) {
      require(typeof callerRepositoryId === 'string' && String(repo.id) === callerRepositoryId,
        'Source repository does not match the running workflow repository');
    }
  }
  let preFetchedRepo;
  let policyFileCheck;
  if (hasProducerFile) {
    require(typeof producerFile === 'string' && producerFilePath.test(producerFile) &&
      !producerFile.includes('..') && producerFile.length <= 200, 'Invalid producer policy file path');
    preFetchedRepo = await json(root);
    verifyRepositoryRecord(preFetchedRepo);
    require(typeof preFetchedRepo.default_branch === 'string' && /^[A-Za-z0-9._/-]{1,128}$/u.test(preFetchedRepo.default_branch),
      'GitHub did not return a valid default branch for source repository');
    const defaultBranch = preFetchedRepo.default_branch;
    const policyApiPath = root + '/contents/' + producerFile.split('/').map(encodeURIComponent).join('/') +
      '?ref=' + encodeURIComponent('refs/heads/' + defaultBranch);
    const readPolicyRecord = async () => {
      const record = await json(policyApiPath);
      require(record?.type === 'file' && record?.encoding === 'base64' &&
        typeof record.content === 'string' && typeof record.sha === 'string' && sha.test(record.sha),
        'GitHub did not return a valid producer policy file');
      return record;
    };
    const initialPolicy = await readPolicyRecord();
    producer = Buffer.from(initialPolicy.content.replace(/\s+/gu, ''), 'base64').toString('utf8');
    policyFileCheck = async (currentRepo) => {
      require(currentRepo.default_branch === defaultBranch, 'Source repository default branch changed during verification');
      const latestPolicy = await readPolicyRecord();
      require(latestPolicy.sha === initialPolicy.sha, 'Producer policy file changed during verification');
    };
  }
  require(typeof producer === 'string' && Buffer.byteLength(producer) <= 32 * 1024,'Invalid producer policy');
  let p;
  try { p = JSON.parse(producer); } catch { throw Error('Invalid producer policy JSON'); }
  const byBranchVersion = byVersion && !tag && Object.hasOwn(p ?? {}, 'allowedRefs');
  const policyKeys = byBranchVersion
    ? ['repository','workflow','event','allowedRefs','publishJob','versionPackage','packages']
    : ['repository','workflow','event','ref','publishJob','packages'];
  // Existing automated callers may still supply an immutable identity pin.
  if (Object.hasOwn(p ?? {},'repositoryId')) policyKeys.push('repositoryId');
  if (byTag && !byBranchVersion && Object.hasOwn(p ?? {},'prepareJob')) policyKeys.push('prepareJob');
  const checkTagVersion = !byBranchVersion && byTag && (byVersion || Object.hasOwn(p ?? {},'tagPrefix') || Object.hasOwn(p ?? {},'versionPackage'));
  if (checkTagVersion) {
    policyKeys.push('tagPrefix','versionPackage');
    require(typeof p?.tagPrefix==='string' && /^[A-Za-z0-9_-]{0,32}$/u.test(p.tagPrefix) &&
      typeof p.versionPackage==='string','Version input requires a reviewed tag prefix and version package');
    if (byVersion) tag = p.tagPrefix + version;
    require(exactTag.test(tag) && tag.startsWith(p.tagPrefix),'Git tag does not match its reviewed version prefix');
    version = tag.slice(p.tagPrefix.length);
    validateVersion(version);
  }
  if (byBranchVersion) {
    require(Array.isArray(p.allowedRefs) && p.allowedRefs.length >= 1 && p.allowedRefs.length <= 10 &&
      p.allowedRefs.every(r => typeof r === 'string' && allowedBranchPattern.test(r)) &&
      typeof p.versionPackage === 'string',
      'Branch version policy requires valid allowedRefs and versionPackage');
  }
  require(keysAre(p,policyKeys) &&
    p.repository === repository && (!Object.hasOwn(p,'repositoryId') || safeID(p.repositoryId)) &&
    typeof p.workflow === 'string' && workflowPath.test(p.workflow) &&
    ['workflow_dispatch','push','release'].includes(p.event) &&
    (byBranchVersion
      ? p.workflow === '.github/workflows/' + workflow
      : typeof p.ref === 'string' &&
        (byTag ? p.workflow === '.github/workflows/'+workflow && (p.ref === 'refs/tags/' || p.ref === 'refs/tags/'+tag)
               : /^refs\/(heads|tags)\/[A-Za-z0-9_./-]+$/u.test(p.ref))) &&
    (!Object.hasOwn(p,'prepareJob') || typeof p.prepareJob==='string' &&
      p.prepareJob.length>0 && p.prepareJob.length<=128 && p.prepareJob!==p.publishJob) &&
    typeof p.publishJob === 'string' && p.publishJob.length > 0 && p.publishJob.length <= 128 &&
    Array.isArray(p.packages) && p.packages.length >= 1 && p.packages.length <= 100,
    'Source repository is not allowed by caller policy');
  const packages = new Map();
  const derivedTag = p.packages.some(entry => typeof entry === 'string')
    ? (require(byVersion, 'String package entries require a version input to derive dist-tag'), derivePromotableDistTag(version))
    : undefined;
  for (const entry of p.packages) {
    if (typeof entry === 'string') {
      require(!packages.has(entry), 'Invalid producer package policy');
      validatePackageName(entry);
      packages.set(entry, derivedTag);
    } else {
      require(keysAre(entry,['name','tag']) && !packages.has(entry.name) &&
        ['latest','alpha','beta','rc','promoted'].includes(entry.tag), 'Invalid producer package policy');
      validatePackageName(entry.name);
      packages.set(entry.name,entry.tag);
    }
  }
  require(!(checkTagVersion || byBranchVersion) || packages.has(p.versionPackage),'Version package is not allowed by caller policy');
  const workflowFile = workflowPath.exec(p.workflow)[1];
  async function sourceIdentity(checkPolicyFile = false) {
    // Follow no redirect: a moved or renamed producer must be reviewed under its new name.
    const repo = preFetchedRepo ?? await json(root);
    preFetchedRepo = undefined;
    verifyRepositoryRecord(repo);
    require(p.repositoryId === undefined || repo.id === p.repositoryId,
      'Source repository no longer matches its previous identity pin');
    if (checkPolicyFile && policyFileCheck) await policyFileCheck(repo);
    const workflowRecord = await json(root+'/actions/workflows/'+encodeURIComponent(workflowFile));
    require(workflowRecord?.path === p.workflow && safeID(workflowRecord.id),
      'GitHub did not confirm the exact source workflow');
    return {repositoryId:repo.id, ownerId:repo.owner.id, workflowId:workflowRecord.id};
  }
  const source = await sourceIdentity();
  const selected = byBranchVersion
    ? await resolveBranchVersionRun({root, policy: p, source, version, json, request, headers, now})
    : byTag ? await resolveTaggedRun({root,policy:p,source,tag,json}) : undefined;
  if (selected) runId = selected.runId;
  const expectedRef = selected?.expectedRef ?? (selected ? 'refs/tags/'+tag : p.ref);
  const base = root + '/actions/runs/' + runId;
  function identity(run) {
    require(run?.id === Number(runId) && safeID(run.run_attempt) &&
      run.repository?.id === source.repositoryId && run.repository.full_name === repository &&
      run.head_repository?.id === source.repositoryId && run.head_repository.full_name === repository &&
      run.path === p.workflow && run.workflow_id === source.workflowId && run.event === p.event &&
      run.head_branch === expectedRef.replace(/^refs\/(heads|tags)\//u,'') &&
      typeof run.head_sha === 'string' && sha.test(run.head_sha),
      'Source run does not match the trusted producer');
    require(run.status === 'completed' && run.conclusion === 'success','Latest source attempt is not completed successfully');
    return run;
  }
  const latest = identity(await json(base));
  const attempt = latest.run_attempt;
  require(!selected || latest.head_sha===selected.commit && attempt===selected.attempt,
    'Selected tag run changed before verification');
  const exact = identity(await json(base+'/attempts/'+attempt));
  require(exact.run_attempt === attempt && exact.head_sha === latest.head_sha,'Source attempt changed');
  const jobs = await json(base+'/attempts/'+attempt+'/jobs?per_page=100');
  require(Array.isArray(jobs?.jobs) && jobs.jobs.length === jobs.total_count,'Source job list is incomplete');
  const matches = jobs.jobs.filter(j => j.name === p.publishJob);
  require(matches.length === 1 && matches[0].run_attempt === attempt && matches[0].status === 'completed' &&
    matches[0].conclusion === 'success' && validDate(matches[0].started_at) && validDate(matches[0].completed_at),
    'Source publish job is not confirmed successful in the latest attempt');
  const job = matches[0];
  const name = 'insider-release-v1-' + attempt;
  const result = await json(base+'/artifacts?per_page=100&name='+name);
  const artifact = result?.artifacts?.[0];
  require(result?.total_count === 1 && Array.isArray(result.artifacts) && result.artifacts.length === 1 &&
    artifact?.name === name && safeID(artifact.id) && artifact.expired === false &&
    validDate(artifact.expires_at) && Date.parse(artifact.expires_at) > now &&
    validDate(artifact.created_at) && Date.parse(artifact.created_at) >= Date.parse(job.started_at) &&
    Date.parse(artifact.created_at) <= Date.parse(job.completed_at) &&
    safeID(artifact.size_in_bytes) && artifact.size_in_bytes <= receiptLimit &&
    typeof artifact.digest === 'string' && digestPattern.test(artifact.digest) &&
    artifact.workflow_run?.id === Number(runId) && artifact.workflow_run.repository_id === source.repositoryId &&
    artifact.workflow_run.head_repository_id === source.repositoryId && artifact.workflow_run.head_sha === exact.head_sha &&
    artifact.workflow_run.head_branch === exact.head_branch,
    'Expected one current source receipt with verified artifact identity');
  const response = await request(api+'/repos/'+repository+'/actions/artifacts/'+artifact.id+'/zip',{headers});
  require(response.status === 302,'GitHub did not return a receipt download URL');
  let location;
  try { location = new URL(response.headers.get('location')); } catch { throw Error('Invalid receipt download URL'); }
  require(location.protocol === 'https:' && !location.username && !location.password && !location.hash && !location.port &&
    /^(?:[a-z0-9]+\.blob\.core\.windows\.net|[a-z0-9-]+\.actions\.githubusercontent\.com)$/u.test(location.hostname),
    'Untrusted receipt storage origin');
  // GitHub's signed storage URL needs neither the API token nor any npm credential.
  const download = await request(location.href,{});
  require(download.status === 200,'Receipt download failed');
  const zip = await body(download,receiptLimit);
  require(zip.length === artifact.size_in_bytes && hash(zip) === artifact.digest,'Receipt archive digest mismatch');
  const receipt = readReceipt(zip);
  require(keysAre(receipt,['schema','repo','runId','attempt','ref','commit','packages']) &&
    receipt.schema === 1 && receipt.repo === repository && receipt.runId === Number(runId) &&
    receipt.attempt === attempt && receipt.ref === expectedRef && receipt.commit === exact.head_sha &&
    Array.isArray(receipt.packages) && receipt.packages.length > 0 && receipt.packages.length <= packages.size,
    'Receipt does not match the latest successful source attempt');
  const batch = parseBatch(JSON.stringify({schema:1,batchId:`gh-${source.repositoryId}-${runId}-${attempt}`,sourceRegistry:INSIDER,
    packages:receipt.packages.map(item => {
      require(keysAre(item,['name','version','integrity']) && packages.has(item.name),'Receipt contains an unapproved package');
      require(typeof item.version === 'string' && typeof item.integrity === 'string','Invalid receipt package version or integrity');
      return {...item,tag:packages.get(item.name)};
    })}));
  require(!(checkTagVersion || byBranchVersion) || batch.packages.some(item=>item.name===p.versionPackage && item.version===version),
    'Receipt does not contain the requested exact package version');
  const current = identity(await json(base));
  require(current.run_attempt === attempt && current.head_sha === exact.head_sha,'Source attempt changed during verification');
  await selected?.assertUnchanged();
  const currentSource = await sourceIdentity(true);
  require(currentSource.repositoryId === source.repositoryId && currentSource.ownerId === source.ownerId &&
    currentSource.workflowId === source.workflowId,'Source repository or workflow identity changed during verification');
  return {batch,attempt,runId:Number(runId),commit:exact.head_sha,...((checkTagVersion || byBranchVersion) ? {version} : {})};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {batch,attempt,runId,version,commit} = await resolveRun({repository:process.env.SOURCE_REPOSITORY,runId:process.env.SOURCE_RUN_ID,
      workflow:process.env.SOURCE_WORKFLOW,tag:process.env.SOURCE_TAG,version:process.env.SOURCE_VERSION,
      producer:process.env.SOURCE_PRODUCER,producerFile:process.env.SOURCE_PRODUCER_FILE,token:process.env.SOURCE_ACTIONS_TOKEN},
      {callerRepository:process.env.GITHUB_REPOSITORY,callerRepositoryId:process.env.GITHUB_REPOSITORY_ID});
    await appendFile(process.env.GITHUB_OUTPUT,'batch='+JSON.stringify(batch)+'\nattempt='+attempt+'\nrun_id='+runId+'\nversion='+(version??'')+'\ncommit='+commit+'\n');
  } catch (error) {
    // HTTP headers, bodies and signed download URLs are never emitted.
    console.error(error.message);
    process.exitCode = 1;
  }
}
