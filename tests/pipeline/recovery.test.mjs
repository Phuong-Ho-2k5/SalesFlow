import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {createPipelineHarness,metadata,fixtureCsv,hash} from '../helpers/pipeline.mjs';
async function poll(h,id,status){const until=Date.now()+20000;while(Date.now()<until){const j=await(await fetch(`${h.baseUrl}/api/jobs/${id}`,{headers:{Authorization:'Bearer test-admin'}})).json();if(j.status===status)return j;await new Promise(r=>setTimeout(r,25))}assert.fail(`deadline awaiting ${status}`)}
test('real local Queue retries reach DLQ audit, then replay and old delivery preserve one result', {timeout:40000},async()=>{
 const h=await createPipelineHarness({environment:'staging',observeDeliveries:true});try{
 const post=async(path,body,generation)=>fetch(`${h.baseUrl}/api${path}`,{method:'POST',headers:{Authorization:'Bearer test-admin','Content-Type':'application/json',...(generation===undefined?{}:{'X-Job-Generation':String(generation)})},...(body?{body:JSON.stringify(body)}:{})});
 const created=await post('/jobs',metadata(fixtureCsv,{dataset_namespace:`m5-dlq-${randomUUID()}`})),j=await created.json();assert.equal(created.status,201);
 const f=await fetch(`${h.baseUrl}/api/admin/faults/${j.id}`,{method:'PUT',headers:{Authorization:'Bearer test-admin','Content-Type':'application/json'},body:JSON.stringify({generation:0,run_id:randomUUID(),stage:'before_process',mode:'always_fail',expires_in_seconds:600})});assert.equal(f.status,200);
 assert.equal((await fetch(`${h.baseUrl}/api/jobs/${j.id}/source`,{method:'PUT',headers:{Authorization:'Bearer test-admin','Content-Type':'text/csv','X-Job-Generation':'0'},body:fixtureCsv})).status,202);
 const dlq=await poll(h,j.id,'DEAD_LETTER');assert.equal(dlq.dead_letters.length,1);assert.ok(dlq.dead_letters[0].received_at);assert.ok(dlq.attempts.some(x=>x.outcome==='RETRY'));
 await fetch(`${h.baseUrl}/api/admin/faults/${j.id}?generation=0`,{method:'DELETE',headers:{Authorization:'Bearer test-admin'}});assert.equal((await post(`/jobs/${j.id}/replay`,undefined,0)).status,202);
 const done=await poll(h,j.id,'DONE');assert.equal(done.generation,1);assert.equal(done.result.total_revenue_pence,875);
 const count=async()=> (await h.db.prepare("SELECT count(*) n FROM test_deliveries WHERE queue_name='m4-import' AND job_id=?").bind(j.id).first()).n;
 const awaitCount=async n=>{const deadline=Date.now()+5000;while(await count()<n){assert.ok(Date.now()<deadline,'deadline awaiting completed production queue handlers');await new Promise(r=>setTimeout(r,10))}};
 await awaitCount(2);assert.equal(await count(),2);
 const producer=await h.mf.getQueueProducer('IMPORT_QUEUE','api');await producer.send({schema_version:1,job_id:j.id,generation:0});await producer.send({schema_version:1,job_id:j.id,generation:1});
 await awaitCount(4);const final=await poll(h,j.id,'DONE');assert.equal(final.attempt_count,1);assert.equal(final.result.total_revenue_pence,875);
 const row=await h.db.prepare('SELECT * FROM jobs WHERE id=?').bind(j.id).first();assert.equal(hash(Buffer.from(await(await h.bucket.get(row.source_key)).arrayBuffer())),metadata().sha256);
 }finally{await h.dispose()}
});
