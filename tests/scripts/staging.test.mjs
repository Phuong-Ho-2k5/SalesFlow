import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { collectPreflight } from '../../scripts/lib/preflight.mjs';
import { validateStagingConfigs, validatePreflight, deployStaging } from '../../scripts/lib/staging.mjs';

const now = Date.now(), account = 'a'.repeat(32), fingerprint = createHash('sha256').update(account).digest('hex');
const pass = () => ({ status: 'PASS', checked_at: new Date(now).toISOString(), reason: 'Verified for staging demo.' });
const gate = () => ({ schema_version: 1, milestone: 'M4', account_fingerprint: fingerprint, checked_at: new Date(now).toISOString(), cloud: Object.fromEntries(['authentication','workers_plan','d1_permissions','queues_permissions','r2_subscription','remaining_quotas'].map(k => [k,pass()])) });
async function configs() {
  const api = JSON.parse(await readFile('apps/api/wrangler.staging.example.jsonc','utf8'));
  const consumer = JSON.parse(await readFile('apps/consumer/wrangler.staging.example.jsonc','utf8'));
  // Retain an independent M4 topology after the current templates advance to M5.
  delete api.triggers;
  consumer.queues.consumers=consumer.queues.consumers.filter(q=>q.queue==='salesflow-import-staging');
  delete consumer.vars.DLQ_QUEUE_NAME;
  for (const cfg of [api,consumer]) {
    cfg.account_id = account; cfg.d1_databases[0].database_id = '12345678-1234-4234-8234-123456789abc'; cfg.r2_buckets[0].bucket_name = 'salesflow-files-staging';
  }
  return { api, consumer, apiPath: 'apps/api/wrangler.staging.jsonc', consumerPath: 'apps/consumer/wrangler.staging.jsonc' };
}
test('preflight preserves fresh manual checks for the same account but never hides a new R2 activation failure', async () => {
  const previous = gate();
  const run = args => args[0] === 'whoami' ? { status:0, stdout:JSON.stringify({loggedIn:true,accounts:[{id:account}],tokenPermissions:['d1:write','queues:write','r2:write']}) }
    : args[0] === 'r2' ? {status:1,stdout:'',stderr:'Please enable R2 in the Cloudflare Dashboard. [code: 10042]'} : {status:0,stdout:'[]',stderr:''};
  const report = await collectPreflight({ run, previous, nowMs: now });
  assert.equal(report.account_fingerprint,fingerprint); assert.equal(report.cloud.authentication.status,'PASS'); assert.deepEqual(report.cloud.workers_plan,previous.cloud.workers_plan);
  assert.equal(report.cloud.r2_subscription.status,'BLOCKED'); assert.equal(report.status,'CLOUD_BLOCKED');
  assert.ok(!JSON.stringify(report).includes(account));
  const switched = await collectPreflight({run,previous:{...previous,account_fingerprint:'different'},nowMs:now});
  assert.equal(switched.cloud.workers_plan.status,'UNVERIFIED');
});
test('preflight does not equate list success or unauthenticated output with write permission', async () => {
  const report = await collectPreflight({run:args => args[0] === 'whoami' ? {status:0,stdout:JSON.stringify({loggedIn:false})} : {status:0,stdout:'[]'}, nowMs:now});
  assert.notEqual(report.cloud.authentication.status,'PASS'); assert.notEqual(report.cloud.d1_permissions.status,'PASS'); assert.equal(report.status,'CLOUD_BLOCKED');
});
test('manual plan and quota evidence survives an authentication outage and is reused only for its original account', async () => {
  const initial=gate();
  const run=loggedIn=>args=>args[0]==='whoami'?{status:0,stdout:JSON.stringify({loggedIn,accounts:[{id:account}],tokenPermissions:['d1:write','queues:write','r2:write']})}:{status:0,stdout:'[]'};
  const outage=await collectPreflight({run:run(false),previous:initial,nowMs:now});
  assert.equal(outage.status,'CLOUD_BLOCKED');assert.notEqual(outage.cloud.workers_plan.status,'PASS');
  const restored=await collectPreflight({run:run(true),previous:outage,nowMs:now+1000});
  assert.deepEqual(restored.cloud.workers_plan,initial.cloud.workers_plan);assert.deepEqual(restored.cloud.remaining_quotas,initial.cloud.remaining_quotas);
});
test('staging rejects alternate R2 jurisdictions and any route publishing outside the reviewed workers.dev topology', async () => {
  for(const mutate of [c=>c.consumer.r2_buckets[0].jurisdiction='eu',c=>c.api.r2_buckets[0].jurisdiction='eu',c=>c.consumer.route='existing.example.com/*',c=>c.api.routes=[{pattern:'existing.example.com/*',zone_name:'example.com'}]]) {
    const cfg=await configs();mutate(cfg);assert.throws(()=>validateStagingConfigs(cfg));
  }
});
test('staging validates identical bindings, no placeholders, Queue policy and no unimplemented triggers', async () => {
  const c = await configs(); const bundle = validateStagingConfigs(c);
  assert.equal(bundle.account_fingerprint,fingerprint); assert.doesNotThrow(() => validatePreflight(gate(),bundle,now));
  const changes = [
    x => x.api.d1_databases[0].database_id='00000000-0000-0000-0000-000000000001',
    x => x.consumer.r2_buckets[0].bucket_name='another-bucket',
    x => x.api.vars.ENV_NAME='production', x => x.consumer.vars.IMPORT_QUEUE_NAME='wrong-queue',
    x => x.consumer.queues.consumers.push({...x.consumer.queues.consumers[0],queue:'salesflow-dlq-staging'}),
    x => x.api.triggers={crons:['*/5 * * * *']}, x => x.api.account_id='b'.repeat(32),
    x => x.api.name='salesflow-api-production', x => x.consumer.queues.consumers[0].max_retries=30,
  ];
  for (const change of changes) { const bad=structuredClone(c);change(bad);assert.throws(()=>validateStagingConfigs(bad)); }
});
test('preflight rejects stale, incomplete, wrong-account and failed evidence before deploying anything', async () => {
  const bundle=validateStagingConfigs(await configs());
  for (const change of [g=>g.cloud.r2_subscription.status='BLOCKED',g=>g.account_fingerprint='wrong',g=>g.checked_at=new Date(now-86400001).toISOString(),g=>delete g.cloud.remaining_quotas,g=>g.cloud.workers_plan.checked_at=new Date(now-86400001).toISOString()]) {
    const bad=gate();change(bad);let calls=0;
    await assert.rejects(deployStaging(bundle,bad,()=>{calls++;return {status:0};},{nowMs:now}));assert.equal(calls,0);
  }
});
test('staging deploys Consumer before API and never deploys API after Consumer failure', async () => {
  const bundle=validateStagingConfigs(await configs()),calls=[];
  await deployStaging(bundle,gate(),args=>{calls.push(args);return {status:0,stdout:'Current Version ID: 12345678-1234-4234-8234-123456789abc'};},{nowMs:now});
  assert.deepEqual(calls.map(c=>c[c.indexOf('--config')+1]),[bundle.consumerPath,bundle.apiPath]);
  const failed=[];await assert.rejects(deployStaging(bundle,gate(),args=>{failed.push(args);return {status:1};},{nowMs:now}),/Consumer/);assert.equal(failed.length,1);
});
