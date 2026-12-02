import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runM4Postman } from '../../scripts/lib/m4-postman.mjs';

test('Postman uses only the smoke deadline remaining after HTTP verification', async () => {
  let captured;
  await runM4Postman({baseUrl:'http://127.0.0.1:8787',apiToken:'test-token',deadline:1000,evidence:{environment:'local',cases:[{id:'done'},{id:'rejected'}]},expected:{}},{now:()=>900,run:(command,args,options)=>{captured={command,args,options};return {status:0,stdout:''};}});
  assert.equal(captured.options.timeout,100);assert.equal(captured.args[captured.args.indexOf('--timeout-request')+1],'100');
  let calls=0;
  await assert.rejects(runM4Postman({deadline:1000},{now:()=>1001,run:()=>{calls++;return{status:0};}}),/deadline/i);
  assert.equal(calls,0);
});
