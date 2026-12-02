import { randomUUID } from 'node:crypto';
import { createWorkerHarness } from './pipeline.mjs';

export async function createReliabilityHarness() {
  const h=await createWorkerHarness(`
    import api from './apps/api/src/index.ts';
    import consumer from './apps/consumer/src/index.ts';
    import {processImport} from './apps/consumer/src/process.ts';
    import {claimJob,commitJob,releaseForRetry} from './apps/consumer/src/state.ts';
    import {reconcile} from './apps/api/src/reconcile.ts';
    export default {async fetch(req,env){
      env={...env,ENV_NAME:req.headers.get('X-Harness-Env')??'staging'};
      const r2Fault=req.headers.get('X-Harness-R2-Fault'),faultId=req.headers.get('X-Harness-R2-Job');
      if(r2Fault){const bucket=env.FILES,db=env.DB;env={...env,FILES:new Proxy(bucket,{get(t,k){if(k==='get')return async key=>{
        if(faultId&& !key.includes(faultId))return bucket.get(key);
        if(r2Fault==='error')throw new Error('private R2 error');
        const object=await bucket.get(key);
        if(r2Fault==='revision')await db.prepare("UPDATE jobs SET generation=generation+1,source_key='incoming/revised/source.csv',updated_at_ms=999999 WHERE id=?").bind(faultId).run();
        return object;};const v=t[k];return typeof v==='function'?v.bind(t):v}})}};
      const fault=req.headers.get('X-Harness-Db-Fault');
      const claimFault=req.headers.get('X-Harness-Claim-Fault-Id');
      if(claimFault)env={...env,DB:new Proxy(env.DB,{get(t,k){if(k==='prepare')return sql=>{const s=t.prepare(sql);if(sql.includes('SET reconcile_after_ms'))return {bind(...v){const bound=s.bind(...v);return {async run(){if(v.includes(claimFault))throw new Error('private scan claim error');return bound.run()}}}};return s};const v=t[k];return typeof v==='function'?v.bind(t):v}})};
      if(fault)env={...env,DB:new Proxy(env.DB,{get(t,k){if(k==='prepare')return sql=>{if(sql.includes(fault))throw new Error('private DB error');return t.prepare(sql)};const v=t[k];return typeof v==='function'?v.bind(t):v}})};
      if(new URL(req.url).pathname!='/rpc')return api.fetch(req,env);
      const {action,args}=await req.json();
      if(action==='process')return Response.json(await processImport(env,...args));
      if(action==='claim')return Response.json(await claimJob(env.DB,...args));
      if(action==='commit')return Response.json(await commitJob(env.DB,...args));
      if(action==='release')return Response.json(await releaseForRetry(env.DB,...args));
      if(action==='reconcile')return Response.json(await reconcile(env,{nowMs:args[0]}));
      if(action==='scheduled'){await api.scheduled({cron:'*/5 * * * *',scheduledTime:Date.now()},env);return Response.json({ok:true})}
      let ack=0,retry=0;await consumer.queue({queue:args[1]??'test-import',messages:[{body:args[0],id:args[2]??'delivery',attempts:1,ack(){ack++},retry(){retry++}}]},env);return Response.json({ack,retry});
    }};`);
  return {...h,async call(path,{method='GET',body,token='test-admin',generation,headers={}}={}){
    const response=await h.mf.dispatchFetch(`http://localhost/api${path}`,{method,headers:{Authorization:`Bearer ${token}`,...(body===undefined?{}:{'Content-Type':'application/json'}),...(generation===undefined?{}:{'X-Job-Generation':String(generation)}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:response.status===204?null:await response.json(),headers:response.headers};
  }};
}
export const envelope=j=>({schema_version:1,job_id:j.id,generation:j.generation});
export const rule=(generation=0,overrides={})=>({generation,run_id:`m5-${randomUUID()}`,stage:'before_process',mode:'always_fail',expires_in_seconds:600,...overrides});
