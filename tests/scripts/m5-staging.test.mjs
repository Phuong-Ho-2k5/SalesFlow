import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {validateStagingConfigs,validatePreflight,deployStaging} from '../../scripts/lib/staging.mjs';
async function configs(){
 const api=JSON.parse(await readFile('apps/api/wrangler.staging.example.jsonc','utf8')),consumer=JSON.parse(await readFile('apps/consumer/wrangler.staging.example.jsonc','utf8'));
 api.triggers={crons:['*/5 * * * *']};consumer.vars.DLQ_QUEUE_NAME='salesflow-dlq-staging';
 consumer.queues.consumers=[consumer.queues.consumers[0],{queue:'salesflow-dlq-staging',max_batch_size:1,max_batch_timeout:1,max_concurrency:1,max_retries:100,retry_delay:60}];
 for(const c of [api,consumer]){c.account_id='a'.repeat(32);c.d1_databases[0].database_id='12345678-1234-4234-8234-123456789abc';c.r2_buckets[0].bucket_name='salesflow-files-staging'}
 return{api,consumer,apiPath:'apps/api/wrangler.staging.jsonc',consumerPath:'apps/consumer/wrangler.staging.jsonc',milestone:'M5'};
}
test('M5 permits only its exact Cron and DLQ audit topology',async()=>{
 const c=await configs();assert.doesNotThrow(()=>validateStagingConfigs(c));
 for(const mutate of [x=>x.api.triggers.crons.push('* * * * *'),x=>x.consumer.triggers={crons:['*/5 * * * *']},x=>x.consumer.vars.DLQ_QUEUE_NAME='wrong',x=>x.consumer.queues.consumers[1].max_retries=3,x=>x.consumer.queues.consumers[1].dead_letter_queue='salesflow-dlq-staging',x=>x.consumer.queues.consumers.push(x.consumer.queues.consumers[1]),x=>x.milestone='M9']){const bad=structuredClone(c);mutate(bad);assert.throws(()=>validateStagingConfigs(bad))}
 assert.throws(()=>validateStagingConfigs({...c,milestone:'M4'}));
});
test('M5 reuses fresh account-matching infrastructure preflight and preserves deployment order',async()=>{
 const c=validateStagingConfigs(await configs()),now=Date.now(),report={schema_version:1,milestone:'M4',account_fingerprint:c.account_fingerprint,checked_at:new Date(now).toISOString(),cloud:Object.fromEntries(['authentication','workers_plan','d1_permissions','queues_permissions','r2_subscription','remaining_quotas'].map(k=>[k,{status:'PASS',checked_at:new Date(now).toISOString()}]))};
 assert.doesNotThrow(()=>validatePreflight(report,c,now));const calls=[];const r=await deployStaging(c,report,args=>{calls.push(args);return{status:0,stdout:''}},{nowMs:now});assert.equal(calls[0].at(-1),c.consumerPath);assert.equal(r.milestone,'M5');
 const blocked=structuredClone(report);blocked.cloud.r2_subscription.status='BLOCKED';let attempted=0;await assert.rejects(deployStaging(c,blocked,()=>{attempted++;return{status:0}},{nowMs:now}));assert.equal(attempted,0);
});
