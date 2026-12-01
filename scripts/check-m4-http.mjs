import { parseArgs } from 'node:util';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { uploadM4Cases, verifyM4Cases } from './lib/m4-smoke.mjs';
import { runM4Postman } from './lib/m4-postman.mjs';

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
  const deadline=Date.now()+options.timeoutMs;
  if (values.phase === 'upload') {
    options.onProgress=value=>save(values.output ?? `docs/evidence/m4-${local?'local':'cloud'}-upload.json`,value);
    evidence = await uploadM4Cases(options);
  } else {
    if (values.phase === 'all') {
      // The upload process exits completely before this process starts verification.
      await mkdir('.tmp', { recursive: true });
      const uploadPath = join('.tmp', `m4-upload-${randomUUID()}.json`);
      const result = spawnSync(process.execPath, ['scripts/check-m4-http.mjs', '--phase', 'upload', '--base-url', baseUrl, '--namespace', namespace, '--timeout', String(options.timeoutMs), '--output', uploadPath], { encoding: 'utf8', windowsHide: true, timeout: Math.max(1,deadline-Date.now()), env: { ...process.env, SALESFLOW_API_TOKEN: apiToken } });
      if (result.status !== 0) {
        const failure=new Error(`Uploader did not finish (exit ${result.status ?? 'timeout'}). Inspect namespace ${namespace}; upload receipt path: ${uploadPath}.`);
        try{failure.evidence=JSON.parse(await readFile(uploadPath,'utf8'));}catch{}
        throw failure;
      }
      uploadEvidence = JSON.parse(await readFile(uploadPath, 'utf8'));
      if(deadline-Date.now()<=0)throw new Error('Smoke deadline exceeded after uploader exit.');
      options.timeoutMs = deadline-Date.now();
    }
    evidence = await verifyM4Cases(options, uploadEvidence);
    evidence.uploader_process_exited = true;
    if (!values['skip-postman']) {
      evidence.postman=await runM4Postman({baseUrl,apiToken,evidence,expected:uploadEvidence.cases[0].expected,deadline});
    }
  }
  const output = values.output ?? `docs/evidence/m4-${local ? 'local' : 'cloud'}-${values.phase === 'upload' ? 'upload' : 'smoke'}.json`;
  await save(output, evidence);
  console.log(`M4 ${evidence.phase}: ${evidence.cases.map(c => `${c.kind}=${c.status ?? c.id}`).join(', ')}; evidence: ${output}`);
} catch (error) {
  if (error.evidence ?? uploadEvidence) {
    const receiptPath=values.output ?? 'docs/evidence/m4-upload-incomplete.json';
    await save(receiptPath,error.evidence ?? uploadEvidence);console.error(`Incomplete upload receipt: ${receiptPath}`);
  }
  console.error(error.message.split('\n')[0]);
  process.exitCode = 1;
}
