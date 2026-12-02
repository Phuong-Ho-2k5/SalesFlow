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
 const evidence=await run({baseUrl:h.baseUrl,namespace:`m5-${Date.now()}`,apiToken:'test-api',adminToken:'test-admin',deadlineMs:Date.now()+1200000});
 assert.equal(evidence.status,'PASS');assert.equal(evidence.milestone,'M5');assert.equal(evidence.cases.find(x=>x.kind==='revision').result.total_revenue_pence,875);assert.equal(evidence.observed_health.environment,'local');assert.ok(!JSON.stringify(evidence).includes('test-admin'));
 }finally{await h.dispose()}
});
test('staging cannot target loopback and public health is checked before credentials are sent',async()=>{
 let calls=0;
 await assert.rejects(run({baseUrl:'http://127.0.0.1:8787',environment:'staging',namespace:'m5-target',apiToken:'secret',adminToken:'admin-secret',deadlineMs:Date.now()+1000,fetchImpl:async()=>{calls++;return new Response('{}')}}));assert.equal(calls,0);
 const headers=[];await assert.rejects(run({baseUrl:'https://selected.example',environment:'staging',namespace:'m5-target',apiToken:'secret',adminToken:'admin-secret',deadlineMs:Date.now()+1000,fetchImpl:async(url,init)=>{headers.push(init.headers);return Response.json({milestone:'M5',environment:'local'})}}));assert.equal(headers.length,1);assert.equal(new Headers(headers[0]).has('Authorization'),false);
});
