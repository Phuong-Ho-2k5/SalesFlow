import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {uploadM4Cases,verifyM4Cases} from './m4-smoke.mjs';

const csv='order_id,line_id,product_id,quantity,unit_price_pence,sold_at\nO1,1,PEN,2,125,2011-11-01T09:00:00+00:00\nO1,2,NOTE,3,200,2011-11-01T09:01:00+00:00\nO2,1,ERASER,1,25,2011-11-01T10:00:00+00:00\n';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

export async function runM5Smoke(options){
  const url=new URL(options.baseUrl),local=url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if(url.username||url.password||url.search||url.hash||!['','/'].includes(url.pathname)||(!local&&!(url.protocol==='https:'&&options.environment==='staging')))throw new Error('Use loopback local or explicitly selected HTTPS staging.');
  if(!options.apiToken||!options.adminToken)throw new Error('Both API and admin credentials are required.');
  if(!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/.test(options.namespace??''))throw new Error('Use a fresh valid namespace.');
  if(!Number.isFinite(options.deadlineMs)||options.deadlineMs<=Date.now())throw new Error('M5 smoke deadline exceeded.');
  const environment=local?'local':'staging',origin=url.origin,fetchImpl=options.fetchImpl??fetch;
  const evidence={schema_version:1,milestone:'M5',run_id:randomUUID(),namespace:options.namespace,environment,base_url:origin,started_at:new Date().toISOString(),cases:[],status:'IN_PROGRESS'};
  async function request(path,{method='GET',body,admin=false,headers={}}={}){
    const remaining=options.deadlineMs-Date.now();if(remaining<=0)throw new Error('M5 smoke deadline exceeded.');
    const response=await fetchImpl(`${origin}/api${path}`,{method,redirect:'error',signal:AbortSignal.timeout(Math.min(10000,remaining)),headers:{Authorization:`Bearer ${admin?options.adminToken:options.apiToken}`,...headers},...(body===undefined?{}:{body})});
    return{status:response.status,body:response.status===204?null:await response.json()};
  }
  try{
    const health=await request('/health');assert.equal(health.status,200);assert.equal(health.body.milestone,'M5');assert.equal(health.body.environment,environment);evidence.observed_health=health.body;
    const base={...options,baseUrl:origin,manifestPath:'data/manifests/uci-v1.json',preparedDir:'data/prepared/uci-v1',expectedDir:'data/expected/uci-v1',timeoutMs:options.deadlineMs-Date.now(),pollDelayMs:20};
    const uploaded=await uploadM4Cases({...base,onProgress:receipt=>{evidence.upload_receipt=receipt}});
    const baseline=await verifyM4Cases({...base,timeoutMs:options.deadlineMs-Date.now()},uploaded);
    evidence.cases.push(...baseline.cases);delete evidence.upload_receipt;
    const id=baseline.cases[1].id;
    assert.equal((await request('/admin/reconcile',{method:'POST'})).status,403);
    const reconciled=await request('/admin/reconcile',{method:'POST',admin:true});assert.equal(reconciled.status,200);assert.ok(reconciled.body.scanned<=10);
    evidence.cases.push({kind:'reconcile',...reconciled.body});
    const metadata={filename:'m5-revised.csv',size_bytes:Buffer.byteLength(csv),sha256:sha(csv)};
    const revision=await request(`/jobs/${id}/revision`,{method:'POST',admin:true,body:JSON.stringify(metadata),headers:{'Content-Type':'application/json','X-Job-Generation':'0'}});
    assert.equal(revision.status,200);assert.equal(revision.body.generation,1);assert.equal(revision.body.status,'UPLOADING');
    assert.equal((await request(`/jobs/${id}/source`,{method:'PUT',body:csv,headers:{'Content-Type':'text/csv','X-Job-Generation':'0'}})).status,409);
    assert.equal((await request(`/jobs/${id}/source`,{method:'PUT',body:csv,headers:{'Content-Type':'text/csv','X-Job-Generation':'1'}})).status,202);
    let done;
    while(true){const current=await request(`/jobs/${id}`);assert.equal(current.status,200);done=current.body;if(done.status==='DONE')break;if(['REJECTED','UPLOAD_FAILED','DEAD_LETTER'].includes(done.status))throw new Error('Revision reached an unexpected terminal state.');await new Promise(r=>setTimeout(r,20))}
    const report=await request(`/jobs/${id}/report?format=json`);assert.equal(report.status,200);assert.equal(report.body.total_revenue_pence,875);assert.equal(report.body.row_count,3);assert.equal(report.body.total_quantity,6);
    assert.equal((await request(`/jobs/${id}/replay`,{method:'POST',admin:true,headers:{'X-Job-Generation':'1'}})).status,409);
    evidence.cases.push({kind:'revision',id,generation:1,status:done.status,result:report.body,stale_upload_status:409,done_replay_status:409});
    evidence.status='PASS';evidence.finished_at=new Date().toISOString();return evidence;
  }catch(error){evidence.status='FAIL';evidence.finished_at=new Date().toISOString();error.evidence=evidence;throw error}
}
