import { mkdir,mkdtemp,writeFile,unlink,rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export async function runM4Postman({baseUrl,apiToken,evidence,expected,deadline},{run=spawnSync,now=Date.now}={}) {
  if(deadline-now()<=0)throw new Error('Smoke deadline exceeded before Postman.');
  await mkdir('.tmp',{recursive:true});
  const directory=await mkdtemp('.tmp/m4-postman-'),environmentPath=join(directory,'environment.json');
  try {
    await writeFile(environmentPath,JSON.stringify({name:`SalesFlow M4 ${evidence.environment}`,values:[
      {key:'base_url',value:baseUrl,enabled:true},{key:'api_token',value:apiToken,type:'secret',enabled:true},
      {key:'done_id',value:evidence.cases[0].id,enabled:true},{key:'rejected_id',value:evidence.cases[1].id,enabled:true},
      {key:'expected_result',value:JSON.stringify(expected),enabled:true},{key:'expected_environment',value:evidence.environment,enabled:true},
    ]}),{mode:0o600});
    const remaining=deadline-now();
    if(remaining<=0)throw new Error('Smoke deadline exceeded before Postman.');
    const result=run('postman',['collection','run','tests/api/m4.postman_collection.json','--environment',environmentPath,'--no-report-events','--timeout-request',String(Math.min(10000,remaining))],{encoding:'utf8',windowsHide:true,timeout:remaining});
    if(result.stdout)process.stdout.write(result.stdout);
    if(result.error || result.status!==0)throw new Error('Postman M4 assertions failed, CLI unavailable, or smoke deadline exceeded.');
    return {exit_code:result.status,target:evidence.environment,collection:'tests/api/m4.postman_collection.json',requests:10,report_events:false};
  } finally {await unlink(environmentPath).catch(()=>{});await rmdir(directory).catch(()=>{});}
}
