import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPipelineHarness, hash, metadata } from '../helpers/pipeline.mjs';
import { runM4Smoke, uploadM4Cases, verifyM4Cases } from '../../scripts/lib/m4-smoke.mjs';

let h;
before(async () => { h = await createPipelineHarness(); });
after(async () => { await h?.dispose(); });
const options = () => ({ baseUrl: h.baseUrl, apiToken: 'test-api', namespace: `m4-${randomUUID()}`, manifestPath: 'data/manifests/uci-v1.json', preparedDir: 'data/prepared/uci-v1', expectedDir: 'data/expected/uci-v1', timeoutMs: 120000, pollDelayMs: 10 });
test('API, real Queue delivery and separate Consumer complete UCI and rejected uploads without the uploader staying connected', async () => {
  const opts = options();
  const uploaded = await uploadM4Cases(opts);
  assert.equal(uploaded.cases.length, 2);
  const evidence = await verifyM4Cases(opts, JSON.parse(JSON.stringify(uploaded)));
  assert.equal(evidence.status, 'PASS'); assert.equal(evidence.cases[0].status, 'DONE'); assert.equal(evidence.cases[1].status, 'REJECTED');
  assert.equal(evidence.cases[0].oracle_match, true); assert.ok(evidence.cases[0].artifacts.json.sha256); assert.ok(evidence.cases[1].artifacts.errors.sha256);
  for (const item of evidence.cases) {
    const row = await h.db.prepare('SELECT * FROM jobs WHERE id=?').bind(item.id).first();
    assert.equal(hash(Buffer.from(await (await h.bucket.get(row.source_key)).arrayBuffer())), item.metadata.sha256);
    assert.equal(row.status, item.status); assert.equal(row.attempt_count, 1);
  }
  const health = await (await fetch(`${h.baseUrl}/api/health`)).json();
  assert.equal(health.milestone, 'M5'); assert.equal(health.pipeline_ready, true);
});
test('all 50 committed UCI files pass through Queue and Consumer and exactly match their independent oracle', { timeout: 120000 }, async () => {
  const manifestBytes = await readFile('data/manifests/uci-v1.json'), manifest = JSON.parse(manifestBytes);
  const namespace = `m4-cohort-${randomUUID()}`, ids = [];
  const headers = { Authorization: 'Bearer test-api' };
  for (const group of manifest.selected) {
    const bytes = await readFile(join('data/prepared/uci-v1', group.filename));
    const input = metadata(bytes, { dataset_namespace: namespace, dataset_id: 'uci-online-retail', cohort_id: manifest.cohort_id, manifest_hash: hash(manifestBytes), source_id: group.source_id, source_label: group.source_label, report_date: group.report_date, filename: group.filename });
    const created = await fetch(`${h.baseUrl}/api/jobs`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    assert.equal(created.status, 201); const job = await created.json();
    const upload = await fetch(`${h.baseUrl}/api/jobs/${job.id}/source`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'text/csv', 'X-Job-Generation': '0' }, body: bytes });
    assert.equal(upload.status, 202); await upload.arrayBuffer(); ids.push({ id: job.id, group });
  }
  const deadline = Date.now() + 30000;
  for (const { id, group } of ids) {
    let job;
    do { job = await (await fetch(`${h.baseUrl}/api/jobs/${id}`, { headers })).json(); if (job.status === 'DONE') break; assert.ok(Date.now() < deadline, `deadline for ${id}: ${job.status}`); await new Promise(r => setTimeout(r, 20)); } while (true);
    const expected = JSON.parse(await readFile(join('data/expected/uci-v1', group.filename.replace(/\.csv$/, '.json')), 'utf8'));
    assert.deepEqual(job.result, expected.result, group.filename);
  }
  const count = await h.db.prepare("SELECT count(*) AS n,sum(total_revenue_pence) AS total FROM jobs WHERE dataset_namespace=? AND status='DONE'").bind(namespace).first();
  assert.equal(count.n, 50); assert.equal(count.total, 7915580);
});
test('HTTP verifier detects a wrong product total even when the aggregate total is unchanged', async () => {
  const opts = options(), uploaded = await uploadM4Cases(opts);
  await assert.rejects(verifyM4Cases({ ...opts, fetchImpl: async (url, init) => {
    const response = await fetch(url, init);
    if (String(url).includes('/report?format=json') && response.ok) {
      const body = await response.json(); body.products[0].revenue_pence++;
      return new Response(JSON.stringify(body), { headers: response.headers });
    }
    return response;
  } }, uploaded), /oracle/i);
});
test('HTTP verifier fails on timeout, wrong terminal type and unavailable artifacts', async () => {
  const opts = options(), uploaded = await uploadM4Cases(opts);
  const substitute = body => async (url,init) => String(url).endsWith('/health')?fetch(url,init):new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-ID': randomUUID() } });
  await assert.rejects(verifyM4Cases({ ...opts, timeoutMs: 20, fetchImpl: substitute({ id: uploaded.cases[0].id, generation: 0, status: 'QUEUED' }) }, uploaded), /deadline|timeout/i);
  await assert.rejects(verifyM4Cases({ ...opts, fetchImpl: substitute({ id: uploaded.cases[0].id, generation: 0, status: 'REJECTED' }) }, uploaded), /terminal/i);
  await assert.rejects(verifyM4Cases({ ...opts, fetchImpl: async (url, init) => String(url).includes('/report?') ? new Response('{}', { status: 503 }) : fetch(url, init) }, uploaded), /503/);
});
test('smoke validates provenance and source checksum before creating any job', async () => {
  let calls = 0;
  await assert.rejects(runM4Smoke({ ...options(), expectedDir: 'data/nonexistent', fetchImpl: async () => { calls++; throw new Error('should not fetch'); } }));
  assert.equal(calls, 0);
});
test('smoke rejects changed CSV bytes and stale oracle provenance before any HTTP mutation', async () => {
  const manifest=JSON.parse(await readFile('data/manifests/uci-v1.json','utf8')), filename=manifest.bursts['1'][0];
  const directory=await mkdtemp(join(tmpdir(),'salesflow-m4-provenance-')), csvPath=join(directory,filename), expectedPath=join(directory,filename.replace(/\.csv$/,'.json'));
  let calls=0;
  const fetchImpl=async()=>{calls++;throw new Error('No HTTP mutation allowed for invalid inputs.');};
  try {
    const bytes=Buffer.from(await readFile(join('data/prepared/uci-v1',filename)));bytes[0]^=1;await writeFile(csvPath,bytes);
    await assert.rejects(runM4Smoke({...options(),preparedDir:directory,fetchImpl}),/CSV checksum/);
    const expected=JSON.parse(await readFile(join('data/expected/uci-v1',filename.replace(/\.csv$/,'.json')),'utf8'));expected.manifest_sha256='0'.repeat(64);await writeFile(expectedPath,JSON.stringify(expected));
    await assert.rejects(runM4Smoke({...options(),expectedDir:directory,fetchImpl}),/Oracle manifest/);
    assert.equal(calls,0);
  } finally { await unlink(csvPath).catch(()=>{});await unlink(expectedPath).catch(()=>{});await rmdir(directory); }
});
test('HTTPS pointing to a local API cannot create cloud-labeled evidence or mutate jobs', async () => {
  const calls=[];
  await assert.rejects(uploadM4Cases({...options(),baseUrl:'https://m4.example.test',fetchImpl:async(url,init)=>{
    calls.push({url,method:init.method});
    return new Response(JSON.stringify({milestone:'M4',environment:'local'}),{headers:{'Cache-Control':'no-store','X-Request-ID':randomUUID()}});
  }}),/environment/i);
  assert.deepEqual(calls.map(c=>c.method),['GET']);
});
test('a failed second create retains the first accepted job ID and namespace in failure evidence', async () => {
  const opts=options(),receipts=[];let creates=0;
  await assert.rejects(uploadM4Cases({...opts,onProgress:value=>{receipts.push(structuredClone(value));},fetchImpl:async(url,init)=>{
    if(init.method==='POST'&&++creates===2)return new Response('{}',{status:503});
    return fetch(url,init);
  }}),error=>{assert.equal(error.evidence?.cases.length,1);assert.match(error.evidence.cases[0].id,/^[a-f0-9-]{36}$/);assert.equal(error.evidence.namespace,opts.namespace);return true;});
  assert.ok(receipts.length>=2,'Save the created ID before PUT and save acceptance before the next POST.');
  assert.equal(receipts[0].cases.length,1);assert.equal(receipts.at(-1).cases[0].source_accepted,true);
});
