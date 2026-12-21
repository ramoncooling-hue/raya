import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {createHash} from 'node:crypto';
const root=process.env.RAYA_ADAPTER_UNDER_TEST || '../src/local-receipt-acp-review.mjs';
const {createLocalReceiptAcpReviewer}=await import(root);
const hash=x=>createHash('sha256').update(x).digest('hex');
const fake=`import readline from 'node:readline';
const send=x=>console.log(JSON.stringify(x));
readline.createInterface({input:process.stdin}).on('line',l=>{
 const r=JSON.parse(l),ok=result=>send({jsonrpc:'2.0',id:r.id,result});
 if(r.method==='initialize')return ok({protocolVersion:1});
 if(r.method==='session/new')return ok({sessionId:'synthetic-real-adapter'});
 if(r.method==='session/prompt'){
  const text=r.params.prompt?.[0]?.text;
  if(typeof text!=='string'||!text.trim())return send({jsonrpc:'2.0',id:r.id,error:{code:-32602,message:'PROMPT_MISSING'}});
  const data=JSON.parse(text.slice(text.indexOf('\\n')+1));
  if(data.artifact!=='fixture delivered content'||data.criteria!=='Check fixture only')throw new Error('PROMPT_CONTENT_MISMATCH');
  const reply=JSON.stringify({...data.binding,verdict:'pass',reason:null});
  send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'synthetic-real-adapter',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:reply}}}});
  return ok({stopReason:'end_turn'});
 }
});`;
test('actual review adapter sends bound artifact and criteria via session/prompt then receives real transport start/result',async()=>{
 const artifact=Buffer.from('fixture delivered content'),criteria='Check fixture only';
 const binding={actor:'DSH',taskId:'task-test',runId:'run-test',assignmentId:'review-test',deliveryId:'delivery-test',outputVersion:'sha256:'+hash(artifact),artifactSha256:hash(artifact),criteriaSha256:hash(criteria)};
 let starts=0,results=0;
 const reviewer=createLocalReceiptAcpReviewer({setupTimeoutMs:3000,getExistingProfile:()=>({verifiedReviewOnly:true,command:process.execPath,args:['--input-type=module','-e',fake],cwd:os.tmpdir()})});
 await reviewer({binding,artifact,criteria,onStarted:sid=>{assert.equal(sid,'synthetic-real-adapter');starts++;return true},onResult:out=>{assert.equal(out.stopReason,'end_turn');assert.equal(JSON.parse(out.reply).assignmentId,binding.assignmentId);results++;return true}});
 assert.equal(starts,1);assert.equal(results,1);
});
