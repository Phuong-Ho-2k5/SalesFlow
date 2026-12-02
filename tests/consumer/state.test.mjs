import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWorkerHarness, seedJob, resetHarness, fixtureResult } from '../helpers/pipeline.mjs';

let h;
before(async () => { h = await createWorkerHarness(`
  import { claimJob, commitJob, releaseForRetry } from './apps/consumer/src/state.ts';
  import { parseImportMessage } from './apps/consumer/src/message.ts';
  export default { async fetch(request, env) { const {action,args} = await request.json();
    const result = action === 'parse' ? parseImportMessage(args[0]) : await ({claim:claimJob,commit:commitJob,retry:releaseForRetry}[action])(env.DB,...args);
    return Response.json(result);
  }};`); });
after(async () => { await h?.dispose(); });
beforeEach(async () => { if (h) await resetHarness(h); });
const envelope = job => ({ schema_version: 1, job_id: job.id, generation: job.generation });
const claim = (job, now = 1000) => h.rpc('claim', [envelope(job), randomUUID(), now]);
const output = { status: 'DONE', result: fixtureResult, reportJsonKey: 'artifacts/report.json', reportCsvKey: 'artifacts/report.csv' };

test('rejects invalid queue envelopes and accepts the exact M3 message', async () => {
  const valid = { schema_version: 1, job_id: randomUUID(), generation: 0 };
  for (const input of [null, [], {}, { ...valid, source_key: 'bad' }, { ...valid, job_id: 'bad' }, { ...valid, schema_version: 2 }, ...[-1, 0.5, 9007199254740992, '0'].map(generation => ({ ...valid, generation }))]) assert.equal(await h.rpc('parse', [input]), null);
  assert.deepEqual(await h.rpc('parse', [valid]), valid);
});
test('one claim per generation atomically records one ACTIVE attempt', async () => {
  const job = await seedJob(h.db);
  const results = await Promise.all([claim(job), claim(job)]);
  assert.equal(results.filter(r => r.kind === 'claimed').length, 1);
  assert.equal(results.find(r => r.kind === 'skip').reason, 'busy');
  const row = await h.db.prepare('SELECT * FROM jobs WHERE id=?').bind(job.id).first();
  assert.equal(row.status, 'PROCESSING'); assert.equal(row.attempt_count, 1); assert.equal(row.lease_until_ms, 121000);
  const attempts = await h.db.prepare('SELECT * FROM job_attempts').all();
  assert.equal(attempts.results.length, 1); assert.equal(attempts.results[0].outcome, 'ACTIVE'); assert.equal(attempts.results[0].lease_token, row.lease_token);
});
test('missing, stale and unaccepted deliveries never mutate jobs', async () => {
  const job = await seedJob(h.db, { status: 'UPLOADING' });
  assert.deepEqual(await claim(job), { kind: 'skip', reason: 'not_accepted' });
  assert.deepEqual(await claim({ ...job, generation: 1 }), { kind: 'skip', reason: 'stale' });
  assert.deepEqual(await claim({ ...job, id: randomUUID() }), { kind: 'skip', reason: 'missing' });
  assert.equal((await h.db.prepare('SELECT attempt_count FROM jobs').first()).attempt_count, 0);
});
test('fences terminal writes by token, generation, status and lease deadline', async () => {
  const job = (await claim(await seedJob(h.db))).job;
  for (const fake of [{ ...job, lease_token: randomUUID() }, { ...job, generation: 1 }]) assert.equal(await h.rpc('commit', [fake, output, 1001]), false);
  assert.equal(await h.rpc('commit', [job, output, 121000]), false);
  assert.equal(await h.rpc('commit', [job, output, 1001]), true);
  const row = await h.db.prepare('SELECT * FROM jobs').first();
  assert.equal(row.status, 'DONE'); assert.equal(row.lease_token, null); assert.equal(row.total_revenue_pence, 875); assert.deepEqual(JSON.parse(row.result_json), fixtureResult);
  assert.equal((await h.db.prepare('SELECT outcome FROM job_attempts').first()).outcome, 'COMMITTED');
  assert.deepEqual(await claim(job), { kind: 'skip', reason: 'terminal' });
  assert.equal(await h.rpc('retry', [job, 'R2_FAILURE', 1002]), false);
  assert.equal(await h.rpc('commit', [job, output, 1002]), false);
});
test('rejection and release record audit, clear lease, and allow a new retry attempt', async () => {
  const job = (await claim(await seedJob(h.db))).job;
  assert.equal(await h.rpc('retry', [{ ...job, lease_token: 'wrong' }, 'STORAGE_FAILURE', 1001]), false);
  assert.equal(await h.rpc('retry', [job, 'STORAGE_FAILURE', 121000]), false);
  assert.deepEqual(await claim(job, 121001), { kind: 'retry', reason: 'expired_lease' });
  assert.equal(await h.rpc('retry', [job, 'STORAGE_FAILURE', 1001]), true);
  const retried = (await claim(job, 1002)).job;
  assert.equal(retried.attempt_count, 2);
  assert.equal(await h.rpc('commit', [retried, { status: 'REJECTED', errorsCsvKey: 'errors.csv', errorCode: 'INVALID_CSV' }, 1003]), true);
  const row = await h.db.prepare('SELECT * FROM jobs').first();
  assert.equal(row.status, 'REJECTED'); assert.equal(row.lease_token, null); assert.equal(row.total_revenue_pence, null); assert.equal(row.result_json, null); assert.equal(row.errors_csv_key, 'errors.csv');
  assert.deepEqual((await h.db.prepare('SELECT outcome FROM job_attempts ORDER BY attempt_no').all()).results.map(r => r.outcome), ['RETRY', 'REJECTED']);
});
test('D1 batch rollback never leaves a claimed job without its attempt or a premature committed audit', async () => {
  const row = await seedJob(h.db);
  await h.db.prepare("CREATE TRIGGER fail_attempt BEFORE INSERT ON job_attempts BEGIN SELECT RAISE(ABORT,'injected attempt failure'); END").run();
  await assert.rejects(claim(row));
  assert.equal((await h.db.prepare('SELECT status FROM jobs').first()).status, 'QUEUED');
  await h.db.prepare('DROP TRIGGER fail_attempt').run();
  const job = (await claim(row)).job;
  await h.db.prepare("CREATE TRIGGER fail_commit BEFORE UPDATE OF status ON jobs WHEN NEW.status='DONE' BEGIN SELECT RAISE(ABORT,'injected terminal failure'); END").run();
  await assert.rejects(h.rpc('commit', [job, output, 1001]));
  assert.equal((await h.db.prepare('SELECT outcome FROM job_attempts').first()).outcome, 'ACTIVE');
  assert.equal((await h.db.prepare('SELECT status FROM jobs').first()).status, 'PROCESSING');
  await h.db.prepare('DROP TRIGGER fail_commit').run();
});
