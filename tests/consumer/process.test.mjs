import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { randomUUID } from 'node:crypto';
import Papa from 'papaparse';
import { createWorkerHarness, seedJob, resetHarness, fixtureCsv, fixtureResult, hash } from '../helpers/pipeline.mjs';

let h;
before(async () => { h = await createWorkerHarness(`
  import { processImport } from './apps/consumer/src/process.ts';
  import { writeArtifacts } from './apps/consumer/src/artifacts.ts';
  import consumer from './apps/consumer/src/index.ts';
  export default { async fetch(request, env) {
    const {action,args} = await request.json();
    if (action==='serialize') return Response.json(await writeArtifacts(env.FILES,...args));
    const [body,fault] = args; const files=env.FILES,db=env.DB; let cancelled=false;
    if (fault) env={...env,FILES:new Proxy(files,{ get(target,key) {
      if (key==='get' && fault==='read') return () => {throw new Error('private read details');};
      if (key==='get' && fault==='stream') return async () => ({size:100,body:new ReadableStream({start(c){c.enqueue(new Uint8Array(65536));c.enqueue(new Uint8Array([1]));},cancel(){cancelled=true;}})});
      if (key==='put') return async (...values) => {
        if (fault==='put') throw new Error('private put details');
        const result=await target.put(...values);
        if (fault==='lease') await db.prepare('UPDATE jobs SET lease_until_ms=? WHERE id=?').bind(Date.now()-1,body.job_id).run();
        if (fault==='owner') await db.prepare('UPDATE jobs SET lease_token=?,lease_until_ms=? WHERE id=?').bind(crypto.randomUUID(),Date.now()+120000,body.job_id).run();
        return result;
      };
      const value=target[key];return typeof value==='function'?value.bind(target):value;
    }})};
    if (fault==='commit' || fault==='unknown_commit') {
      let batches=0;
      env={...env,DB:new Proxy(db,{get(target,key){
        if (key==='batch') return async statements => {batches++;if(batches===2 && fault==='commit')throw new Error('private commit failure');const result=await target.batch(statements);if(batches===2 && fault==='unknown_commit')throw new Error('unknown commit result');return result;};
        const value=target[key];return typeof value==='function'?value.bind(target):value;
      }})};
    }
    if(fault==='claim_read') {
      function wrap(statement) { return new Proxy(statement,{get(target,key){
        if(key==='bind')return(...values)=>wrap(target.bind(...values));
        if(key==='first')return()=>{throw new Error('transient standalone claim read failure');};
        const value=target[key];return typeof value==='function'?value.bind(target):value;
      }}); }
      env={...env,DB:new Proxy(db,{get(target,key){
        if(key==='prepare')return sql=>sql==='SELECT * FROM jobs WHERE id=?'?wrap(target.prepare(sql)):target.prepare(sql);
        const value=target[key];return typeof value==='function'?value.bind(target):value;
      }})};
    }
    if (action==='queue') {
      let ack=0,retry=0,delay;
      await consumer.queue({queue:fault==='unknown_queue'?'other-queue':env.IMPORT_QUEUE_NAME,messages:[{id:crypto.randomUUID(),body,ack(){ack++;},retry(options){retry++;delay=options.delaySeconds;}}]},env);
      return Response.json({ack,retry,delay});
    }
    return Response.json({disposition:await processImport(env,body,crypto.randomUUID()),cancelled});
  }};`); });
after(async () => { await h?.dispose(); });
beforeEach(async () => { if (h) await resetHarness(h); });
const envelope = job => ({ schema_version: 1, job_id: job.id, generation: job.generation });
async function prepared(bytes = fixtureCsv) { const job = await seedJob(h.db, { bytes }); await h.bucket.put(job.source_key, bytes); return job; }
const row = id => h.db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
const run = (job, fault) => h.rpc('process', [envelope(job), fault]);

test('valid CSV commits exact 875 pence result and two downloadable artifacts before ack', async () => {
  const job = await prepared();
  assert.equal((await run(job)).disposition, 'ack');
  const saved = await row(job.id);
  assert.equal(saved.status, 'DONE'); assert.equal(saved.total_revenue_pence, 875); assert.equal(saved.row_count, 3); assert.equal(saved.total_quantity, 6); assert.equal(saved.lease_token, null);
  assert.deepEqual(JSON.parse(saved.result_json), fixtureResult);
  assert.deepEqual(JSON.parse(await (await h.bucket.get(saved.report_json_key)).text()), fixtureResult);
  assert.deepEqual(Papa.parse(await (await h.bucket.get(saved.report_csv_key)).text(), { header: true, skipEmptyLines: true }).data,
    fixtureResult.products.map(p => ({ product_id: p.product_id, quantity: String(p.quantity), revenue_pence: String(p.revenue_pence), currency: 'GBP' })));
  const attempt = await h.db.prepare('SELECT * FROM job_attempts').first();
  assert.equal(attempt.outcome, 'COMMITTED'); assert.ok(saved.report_json_key.startsWith(`artifacts/${job.id}/g0/${attempt.lease_token}/`));
  const before = await h.bucket.list();
  assert.equal((await run(job)).disposition, 'ack');
  assert.equal((await h.bucket.list()).objects.length, before.objects.length); assert.equal((await row(job.id)).attempt_count, 1);
});
test('CSV data failures become REJECTED with row errors and no accepted revenue', async () => {
  for (const bytes of ['order_id,line_id\nO1,1\n', fixtureCsv.replace(',2,125,', ',0,125,')]) {
    const job = await prepared(bytes);
    assert.equal((await run(job)).disposition, 'ack');
    const saved = await row(job.id);
    assert.equal(saved.status, 'REJECTED'); assert.equal(saved.total_revenue_pence, null); assert.equal(saved.result_json, null); assert.equal(saved.report_json_key, null); assert.equal(saved.report_csv_key, null);
    const errors = Papa.parse(await (await h.bucket.get(saved.errors_csv_key)).text(), { header: true, skipEmptyLines: true }).data;
    assert.ok(errors.length > 0); assert.ok(errors.every(e => e.code && e.message));
    assert.equal((await h.db.prepare('SELECT outcome FROM job_attempts WHERE job_id=?').bind(job.id).first()).outcome, 'REJECTED');
  }
});
test('missing, corrupt source and infrastructure failures retry without false rejection', async () => {
  for (const fault of ['missing', 'corrupt', 'read', 'put', 'commit']) {
    const job = await prepared();
    if (fault === 'missing') await h.bucket.delete(job.source_key);
    if (fault === 'corrupt') await h.bucket.put(job.source_key, fixtureCsv.replace('125', '126'));
    assert.equal((await run(job, fault)).disposition, 'retry', fault);
    const saved = await row(job.id);
    assert.equal(saved.status, 'RETRY_PENDING', fault); assert.equal(saved.lease_token, null); assert.equal(saved.total_revenue_pence, null); assert.equal(saved.report_json_key, null); assert.equal(saved.errors_csv_key, null);
    assert.equal((await h.db.prepare('SELECT outcome FROM job_attempts WHERE job_id=?').bind(job.id).first()).outcome, 'RETRY');
    assert.ok(!JSON.stringify(saved).includes('private'));
  }
});
test('unknown commit outcome rereads the canonical terminal state instead of retrying its business result', async () => {
  const job = await prepared();
  assert.equal((await run(job, 'unknown_commit')).disposition, 'ack');
  assert.equal((await row(job.id)).status, 'DONE');
  assert.equal((await row(job.id)).attempt_count, 1);
});
test('a confirmed claim never depends on a fallible standalone D1 read before processing', async () => {
  const job=await prepared();
  assert.equal((await run(job,'claim_read')).disposition,'ack');
  assert.equal((await row(job.id)).status,'DONE');
  assert.equal((await row(job.id)).attempt_count,1);
});
test('bounded source stream is cancelled before parsing and retries', async () => {
  const job = await prepared('x'.repeat(100));
  const result = await run(job, 'stream');
  assert.equal(result.disposition, 'retry'); assert.equal(result.cancelled, true);
  assert.equal((await row(job.id)).last_error_code, 'SOURCE_INTEGRITY_ERROR');
});
test('lost lease leaves orphan artifacts unpublished and retries, new active owner is treated as duplicate', async () => {
  for (const fault of ['lease', 'owner']) {
    const job = await prepared();
    assert.equal((await run(job, fault)).disposition, fault === 'lease' ? 'retry' : 'ack');
    const saved = await row(job.id);
    assert.equal(saved.status, 'PROCESSING'); assert.equal(saved.report_json_key, null); assert.equal(saved.total_revenue_pence, null);
    assert.ok((await h.bucket.list({ prefix: `artifacts/${job.id}/` })).objects.length > 0);
  }
});
test('artifact CSV quoting preserves Unicode and neutralizes spreadsheet formula prefixes', async () => {
  const job = { id: randomUUID(), generation: 0, lease_token: randomUUID() };
  const products = ['Việt Nam 📦', 'with,comma', 'with"quote', 'with\nnewline', '=1+1', '+cmd', '-cmd', '@cmd', ' \t=1+1'].map(product_id => ({ product_id, quantity: 1, revenue_pence: 25 }));
  const result = { ...fixtureResult, products };
  const output = await h.rpc('serialize', [job, { ok: true, result }]);
  const raw = await (await h.bucket.get(output.reportCsvKey)).text();
  const csv = Papa.parse(raw, { header: true, skipEmptyLines: true }); assert.deepEqual(csv.errors, []);
  assert.deepEqual(csv.data.map(r => r.product_id), products.map(p => /^[\s\x00-\x1f]*[=+\-@]/.test(p.product_id) ? `'${p.product_id}` : p.product_id));
  assert.ok(csv.data.every(r => r.revenue_pence === '25'));
  assert.deepEqual(JSON.parse(await (await h.bucket.get(output.reportJsonKey)).text()), result);
});
test('message dispositions ack stale/missing/unaccepted work and retry malformed or unrecognized queues', async () => {
  const job = await prepared();
  for (const body of [null, { ...envelope(job), generation: -1 }]) assert.deepEqual(await h.rpc('queue', [body]), { ack: 0, retry: 1, delay: 5 });
  assert.deepEqual(await h.rpc('queue', [envelope(job), 'unknown_queue']), { ack: 0, retry: 1, delay: 5 });
  for (const body of [{ ...envelope(job), job_id: randomUUID() }, { ...envelope(job), generation: 1 }]) assert.deepEqual(await h.rpc('queue', [body]), { ack: 1, retry: 0 });
  const pending = await seedJob(h.db, { status: 'UPLOADING' });
  assert.equal((await run(pending)).disposition, 'ack');
  assert.equal((await h.rpc('queue', [envelope(job)])).ack, 1); assert.equal((await row(job.id)).status, 'DONE');
});
