import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPipelineHarness} from '../helpers/pipeline.mjs';
async function run(options){let m;try{m=await import('../../scripts/lib/m5-smoke.mjs')}catch{}assert.ok(m?.runM5Smoke,'M5 smoke runner must exist');return m.runM5Smoke(options)}
test('M5 HTTP runner validates target, deadline and credentials before requests',async()=>{
 let requests=0;const fetchImpl=async()=>{requests++;throw new Error('unexpected request')};
 for(const options of [{baseUrl:'http://external.example',apiToken:'a',adminToken:'b',deadlineMs:Date.now()+1000},{baseUrl:'http://127.0.0.1:8787',apiToken:'a',adminToken:'b',deadlineMs:1},{baseUrl:'http://127.0.0.1:8787',apiToken:'a',deadlineMs:Date.now()+1000}])await assert.rejects(run({...options,namespace:'m5-test',fetchImpl}));
 assert.equal(requests,0);
});
test('M5 HTTP smoke checks revision, stale generation, reconcile auth and exact report',async()=>{
 const h=await createPipelineHarness();try{
 const evidence=await run({baseUrl:h.baseUrl,namespace:`m5-${Date.now()}`,apiToken:'test-api',adminToken:'test-admin',deadlineMs:Date.now()+60000});
 assert.equal(evidence.status,'PASS');assert.equal(evidence.milestone,'M5');assert.equal(evidence.cases.find(x=>x.kind==='revision').result.total_revenue_pence,875);assert.equal(evidence.observed_health.environment,'local');assert.ok(!JSON.stringify(evidence).includes('test-admin'));
 }finally{await h.dispose()}
});
