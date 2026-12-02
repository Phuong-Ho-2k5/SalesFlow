import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,unlink,rmdir,readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {Script} from 'node:vm';
test('CLI validates the original target and staging flag before probing or loading secrets',async()=>{
 const dir=await mkdtemp('.tmp/m5-target-'),output=join(dir,'evidence.json');try{
  for(const args of [['--base-url','http://127.0.0.1:1/wrong?query=1'],['--base-url','http://127.0.0.1:1','--staging']]){
   const result=spawnSync(process.execPath,['scripts/check-m5-http.mjs',...args,'--output',output],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(result.status,1);assert.match(result.stderr,/root URL|staging|loopback/i);
  }
 }finally{await unlink(output).catch(()=>{});await rmdir(dir)}
});
test('final saved Postman assertion rejects changed UCI results after baseline',async()=>{
 const c=JSON.parse(await readFile('tests/api/m5.postman_collection.json','utf8')),item=c.item.find(i=>i.name==='Original UCI snapshot'),expected={currency:'GBP',total_revenue_pence:875};
 const pm={test(name,fn){fn()},environment:{get:()=>JSON.stringify(expected)},response:{to:{have:{status(code){assert.equal(code,200)}}},json:()=>({status:'DONE',result:{...expected,total_revenue_pence:900}})},expect(value){return{to:{equal:v=>assert.equal(value,v),deep:{equal:v=>assert.deepEqual(value,v)}}}}};
 assert.throws(()=>new Script(item.event[0].script.exec.join('\n')).runInNewContext({pm}));
});
