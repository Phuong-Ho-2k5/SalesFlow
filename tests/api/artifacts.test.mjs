import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWorkerHarness, seedJob, resetHarness, fixtureResult } from '../helpers/pipeline.mjs';

let h;
before(async () => { h = await createWorkerHarness(`
  import api from './apps/api/src/index.ts';
  export default { fetch(request,env,ctx) {
    if(request.headers.has('X-Artifact-Fault'))env={...env,FILES:{get(){throw new Error('private bucket secret');}}};
    return api.fetch(request,env,ctx);
  }};`); });
after(async () => { await h?.dispose(); });
beforeEach(async () => { if (h) await resetHarness(h); });
async function call(path, { token = 'test-api', headers = {} } = {}) {
  const r = await h.mf.dispatchFetch(`http://localhost/api${path}`, { headers: { Authorization: `Bearer ${token}`, ...headers } });
  assert.equal(r.headers.get('Cache-Control'), 'no-store'); assert.ok(r.headers.get('X-Request-ID'));
  return r;
}
async function terminal(status = 'DONE') {
  const job = await seedJob(h.db, { filename: '../../untrusted.csv' });
  const prefix = `artifacts/${job.id}/g0/attempt`;
  if (status === 'DONE') {
    await h.bucket.put(`${prefix}/report.json`, JSON.stringify(fixtureResult)); await h.bucket.put(`${prefix}/report.csv`, 'product_id,quantity,revenue_pence,currency\r\nPEN,2,250,GBP\r\n');
    await h.db.prepare("UPDATE jobs SET status='DONE',result_json=?,total_revenue_pence=875,row_count=3,total_quantity=6,report_json_key=?,report_csv_key=? WHERE id=?").bind(JSON.stringify(fixtureResult), `${prefix}/report.json`, `${prefix}/report.csv`, job.id).run();
  } else {
    await h.bucket.put(`${prefix}/errors.csv`, 'record_number,field,code,message\r\n,header,INVALID_HEADER,Header mismatch\r\n');
    await h.db.prepare("UPDATE jobs SET status='REJECTED',errors_csv_key=? WHERE id=?").bind(`${prefix}/errors.csv`, job.id).run();
  }
  return { ...job, prefix };
}
test('DONE downloads only committed JSON/CSV with authenticated private responses', async () => {
  const job = await terminal();
  const json = await call(`/jobs/${job.id}/report?format=json`);
  assert.equal(json.status, 200); assert.match(json.headers.get('Content-Type'), /application\/json/); assert.deepEqual(await json.json(), fixtureResult);
  const csv = await call(`/jobs/${job.id}/report`, { token: 'test-admin' });
  assert.equal(csv.status, 200); assert.match(csv.headers.get('Content-Type'), /text\/csv/); assert.match(await csv.text(), /revenue_pence/);
  assert.match(csv.headers.get('Content-Disposition'), new RegExp(job.id)); assert.ok(!csv.headers.get('Content-Disposition').includes('untrusted'));
  assert.equal((await call(`/jobs/${job.id}/errors`)).status, 404);
  assert.equal((await call(`/jobs/${job.id}/report`, { token: 'wrong' })).status, 401);
});
test('REJECTED exposes errors only and format validation respects the artifact contract', async () => {
  const job = await terminal('REJECTED');
  const errors = await call(`/jobs/${job.id}/errors`);
  assert.equal(errors.status, 200); assert.match(errors.headers.get('Content-Type'), /text\/csv/); assert.match(await errors.text(), /INVALID_HEADER/);
  const unavailable = await call(`/jobs/${job.id}/report`);
  assert.equal(unavailable.status, 404); assert.equal((await unavailable.json()).error.code, 'ARTIFACT_NOT_FOUND');
  assert.equal((await call(`/jobs/${job.id}/report?format=xml`)).status, 400);
  assert.equal((await call(`/jobs/${randomUUID()}/report`)).status, 404);
  assert.equal((await call('/jobs/bad-id/report')).status, 400);
});
test('uncommitted orphan objects cannot be downloaded from QUEUED/PROCESSING jobs', async () => {
  const job = await seedJob(h.db);
  await h.bucket.put(`artifacts/${job.id}/g0/orphan/report.json`, JSON.stringify(fixtureResult));
  for (const kind of ['report', 'errors']) {
    const r = await call(`/jobs/${job.id}/${kind}`); assert.equal(r.status, 409); assert.equal((await r.json()).error.code, 'ARTIFACT_NOT_READY');
  }
  await h.db.prepare("UPDATE jobs SET status='PROCESSING',lease_token='active',lease_until_ms=? WHERE id=?").bind(Date.now() + 120000, job.id).run();
  assert.equal((await call(`/jobs/${job.id}/report?key=artifacts/${job.id}/g0/orphan/report.json`)).status, 409);
});
test('missing committed objects and R2 failures return sanitized 503 instead of a successful artifact', async () => {
  const job = await terminal();
  await h.bucket.delete(`${job.prefix}/report.json`);
  for (const r of [await call(`/jobs/${job.id}/report?format=json`), await call(`/jobs/${job.id}/report`, { headers: { 'X-Artifact-Fault': 'yes' } })]) {
    assert.equal(r.status, 503); const body = await r.json(); assert.equal(body.error.code, 'SERVICE_UNAVAILABLE'); assert.ok(!JSON.stringify(body).includes('private')); assert.equal(body.error.request_id, r.headers.get('X-Request-ID'));
  }
});
