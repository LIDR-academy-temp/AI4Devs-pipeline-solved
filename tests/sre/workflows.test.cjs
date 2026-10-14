// Ejecutar: node tests/sre/workflows.test.cjs. No contacta Slack ni Kagent.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
const read = n => JSON.parse(fs.readFileSync(`n8n/${n}_workflow.json`, 'utf8'));
const diag=read('diagnostico'), rem=read('remediacion');
const env={ALERT_WEBHOOK_TOKEN:'test-only',SLACK_SIGNING_SECRET:'test-only-secret',SLACK_CHANNEL_ID:'C1',SLACK_TEAM_ID:'T1',SLACK_ALLOWED_USER_IDS:'U1'};
async function run(wf,name,item,refs={},state={},raw) {
 const src=wf.nodes.find(n=>n.name===name).parameters.jsCode;
 const f=new AsyncFunction('$input','$json','$env','$','$getWorkflowStaticData','require','Buffer',src);
 return f.call({helpers:{getBinaryDataBuffer:async()=>raw}}, {first:()=>({json:item})},item,env,n=>({first:()=>({json:refs[n]})}),()=>state,require,Buffer);
}
(async()=>{
 for(const wf of [diag,rem]){
  assert.equal(wf.active,false);
  const names=new Set(wf.nodes.map(n=>n.name));
  for(const [name,c] of Object.entries(wf.connections)) {
   assert(names.has(name)); for(const outputs of c.main) for(const edge of outputs) assert(names.has(edge.node));
  }
 }
 assert.equal((await run(diag,'ValidarAlerta',{headers:{},body:{alerts:[]}}))[0].json.code,401);
 const event={headers:{authorization:'Bearer test-only'},body:{alerts:[{status:'firing',labels:{namespace:'default',deployment:'backend',alertname:'BackendDown'},fingerprint:'f1',startsAt:'2026-01-01T00:00:00Z'}]}};
 const valid=(await run(diag,'ValidarAlerta',event))[0].json;
 const prepared=(await run(diag,'PrepararIncidente',{}, {ValidarAlerta:valid}))[0].json;
 assert.equal(prepared.rpc.method,'message/send');
 assert.equal(prepared.rpc.params.configuration.blocking,true);
 const response={result:{kind:'task',status:{state:'completed'},artifacts:[{parts:[{kind:'text',text:'Comillas " y salto\n de línea'}]}]}};
 const slack=(await run(diag,'PrepararSlack',response,{PrepararIncidente:prepared}))[0].json;
 assert.equal(JSON.parse(JSON.stringify(slack.slackBody)).channel,'C1');
 await assert.rejects(run(diag,'PrepararSlack',{result:{kind:'task',status:{state:'working'}}},{PrepararIncidente:prepared}));
 const value=slack.slackBody.attachments[0].blocks[2].elements[0].value;
 const payload={type:'block_actions',team:{id:'T1'},channel:{id:'C1'},user:{id:'U1'},container:{message_ts:'123.456'},actions:[{action_id:'sre_remediate',value}]};
 const raw=Buffer.from('payload='+encodeURIComponent(JSON.stringify(payload)));
 const timestamp=String(Math.floor(Date.now()/1000));
 const signature='v0='+crypto.createHmac('sha256',env.SLACK_SIGNING_SECRET).update('v0:'+timestamp+':').update(raw).digest('hex');
 const request={headers:{'x-slack-request-timestamp':timestamp,'x-slack-signature':signature}};
 const state={};
 const accepted=await run(rem,'ValidarSlack',request,{},state,raw);
 assert.equal(accepted[0].json.channel,'C1');
 assert.equal((await run(rem,'ValidarSlack',request,{},state,raw)).length,0,'replay ignorado');
 await assert.rejects(run(rem,'ValidarSlack',request,{}, {},Buffer.from('payload=alterado')));
 await assert.rejects(run(rem,'ValidarSlack',{headers:{...request.headers,'x-slack-request-timestamp':'1'}},{},{},raw));
 const other=Buffer.from('payload='+encodeURIComponent(JSON.stringify({...payload,user:{id:'U2'}})));
 const otherSig='v0='+crypto.createHmac('sha256',env.SLACK_SIGNING_SECRET).update('v0:'+timestamp+':').update(other).digest('hex');
 await assert.rejects(run(rem,'ValidarSlack',{headers:{...request.headers,'x-slack-signature':otherSig}},{},{},other));
 const refs={ValidarSlack:accepted[0].json};
 const resolved={result:{kind:'task',status:{state:'completed'},artifacts:[{parts:[{kind:'text',text:JSON.stringify({status:'resolved',verified:true,evidence:['Rollout estable']})}]}]}};
 assert.equal((await run(rem,'EvaluarResultado',resolved,refs))[0].json.slackBody.attachments[0].color,'good');
 for(const r of [{error:{message:'timeout'}},{result:{kind:'task',status:{state:'working'},artifacts:resolved.result.artifacts}},{result:{kind:'message',parts:[{kind:'text',text:'Todo bien'}]}}]) {
  assert.notEqual((await run(rem,'EvaluarResultado',r,refs))[0].json.slackBody.attachments[0].color,'good');
 }
 const {metricsRegistry,observeRequest}=require('../../backend/dist/metrics');
 const finish=async(method,status)=>{const res=new EventEmitter();res.statusCode=status;observeRequest({method,path:'/positions'},res,()=>{});res.emit('finish');};
 await finish('GET',200); await finish('GET',500);
 const text=await metricsRegistry.metrics();
 assert.match(text,/http_requests_total\{method="GET",status_code="500"\} 1/);
 assert.match(text,/http_request_duration_seconds_count\{method="GET"\} 2/);
 console.log('OK: flujos conectados, A2A, serialización, firma Slack, replay, allowlist, fallo != verde, métricas HTTP.');
})().catch(e=>{console.error(e);process.exitCode=1;});
