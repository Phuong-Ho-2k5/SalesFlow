import assert from 'node:assert/strict';
import {test,before,after,beforeEach} from 'node:test';
import {randomUUID} from 'node:crypto';
import {createReliabilityHarness,rule,envelope} from '../helpers/reliability.mjs';
import {seedJob,resetHarness,fixtureCsv} from '../helpers/pipeline.mjs';
let h;before(async()=>{h=await createReliabilityHarness()});after(async()=>{await h?.dispose()});beforeEach(async()=>{if(h)await resetHarness(h)});
const saved=id=>h.db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
async function job(stage,overrides={}){const j=await seedJob(h.db);await h.bucket.put(j.source_key,fixtureCsv);await h.call(`/admin/faults/${j.id}`,{method:'PUT',body:rule(0,{stage,...overrides})});return j}
const run=j=>h.rpc('process',[envelope(j),randomUUID()]);
test('transient pre-process fault retries and then commits the business result once',async()=>{
 const j=await job('before_process',{mode:'fail_first_n',fail_until_attempt:1});assert.equal(await run(j),'retry');assert.equal((await saved(j.id)).status,'RETRY_PENDING');assert.equal(await run(j),'ack');assert.equal((await saved(j.id)).total_revenue_pence,875);assert.equal((await saved(j.id)).attempt_count,2);
});
test('after-output fault abandons ownership without publishing orphan artifacts',async()=>{
 const j=await job('after_output_before_commit');assert.equal(await run(j),'retry');const row=await saved(j.id);assert.equal(row.status,'PROCESSING');assert.equal(row.report_json_key,null);assert.ok((await h.bucket.list({prefix:`artifacts/${j.id}/`})).objects.length>0);assert.equal((await h.call(`/jobs/${j.id}/report`)).status,409);
});
test('after-commit fault forces redelivery but preserves DONE and the same attempt',async()=>{
 const j=await job('after_commit_before_ack');assert.equal(await run(j),'retry');assert.equal((await saved(j.id)).status,'DONE');assert.equal(await run(j),'ack');assert.equal((await saved(j.id)).attempt_count,1);assert.equal((await saved(j.id)).total_revenue_pence,875);
});
test('expired or old-generation rules cannot fault current work',async()=>{
 const j=await job('before_process');await h.db.prepare('UPDATE fault_rules SET created_at_ms=1,expires_at_ms=2 WHERE job_id=?').bind(j.id).run();assert.equal(await run(j),'ack');
 const k=await job('before_process');await h.db.prepare('UPDATE jobs SET generation=1 WHERE id=?').bind(k.id).run();assert.equal(await run({...k,generation:1}),'ack');
});
test('fault rule storage failure cannot silently bypass a pre-commit fault check',async()=>{
 const j=await job('before_process');const response=await h.mf.dispatchFetch('http://localhost/rpc',{method:'POST',headers:{'X-Harness-Db-Fault':'SELECT run_id'},body:JSON.stringify({action:'process',args:[envelope(j),randomUUID()]})});assert.equal(await response.json(),'retry');assert.equal((await saved(j.id)).status,'RETRY_PENDING');assert.equal((await saved(j.id)).report_json_key,null);
});
