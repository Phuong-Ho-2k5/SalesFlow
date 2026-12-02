import {parseArgs} from 'node:util';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {runM5Smoke} from './lib/m5-smoke.mjs';
import {runM5Postman} from './lib/m5-postman.mjs';

const {values}=parseArgs({options:{'base-url':{type:'string',default:'http://127.0.0.1:8787'},namespace:{type:'string'},staging:{type:'boolean',default:false},timeout:{type:'string',default:'120000'},output:{type:'string'},'skip-postman':{type:'boolean',default:false}}});
const output=values.output??`docs/evidence/m5-${values.staging?'cloud':'local'}-smoke.json`;
let evidence;
try{
 const url=new URL(values['base-url']),loopback=url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname);
 let apiToken=process.env.SALESFLOW_API_TOKEN,adminToken=process.env.SALESFLOW_ADMIN_TOKEN;
 if(loopback&&(!apiToken||!adminToken)){const secrets=await readFile('apps/api/.dev.vars','utf8');apiToken??=secrets.match(/^API_TOKEN\s*=\s*["']?([^\s"']+)["']?\s*$/m)?.[1];adminToken??=secrets.match(/^ADMIN_TOKEN\s*=\s*["']?([^\s"']+)["']?\s*$/m)?.[1]}
 const timeout=Number(values.timeout);if(!Number.isInteger(timeout)||timeout<1||timeout>1200000)throw new Error('Use a timeout between 1 and 1200000 ms.');
 const deadline=Date.now()+timeout;
 evidence=await runM5Smoke({baseUrl:url.origin,namespace:values.namespace??`m5-http-${randomUUID()}`,apiToken,adminToken,deadlineMs:deadline,environment:values.staging?'staging':'local'});
 if(!values['skip-postman'])evidence.postman=await runM5Postman({baseUrl:url.origin,apiToken,adminToken,evidence,deadline});
 await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(evidence,null,2)+'\n');
 console.log(`M5 HTTP PASS (${evidence.environment}); evidence: ${output}`);
}catch(error){evidence=error.evidence??evidence??{schema_version:1,milestone:'M5',cases:[]};evidence.status='FAIL';evidence.error='HTTP_OR_POSTMAN_VERIFICATION_FAILED';await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(evidence,null,2)+'\n');console.error(error.message.split('\n')[0]);process.exitCode=1}
