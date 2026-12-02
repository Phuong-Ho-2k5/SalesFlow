import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createWorkerHarness, seedJob, resetHarness } from '../helpers/pipeline.mjs';

let h;
before(async () => { h = await createWorkerHarness(`
  import { publishPending } from './apps/api/src/outbox.ts';
  export default { async fetch(req,env) {
    const {action,args:[job,options={},fault]}=await req.json(); let sends=0;
    const original=env.DB;
    const queue={async send() { sends++;
      if(fault==='send') throw new Error('private');
      if(fault==='epoch') await original.prepare("UPDATE outbox SET dispatch_epoch=1,publish_token=NULL,publish_lease_until_ms=NULL WHERE job_id=?").bind(job.id).run();
    }};
    if(fault==='sent'||fault==='claim') env={...env,DB:new Proxy(original,{get(t,k){if(k==='prepare')return sql=>{
      if(fault==='sent'&&sql.includes("SET state='SENT'"))throw new Error('private');
      const s=t.prepare(sql);
      if(fault==='claim'&&sql.includes('publish_attempts=publish_attempts+1'))return {bind(...values){const bound=s.bind(...values);return {async run(){await bound.run();throw new Error('private');}}}};
      return s;}; const v=t[k];return typeof v==='function'?v.bind(t):v;}})};
    const run=()=>publishPending({...env,IMPORT_QUEUE:queue},job,options);
    const results=action==='race'?await Promise.all([run(),run()]):[await run()];
    return Response.json({results:results.map(x=>x??null),sends});
  }};`); });
after(async () => { await h?.dispose(); });
beforeEach(async () => { if(h) await resetHarness(h); });
async function pending() { const job=await seedJob(h.db); await h.db.prepare('INSERT INTO outbox(job_id,generation,created_at_ms) VALUES(?,0,1000)').bind(job.id).run(); return job; }
const saved = id => h.db.prepare('SELECT * FROM outbox WHERE job_id=?').bind(id).first();

test('upgrading 0001 preserves existing snapshots and adds bounded publisher defaults', async () => {
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("ok")}}',d1Databases:{DB:'upgrade'}}));
  try { const db=await mf.getD1Database('DB');
    for(const sql of (await readFile('migrations/0001_initial.sql','utf8')).split(';').map(x=>x.trim()).filter(Boolean))await db.prepare(sql).run();
    const job=await seedJob(db);
    await db.prepare('INSERT INTO outbox(job_id,generation,created_at_ms) VALUES(?,0,1000)').bind(job.id).run();
    let migration;try{migration=await readFile('migrations/0002_m5_recovery.sql','utf8');}catch{}
    assert.ok(migration,'M5 upgrade migration must exist');
    for(const sql of migration.split(';').map(x=>x.trim()).filter(Boolean))await db.prepare(sql).run();
    const row=await db.prepare('SELECT * FROM jobs').first(), box=await db.prepare('SELECT * FROM outbox').first();
    assert.equal(row.source_key,job.source_key);assert.equal(row.source_sha256,job.source_sha256);assert.equal(row.reconcile_after_ms,0);
    assert.equal(box.dispatch_epoch,0);assert.equal(box.auto_publish_attempts,0);assert.equal(box.publish_token,null);
    await assert.rejects(db.prepare('UPDATE outbox SET dispatch_epoch=3').run());
    await assert.rejects(db.prepare('UPDATE outbox SET auto_publish_attempts=4').run());
  } finally { await mf.dispose(); }
});
test('concurrent publishers claim once and never change the business job state',async()=>{
  const job=await pending();const result=await h.rpc('race',[job,{nowMs:1000}]);
  assert.equal(result.sends,1);assert.ok(result.results.some(r=>r?.kind==='sent'));
  assert.equal((await saved(job.id)).publish_attempts,1);
  assert.equal((await h.db.prepare('SELECT status FROM jobs').first()).status,'QUEUED');
});
test('automatic publication stops at three attempts and direct retry can recover',async()=>{
  const job=await pending();
  for(let n=0;n<3;n++){const r=await h.rpc('run',[job,{trigger:'reconcile',nowMs:1000+n*300000},'send']);assert.equal(r.results[0]?.kind,'pending');}
  assert.equal((await h.rpc('run',[job,{trigger:'reconcile',nowMs:1000000}])).results[0]?.kind,'exhausted');
  assert.equal((await saved(job.id)).auto_publish_attempts,3);
  assert.equal((await h.rpc('run',[job,{nowMs:1000001}])).results[0]?.kind,'sent');
});
test('uncertain sends remain recoverable and expired publisher leases can be reclaimed',async()=>{
  for(const fault of ['send','sent','claim']){
    const job=await pending(),r=await h.rpc('run',[job,{nowMs:1000},fault]);
    assert.equal(r.results[0]?.kind,'pending');assert.equal((await saved(job.id)).state,'PENDING');
    assert.ok(!JSON.stringify(await saved(job.id)).includes('private'));
    const retry=await h.rpc('run',[job,{nowMs:32000}]);assert.equal(retry.results[0]?.kind,'sent');
    if(fault==='claim')assert.equal(r.sends,0);
  }
});
test('old epoch sender cannot mark a new dispatch SENT; stale jobs never send',async()=>{
  const job=await pending();await h.rpc('run',[job,{nowMs:1000},'epoch']);
  assert.equal((await saved(job.id)).state,'PENDING');
  assert.equal((await h.rpc('run',[{...job,generation:1},{nowMs:32000}])).sends,0);
  await h.db.prepare("UPDATE jobs SET status='UPLOAD_FAILED' WHERE id=?").bind(job.id).run();
  assert.equal((await h.rpc('run',[job,{nowMs:32000}])).sends,0);
});
