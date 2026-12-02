import assert from 'node:assert/strict';
import {test} from 'node:test';
import {access,readFile} from 'node:fs/promises';
async function runner(...args){let m;try{m=await import('../../scripts/lib/m5-postman.mjs')}catch{}assert.ok(m?.runM5Postman,'Postman M5 runner must exist');return m.runM5Postman(...args)}
test('M5 Postman credentials are temporary, removed even on CLI failure, and run stays local',async()=>{
 let environmentPath,calls=0;await assert.rejects(runner({baseUrl:'http://127.0.0.1:8787',apiToken:'api-secret',adminToken:'admin-secret',deadline:1000,evidence:{environment:'local',cases:[{kind:'uci',id:'uci-id'},{kind:'revision',id:'revision-id'}]}},{now:()=>900,run:async(command,args)=>{calls++;environmentPath=args[args.indexOf('--environment')+1];const env=JSON.parse(await readFile(environmentPath,'utf8'));assert.equal(env.values.find(v=>v.key==='admin_token').value,'admin-secret');assert.ok(args.includes('--no-report-events'));return{status:1}}}));
 assert.equal(calls,1);await assert.rejects(access(environmentPath));
});
test('M5 Postman cannot start after deadline',async()=>{let calls=0;await assert.rejects(runner({deadline:1},{now:()=>2,run:()=>{calls++}}));assert.equal(calls,0)});
