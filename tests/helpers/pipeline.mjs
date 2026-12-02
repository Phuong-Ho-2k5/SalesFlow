import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFile, readdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const fixtureCsv = 'order_id,line_id,product_id,quantity,unit_price_pence,sold_at\nO1,1,PEN,2,125,2011-11-01T09:00:00+00:00\nO1,2,NOTE,3,200,2011-11-01T09:01:00+00:00\nO2,1,ERASER,1,25,2011-11-01T10:00:00+00:00\n';
export const fixtureResult = { currency: 'GBP', row_count: 3, distinct_order_count: 2, total_quantity: 6, total_revenue_pence: 875,
  products: [{ product_id: 'ERASER', quantity: 1, revenue_pence: 25 }, { product_id: 'NOTE', quantity: 3, revenue_pence: 600 }, { product_id: 'PEN', quantity: 2, revenue_pence: 250 }] };
export const metadata = (bytes = fixtureCsv, overrides = {}) => ({ dataset_namespace: 'm4-test', dataset_id: 'synthetic-fixture', cohort_id: 'fixture-v1', manifest_hash: 'a'.repeat(64), source_id: 'fixture-source', source_label: 'Synthetic fixture', report_date: '2011-11-01', currency: 'GBP', business_timezone: 'Europe/London', filename: 'fixture.csv', size_bytes: Buffer.byteLength(bytes), sha256: hash(bytes), ...overrides });

export async function bundleSource(source) {
  const result = await build({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: 'm4-test-worker.ts', loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2023', logLevel: 'silent' });
  return result.outputFiles[0].text;
}
export async function migrate(db) {
  for (const name of (await readdir('migrations')).filter(n => n.endsWith('.sql')).sort()) {
    const schema = await readFile(`migrations/${name}`, 'utf8');
    for (const sql of schema.split(';').map(s => s.trim()).filter(Boolean)) await db.prepare(sql).run();
  }
}
export async function createWorkerHarness(source) {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: await bundleSource(source), compatibilityDate: '2026-11-28',
    bindings: { ENV_NAME: 'local', API_TOKEN: 'test-api', ADMIN_TOKEN: 'test-admin', IMPORT_QUEUE_NAME: 'test-import', DLQ_QUEUE_NAME:'test-dlq' }, d1Databases: { DB: 'm4-test-db' }, r2Buckets: { FILES: 'm4-test-files' }, queueProducers: { IMPORT_QUEUE: 'test-import' } }));
  const db = await mf.getD1Database('DB'), bucket = await mf.getR2Bucket('FILES');
  await migrate(db);
  return { mf, db, bucket, async rpc(action, args) { const r = await mf.dispatchFetch('http://localhost/rpc', { method: 'POST', body: JSON.stringify({ action, args }) }); if (!r.ok) throw new Error(await r.text()); return r.json(); }, dispose: () => mf.dispose() };
}
export async function seedJob(db, { bytes = fixtureCsv, status = 'QUEUED', ...overrides } = {}) {
  const id = randomUUID(), input = metadata(bytes, { source_id: `source-${id}`, ...overrides });
  await db.prepare(`INSERT INTO jobs (id,dataset_namespace,dataset_id,cohort_id,manifest_hash,source_id,source_label,report_date,currency,business_timezone,filename,source_key,source_sha256,size_bytes,status,created_at_ms,updated_at_ms,source_uploaded_at_ms,accepted_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1000,1000,?,?)`).bind(id, input.dataset_namespace, input.dataset_id, input.cohort_id, input.manifest_hash, input.source_id, input.source_label, input.report_date, input.currency, input.business_timezone, input.filename, `incoming/${id}/g0/source.csv`, input.sha256, input.size_bytes, status, status === 'UPLOADING' ? null : 1000, status === 'UPLOADING' ? null : 1000).run();
  return db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
}
export async function resetHarness({ db, bucket }) {
  for (const table of ['queue_anomalies', 'fault_rules', 'dead_letters', 'job_attempts', 'outbox', 'jobs']) await db.prepare(`DELETE FROM ${table}`).run();
  const objects = await bucket.list();
  if (objects.objects.length) await bucket.delete(objects.objects.map(o => o.key));
}

export async function createPipelineHarness({environment='local',observeDeliveries=false} = {}) {
  const shared = { modules: true, compatibilityDate: '2026-11-28', d1Databases: { DB: 'm4-pipeline-db' }, r2Buckets: { FILES: 'm4-pipeline-files' } };
  const consumerSource=observeDeliveries?`import consumer from './apps/consumer/src/index.ts';export default {...consumer,async queue(batch,env){
    await consumer.queue(batch,env);
    for(const m of batch.messages)await env.DB.prepare('INSERT INTO test_deliveries(queue_name,queue_message_id,job_id,generation) VALUES(?,?,?,?) ON CONFLICT DO NOTHING').bind(batch.queue,m.id,m.body.job_id,m.body.generation).run();
  }};`:"import consumer from './apps/consumer/src/index.ts';export default consumer;";
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [
    { ...shared, name: 'api', script: await bundleSource("import api from './apps/api/src/index.ts';export default api;"), bindings: { ENV_NAME: environment, API_TOKEN: 'test-api', ADMIN_TOKEN: 'test-admin', PIPELINE_READY: 'true' }, queueProducers: { IMPORT_QUEUE: 'm4-import' } },
    { ...shared, name: 'consumer', script: await bundleSource(consumerSource), bindings: { ENV_NAME: environment, IMPORT_QUEUE_NAME: 'm4-import', DLQ_QUEUE_NAME:'m4-dlq' }, queueConsumers: { 'm4-import': { maxBatchSize: 1, maxBatchTimeout: 0, maxRetries: 3, retryDelay: 1, deadLetterQueue: 'm4-dlq' },'m4-dlq':{maxBatchSize:1,maxBatchTimeout:0,maxRetries:100,retryDelay:60} } },
  ] }));
  const db = await mf.getD1Database('DB', 'api'), bucket = await mf.getR2Bucket('FILES', 'api');
  await migrate(db);
  if(observeDeliveries)await db.prepare('CREATE TABLE test_deliveries(queue_name TEXT,queue_message_id TEXT,job_id TEXT,generation INTEGER,PRIMARY KEY(queue_name,queue_message_id))').run();
  return { mf, db, bucket, baseUrl: (await mf.ready).origin, dispose: () => mf.dispose() };
}
