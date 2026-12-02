import { createHash } from 'node:crypto';

const dayMs = 86400000;
const fingerprint = value => createHash('sha256').update(value).digest('hex');
const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
export async function collectPreflight({ run, previous, nowMs = Date.now(), accountId }) {
  const checked_at = new Date(nowMs).toISOString();
  const check = (status, reason) => ({ status, checked_at, reason });
  const who = await run(['whoami', '--json']);
  let session;
  try { session = JSON.parse(who.stdout); } catch { /* Unknown output is not proof of authentication. */ }
  const accounts = session?.accounts ?? [];
  const selected = accountId ? accounts.find(a => (a.id ?? a.account_id) === accountId) : accounts.length === 1 ? accounts[0] : undefined;
  const selectedId = selected?.id ?? selected?.account_id;
  const authenticated = who.status === 0 && session?.loggedIn === true && /^[a-f0-9]{32}$/i.test(selectedId ?? '');
  const account_fingerprint = authenticated ? fingerprint(selectedId) : null;
  const scopes = new Set(strings(session?.tokenPermissions));
  const manual_checks_by_account = structuredClone(previous?.manual_checks_by_account ?? {});
  if (/^[a-f0-9]{64}$/i.test(previous?.account_fingerprint ?? '')) {
    const stored = manual_checks_by_account[previous.account_fingerprint] ?? {};
    for (const key of ['workers_plan','remaining_quotas']) {
      const value=previous?.cloud?.[key];
      if (value && ['PASS','FAIL','BLOCKED'].includes(value.status)) stored[key]=value;
    }
    manual_checks_by_account[previous.account_fingerprint]=stored;
  }
  const saved = key => {
    const value = manual_checks_by_account[account_fingerprint]?.[key], age = nowMs - Date.parse(value?.checked_at);
    return account_fingerprint && value && Number.isFinite(age) && age >= -300000 && age <= dayMs
      ? value : check('UNVERIFIED', 'Requires fresh account-specific plan/usage evidence; authentication alone is insufficient.');
  };
  const cloud = {
    authentication: check(authenticated ? 'PASS' : 'BLOCKED', authenticated ? 'Authenticated session and one explicit target account; identity is not recorded.' : 'Authentication or target account selection is not confirmed.'),
    workers_plan: saved('workers_plan'), d1_permissions: check('UNVERIFIED', 'Write permission not yet confirmed.'),
    queues_permissions: check('UNVERIFIED', 'Write permission not yet confirmed.'), r2_subscription: check('UNVERIFIED', 'Subscription and write scope not yet confirmed.'), remaining_quotas: saved('remaining_quotas'),
  };
  const probes = {};
  for (const [key, args, scope] of [['d1_permissions',['d1','list','--json'],'d1:write'],['queues_permissions',['queues','list'],'queues:write'],['r2_subscription',['r2','bucket','list'],'r2:write']]) {
    const result = await run(args);
    const activationRequired = /enable R2|activate R2|R2.*subscription|10042/i.test(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
    probes[key] = { exit_code: result.status ?? null, timed_out: !!result.error, activation_required: key === 'r2_subscription' && activationRequired };
    if (key === 'r2_subscription' && activationRequired) cloud[key] = check('BLOCKED', 'Cloudflare requires R2 activation (10042); Dashboard subscription checkout must be performed by the account owner.');
    else if (authenticated && result.status === 0 && scopes.has(scope)) cloud[key] = check('PASS', 'Read-only service probe succeeded and the current token declares the required write scope.');
    else cloud[key] = check('UNVERIFIED', 'Service read probe or required write scope is not confirmed. No resource was created.');
  }
  return { schema_version: 1, milestone: 'M4', checked_at, account_fingerprint, manual_checks_by_account, status: Object.values(cloud).every(c => c.status === 'PASS') ? 'READY_FOR_STAGING' : 'CLOUD_BLOCKED', cloud, probes, cloud_resources_created: false, billing_activated: false, cloud_deployment_performed: false };
}
