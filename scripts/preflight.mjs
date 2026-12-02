import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { collectPreflight } from './lib/preflight.mjs';

// Automatic evidence is separate from the manually maintained preflight document.
const path = 'docs/evidence/m4-preflight.json';
let previous;
try { previous = JSON.parse(await readFile(path, 'utf8')); } catch {}
const run = args => spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
  encoding: 'utf8', timeout: 20000, windowsHide: true,
  env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
});
const report = await collectPreflight({ run, previous, accountId: process.env.CLOUDFLARE_ACCOUNT_ID });
await mkdir('docs/evidence', { recursive: true });
await writeFile(path, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
if (report.status !== 'READY_FOR_STAGING') process.exitCode = 2;
