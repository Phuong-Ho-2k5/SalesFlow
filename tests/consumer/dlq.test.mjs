import assert from 'node:assert/strict';
import { test,before,after,beforeEach } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWorkerHarness,seedJob,resetHarness,fixtureResult } from '../helpers/pipeline.mjs';
let h;
before(async()=>{h=await createWorkerHarness(`
import consumer from './apps/consumer/src/index.ts';
import {claimJob,commitJob} from './apps/consumer/src/state.ts';
export default {async fetch(req,env){const {action,args}=await req.json();env={...env,DLQ_QUEUE_NAME:'test-dlq'};
if(action==='claim')return Response.json(await claimJob(env.DB,...args));
if(action==='commit')return Response.json(await commitJob(env.DB,...args));
const [body,id,fail,queue='test-dlq']=args;let ack=0,retry=0;
if(fail)env={...env,DB:new Proxy(env.DB,{get(t,k){if(k==='prepare')return sql=>{if(sql.includes('INSERT INTO dead_letters')||sql.includes('INSERT INTO queue_anomalies'))throw new Error('private');return t.prepare(sql);};const v=t[k];return typeof v==='function'?v.bind(t):v;}})};
await consumer.queue({queue,messages:[{id,body,attempts:1,ack(){ack++},retry(){retry++}}]},env);
return Response.json({ack,retry});}};`)});
after(async()=>{await h?.dispose()});beforeEach(async()=>{if(h)await resetHarness(h)});
const msg=j=>({schema_version:1,job_id:j.id,generation:j.generation});
const deliver=(j,id=randomUUID(),fail=false)=>h.rpc('queue',[msg(j),id,fail]);
const row=id=>h.db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
test('DLQ audit is durable and idempotent before ack, with no private error text',async()=>{
 const j=await seedJob(h.db);assert.deepEqual(await deliver(j,randomUUID(),true),{ack:0,retry:1});
 assert.equal((await row(j.id)).status,'QUEUED');
 assert.deepEqual(await deliver(j),{ack:1,retry:0});await deliver(j);
 assert.equal((await h.db.prepare('SELECT count(*) n FROM dead_letters').first()).n,1);
 assert.equal((await row(j.id)).status,'DEAD_LETTER');
 assert.ok(!JSON.stringify(await row(j.id)).includes('private'));
});
test('late DLQ deliveries preserve DONE, rejected and newer generations while recording audit',async()=>{
 const j=await seedJob(h.db),c=await h.rpc('claim',[msg(j),randomUUID(),Date.now()]);
 await h.rpc('commit',[c.job,{status:'DONE',result:fixtureResult,reportJsonKey:'a',reportCsvKey:'b'},Date.now()]);
 await deliver(j);assert.equal((await row(j.id)).status,'DONE');assert.equal((await row(j.id)).total_revenue_pence,875);
 for(const status of ['REJECTED','UPLOAD_FAILED']){const x=await seedJob(h.db);await h.db.prepare('UPDATE jobs SET status=?,errors_csv_key=? WHERE id=?').bind(status,status==='REJECTED'?'errors.csv':null,x.id).run();await deliver(x);assert.equal((await row(x.id)).status,status)}
 const x=await seedJob(h.db);await h.db.prepare('UPDATE jobs SET generation=1 WHERE id=?').bind(x.id).run();await deliver(x);assert.equal((await row(x.id)).generation,1);assert.equal((await row(x.id)).status,'QUEUED');
});
test('DLQ preserves live ownership and abandons an expired attempt atomically',async()=>{
 const live=await seedJob(h.db);await h.rpc('claim',[msg(live),randomUUID(),Date.now()]);await deliver(live);assert.equal((await row(live.id)).status,'PROCESSING');
 const owner=await row(live.id);assert.equal(await h.rpc('commit',[owner,{status:'DONE',result:fixtureResult,reportJsonKey:'a',reportCsvKey:'b'},Date.now()]),true);assert.equal((await row(live.id)).status,'DONE');
 const expired=await seedJob(h.db);await h.rpc('claim',[msg(expired),randomUUID(),1000]);await deliver(expired);
 assert.equal((await row(expired.id)).status,'DEAD_LETTER');assert.equal((await row(expired.id)).lease_token,null);
 assert.equal((await h.db.prepare('SELECT outcome FROM job_attempts WHERE job_id=?').bind(expired.id).first()).outcome,'ABANDONED');
});
test('malformed and missing-job DLQ messages are audited without retaining payloads',async()=>{
 const id=randomUUID();assert.deepEqual(await h.rpc('queue',[{secret:'private'},id,false]),{ack:1,retry:0});await h.rpc('queue',[{secret:'private'},id,false]);
 assert.deepEqual(await deliver({id:randomUUID(),generation:0}),{ack:1,retry:0});
 const a=await h.db.prepare('SELECT * FROM queue_anomalies').all();assert.equal(a.results.length,2);assert.ok(!JSON.stringify(a.results).includes('private'));
 assert.deepEqual(await h.rpc('queue',[null,randomUUID(),true]),{ack:0,retry:1});
 assert.deepEqual(await h.rpc('queue',[null,randomUUID(),false,'unknown']),{ack:0,retry:1});
});
test('future-generation DLQ is an anomaly and cannot poison a later legitimate generation',async()=>{
 const j=await seedJob(h.db);assert.deepEqual(await deliver({...j,generation:1}),{ack:1,retry:0});
 assert.equal((await h.db.prepare('SELECT count(*) n FROM dead_letters').first()).n,0);
 assert.equal((await h.db.prepare('SELECT count(*) n FROM queue_anomalies').first()).n,1);
 await h.db.prepare("UPDATE jobs SET generation=1,status='QUEUED' WHERE id=?").bind(j.id).run();
 const result=await h.rpc('claim',[msg({...j,generation:1}),randomUUID(),Date.now()]);assert.equal(result.kind,'claimed');
 await h.rpc('commit',[result.job,{status:'DONE',result:fixtureResult,reportJsonKey:'a',reportCsvKey:'b'},Date.now()]);assert.equal((await row(j.id)).status,'DONE');
});
test('a second delivery cannot acquire an audited generation after the live owner releases',async()=>{
 const j=await seedJob(h.db),c=await h.rpc('claim',[msg(j),randomUUID(),Date.now()]);await deliver(j);
 await h.db.prepare("UPDATE job_attempts SET outcome='RETRY' WHERE job_id=?").bind(j.id).run();await h.db.prepare("UPDATE jobs SET status='RETRY_PENDING',lease_token=NULL,lease_until_ms=NULL WHERE id=?").bind(j.id).run();
 const next=await h.rpc('claim',[msg(j),randomUUID(),Date.now()]);assert.equal(next.kind,'skip');assert.equal((await row(j.id)).attempt_count,1);
});
