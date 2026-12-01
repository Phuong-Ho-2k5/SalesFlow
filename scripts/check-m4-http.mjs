import { parseArgs } from 'node:util';
import { readFile, writeFile, mkdir, mkdtemp, unlink, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { uploadM4Cases, verifyM4Cases } from './lib/m4-smoke.mjs';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, namespace: { type: 'string' }, phase: { type: 'string', default: 'all' }, input: { type: 'string' }, output: { type: 'string' }, timeout: { type: 'string', default: '120000' }, 'skip-postman': { type: 'boolean', default: false } } });
let uploadEvidence, evidence;
const save = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value, null, 2) + '\n'); };
try {
  if (!['all', 'upload', 'verify'].includes(values.phase)) throw new Error('Use phase all, upload or verify.');
  if (values.phase === 'verify') {
    if (!values.input) throw new Error('Verify phase requires --input <upload-evidence.json>.');
    uploadEvidence = JSON.parse(await readFile(values.input, 'utf8'));
  }
  const baseUrl = values['base-url'] ?? 'http://127.0.0.1:8787';
  const url = new URL(baseUrl), local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  let apiToken = process.env.SALESFLOW_API_TOKEN;
  if (!apiToken && local) {
    const secrets = await readFile('apps/api/.dev.vars', 'utf8');
    apiToken = secrets.match(/^API_TOKEN\s*=\s*["']?([^\s"']+)["']?\s*$/m)?.[1];
  }
  if (!apiToken) throw new Error('Set SALESFLOW_API_TOKEN for the explicit target. Local dev.vars is used only for loopback.');
  const namespace = values.namespace ?? uploadEvidence?.namespace ?? `m4-http-${randomUUID()}`;
  const options = { baseUrl, apiToken, namespace, manifestPath: 'data/manifests/uci-v1.json', preparedDir: 'data/prepared/uci-v1', expectedDir: 'data/expected/uci-v1', timeoutMs: Number(values.timeout) };
  if (values.phase === 'upload') {
    evidence = await uploadM4Cases(options);
  } else {
    if (values.phase === 'all') {
      // The upload process exits completely before this process starts verification.
      await mkdir('.tmp', { recursive: true });
      const uploadPath = join('.tmp', `m4-upload-${randomUUID()}.json`), started = Date.now();
      const result = spawnSync(process.execPath, ['scripts/check-m4-http.mjs', '--phase', 'upload', '--base-url', baseUrl, '--namespace', namespace, '--timeout', String(options.timeoutMs), '--output', uploadPath], { encoding: 'utf8', windowsHide: true, timeout: options.timeoutMs + 5000, env: { ...process.env, SALESFLOW_API_TOKEN: apiToken } });
      if (result.status !== 0) throw new Error(`Uploader did not finish successfully (exit ${result.status ?? 'timeout'}). Read jobs in namespace ${namespace} before retrying.`);
      uploadEvidence = JSON.parse(await readFile(uploadPath, 'utf8'));
      options.timeoutMs = Math.max(1, options.timeoutMs - (Date.now() - started));
    }
    evidence = await verifyM4Cases(options, uploadEvidence);
    evidence.uploader_process_exited = true;
    if (!values['skip-postman']) {
      await mkdir('.tmp', { recursive: true });
      const directory = await mkdtemp('.tmp/m4-postman-');
      const environmentPath = join(directory, 'environment.json');
      try {
        await writeFile(environmentPath, JSON.stringify({ name: `SalesFlow M4 ${evidence.environment}`, values: [
          { key: 'base_url', value: baseUrl, enabled: true }, { key: 'api_token', value: apiToken, type: 'secret', enabled: true },
          { key: 'done_id', value: evidence.cases[0].id, enabled: true }, { key: 'rejected_id', value: evidence.cases[1].id, enabled: true },
          { key: 'expected_result', value: JSON.stringify(uploadEvidence.cases[0].expected), enabled: true },
        ] }), { mode: 0o600 });
        const postman = spawnSync('postman', ['collection', 'run', 'tests/api/m4.postman_collection.json', '--environment', environmentPath, '--no-report-events', '--timeout-request', '10000'], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
        // No verbose/report export: those can include resolved secret headers.
        if (postman.stdout) process.stdout.write(postman.stdout);
        if (postman.error || postman.status !== 0) throw new Error('Postman M4 HTTP assertions failed or CLI is unavailable.');
        evidence.postman = { exit_code: postman.status, target: evidence.environment, collection: 'tests/api/m4.postman_collection.json', requests: 10, report_events: false };
      } finally { await unlink(environmentPath).catch(() => {}); await rmdir(directory).catch(() => {}); }
    }
  }
  const output = values.output ?? `docs/evidence/m4-${local ? 'local' : 'cloud'}-${values.phase === 'upload' ? 'upload' : 'smoke'}.json`;
  await save(output, evidence);
  console.log(`M4 ${evidence.phase}: ${evidence.cases.map(c => `${c.kind}=${c.status ?? c.id}`).join(', ')}; evidence: ${output}`);
} catch (error) {
  if (error.evidence) await save(values.output ?? 'docs/evidence/m4-upload-incomplete.json', error.evidence);
  console.error(error.message.split('\n')[0]);
  process.exitCode = 1;
}
