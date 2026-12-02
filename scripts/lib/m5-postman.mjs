import {mkdir,mkdtemp,writeFile,unlink,rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

export async function runM5Postman({baseUrl,apiToken,adminToken,evidence,deadline},{run=spawnSync,now=Date.now}={}){
 if(deadline-now()<=0)throw new Error('M5 smoke deadline exceeded before Postman.');
 const revision=evidence.cases.find(x=>x.kind==='revision'),done=evidence.cases.find(x=>x.kind==='uci');
 if(!revision||!done)throw new Error('Verified M5 job receipts are required.');
 await mkdir('.tmp',{recursive:true});const directory=await mkdtemp('.tmp/m5-postman-'),environmentPath=join(directory,'environment.json');
 try{
  const values=Object.entries({base_url:baseUrl,api_token:apiToken,admin_token:adminToken,revision_id:revision.id,done_id:done.id,expected_environment:evidence.environment,expected_result:JSON.stringify(done.result??{})}).map(([key,value])=>({key,value,enabled:true,...(key.endsWith('_token')?{type:'secret'}:{})}));
  await writeFile(environmentPath,JSON.stringify({name:'SalesFlow M5 temporary',values}),{mode:0o600});
  const remaining=deadline-now();if(remaining<=0)throw new Error('M5 smoke deadline exceeded before Postman.');
  const result=await run('postman',['collection','run','tests/api/m5.postman_collection.json','--environment',environmentPath,'--no-report-events','--timeout-request',String(Math.min(10000,remaining))],{encoding:'utf8',windowsHide:true,timeout:remaining});
  if(result.stdout)process.stdout.write(result.stdout);
  if(result.error||result.status!==0)throw new Error('Postman M5 assertions failed, CLI unavailable, or smoke deadline exceeded.');
  return{exit_code:0,collection:'tests/api/m5.postman_collection.json',requests:8,report_events:false,target:evidence.environment};
 }finally{await unlink(environmentPath).catch(()=>{});await rmdir(directory).catch(()=>{})}
}
