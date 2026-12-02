import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const sha = text => createHash('sha256').update(text).digest('hex');
const requiredChecks = ['authentication','workers_plan','d1_permissions','queues_permissions','r2_subscription','remaining_quotas'];
export function validateStagingConfigs(input) {
  const { api, consumer, apiPath, consumerPath } = input;
  const milestone = input.milestone ?? 'M4';
  assert.ok(['M4','M5'].includes(milestone),'Only M4 or M5 deployment policies are supported.');
  assert.ok(apiPath && consumerPath && apiPath !== consumerPath, 'Explicit separate API/Consumer config paths are required.');
  for (const [kind, cfg] of [['api',api],['consumer',consumer]]) {
    assert.equal(cfg.name, `salesflow-${kind}-staging`, 'Only the named SalesFlow staging Workers may be deployed.');
    assert.equal(cfg.vars?.ENV_NAME,'staging'); assert.ok(!cfg.env, 'Use explicit staging config files, not nested environments.');
    assert.match(cfg.account_id ?? '',/^[a-f0-9]{32}$/i,'An explicit account_id is required.');
    assert.equal(cfg.main,'src/index.ts'); assert.equal(cfg.d1_databases?.length,1); assert.equal(cfg.r2_buckets?.length,1);
    const db=cfg.d1_databases[0],bucket=cfg.r2_buckets[0];
    assert.equal(db.binding,'DB'); assert.equal(db.database_name,'salesflow-staging');
    assert.match(db.database_id,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
    assert.ok(!db.database_id.startsWith('00000000-'),'Local placeholder D1 cannot be deployed.');
    assert.equal(db.migrations_dir,'../../migrations'); assert.equal(bucket.binding,'FILES'); assert.equal(bucket.bucket_name,'salesflow-files-staging');
    assert.equal(bucket.jurisdiction,undefined,'Only the reviewed default R2 jurisdiction is supported.');
    assert.equal(cfg.route,undefined,'Custom-domain routing is outside the staging topology.');
    assert.ok(cfg.routes === undefined || (Array.isArray(cfg.routes) && cfg.routes.length === 0),'Staging must not attach to existing domain routes.');
    assert.deepEqual(cfg.triggers?.crons ?? [],milestone==='M5' && kind==='api'?['*/5 * * * *']:[],'Unexpected Cron topology.');
    assert.ok(!/REPLACE_WITH|00000000-0000-0000-0000-000000000001|salesflow-(?:api|consumer|files|import|dlq)-local/.test(JSON.stringify(cfg)), 'Config contains local resources or placeholders.');
  }
  assert.equal(api.account_id,consumer.account_id); assert.equal(api.d1_databases[0].database_id,consumer.d1_databases[0].database_id);
  assert.equal(api.r2_buckets[0].bucket_name,consumer.r2_buckets[0].bucket_name);
  assert.equal(api.workers_dev,true); assert.equal(consumer.workers_dev,false);
  assert.equal(api.assets?.binding,'ASSETS'); assert.equal(api.assets?.directory,'./public');
  assert.ok(['true','false'].includes(api.vars.PIPELINE_READY), 'Explicit deployment readiness is required.');
  assert.equal(api.queues?.producers?.length,1); assert.equal(api.queues.producers[0].binding,'IMPORT_QUEUE'); assert.equal(api.queues.producers[0].queue,'salesflow-import-staging');
  assert.equal(consumer.queues?.consumers?.length,milestone==='M5'?2:1,'Unexpected Queue consumer topology.');
  const queue=consumer.queues.consumers[0];
  assert.equal(queue.queue,'salesflow-import-staging'); assert.equal(consumer.vars.IMPORT_QUEUE_NAME,queue.queue);
  assert.equal(queue.dead_letter_queue,'salesflow-dlq-staging');
  for (const [key,value] of Object.entries({max_batch_size:1,max_batch_timeout:1,max_concurrency:1,max_retries:3,retry_delay:5})) assert.equal(queue[key],value,`Unexpected Queue setting ${key}.`);
  if(milestone==='M5') {
    const dlq=consumer.queues.consumers[1];
    assert.equal(dlq.queue,'salesflow-dlq-staging');assert.equal(consumer.vars.DLQ_QUEUE_NAME,dlq.queue);
    assert.equal(dlq.dead_letter_queue,undefined,'An audit queue must not loop back into a DLQ.');
    for(const [key,value]of Object.entries({max_batch_size:1,max_batch_timeout:1,max_concurrency:1,max_retries:100,retry_delay:60}))assert.equal(dlq[key],value,`Unexpected DLQ setting ${key}.`);
  }
  assert.equal(consumer.queues?.producers?.length ?? 0,0); assert.equal(api.queues?.consumers?.length ?? 0,0);
  return { ...input, milestone, account_fingerprint: sha(api.account_id) };
}
export function validatePreflight(report, bundle, nowMs=Date.now()) {
  const fresh = value => { const age=nowMs-Date.parse(value); return Number.isFinite(age) && age >= -300000 && age <= 86400000; };
  assert.equal(report.schema_version,1); assert.equal(report.milestone,'M4');
  assert.equal(report.account_fingerprint,bundle.account_fingerprint,'Preflight was verified for a different account.');
  assert.ok(fresh(report.checked_at),'Preflight must be no more than 24 hours old.');
  for (const key of requiredChecks) {
    assert.equal(report.cloud?.[key]?.status,'PASS',`Preflight ${key} must PASS before staging deployment.`);
    assert.ok(fresh(report.cloud[key].checked_at),`Preflight ${key} evidence is stale.`);
  }
}
export async function deployStaging(bundle, report, run, {nowMs=Date.now()}={}) {
  bundle=validateStagingConfigs(bundle); validatePreflight(report,bundle,nowMs);
  const deployments=[];
  for (const [service,path] of [['Consumer',bundle.consumerPath],['API',bundle.apiPath]]) {
    const result=await run(['deploy','--config',path]);
    if (result.status!==0) {
      const failure=new Error(`${service} staging deploy failed (exit ${result.status ?? 'timeout'}); subsequent deployment was not attempted.`);
      failure.deployments=deployments;
      throw failure;
    }
    const version=result.stdout?.match(/Current Version ID:\s*([a-f0-9-]{36})/i)?.[1] ?? null;
    const url=result.stdout?.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0] ?? null;
    deployments.push({service:service.toLowerCase(),worker:service==='Consumer'?bundle.consumer.name:bundle.api.name,version_id:version,url});
  }
  return {schema_version:1,milestone:bundle.milestone,environment:'staging',deployed_at:new Date().toISOString(),account_fingerprint:bundle.account_fingerprint,deployments};
}
