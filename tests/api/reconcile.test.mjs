import assert from 'node:assert/strict';
import {test,before,after,beforeEach} from 'node:test';
import {randomUUID} from 'node:crypto';
import {createReliabilityHarness,envelope} from '../helpers/reliability.mjs';
import {seedJob,resetHarness,fixtureCsv,fixtureResult} from '../helpers/pipeline.mjs';
let h;before(async()=>{h=await createReliabilityHarness()});after(async()=>{await h?.dispose()});beforeEach(async()=>{if(h)await resetHarness(h)});
const row=id=>h.db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
const tick=now=>h.rpc('reconcile',[now]);
const claim=(j,now=1000)=>h.rpc('claim',[envelope(j),randomUUID(),now]);
test('manual reconcile requires admin and local/staging, scheduled uses the same recovery',async()=>{
 assert.equal((await h.call('/admin/reconcile',{method:'POST',token:'test-api'})).status,403);
 assert.equal((await h.call('/admin/reconcile',{method:'POST',headers:{'X-Harness-Env':'production'}})).status,403);
 const j=await seedJob(h.db,{status:'UPLOADING'});await h.bucket.put(j.source_key,fixtureCsv);
 const r=await h.call('/admin/reconcile',{method:'POST',headers:{'X-Harness-Env':'local'}});assert.equal(r.status,200);assert.equal(r.body.scanned,1);assert.equal((await row(j.id)).status,'QUEUED');
 const k=await seedJob(h.db,{status:'UPLOADING'});await h.bucket.put(k.source_key,fixtureCsv);await h.rpc('scheduled',[]);assert.equal((await row(k.id)).status,'QUEUED');
});
test('upload age boundaries, real byte integrity and durable acceptance are enforced',async()=>{
 const j=await seedJob(h.db,{status:'UPLOADING'});await h.bucket.put(j.source_key,fixtureCsv);
 assert.equal((await tick(121000)).scanned,0);assert.equal((await tick(121001)).scanned,1);assert.equal((await row(j.id)).status,'QUEUED');
 assert.equal((await h.db.prepare('SELECT count(*) n FROM outbox WHERE job_id=?').bind(j.id).first()).n,1);
 const k=await seedJob(h.db,{status:'UPLOADING'});await tick(901000);assert.equal((await row(k.id)).status,'UPLOADING');await tick(1201001);assert.equal((await row(k.id)).status,'UPLOAD_FAILED');
 const bad=await seedJob(h.db,{status:'UPLOADING'});await h.bucket.put(bad.source_key,fixtureCsv.replace('125','126'));await tick(121001);assert.equal((await row(bad.id)).last_error_code,'SOURCE_INTEGRITY_ERROR');
});
test('overlapping scans reclaim a lease once and fence the old owner and sender epoch',async()=>{
 const j=await seedJob(h.db),owner=(await claim(j)).job;
 await h.db.prepare("INSERT INTO outbox(job_id,generation,created_at_ms,state,publish_token,publish_lease_until_ms) VALUES(?,0,1000,'SENT','old-publisher',1000000)").bind(j.id).run();
 const r=await Promise.all([tick(121001),tick(121001)]);assert.equal(r.reduce((n,x)=>n+x.recovered,0),1);
 assert.equal((await row(j.id)).auto_recovery_count,1);assert.equal((await row(j.id)).status,'RETRY_PENDING');
 const box=await h.db.prepare('SELECT * FROM outbox WHERE job_id=?').bind(j.id).first();assert.equal(box.dispatch_epoch,1);assert.notEqual(box.publish_token,'old-publisher');
 assert.equal(await h.rpc('commit',[owner,{status:'DONE',result:fixtureResult,reportJsonKey:'x',reportCsvKey:'y'},121002]),false);
 assert.equal((await h.db.prepare('SELECT outcome FROM job_attempts WHERE job_id=?').bind(j.id).first()).outcome,'ABANDONED');
});
test('late DLQ audit wins over requeue after live ownership expires',async()=>{
 const j=await seedJob(h.db);await claim(j,Date.now());await h.rpc('queue',[envelope(j),'test-dlq']);assert.equal((await row(j.id)).status,'PROCESSING');
 const lease=(await row(j.id)).lease_until_ms;await tick(lease+1);assert.equal((await row(j.id)).status,'DEAD_LETTER');assert.equal((await row(j.id)).auto_recovery_count,0);
});
test('recovery and publication budgets are finite, paused SENT jobs are not resent',async()=>{
 const j=await seedJob(h.db);await claim(j);await h.db.prepare('UPDATE jobs SET auto_recovery_count=2 WHERE id=?').bind(j.id).run();await tick(121001);assert.equal((await row(j.id)).status,'PROCESSING');assert.equal((await row(j.id)).last_error_code,'RECOVERY_EXHAUSTED');
 const k=await seedJob(h.db);await h.db.prepare("INSERT INTO outbox(job_id,generation,created_at_ms,state)VALUES(?,0,1000,'SENT')").bind(k.id).run();await tick(1000000);assert.equal((await row(k.id)).status,'QUEUED');assert.equal((await h.db.prepare('SELECT publish_attempts FROM outbox WHERE job_id=?').bind(k.id).first()).publish_attempts,0);
});
test('each invocation scans at most ten total candidates and advances past older rows',async()=>{
 const ids=[];for(let n=0;n<13;n++){const j=await seedJob(h.db,{status:'UPLOADING'});ids.push(j.id)}
 assert.equal((await tick(121001)).scanned,10);assert.equal((await tick(121002)).scanned,3);
 assert.equal((await h.db.prepare('SELECT count(*) n FROM jobs WHERE reconcile_after_ms>0').first()).n,13);
});
test('R2 failure is not a missing upload and does not block other candidates',async()=>{
 const failed=await seedJob(h.db,{status:'UPLOADING'}),good=await seedJob(h.db,{status:'UPLOADING'});await h.bucket.put(good.source_key,fixtureCsv);
 const response=await h.mf.dispatchFetch('http://localhost/rpc',{method:'POST',headers:{'X-Harness-R2-Fault':'error','X-Harness-R2-Job':failed.id},body:JSON.stringify({action:'reconcile',args:[1000000]})});
 const result=await response.json();assert.equal(result.scanned,2);assert.equal(result.errors.length,1);assert.ok(!JSON.stringify(result).includes('private'));assert.equal((await row(failed.id)).status,'UPLOADING');assert.equal((await row(good.id)).status,'QUEUED');assert.equal((await tick(1000001)).scanned,0);
});
test('revision between R2 inspection and acceptance cannot enqueue the new generation',async()=>{
 const j=await seedJob(h.db,{status:'UPLOADING'});await h.bucket.put(j.source_key,fixtureCsv);
 const response=await h.mf.dispatchFetch('http://localhost/rpc',{method:'POST',headers:{'X-Harness-R2-Fault':'revision','X-Harness-R2-Job':j.id},body:JSON.stringify({action:'reconcile',args:[121001]})});assert.equal(response.status,200);
 assert.equal((await row(j.id)).generation,1);assert.equal((await row(j.id)).status,'UPLOADING');assert.equal((await h.db.prepare('SELECT count(*) n FROM outbox WHERE job_id=?').bind(j.id).first()).n,0);
});
test('a DLQ audit received during ownership also finalizes after the owner releases for retry',async()=>{
 const j=await seedJob(h.db),now=Date.now(),owner=(await claim(j,now)).job;await h.rpc('queue',[envelope(j),'test-dlq']);assert.equal(await h.rpc('release',[owner,'TECHNICAL_FAILURE',now+1]),true);await tick(now+2);assert.equal((await row(j.id)).status,'DEAD_LETTER');assert.equal((await row(j.id)).auto_recovery_count,0);
});
test('two successive abandoned attempts are rescued, a third is left for the operator',async()=>{
 const j=await seedJob(h.db);await claim(j,1000);await tick(121001);assert.equal((await row(j.id)).auto_recovery_count,1);
 await claim(j,121002);await tick(421002);assert.equal((await row(j.id)).auto_recovery_count,2);
 await claim(j,421003);await tick(721003);assert.equal((await row(j.id)).auto_recovery_count,2);assert.equal((await row(j.id)).status,'PROCESSING');assert.equal((await row(j.id)).last_error_code,'RECOVERY_EXHAUSTED');
});
test('a failed scan claim is isolated and remaining candidates still recover',async()=>{
 const jobs=[await seedJob(h.db,{status:'UPLOADING'}),await seedJob(h.db,{status:'UPLOADING'})].sort((a,b)=>a.id.localeCompare(b.id));for(const j of jobs)await h.bucket.put(j.source_key,fixtureCsv);
 const response=await h.mf.dispatchFetch('http://localhost/rpc',{method:'POST',headers:{'X-Harness-Claim-Fault-Id':jobs[0].id},body:JSON.stringify({action:'reconcile',args:[121001]})});
 assert.equal(response.status,200);const result=await response.json();assert.equal(result.scanned,2);assert.equal(result.errors.length,1);assert.equal((await row(jobs[0].id)).status,'UPLOADING');assert.equal((await row(jobs[1].id)).status,'QUEUED');assert.ok(!JSON.stringify(result).includes('private'));
});
