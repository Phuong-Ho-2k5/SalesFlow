import assert from 'node:assert/strict';
import {test,before,after,beforeEach} from 'node:test';
import {createReliabilityHarness,rule} from '../helpers/reliability.mjs';
import {seedJob,resetHarness} from '../helpers/pipeline.mjs';
let h;before(async()=>{h=await createReliabilityHarness()});after(async()=>{await h?.dispose()});beforeEach(async()=>{if(h)await resetHarness(h)});
test('fault rules require admin, staging, exact schema, generation and finite TTL',async()=>{
 const j=await seedJob(h.db),path=`/admin/faults/${j.id}`,valid=rule();
 assert.equal((await h.call(path,{method:'PUT',body:valid,token:'test-api'})).status,403);
 assert.equal((await h.call(path,{method:'PUT',body:valid,token:'bad'})).status,401);
 assert.equal((await h.call(path,{method:'PUT',body:valid,headers:{'X-Harness-Env':'local'}})).status,403);
 for(const update of [{expires_in_seconds:0},{expires_in_seconds:601},{stage:'bad'},{stage:['before_process']},{mode:['always_fail']},{run_id:''},{mode:'fail_first_n'},{mode:'fail_first_n',fail_until_attempt:101},{extra:1}])assert.equal((await h.call(path,{method:'PUT',body:{...valid,...update}})).status,422);
 assert.equal((await h.call(path,{method:'PUT',body:{...valid,generation:1}})).status,409);
 assert.equal((await h.call(path,{method:'PUT',body:valid})).status,200);
 assert.equal((await h.call(`${path}?generation=1`,{method:'DELETE'})).status,409);
 assert.equal((await h.call(`${path}?generation=0`,{method:'DELETE'})).status,204);
 assert.equal((await h.call(`${path}?generation=0`,{method:'DELETE'})).status,204);
});
