import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const csv = 'order_id,line_id,product_id,quantity,unit_price_pence,sold_at\nFIXTURE-001,1,DEMO-PEN,2,125,2011-11-01T09:00:00+00:00\n';
const metadata = (overrides = {}) => ({ dataset_namespace: 'demo', dataset_id: 'synthetic-fixture', cohort_id: 'fixture-v1', manifest_hash: 'a'.repeat(64), source_id: 'fixture-source', source_label: 'Fixture', report_date: '2011-11-01', currency: 'GBP', business_timezone: 'Europe/London', filename: 'fixture.csv', size_bytes: Buffer.byteLength(csv), sha256: hash(csv), ...overrides });
let mf, db, bucket;
before(async () => {
  const bundle = await build({ stdin: { contents: `
    import api from './apps/api/src/index.ts';
    export default { async fetch(request, env) {
      const fault = request.headers.get('X-Test-Fault');
      if (fault === 'secrets') env = { ...env, API_TOKEN: undefined };
      if (fault === 'queue') env = { ...env, IMPORT_QUEUE: { send() { throw new Error('private queue detail'); } } };
      if (fault === 'r2') env = { ...env, FILES: { put() { throw new Error('private R2 detail'); } } };
      if (fault === 'fast-consumer') {
        const queue = env.IMPORT_QUEUE, db = env.DB;
        env = { ...env, IMPORT_QUEUE: { async send(message) {
          await db.prepare("UPDATE jobs SET status='PROCESSING',lease_token='test-lease',lease_until_ms=? WHERE id=? AND generation=?").bind(Date.now()+120000,message.job_id,message.generation).run();
          await queue.send(message);
        } } };
      }
      if (fault === 'sent') env = { ...env, DB: new Proxy(env.DB, { get(target, key) {
        if (key === 'prepare') return sql => { if (/UPDATE outbox SET state/.test(sql)) throw new Error('private DB detail'); return target.prepare(sql); };
        const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
      } }) };
      return api.fetch(request, env);
    } };
  `, resolveDir: process.cwd(), sourcefile: 'test-worker.ts', loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2023' });
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-11-28', bindings: { ENV_NAME: 'local', API_TOKEN: 'test-api', ADMIN_TOKEN: 'test-admin' }, d1Databases: { DB: 'test-db' }, r2Buckets: { FILES: 'test-files' }, queueProducers: { IMPORT_QUEUE: 'test-import' } }));
  db = await mf.getD1Database('DB'); bucket = await mf.getR2Bucket('FILES');
  const schema = await readFile('migrations/0001_initial.sql', 'utf8');
  for (const sql of schema.split(';').map(s => s.trim()).filter(Boolean)) await db.prepare(sql).run();
});
after(async () => { await mf?.dispose(); });
beforeEach(async () => {
  for (const table of ['fault_rules', 'dead_letters', 'job_attempts', 'outbox', 'jobs']) await db.prepare(`DELETE FROM ${table}`).run();
  const objects = await bucket.list();
  if (objects.objects.length) await bucket.delete(objects.objects.map(o => o.key));
});
async function call(path, { method = 'GET', body, headers = {}, token = 'test-api' } = {}) {
  const response = await mf.dispatchFetch(`http://localhost/api${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...headers }, ...(body === undefined ? {} : { body, duplex: 'half' }) });
  const data = await response.json();
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.ok(response.headers.get('X-Request-ID'));
  if (data.error) assert.equal(data.error.request_id, response.headers.get('X-Request-ID'));
  return { status: response.status, data, headers: response.headers };
}
const create = (input = metadata(), options = {}) => call('/jobs', { method: 'POST', body: JSON.stringify(input), headers: { 'Content-Type': 'application/json' }, ...options });
const upload = (id, body = csv, headers = {}) => call(`/jobs/${id}/source`, { method: 'PUT', body, headers: { 'Content-Type': 'text/csv', 'X-Job-Generation': '0', ...headers } });

test('creates a traceable job and returns the canonical identical snapshot', async () => {
  const first = await create(); assert.equal(first.status, 201); assert.equal(first.data.status, 'UPLOADING');
  assert.equal(first.data.filename, 'fixture.csv'); assert.equal(first.data.sha256, hash(csv)); assert.equal(first.data.publish_pending, false);
  assert.equal(first.data.generation, 0); assert.deepEqual(first.data.attempts, []);
  const second = await create(); assert.equal(second.status, 200); assert.equal(second.data.id, first.data.id);
  const detail = await call(`/jobs/${first.data.id}`); assert.equal(detail.status, 200); assert.equal(detail.data.id, first.data.id);
  const row = await db.prepare('SELECT * FROM jobs').first(); assert.equal(row.source_key, `incoming/${first.data.id}/g0/source.csv`);
});
test('parallel creates converge; immutable metadata conflicts and namespaces stay separate', async () => {
  const parallel = await Promise.all(Array.from({ length: 8 }, () => create()));
  assert.equal(parallel.filter(r => r.status === 201).length, 1); assert.equal(new Set(parallel.map(r => r.data.id)).size, 1);
  for (const delta of [{ sha256: 'b'.repeat(64) }, { filename: 'new.csv' }, { source_label: 'Changed' }, { manifest_hash: 'c'.repeat(64) }, { size_bytes: 1 }, { cohort_id: 'different' }, { dataset_id: 'uci-online-retail' }]) {
    const r = await create(metadata(delta)); assert.equal(r.status, 409); assert.equal(r.data.error.code, 'SNAPSHOT_CONFLICT');
  }
  assert.equal((await create(metadata({ dataset_namespace: 'trial-2' }))).status, 201);
});
test('rejects invalid metadata, malformed JSON and unbounded bodies without creating jobs', async () => {
  for (const delta of [{ size_bytes: 0 }, { size_bytes: 65537 }, { size_bytes: 1.5 }, { sha256: 'F'.repeat(64) }, { manifest_hash: 'bad' }, { report_date: '2011-02-29' }, { report_date: '2011-1-1' }, { source_id: '../x' }, { dataset_namespace: '' }, { currency: 'VND' }, { filename: '' }, { source_label: ' ' }, { unexpected: true }]) {
    const r = await create(metadata(delta)); assert.equal(r.status, 422, JSON.stringify(delta));
  }
  const missing = metadata(); delete missing.dataset_namespace; assert.equal((await create(missing)).status, 422);
  assert.equal((await create(null)).status, 422);
  assert.equal((await call('/jobs', { method: 'POST', body: '{', headers: { 'Content-Type': 'application/json' } })).status, 400);
  assert.equal((await call('/jobs', { method: 'POST', body: ' '.repeat(65537), headers: { 'Content-Type': 'application/json' } })).status, 413);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM jobs').first()).n, 0);
});
test('keeps authentication, admin authorization, method checks and unknown routes', async () => {
  assert.equal((await create(metadata(), { token: 'wrong' })).status, 401);
  assert.equal((await call('/jobs', { headers: { 'X-Test-Fault': 'secrets' } })).status, 503);
  assert.equal((await call('/admin/reconcile', { method: 'POST' })).status, 403);
  assert.equal((await call('/jobs', { method: 'DELETE' })).status, 405);
  assert.equal((await call('/unknown')).status, 404);
  assert.equal((await call('/jobs/00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await call('/jobs/not-an-id')).status, 400);
  assert.equal((await call('/health')).data.pipeline_ready, false);
});
test('rejects unrepresentable metadata before creating a canonical snapshot', async () => {
  for (const field of ['filename', 'source_label', 'cohort_id']) {
    for (const value of ['\u0000.csv', '\ud800', '\udc00']) {
      const r = await create(metadata({ [field]: value }));
      assert.equal(r.status, 422, `${field} ${JSON.stringify(value)}`);
      assert.equal((await db.prepare('SELECT count(*) AS n FROM jobs').first()).n, 0);
    }
  }
  assert.equal((await create(metadata({ source_label: 'Việt Nam 📦', filename: 'doanh-thu-📦.csv' }))).status, 201);
});
test('lists only the requested namespace with stable scoped pagination and filters', async () => {
  for (let i = 0; i < 4; i++) assert.equal((await create(metadata({ source_id: `source-${i}` }))).status, 201);
  await create(metadata({ dataset_namespace: 'other' }));
  await db.prepare("UPDATE jobs SET created_at_ms=1000 WHERE dataset_namespace='demo'").run();
  const a = await call('/jobs?limit=2'); assert.equal(a.status, 200); assert.equal(a.data.items.length, 2); assert.ok(a.data.next_cursor);
  const b = await call(`/jobs?limit=2&cursor=${encodeURIComponent(a.data.next_cursor)}`); assert.equal(b.status, 200); assert.equal(b.data.items.length, 2); assert.equal(b.data.next_cursor, null);
  assert.equal(new Set([...a.data.items, ...b.data.items].map(j => j.id)).size, 4);
  assert.equal((await call('/jobs?source_id=source-1&status=UPLOADING&report_date=2011-11-01')).data.items.length, 1);
  assert.equal((await call(`/jobs?dataset_namespace=other&cursor=${encodeURIComponent(a.data.next_cursor)}`)).status, 400);
  for (const query of ['limit=0', 'limit=101', 'limit=1.5', 'status=BAD', 'cursor=garbage', 'report_date=2011-02-29', 'source_id=BAD', 'dataset_namespace=']) assert.equal((await call(`/jobs?${query}`)).status, 400, query);
});
test('accepts immutable source and durable outbox, validates readback, and makes retries idempotent', async () => {
  const { data: job } = await create();
  const r = await upload(job.id); assert.equal(r.status, 202); assert.equal(r.data.status, 'QUEUED'); assert.equal(r.data.publish_pending, false); assert.ok(r.data.accepted_at);
  const row = await db.prepare('SELECT * FROM jobs WHERE id=?').bind(job.id).first();
  const stored = await bucket.get(row.source_key); assert.equal(hash(Buffer.from(await stored.arrayBuffer())), hash(csv));
  const etag = stored.etag;
  const repeat = await upload(job.id); assert.equal(repeat.status, 200); assert.equal((await bucket.head(row.source_key)).etag, etag);
  const outbox = await db.prepare('SELECT * FROM outbox').all(); assert.equal(outbox.results.length, 1); assert.equal(outbox.results[0].state, 'SENT');
  assert.equal((await upload(job.id, csv.replace('125', '126'))).status, 422);
  assert.equal(hash(Buffer.from(await (await bucket.get(row.source_key)).arrayBuffer())), hash(csv));
});
test('parallel PUTs retain one immutable source and one outbox', async () => {
  const { data: job } = await create();
  const results = await Promise.all(Array.from({ length: 6 }, () => upload(job.id)));
  assert.ok(results.every(r => [200, 202].includes(r.status)), JSON.stringify(results));
  assert.equal(results.filter(r => r.status === 202).length, 1);
  assert.equal((await bucket.list()).objects.length, 1); assert.equal((await db.prepare('SELECT count(*) AS n FROM outbox').first()).n, 1);
});
test('upload bounds, missing or stale generation and size/hash mismatch never accept data', async () => {
  const { data: job } = await create();
  for (const value of ['', '-1', '0.5', '9007199254740992']) assert.equal((await upload(job.id, csv, { 'X-Job-Generation': value })).status, 400);
  const stale = await upload(job.id, csv, { 'X-Job-Generation': '1' }); assert.equal(stale.status, 409); assert.equal(stale.data.error.code, 'STALE_GENERATION');
  assert.equal((await upload(job.id, '')).status, 422);
  assert.equal((await upload(job.id, 'x'.repeat(65537))).status, 413);
  assert.equal((await upload(job.id, csv + 'x')).status, 422);
  assert.equal((await upload(job.id, csv.replace('125', '126'))).data.error.code, 'CHECKSUM_MISMATCH');
  assert.equal((await bucket.list()).objects.length, 0); assert.equal((await db.prepare('SELECT count(*) AS n FROM outbox').first()).n, 0);
});
test('bounds chunked uploads by actual bytes and accepts the exact 64 KiB limit', async () => {
  const maximum = 'x'.repeat(65536);
  const { data: job } = await create(metadata({ size_bytes: 65536, sha256: hash(maximum) }));
  const over = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(maximum)); controller.enqueue(new Uint8Array([120])); controller.close(); } });
  assert.equal((await upload(job.id, over)).status, 413);
  const exact = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(maximum)); controller.close(); } });
  assert.equal((await upload(job.id, exact)).status, 202);
});
test('never overwrites an incompatible object left at the source key', async () => {
  const { data: job } = await create(); const key = `incoming/${job.id}/g0/source.csv`;
  await bucket.put(key, 'incompatible');
  assert.equal((await upload(job.id)).status, 409);
  assert.equal(await (await bucket.get(key)).text(), 'incompatible');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM outbox').first()).n, 0);
});
test('migration enforces snapshot, state, money, foreign-key and outbox constraints', async () => {
  const { data: job } = await create();
  for (const sql of ["UPDATE jobs SET status='DONE'", "UPDATE jobs SET status='PROCESSING'", "UPDATE jobs SET generation=0.5", "UPDATE jobs SET currency='VND'", "UPDATE jobs SET filename=''", "UPDATE jobs SET size_bytes=65537"]) await assert.rejects(db.prepare(sql).run());
  await assert.rejects(db.prepare("INSERT INTO outbox(job_id,generation,created_at_ms) VALUES('missing',0,1)").run());
  await upload(job.id);
  await assert.rejects(db.prepare('INSERT INTO outbox(job_id,generation,created_at_ms) VALUES(?,0,1)').bind(job.id).run());
  await assert.rejects(db.prepare("UPDATE jobs SET status='DONE',result_json='{}',total_revenue_pence=875.5,row_count=3,report_json_key='r.json',report_csv_key='r.csv'").run());
});
test('R2 failure returns a sanitized service error and leaves no accepted job/outbox', async () => {
  const { data: job } = await create();
  const r = await upload(job.id, csv, { 'X-Test-Fault': 'r2' }); assert.equal(r.status, 503); assert.ok(!JSON.stringify(r).includes('private R2'));
  assert.equal((await call(`/jobs/${job.id}`)).data.status, 'UPLOADING'); assert.equal((await db.prepare('SELECT count(*) AS n FROM outbox').first()).n, 0);
});
test('D1 outbox failure rolls back acceptance after R2 put and retry recovers the same source', async () => {
  const { data: job } = await create();
  await db.prepare("CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'private SQL detail'); END").run();
  try {
    const r = await upload(job.id); assert.equal(r.status, 503); assert.ok(!JSON.stringify(r).includes('private SQL'));
    assert.equal((await call(`/jobs/${job.id}`)).data.status, 'UPLOADING'); assert.equal((await db.prepare('SELECT count(*) AS n FROM outbox').first()).n, 0);
    assert.equal((await bucket.list()).objects.length, 1);
  } finally { await db.prepare('DROP TRIGGER fail_outbox').run(); }
  assert.equal((await upload(job.id)).status, 202);
});
test('Queue failure retains a durable PENDING outbox and repeat PUT retries publish', async () => {
  const { data: job } = await create();
  const r = await upload(job.id, csv, { 'X-Test-Fault': 'queue' }); assert.equal(r.status, 202); assert.equal(r.data.publish_pending, true);
  const outbox = await db.prepare('SELECT * FROM outbox').first(); assert.equal(outbox.state, 'PENDING'); assert.equal(outbox.publish_attempts, 1); assert.ok(!JSON.stringify(outbox).includes('private queue'));
  const repeat = await upload(job.id); assert.equal(repeat.status, 200); assert.equal(repeat.data.publish_pending, false);
});
test('publisher never moves a job backwards when a consumer claims before send returns', async () => {
  const { data: job } = await create();
  const r = await upload(job.id, csv, { 'X-Test-Fault': 'fast-consumer' });
  assert.equal(r.status, 202); assert.equal(r.data.status, 'PROCESSING'); assert.equal(r.data.publish_pending, false);
});
test('send succeeds but SENT write fails: response retains pending and repeat publish can recover', async () => {
  const { data: job } = await create();
  const r = await upload(job.id, csv, { 'X-Test-Fault': 'sent' }); assert.equal(r.status, 202); assert.equal(r.data.publish_pending, true);
  assert.equal((await db.prepare('SELECT state FROM outbox').first()).state, 'PENDING');
  assert.equal((await upload(job.id)).data.publish_pending, false);
});
test('all 50 committed UCI sources can be accepted and read back without changing bytes', async () => {
  const manifestBytes = await readFile('data/manifests/uci-v1.json'); const manifest = JSON.parse(manifestBytes);
  const files = manifest.selected;
  assert.ok(Array.isArray(files), 'manifest must expose snapshot array'); assert.equal(files.length, 50);
  for (const f of files) {
    const bytes = await readFile(`data/prepared/uci-v1/${f.filename}`);
    const { status, data: job } = await create(metadata({ dataset_namespace: 'uci-m3', dataset_id: 'uci-online-retail', cohort_id: 'uci-v1', manifest_hash: hash(manifestBytes), source_id: f.source_id, source_label: f.source_label, report_date: f.report_date, filename: f.filename, size_bytes: f.size_bytes, sha256: f.sha256 }));
    assert.equal(status, 201); assert.equal((await upload(job.id, bytes)).status, 202);
    const row = await db.prepare('SELECT source_key FROM jobs WHERE id=?').bind(job.id).first();
    assert.equal(hash(Buffer.from(await (await bucket.get(row.source_key)).arrayBuffer())), f.sha256);
  }
  assert.equal((await db.prepare('SELECT count(*) AS n FROM outbox').first()).n, 50);
});
