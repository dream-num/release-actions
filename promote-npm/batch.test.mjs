import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {INSIDER} from './engine.mjs';
import {formatBatchPromotionSummary,parseBatch,runBatch} from './batch.mjs';

const h=(x)=>'sha512-'+createHash('sha512').update(x).digest('base64');
const manifest={schema:1,batchId:'sdk-cohort-1',sourceRegistry:INSIDER,packages:[
  {name:'@synthetic/cli',version:'1.0.0-rc.1',integrity:h('cli'),tag:'rc'},
  {name:'@synthetic/collab',version:'2.0.0-rc.1',integrity:h('collab'),tag:'rc'}
]};
const env={BASE_BRANCH:'main',GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REPOSITORY:'example/example',
  GITHUB_REF:'refs/heads/main',GITHUB_WORKFLOW_REF:'example/example/.github/workflows/promote-cli-public.yml@refs/heads/main',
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
