import assert from 'node:assert/strict';
import {test,before,after,beforeEach} from 'node:test';
import {randomUUID} from 'node:crypto';
import {createReliabilityHarness,envelope,rule} from '../helpers/reliability.mjs';
import {seedJob,resetHarness,fixtureCsv,hash} from '../helpers/pipeline.mjs';
let h;before(async()=>{h=await createReliabilityHarness()});after(async()=>{await h?.dispose()});beforeEach(async()=>{if(h)await resetHarness(h)});
const row=id=>h.db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
async function dead(){const j=await seedJob(h.db);await h.bucket.put(j.source_key,fixtureCsv);await h.rpc('queue',[envelope(j),'test-dlq',randomUUID()]);return j}
const revised={filename:'fixed.csv',size_bytes:Buffer.byteLength(fixtureCsv),sha256:hash(fixtureCsv)};
test('replay is admin-only and CAS opens one generation with original source and retained audit',async()=>{
 const j=await dead(),path=`/jobs/${j.id}/replay`;
 assert.equal((await h.call(path,{method:'POST',token:'test-api',generation:0})).status,403);
 assert.equal((await h.call(path,{method:'POST'})).status,400);
 const r=await Promise.all([h.call(path,{method:'POST',generation:0}),h.call(path,{method:'POST',generation:0})]);assert.deepEqual(r.map(x=>x.status).sort(),[202,409]);
 const current=await row(j.id);assert.equal(current.generation,1);assert.equal(current.source_key,j.source_key);assert.equal(current.attempt_count,0);assert.equal(current.auto_recovery_count,0);
 assert.equal((await h.db.prepare('SELECT count(*) n FROM outbox WHERE job_id=? AND generation=1').bind(j.id).first()).n,1);
 const audit=(await h.call(`/jobs/${j.id}`)).body.dead_letters;assert.equal(audit.length,1);assert.ok(audit[0].replayed_at);assert.ok(!('payload_json' in audit[0]));
 assert.equal(await h.rpc('process',[envelope(current),randomUUID()]),'ack');assert.equal((await row(j.id)).total_revenue_pence,875);
 await h.rpc('process',[envelope(j),randomUUID()]);await h.rpc('queue',[envelope(j),'test-dlq',randomUUID()]);assert.equal((await row(j.id)).status,'DONE');assert.equal((await row(j.id)).generation,1);
 assert.equal((await h.call(path,{method:'POST',generation:1})).status,409);
});
test('replay requires source integrity, actual DLQ audit and removed or expired fault',async()=>{
 const j=await dead(),path=`/jobs/${j.id}/replay`;
 await h.call(`/admin/faults/${j.id}`,{method:'PUT',body:rule()});assert.equal((await h.call(path,{method:'POST',generation:0})).status,409);
 await h.call(`/admin/faults/${j.id}?generation=0`,{method:'DELETE'});await h.bucket.delete(j.source_key);assert.equal((await h.call(path,{method:'POST',generation:0})).status,503);assert.equal((await row(j.id)).generation,0);
 await h.bucket.put(j.source_key,fixtureCsv.replace('125','126'));assert.equal((await h.call(path,{method:'POST',generation:0})).status,503);
 const fake=await seedJob(h.db);await h.db.prepare("UPDATE jobs SET status='DEAD_LETTER' WHERE id=?").bind(fake.id).run();assert.equal((await h.call(`/jobs/${fake.id}/replay`,{method:'POST',generation:0})).status,409);
});
test('revision replaces only source metadata, clears runtime state and rejects old uploads',async()=>{
 for(const state of ['REJECTED','UPLOAD_FAILED']){
  const j=await seedJob(h.db);await h.db.prepare('UPDATE jobs SET status=?,errors_csv_key=?,attempt_count=2,auto_recovery_count=2 WHERE id=?').bind(state,state==='REJECTED'?'old/errors.csv':null,j.id).run();
  const path=`/jobs/${j.id}/revision`,r=await Promise.all([h.call(path,{method:'POST',generation:0,body:revised}),h.call(path,{method:'POST',generation:0,body:revised})]);assert.deepEqual(r.map(x=>x.status).sort(),[200,409]);
  const x=await row(j.id);assert.equal(x.status,'UPLOADING');assert.equal(x.generation,1);assert.equal(x.source_key,`incoming/${j.id}/g1/source.csv`);assert.equal(x.source_id,j.source_id);assert.equal(x.dataset_namespace,j.dataset_namespace);assert.equal(x.created_at_ms,1000);assert.equal(x.attempt_count,0);assert.equal(x.errors_csv_key,null);assert.equal(x.source_uploaded_at_ms,null);assert.equal(x.accepted_at_ms,null);
  assert.equal((await h.db.prepare('SELECT count(*) n FROM outbox WHERE job_id=?').bind(j.id).first()).n,0);
  const old=await h.mf.dispatchFetch(`http://localhost/api/jobs/${j.id}/source`,{method:'PUT',headers:{Authorization:'Bearer test-admin','Content-Type':'text/csv','X-Job-Generation':'0'},body:fixtureCsv});assert.equal(old.status,409);
 }
});
test('revision rejects illegal identity fields and batch failure rolls replay back',async()=>{
 const j=await dead();await h.db.prepare("CREATE TRIGGER fail_new_outbox BEFORE INSERT ON outbox WHEN NEW.generation=1 BEGIN SELECT RAISE(ABORT,'injected'); END").run();
 assert.equal((await h.call(`/jobs/${j.id}/replay`,{method:'POST',generation:0})).status,503);assert.equal((await row(j.id)).generation,0);assert.equal((await h.db.prepare('SELECT replayed_at_ms FROM dead_letters WHERE job_id=?').bind(j.id).first()).replayed_at_ms,null);await h.db.prepare('DROP TRIGGER fail_new_outbox').run();
 await h.db.prepare("UPDATE jobs SET status='UPLOAD_FAILED' WHERE id=?").bind(j.id).run();assert.equal((await h.call(`/jobs/${j.id}/revision`,{method:'POST',generation:0,body:{...revised,source_id:'changed'}})).status,422);
 await h.db.prepare('UPDATE jobs SET generation=9007199254740991 WHERE id=?').bind(j.id).run();assert.equal((await h.call(`/jobs/${j.id}/revision`,{method:'POST',generation:Number.MAX_SAFE_INTEGER,body:revised})).status,409);
});
