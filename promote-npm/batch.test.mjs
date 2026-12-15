import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {INSIDER} from './engine.mjs';
import {
  formatBatchPromotionSummary,
  formatBatchResultFilename,
  formatPromotionEvidenceArtifactName,
  parseBatch,
  resolveDefaultBatchDirectory,
  runBatch,
  runPromotion,
} from './batch.mjs';

const h=(x)=>'sha512-'+createHash('sha512').update(x).digest('base64');
const manifest={schema:1,batchId:'sdk-cohort-1',sourceRegistry:INSIDER,packages:[
  {name:'@synthetic/cli',version:'1.0.0-rc.1',integrity:h('cli'),tag:'rc'},
  {name:'@synthetic/collab',version:'2.0.0-rc.1',integrity:h('collab'),tag:'rc'}
]};
const env={BASE_BRANCH:'main',GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REPOSITORY:'example/example',
  GITHUB_REF:'refs/heads/main',GITHUB_WORKFLOW_REF:'example/example/.github/workflows/promote-public.yml@refs/heads/main',
  ACTIONS_ID_TOKEN_REQUEST_URL:'https://example.invalid',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'synthetic'};
const raw=JSON.stringify(manifest);
const entries=manifest.packages.toReversed().map(({name,version})=>({name,version,publicVersion:'publish'}));
const exact={status:'completed',dryRun:true,publicRegistryWriteVerified:false,packageCount:2,packages:entries};
async function setup(t) {
  const directory=await mkdtemp(join(tmpdir(),'batch-test-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const steps=[], saved=[];
  return {directory,steps,saved,deps:{
    plan:async ({packages})=>{steps.push('plan');assert.deepEqual(packages,manifest.packages.map(({name,version})=>({name,version})));return exact;},
    prepare:async ({packageName,batchPlan,targetTag})=>{steps.push('prepare '+packageName);assert.equal(targetTag,'rc');
      assert.equal(batchPlan.packages[0].name,packageName);return {integrity:manifest.packages.find(x=>x.name===packageName).integrity};},
    publish:async ({packageName})=>{steps.push('submit '+packageName);return {action:'submitted'};},
    retire:async ({packages})=>{steps.push('retire '+packages.length);return {status:'completed',retiredCount:packages.length,alreadyRetiredCount:0};},
    save:async r=>saved.push(structuredClone(r))
  }};
}
test('single cohort plans and validates both artifacts before dependency-order writes',async t=>{
  const f=await setup(t);
  const report=await runBatch({...f,raw,mode:'submit',env});
  assert.deepEqual(f.steps,['plan','prepare @synthetic/collab','prepare @synthetic/cli','submit @synthetic/collab','submit @synthetic/cli','retire 2']);
  assert.equal(report.phase,'submission_complete');assert.ok(report.packages.every(p=>p.status==='submitted'));
  assert.deepEqual(report.retirement,{status:'completed',retiredCount:2,alreadyRetiredCount:0});
});
test('retire failure warns without turning completed public submission into failure',async t=>{
  const f=await setup(t);
  f.deps.retire=async()=>{throw Error('transient 503');};
  const report=await runBatch({...f,raw,mode:'submit',env});
  assert.equal(report.phase,'submission_complete');
  assert.deepEqual(report.retirement,{status:'failed',error:'transient 503'});
});
test('missing admission and wrong second digest cause zero submissions',async t=>{
  const f=await setup(t);
  await assert.rejects(runBatch({...f,raw,mode:'submit',env:{}}),/manual dispatch/);
  assert.deepEqual(f.steps,[]);
  const prepare=f.deps.prepare;
  f.deps.prepare=async opts=>{const r=await prepare(opts);return opts.packageName.endsWith('/cli')?{integrity:h('wrong')}:r;};
  await assert.rejects(runBatch({...f,raw,mode:'submit',env}),/digest|integrity/);
  assert.deepEqual(f.steps,['plan','prepare @synthetic/collab','prepare @synthetic/cli']);
  assert.equal(f.saved.at(-1).phase,'validation_failed');
});
test('submit failure preserves prior outcomes; validation-only does not submit',async t=>{
  const f=await setup(t);
  assert.equal((await runBatch({...f,raw})).phase,'validated');
  assert.equal(f.steps.filter(x=>x.startsWith('submit')).length,0);
  const publish=f.deps.publish;
  f.deps.publish=async opts=>{if(opts.packageName.endsWith('/cli'))throw Error('uncertain');return publish(opts);};
  await assert.rejects(runBatch({...f,raw,mode:'submit',env}),/uncertain/);
  assert.equal(f.saved.at(-1).phase,'incomplete');
  assert.deepEqual(f.saved.at(-1).packages.map(p=>p.status),['failed_or_unknown','submitted']);
});
test('rejects duplicate package, extra member, and wrong source registry',async t=>{
  assert.throws(()=>parseBatch(JSON.stringify({...manifest,packages:[manifest.packages[0],manifest.packages[0]]})),/Duplicate/);
  assert.throws(()=>parseBatch(JSON.stringify({...manifest,sourceRegistry:'https://example.com/'})),/Invalid/);
  const f=await setup(t);f.deps.plan=async()=>({...exact,packages:[entries[0],{...entries[1],name:'unexpected'}]});
  await assert.rejects(runBatch({...f,raw,mode:'submit',env}),/plan mismatch/);
  assert.equal(f.steps.length,0);
});
test('formatBatchPromotionSummary renders package status in Action column without undefined',()=>{
  const md=formatBatchPromotionSummary({
    mode:'submit',
    packages:[
      {name:'@synthetic/cli',version:'1.0.0-rc.1',tag:'rc',status:'submitted',integrity:h('cli')},
      {name:'@synthetic/collab',version:'2.0.0-rc.1',tag:'rc',status:'reused',integrity:h('collab')},
    ],
    retirement:{status:'completed',retiredCount:2,alreadyRetiredCount:0},
  },{});
  assert.match(md,/\| `@synthetic\/cli` \| `1\.0\.0-rc\.1` \| `rc` \| `submitted` \|/);
  assert.match(md,/\| `@synthetic\/collab` \| `2\.0\.0-rc\.1` \| `rc` \| `reused` \|/);
  assert.doesNotMatch(md,/`undefined`/);
});

test('runPromotion resolves receipt, derives maintenance release-* dist-tag on hotfix, and returns verified provenance outputs',async t=>{
  const f=await setup(t);
  const pkg={name:'@synthetic/cli',version:'0.15.2',integrity:h('cli-0152')};
  f.deps.plan=async ({packages})=>{
    assert.deepEqual(packages,[{name:pkg.name,version:pkg.version}]);
    return {status:'completed',dryRun:true,publicRegistryWriteVerified:false,packageCount:1,
      packages:[{name:pkg.name,version:pkg.version,publicVersion:'publish'}]};
  };
  f.deps.prepare=async ({targetTag,insiderTag})=>{
    assert.equal(targetTag,'release-0.15');
    assert.equal(insiderTag,'release-0.15');
    return {integrity:pkg.integrity};
  };
  const result=await runPromotion({
    sourceRepo:'dream-num/example-sdk',
    version:'0.15.2',
    mode:'validate',
    directory:f.directory,
    env,
    deps:{
      ...f.deps,
      resolveReceipt:async ()=>({
        sourceRepo:'dream-num/example-sdk',
        sourcePrivate:false,
        repositoryId:1001,
        version:'0.15.2',
        commit:'a'.repeat(40),
        runId:777,
        attempt:2,
        ref:'refs/heads/release/0.15',
        packages:[pkg],
      }),
      readPublicLatest:async ()=>'0.16.0',
    },
  });
  assert.equal(result.phase,'validated');
  assert.equal(result.distTag,'release-0.15');
  assert.equal(result.commit,'a'.repeat(40));
  assert.equal(result.runId,777);
  assert.equal(result.attempt,2);
  assert.equal(result.version,'0.15.2');
});

test('B3: formatBatchPromotionSummary redacts private sourceRepo even when caller repo is public',()=>{
  const md=formatBatchPromotionSummary({
    mode:'submit',
    sourceRepo:'dream-num/univer-pro',
    sourcePrivate:true,
    runId:888,
    attempt:1,
    commit:'b'.repeat(40),
    ref:'refs/heads/main',
    packages:[{name:'@univerjs-pro/core',version:'1.0.0',tag:'latest',status:'submitted',integrity:h('pro')}],
  },{ACTION_REPO_PRIVATE:'false'});
  assert.doesNotMatch(md,/https:\/\/github\.com\/dream-num\/univer-pro/);
  assert.match(md,/`dream-num\/univer-pro`/);
  assert.match(md,/`run 888 \(attempt 1\)`/);
});

test('B4: runPromotion writes complete provenance metadata to batch-result.json on disk',async t=>{
  const f=await setup(t);
  const pkg={name:'@synthetic/cli',version:'1.2.0',integrity:h('cli-120')};
  // Use default disk save instead of in-memory spy
  delete f.deps.save;
  f.deps.plan=async ()=>({status:'completed',dryRun:true,publicRegistryWriteVerified:false,packageCount:1,
    packages:[{name:pkg.name,version:pkg.version,publicVersion:'publish'}]});
  let seenInsiderTag;
  f.deps.prepare=async ({targetTag,insiderTag})=>{
    assert.equal(targetTag,'latest');
    seenInsiderTag=insiderTag;
    return {integrity:pkg.integrity};
  };
  const result=await runPromotion({
    sourceRepo:'dream-num/private-sdk',
    version:'1.2.0',
    mode:'validate',
    directory:f.directory,
    env,
    deps:{
      ...f.deps,
      resolveReceipt:async ()=>({
        sourceRepo:'dream-num/private-sdk',
        sourcePrivate:true,
        repositoryId:2002,
        version:'1.2.0',
        commit:'c'.repeat(40),
        runId:999,
        attempt:3,
        ref:'refs/heads/release/core/1.2',
        packages:[pkg],
      }),
      readPublicLatest:async ()=>'1.1.0',
    },
  });
  assert.equal(seenInsiderTag,'release-core-1.2');
  const onDisk=JSON.parse(await readFile(join(f.directory,'batch-result.json'),'utf8'));
  assert.deepEqual(onDisk,result);
  assert.equal(onDisk.sourceRepo,'dream-num/private-sdk');
  assert.equal(onDisk.sourcePrivate,true);
  assert.equal(onDisk.runId,999);
  assert.equal(onDisk.attempt,3);
  assert.equal(onDisk.commit,'c'.repeat(40));
  assert.equal(onDisk.ref,'refs/heads/release/core/1.2');
  assert.equal(onDisk.version,'1.2.0');
  assert.equal(onDisk.distTag,'latest');
});

test('runPromotion bounds readPublicLatest concurrency to at most 6 in-flight requests',async t=>{
  const f=await setup(t);
  const pkgs=Array.from({length:15},(_,i)=>({name:`@synthetic/pkg-${i}`,version:'2.0.0',integrity:h(`p-${i}`)}));
  f.deps.plan=async ()=>({status:'completed',dryRun:true,publicRegistryWriteVerified:false,packageCount:pkgs.length,
    packages:pkgs.map(({name,version})=>({name,version,publicVersion:'publish'}))});
  f.deps.prepare=async ({packageName})=>({integrity:pkgs.find(x=>x.name===packageName).integrity});
  let inFlight=0;
  let maxInFlight=0;
  await runPromotion({
    sourceRepo:'dream-num/example-sdk',
    version:'2.0.0',
    mode:'validate',
    directory:f.directory,
    env,
    deps:{
      ...f.deps,
      resolveReceipt:async ()=>({
        sourceRepo:'dream-num/example-sdk',
        sourcePrivate:false,
        repositoryId:1001,
        version:'2.0.0',
        commit:'d'.repeat(40),
        runId:123,
        attempt:1,
        ref:'refs/heads/main',
        packages:pkgs,
      }),
      readPublicLatest:async ()=>{
        inFlight+=1;
        maxInFlight=Math.max(maxInFlight,inFlight);
        await new Promise((r)=>setTimeout(r,5));
        inFlight-=1;
        return '1.9.0';
      },
    },
  });
  assert.ok(maxInFlight<=6,`expected <=6 concurrent reads, got ${maxInFlight}`);
  assert.ok(maxInFlight>=2);
});

test('formatPromotionEvidenceArtifactName produces collision-free, valid artifact names across units, repos, and anchors',()=>{
  const a=formatPromotionEvidenceArtifactName({
    runId:'123456',
    attempt:'1',
    sourceRepo:'dream-num/univer-rs',
    unit:'exchange-node',
    version:'v0.15.2',
  });
  const b=formatPromotionEvidenceArtifactName({
    runId:'123456',
    attempt:'1',
    sourceRepo:'dream-num/univer-rs',
    unit:'wasm',
    version:'0.15.2',
  });
  const c=formatPromotionEvidenceArtifactName({
    runId:'123456',
    attempt:'1',
    sourceRepo:'dream-num/univer-cli-sdk',
    version:'0.15.2',
  });
  const d=formatPromotionEvidenceArtifactName({
    runId:'123456',
    attempt:'1',
    sourceRepo:'dream-num/univer-rs',
    anchorPackage:'@univerjs-pro/exchange-node',
    version:'0.15.2',
  });
  const e=formatPromotionEvidenceArtifactName({
    runId:'123456',
    attempt:'1',
    sourceRepo:'dream-num/univer-rs',
    unit:'v2-runtime',
    version:'v1.0.0',
  });

  assert.equal(a,'public-promotion-123456-1-dream-num-univer-rs-exchange-node-0.15.2');
  assert.equal(b,'public-promotion-123456-1-dream-num-univer-rs-wasm-0.15.2');
  assert.equal(c,'public-promotion-123456-1-dream-num-univer-cli-sdk-0.15.2');
  assert.equal(d,'public-promotion-123456-1-dream-num-univer-rs-univerjs-pro-exchange-node-0.15.2');
  assert.equal(e,'public-promotion-123456-1-dream-num-univer-rs-v2-runtime-1.0.0');
  assert.equal(new Set([a,b,c,d,e]).size,5);

  for (const name of [a,b,c,d,e]) {
    assert.match(name,/^[A-Za-z0-9._-]+$/u);
    assert.ok(name.length<=128);
  }

  const veryLong=formatPromotionEvidenceArtifactName({
    runId:'99999999999',
    attempt:'2',
    sourceRepo:'dream-num/'+'very-long-repository-name-'.repeat(3),
    unit:'unit-'+'segment-'.repeat(8),
    anchorPackage:'@univerjs-pro/'+'package-'.repeat(8),
    version:'1.2.3-rc.10',
  });
  assert.ok(veryLong.length<=128,`expected <=128 chars, got ${veryLong.length}`);
  assert.match(veryLong,/^[A-Za-z0-9._-]+-[a-f0-9]{8}$/u);
});

test('resolveDefaultBatchDirectory uses RUNNER_TEMP with os.tmpdir fallback and scopes filenames by unit/anchorPackage',async t=>{
  const fakeRunnerTemp=await mkdtemp(join(tmpdir(),'runner-temp-'));
  t.after(()=>rm(fakeRunnerTemp,{recursive:true,force:true}));

  assert.equal(resolveDefaultBatchDirectory({RUNNER_TEMP:fakeRunnerTemp}),join(fakeRunnerTemp,'promotion-batch'));
  assert.equal(resolveDefaultBatchDirectory({}),join(tmpdir(),'promotion-batch'));
  assert.equal(formatBatchResultFilename({}),'batch-result.json');
  assert.equal(formatBatchResultFilename({unit:'formula-wrapper'}),'batch-result-formula-wrapper.json');
  assert.equal(
    formatBatchResultFilename({anchorPackage:'@univerjs-pro/exchange-node'}),
    'batch-result-univerjs-pro-exchange-node.json',
  );
  const longFilename=formatBatchResultFilename({
    unit:'unit-'+'segment-'.repeat(15),
    anchorPackage:'@univerjs-pro/'+'pkg-'.repeat(15),
  });
  assert.ok(longFilename.endsWith('.json')&&longFilename.length<=125);

  const pkgA={name:'@synthetic/formula',version:'1.0.0',integrity:h('formula')};
  const pkgB={name:'@synthetic/exchange',version:'1.0.0',integrity:h('exchange')};
  const runUnit=(unit,pkg)=>runPromotion({
    sourceRepo:'dream-num/univer-rs',
    version:'1.0.0',
    unit,
    mode:'validate',
    env:{...env,RUNNER_TEMP:fakeRunnerTemp},
    deps:{
      plan:async ()=>({status:'completed',dryRun:true,publicRegistryWriteVerified:false,packageCount:1,
        packages:[{name:pkg.name,version:pkg.version,publicVersion:'publish'}]}),
      prepare:async ()=>({integrity:pkg.integrity}),
      resolveReceipt:async ()=>({
        sourceRepo:'dream-num/univer-rs',
        sourcePrivate:false,
        repositoryId:1001,
        version:'1.0.0',
        commit:'e'.repeat(40),
        runId:555,
        attempt:1,
        ref:'refs/heads/main',
        packages:[pkg],
      }),
      readPublicLatest:async ()=>'0.9.0',
    },
  });

  await runUnit('formula-wrapper',pkgA);
  await runUnit('exchange-wrapper',pkgB);

  const formulaOnDisk=JSON.parse(await readFile(join(fakeRunnerTemp,'promotion-batch','batch-result-formula-wrapper.json'),'utf8'));
  const exchangeOnDisk=JSON.parse(await readFile(join(fakeRunnerTemp,'promotion-batch','batch-result-exchange-wrapper.json'),'utf8'));
  assert.equal(formulaOnDisk.packages[0].name,'@synthetic/formula');
  assert.equal(exchangeOnDisk.packages[0].name,'@synthetic/exchange');
});
