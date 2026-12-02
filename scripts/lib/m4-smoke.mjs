import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import Papa from 'papaparse';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const terminal = new Set(['DONE', 'REJECTED', 'DEAD_LETTER', 'UPLOAD_FAILED']);
function target(options) {
  const url = new URL(options.baseUrl);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw new Error('Use an explicit HTTPS origin, or HTTP loopback for local testing.');
  if (typeof options.apiToken !== 'string' || !options.apiToken.trim()) throw new Error('API token is required.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/.test(options.namespace)) throw new Error('A valid explicit test namespace is required.');
  const timeoutMs = options.timeoutMs ?? 120000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('Smoke timeout must be 1..120000 ms.');
  return { origin: url.origin, timeoutMs, environment: url.protocol === 'https:' ? 'staging' : 'local' };
}
function client(options) {
  const { origin, timeoutMs } = target(options), deadline = Date.now() + timeoutMs;
  return {
    deadline,
    async request(path, { method = 'GET', body, contentType, generation, expected = [200] } = {}) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Smoke deadline exceeded.');
      let response;
      try {
        response = await (options.fetchImpl ?? fetch)(`${origin}/api${path}`, { method, redirect: 'error',
          headers: { Authorization: `Bearer ${options.apiToken}`, ...(contentType ? { 'Content-Type': contentType } : {}), ...(generation !== undefined ? { 'X-Job-Generation': String(generation) } : {}) },
          ...(body === undefined ? {} : { body }), signal: AbortSignal.timeout(Math.max(1, Math.min(10000, remaining))) });
        // Consume the body while the request's abort signal still bounds the read.
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!expected.includes(response.status)) throw new Error(`Smoke ${method} ${path.split('?')[0]} returned HTTP ${response.status}.`);
        assert.equal(response.headers.get('Cache-Control'), 'no-store', 'Responses must be private/no-store.');
        assert.ok(response.headers.get('X-Request-ID'), 'Missing request ID.');
        return { response, bytes, json: () => JSON.parse(bytes.toString('utf8')) };
      } catch (error) {
        if (error.name === 'TimeoutError' || error.name === 'AbortError') throw new Error('Smoke HTTP timeout exceeded.');
        throw error;
      }
    },
  };
}
async function prepareCases(options) {
  const manifestBytes = await readFile(options.manifestPath), manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.schema_version, 1, 'Unsupported manifest.');
  const filename = manifest.bursts?.['1']?.[0], group = manifest.selected?.find(g => g.filename === filename);
  assert.ok(group && basename(filename) === filename && /^[A-Za-z0-9._-]+\.csv$/.test(filename), 'Invalid burst-1 fixture path.');
  const bytes = await readFile(join(options.preparedDir, filename));
  const expected = JSON.parse(await readFile(join(options.expectedDir, filename.replace(/\.csv$/, '.json')), 'utf8'));
  assert.equal(bytes.length, group.size_bytes, 'CSV size differs from manifest.'); assert.equal(sha256(bytes), group.sha256, 'CSV checksum differs from manifest.');
  assert.equal(expected.schema_version, 1); assert.equal(expected.manifest_sha256, sha256(manifestBytes), 'Oracle manifest mismatch.');
  assert.equal(expected.csv_sha256, group.sha256); assert.equal(expected.raw_sha256, manifest.raw.sha256); assert.equal(expected.cohort_id, manifest.cohort_id);
  assert.equal(expected.source_id, group.source_id); assert.equal(expected.report_date, group.report_date);
  const common = { dataset_namespace: options.namespace, currency: 'GBP', business_timezone: 'Europe/London' };
  const invalid = Buffer.from('order_id,line_id,product_id,quantity,sold_at\nSYNTHETIC-INVALID,1,DEMO,1,2011-11-01T09:00:00+00:00\n');
  return [
    { kind: 'uci', bytes, expected: expected.result, metadata: { ...common, dataset_id: 'uci-online-retail', cohort_id: manifest.cohort_id, manifest_hash: sha256(manifestBytes), source_id: group.source_id, source_label: group.source_label, report_date: group.report_date, filename, size_bytes: bytes.length, sha256: group.sha256 } },
    { kind: 'synthetic-invalid', bytes: invalid, expected: null, metadata: { ...common, dataset_id: 'synthetic-fixture', cohort_id: 'm4-invalid-v1', manifest_hash: sha256(invalid), source_id: 'm4-invalid', source_label: 'Synthetic invalid schema', report_date: '2011-11-01', filename: 'synthetic-invalid.csv', size_bytes: invalid.length, sha256: sha256(invalid) } },
  ];
}
async function observedEnvironment(http, info) {
  const {response,json}=await http.request('/health'),health=json();
  assert.equal(health.environment,info.environment,'Server environment differs from the intended smoke target.');
  assert.ok(['M4','M5'].includes(health.milestone),'Target does not advertise the M4 or M5 contract.');
  if(response.url)assert.equal(new URL(response.url).origin,info.origin,'Health response came from a different origin.');
  return {environment:health.environment,milestone:health.milestone,base_url:info.origin};
}
export async function uploadM4Cases(options) {
  const info = target(options), prepared = await prepareCases(options), http = client(options);
  const observed_health=await observedEnvironment(http,info);
  const evidence = { schema_version: 1, phase: 'uploaded', started_at: new Date().toISOString(), environment: observed_health.environment, observed_health, base_url: info.origin, namespace: options.namespace, cases: [] };
  try {
  for (const item of prepared) {
    const created = (await http.request('/jobs', { method: 'POST', contentType: 'application/json', body: JSON.stringify(item.metadata), expected: [200, 201] })).json();
    const record = { kind: item.kind, id: created.id, generation: created.generation, metadata: item.metadata, expected: item.expected };
    evidence.cases.push(record);
    await options.onProgress?.(evidence);
    try {
      await http.request(`/jobs/${record.id}/source`, { method: 'PUT', contentType: 'text/csv', generation: record.generation, body: item.bytes, expected: [200, 202] });
    } catch (error) {
      // A timeout/503 may follow durable acceptance. Read once; never blindly retry POST/PUT.
      try {
        const canonical = (await http.request(`/jobs/${record.id}`)).json();
        if (canonical.generation !== record.generation || canonical.source_uploaded_at === null || canonical.source_uploaded_at === undefined) throw error;
      } catch { const failure = new Error(`Upload not confirmed for job ${record.id}. Read the job before retrying.`); failure.evidence = evidence; throw failure; }
    }
    record.source_accepted=true;
    await options.onProgress?.(evidence);
  }
  } catch (error) { error.evidence=evidence;throw error; }
  return evidence;
}
function assertUploaded(options, uploaded) {
  const info = target(options);
  assert.equal(uploaded.schema_version, 1); assert.equal(uploaded.base_url, info.origin); assert.equal(uploaded.namespace, options.namespace);
  assert.equal(uploaded.environment,info.environment,'Uploaded evidence environment differs from the intended target.');
  assert.equal(uploaded.cases?.length, 2);
  assert.deepEqual(uploaded.cases.map(c => c.kind), ['uci', 'synthetic-invalid']);
  for (const c of uploaded.cases) {
    assert.match(c.id, /^[0-9a-f-]{36}$/i); assert.ok(Number.isSafeInteger(c.generation) && c.generation >= 0);
    assert.equal(c.metadata.dataset_namespace, options.namespace);
  }
}
const safeText = value => /^[\s\u0000-\u001f]*[=+\-@]|^[\t\r\n]/u.test(value) ? `'${value}` : value;
export async function verifyM4Cases(options, uploaded) {
  assertUploaded(options, uploaded);
  const http = client(options), cases = [];
  const observed_health=await observedEnvironment(http,target(options));
  for (const item of uploaded.cases) {
    let job;
    while (true) {
      job = (await http.request(`/jobs/${item.id}`)).json();
      assert.equal(job.id, item.id); assert.equal(job.generation, item.generation);
      if (terminal.has(job.status)) break;
      if (Date.now() >= http.deadline) throw new Error(`Smoke deadline exceeded for job ${item.id}.`);
      await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(options.pollDelayMs ?? 1000, http.deadline - Date.now()))));
    }
    const wanted = item.kind === 'uci' ? 'DONE' : 'REJECTED';
    assert.equal(job.status, wanted, `Unexpected terminal state for ${item.kind}.`);
    const record = { kind: item.kind, id: item.id, generation: item.generation, metadata: item.metadata, status: job.status, attempt_count: job.attempt_count, accepted_at: job.accepted_at, finished_at: job.finished_at, artifacts: {} };
    if (wanted === 'DONE') {
      assert.deepEqual(job.result, item.expected, 'Job result differs from oracle.');
      const json = await http.request(`/jobs/${item.id}/report?format=json`), csv = await http.request(`/jobs/${item.id}/report?format=csv`);
      assert.deepEqual(json.json(), item.expected, 'JSON report differs from oracle.');
      assert.match(json.response.headers.get('Content-Type') ?? '', /application\/json/); assert.match(csv.response.headers.get('Content-Type') ?? '', /text\/csv/);
      const parsed = Papa.parse(csv.bytes.toString('utf8'), { header: true, skipEmptyLines: true }); assert.deepEqual(parsed.errors, []);
      assert.deepEqual(parsed.meta.fields, ['product_id', 'quantity', 'revenue_pence', 'currency']);
      assert.deepEqual(parsed.data, item.expected.products.map(p => ({ product_id: safeText(p.product_id), quantity: String(p.quantity), revenue_pence: String(p.revenue_pence), currency: 'GBP' })), 'CSV report differs from oracle.');
      await http.request(`/jobs/${item.id}/errors`, { expected: [404] });
      record.oracle_match = true; record.artifacts = { json: { sha256: sha256(json.bytes), size_bytes: json.bytes.length }, csv: { sha256: sha256(csv.bytes), size_bytes: csv.bytes.length } };
    } else {
      assert.equal(job.result, null, 'REJECTED must have no accepted result.');
      const errors = await http.request(`/jobs/${item.id}/errors`); assert.match(errors.response.headers.get('Content-Type') ?? '', /text\/csv/);
      const parsed = Papa.parse(errors.bytes.toString('utf8'), { header: true, skipEmptyLines: true }); assert.deepEqual(parsed.errors, []);
      assert.deepEqual(parsed.meta.fields, ['record_number', 'field', 'code', 'message']);
      assert.ok(parsed.data.some(e => e.code === 'INVALID_HEADER'), 'Synthetic case must identify its invalid header.');
      await http.request(`/jobs/${item.id}/report?format=json`, { expected: [404] });
      record.artifacts = { errors: { sha256: sha256(errors.bytes), size_bytes: errors.bytes.length } };
    }
    cases.push(record);
  }
  return { schema_version: 1, status: 'PASS', phase: 'verified', checked_at: new Date().toISOString(), environment: observed_health.environment, observed_health, base_url: uploaded.base_url, namespace: uploaded.namespace, cases };
}
export async function runM4Smoke(options) {
  const started = Date.now(), uploaded = await uploadM4Cases(options);
  return verifyM4Cases({ ...options, timeoutMs: Math.max(1, (options.timeoutMs ?? 120000) - (Date.now() - started)) }, uploaded);
}
