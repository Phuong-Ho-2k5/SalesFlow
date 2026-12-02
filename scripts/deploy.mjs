import { parseArgs } from 'node:util';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { validateStagingConfigs, validatePreflight, deployStaging } from './lib/staging.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
let manifest;
try {
  const { values } = parseArgs({ options: { milestone: {type:'string',default:'M4'}, staging: { type: 'boolean' }, 'config-api': { type: 'string' }, 'config-consumer': { type: 'string' }, preflight: { type: 'string' } } });
  if (!values.staging || !values['config-api'] || !values['config-consumer'] || !values.preflight) throw new Error('Deployment is disabled by default. Supply --staging --config-api <path> --config-consumer <path> --preflight <path>.');
  const load = async (path, app) => {
    if (resolve(dirname(path), 'src/index.ts') !== resolve(`apps/${app}/src/index.ts`)) throw new Error('Staging configs must live beside the reviewed app source.');
    const text = await readFile(path, 'utf8'), parsed = ts.parseConfigFileTextToJson(path, text);
    if (parsed.error) throw new Error('Staging config is invalid JSONC.');
    return { config: parsed.config, sha256: hash(text) };
  };
  const api = await load(values['config-api'], 'api'), consumer = await load(values['config-consumer'], 'consumer');
  const bundle = validateStagingConfigs({ api: api.config, consumer: consumer.config, apiPath: values['config-api'], consumerPath: values['config-consumer'], milestone:values.milestone });
  const report = JSON.parse(await readFile(values.preflight, 'utf8'));
  validatePreflight(report, bundle);
  const git = args => spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
  const dirty = git(['status', '--porcelain']);
  if (dirty.status !== 0 || dirty.stdout.trim()) throw new Error('Commit the reviewed source changes before deploying staging.');
  const source = git(['rev-parse', 'HEAD']);
  if (source.status !== 0) throw new Error('Cannot identify source commit.');
  manifest = { schema_version: 1, milestone:bundle.milestone, environment: 'staging', source_commit: source.stdout.trim(), lockfile_sha256: hash(await readFile('package-lock.json')), config_hashes: { api: api.sha256, consumer: consumer.sha256 }, preflight_path: values.preflight, account_fingerprint: bundle.account_fingerprint, resources: { database: bundle.api.d1_databases[0], bucket: bundle.api.r2_buckets[0], queues: bundle.consumer.queues.consumers, crons:bundle.api.triggers?.crons??[] } };
  const run = args => {
    const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], { encoding: 'utf8', timeout: 120000, windowsHide: true, env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: bundle.api.account_id, CI: 'true', WRANGLER_SEND_METRICS: 'false' } });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    return result;
  };
  try { manifest = { ...manifest, ...await deployStaging(bundle, report, run), status: 'DEPLOYED_UNVERIFIED' }; }
  catch (error) { manifest.status = 'PARTIAL_OR_FAILED'; manifest.deployments = error.deployments ?? []; throw error; }
  console.log(`Staging deployed; run bounded cloud smoke before marking ${bundle.milestone} DONE.`);
} catch (error) {
  console.error(error.message.split('\n')[0]);
  process.exitCode = 2;
} finally {
  if (manifest) { await mkdir('docs/evidence', { recursive: true }); await writeFile(`docs/evidence/${manifest.milestone.toLowerCase()}-deployment.json`, JSON.stringify(manifest, null, 2) + '\n'); }
}
