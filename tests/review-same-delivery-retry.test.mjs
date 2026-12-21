import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {createRayaServer} from '../src/server.mjs';
import {createInitialSessionState} from '../src/state-machine.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runAcpTurn} from '../src/acp-client.mjs';
import {createLocalReceiptAcpReviewer} from '../src/local-receipt-acp-review.mjs';
const h=x=>createHash('sha256').update(x).digest('hex');
const fakeNativeReview=`import readline from 'node:readline';
 const send=x=>console.log(JSON.stringify(x));
 readline.createInterface({input:process.stdin}).on('line',l=>{
 const r=JSON.parse(l),ok=result=>send({jsonrpc:'2.0',id:r.id,result});
 if(r.method==='initialize')return ok({protocolVersion:1});
 if(r.method==='session/new')return ok({sessionId:'synthetic-integrated-review'});
 if(r.method==='session/prompt'){
   const text=r.params.prompt?.[0]?.text;
   if(typeof text!=='string'||!text.trim())throw new Error('PROMPT_MISSING');
   const data=JSON.parse(text.slice(text.indexOf('\\n')+1));
   if(data.criteria!=='verify static artifact'||!data.artifact.startsWith('synthetic reviewed result '))throw new Error('INPUT_MISMATCH');
   const update=(kind,text)=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:r.params.sessionId,update:{sessionUpdate:kind,content:{type:'text',text}}}});
   update('agent_thought_chunk','INTERNAL_FIXTURE_DO_NOT_STORE');
   setTimeout(()=>{update('agent_message_chunk',JSON.stringify({...data.binding,verdict:'pass',reason:null}));ok({stopReason:'end_turn'})},700);
 }
 });`;
function setup({actualAdapter=false}={}){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'raya-review-retry-')));
 const docs=path.join(dir,'docs'), work=path.join(docs,'02-\u8d85\u7ea7Agent\u7cfb\u7edf');
 const stateDir=path.join(dir,'gemini','tasks');for(const d of [work,stateDir])fs.mkdirSync(d,{recursive:true,mode:0o700});
 const launches=[];
 const actual=createLocalReceiptAcpReviewer({setupTimeoutMs:3000,getExistingProfile:()=>({verifiedReviewOnly:true,
   command:process.execPath,args:['--input-type=module','-e',fakeNativeReview],cwd:dir})});
 const cfg={port:0,host:'127.0.0.1',docsRoot:docs,activeMatterRoot:work,dataDir:path.join(dir,'data'),apiToken:randomUUID(),
   enableWatcher:false,disableWatchers:true,disableBrainLocalCli:true,disableOrchAutoWake:true,
   controlTowerStateFilePath:path.join(dir,'archives.json'),controlTowerAntigravityBrainDirs:[],
   controlTowerGeminiTasksDir:stateDir,freshWindowConfigDir:path.join(dir,'unused'),
   launchLocalReceiptReview:input=>{launches.push(input);if(actualAdapter)return actual(input);return Promise.resolve().then(()=>{
      const sid='synthetic-reviewer';assert.ok(input.onStarted(sid));
      const keys=['taskId','runId','assignmentId','deliveryId','outputVersion','criteriaSha256'];
      const result={...Object.fromEntries(keys.map(k=>[k,input.binding[k]])),verdict:'pass',reason:null};
      assert.ok(input.onResult({sid,stopReason:'end_turn',reply:JSON.stringify(result)}))
   })}
 };
 return {dir,work,stateDir,launches,app:createRayaServer(cfg)}
}
function fixture(f,index,disposition){
 const {app,work,stateDir}=f,g=app.taskGraph,j=app.controlTower.localReceiptV2;
 const a={root:'run-'+index,run:'run-'+index,task:'task-'+index,session:'session-'+index,
   workspace:'02',worker:'Gemini',criteria:'verify static artifact',autoReview:true};
 const nativeReceiptId='20261219-10000'+index, nativeSid='sidebar.conversation.c_review'+index, pid=5000+index
 const body='synthetic reviewed result '+index+'\nDONE\n', artifactSha256=h(body)
 const taskDir=path.join(work,'.gemini-task',nativeReceiptId);fs.mkdirSync(taskDir,{recursive:true,mode:0o700})
 const result=path.join(taskDir,'result.md');fs.writeFileSync(result,body,{mode:0o600})
 const brief=path.join(work,'raya-gemini-brief-run_'+a.run+'__'+Date.now()+'.md');
 app.store.createSession({id:a.session,workspaceId:a.workspace,agent:'Gemini',title:'isolated',state:createInitialSessionState(),
   origin:'raya',sourceCwd:work,externalSid:nativeSid})
 g.submitPlan({workspaceId:a.workspace,tasks:[{id:a.task,title:'fixture '+index,assignee:a.worker}]})
 g.startOrDispatchRun({taskId:a.task,runId:a.run,agent:a.worker,sessionRef:a.session})
 g.recordEvent({eventId:'start-'+index,runId:a.run,taskId:a.task,type:'started',source:'control-tower'})
 g._inTransaction(()=>j.register({...a,startEvent:'start-'+index}))
 app.store.addMessage({id:'brief-'+index,sessionId:a.session,role:'agent',who:'Gemini',content:'',
   steps:[{op:'THOUGHT',target:'\u0047eminiDock \u4efb\u52a1\u4e66\u6d3e\u53d1',detail:'\u5df2\u5199\u5165\u4e34\u65f6\u4efb\u52a1\u4e66 '+brief+'\uff08cwd: '+work+'\uff09'}]})
 // The legacy fixture models a recorded native ACK prior to delivery, with no stored PID.
 // Rapid delivery now deliberately skips this event and is tested separately.
 if(index===3)assert.ok(j.native(j.attempt(a.run),{nativeSid,nativeReceiptId}))
 g.recordEvent({eventId:'delivery-'+index,runId:a.run,taskId:a.task,type:'delivered',source:'control-tower-lifecycle'})
 const at=new Date().toISOString()
 fs.writeFileSync(path.join(stateDir,nativeReceiptId+'-'+pid+'.json'),JSON.stringify({task_id:nativeReceiptId,pid,conv_id:nativeSid,
   dispatch_mode:'reuse',dir:work,mount_dir:path.dirname(work),brief_src:brief,result_path:result,
   started_at:at,dispatched_at:at,app_checked_at:at,finished_at:at,status:'done',app_state:'done'}),{mode:0o600})
 const attempt=j.attempt(a.run), delivery=j.delivery(attempt,'delivery-'+index,{deliveryId:'native-output:'+a.run+':'+nativeReceiptId,
   outputVersion:'sha256:'+artifactSha256,artifactSha256,nativeReceiptId,nativeSid,...(index===3?{}:{verifiedProviderPid:pid})})
 assert.ok(delivery)
 const reviewer=j.assign(attempt,{reviewer:'DSH',delivery});assert.ok(reviewer)
 if(disposition)assert.ok(reviewer.failure({stage:disposition==='not_sent'?'initialize':disposition==='provider_terminal'?'terminal':'prompt',disposition}))
 reviewer.abort()
 return {run:a.run,result,artifactSha256,assignment:reviewer.binding.assignmentId,oldReviewer:reviewer,facts:()=>j.facts(a.run)}
}
test('ordinary desktop same delivery: proven retry or explicit new assignment, never automatic unknown retry',async()=>{
 const f=setup(),{app,dir,launches}=f;
 try{
  const ok=fixture(f,1,'not_sent'),unknown=fixture(f,2,'unknown'),old=fixture(f,3,null);
  const changed=fixture(f,4,'provider_terminal'),terminal=fixture(f,5,'provider_terminal');
  fs.writeFileSync(changed.result,'changed\nDONE\n',{mode:0o600})
  const {port}=await app.listen(),origin='http://127.0.0.1:'+port
  const retry=(a,action='retry-review')=>fetch(origin+'/api/v6/control-tower/runs/'+a.run+'/'+action+'/'+a.assignment,{method:'POST',headers:{origin}})
  const list=async()=> (await (await fetch(origin+'/api/v6/control-tower/runs')).json()).runs
  const orig=(await list()).find(r=>r.id===ok.run).receiptFlow;
  assert.equal(orig.nodes.find(x=>x.phase==='review_assigned').reviewRetryAvailable,true);
  assert.equal(orig.nodes.find(x=>x.phase==='delivered_pending_review').verifiedProviderPid,undefined);
  assert.equal((await retry(old)).status,409);
  assert.equal((await retry(unknown)).status,409);
  assert.equal((await (await retry(changed)).json()).code,'LOCAL_REVIEW_RETRY_DELIVERY_CHANGED');
  assert.equal(launches.length,0);
  const outs=await Promise.all([retry(ok),retry(ok)]);
  assert.deepEqual(outs.map(x=>x.status).sort(),[202,409])
  const activeReply=await outs.find(x=>x.status===202).json();assert.equal(activeReply.state,'assigned_waiting_for_review_start')
  assert.equal((await retry(terminal)).status,202);
  assert.equal(launches.length,2);
  assert.equal(h(launches[0].artifact),ok.artifactSha256);
  assert.equal(launches[0].criteria,'verify static artifact');
  const phases=ok.facts().map(x=>x.phase);
  assert.equal(phases.filter(p=>p==='dispatch_requested').length,1);
  assert.equal(phases.filter(p=>p==='delivered_pending_review').length,1);
  assert.equal(phases.filter(p=>p==='review_assigned').length,2);
  assert.equal(phases.filter(p=>p==='review_attempt_issue').length,1);
  assert.equal(phases.filter(p=>p==='review_passed').length,1);
  assert.equal((await retry(ok)).status,409);
  const oldBefore=old.facts();
  assert.ok(!oldBefore.find(x=>x.phase==='delivered_pending_review').verifiedProviderPid);
  const probe=process.env.RAYA_TEST_ASSIGNMENT_RETRY_PROBE;
  if(probe){
   const x=await promisify(execFile)(probe,[origin+'/', 'click'],{timeout:30000});
   assert.match(x.stdout,/explicit new DSH assignment/);console.log(x.stdout.trim());
  }else{
   const explicit=await Promise.all([retry(old,'new-review-assignment'),retry(old,'new-review-assignment')]);
   assert.deepEqual(explicit.map(x=>x.status).sort(),[202,409])
  }
  assert.equal(launches.length,3);
  assert.equal(h(launches[2].artifact),old.artifactSha256);
  assert.equal(old.oldReviewer.started('stale-session'),false);
  assert.deepEqual(old.facts().slice(0,oldBefore.length),oldBefore);
  assert.equal(old.facts().at(4)?.replacesUnknownAssignmentId,old.assignment);
  assert.equal(old.facts().filter(x=>x.phase==='dispatch_requested').length,1);
  assert.equal(old.facts().some(x=>x.phase==='review_attempt_issue'),false,'do not invent an old error/terminal');
  const oldView=(await list()).find(r=>r.id===old.run).receiptFlow;
  assert.equal(oldView.nodes.find(x=>x.assignmentId===old.assignment).reviewAssignmentState,'superseded_unknown');
  assert.equal((await retry(old,'new-review-assignment')).status,409);
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true})}
})
test('real ACP transport with simulated provider separates not sent, uncertain, and positive terminal',async()=>{
 const fake=`import readline from 'node:readline';
 const mode=process.argv[1], send=x=>console.log(JSON.stringify(x));
 readline.createInterface({input:process.stdin}).on('line',l=>{
 const r=JSON.parse(l),ok=result=>send({jsonrpc:'2.0',id:r.id,result});
 if(r.method==='initialize'){if(mode==='init')process.exit(2);return ok({protocolVersion:1})}
 if(r.method==='session/new')return ok({sessionId:'synthetic'});
 if(r.method==='session/prompt'){
  if(mode==='prompt')process.exit(2);
  return ok({stopReason:'end_turn'});
 }
 });
 `;
 for(const [mode,expected] of [['init','not_sent'],['prompt','unknown'],['terminal','provider_terminal']]){
  let seen;await assert.rejects(runAcpTurn({command:process.execPath,args:['--input-type=module','-e',fake,mode],
    cwd:os.tmpdir(),prompt:'synthetic diagnostic input',turnTimeoutMs:3000,setupOnlyTimeout:true,
    strictReceiptReview:{onStarted:()=>true,onResult:()=>false,onFailure:x=>{seen=x}}}));
  assert.equal(seen?.disposition,expected,mode);
 }
});

test('original followup endpoint keeps review role through actual adapter/native stream, reflects executing/result, and never adds a development branch',async()=>{
 const f=setup({actualAdapter:true}),{app,dir}=f;
 try{
  const old=fixture(f,6,null);
  let executions=0;app.runtime.runTurn=()=>{executions++;throw new Error('DEVELOPER_ROUTE_USED')};
  const beforeRuns=app.store.db.prepare('SELECT count(*) AS n FROM ct_runs').get().n;
  const beforeTasks=app.store.db.prepare('SELECT count(*) AS n FROM ct_tasks').get().n;
  const {port}=await app.listen(),origin='http://127.0.0.1:'+port;
  const post=body=>fetch(origin+'/api/v6/control-tower/runs/'+old.run+'/followup',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await (await post({role:'not-a-role'})).json()).code,'FOLLOWUP_ROLE_INVALID');
  assert.equal((await (await post({agent:'DSH',prompt:'review it'})).json()).code,'REVIEW_FOLLOWUP_ROLE_REQUIRED');
  assert.equal((await (await post({role:'review',reviewAssignmentId:old.assignment,replaceUnknown:true,prompt:'changed criteria'})).json()).code,'REVIEW_FOLLOWUP_INVALID');
  const body={role:'review',reviewAssignmentId:old.assignment,replaceUnknown:true};
  const r=await post(body);assert.equal(r.status,202);assert.equal((await r.json()).state,'assigned_waiting_for_review_start');
  const view=async()=>((await (await fetch(origin+'/api/v6/control-tower/runs')).json()).runs.find(r=>r.id===old.run));
  let started;
  for(let i=0;i<80;i++){started=await view();if(started.receiptFlow.headerPhase==='testing')break;await new Promise(r=>setTimeout(r,10))}
  assert.equal(started.receiptFlow.headerPhase,'testing');
  assert.ok(started.receiptFlow.nodes.some(n=>n.phase==='review_started'));
  assert.equal(JSON.stringify(started).includes('INTERNAL_FIXTURE_DO_NOT_STORE'),false);
  let done;
  for(let i=0;i<120;i++){done=await view();if(done.receiptFlow.headerPhase==='technical_complete')break;await new Promise(r=>setTimeout(r,10))}
  assert.equal(done.receiptFlow.headerPhase,'technical_complete');
  assert.equal(done.receiptFlow.readState,'awaiting_read');
  assert.equal(done.receiptFlow.nodes.find(n=>n.phase==='delivered_pending_review').disposition,'passed');
  assert.equal(done.receiptFlow.nodes.filter(n=>n.phase==='review_passed').length,1);
  assert.deepEqual(done.receiptFlow.required,{total:1,passed:1,open:0});
  assert.equal((await post(body)).status,409);
  assert.equal(executions,0);
  assert.equal(app.store.db.prepare('SELECT count(*) AS n FROM ct_runs').get().n,beforeRuns);
  assert.equal(app.store.db.prepare('SELECT count(*) AS n FROM ct_tasks').get().n,beforeTasks);
  assert.equal(old.facts().filter(n=>n.phase==='delivered_pending_review').length,1);
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true})}
});

test('a new failed explicit assignment remains recoverable, bounded to three attempts, preserving all prior history',async()=>{
 const f=setup(),{app,dir}=f;
 try{
  const old=fixture(f,7,null),j=app.controlTower.localReceiptV2;
  const a=j.attempt(old.run),delivery=old.facts().find(n=>n.phase==='delivered_pending_review');
  const second=j.assign(a,{reviewer:'DSH',delivery,retryAssignmentId:old.assignment,replaceUnknown:true});
  assert.ok(second);assert.ok(second.started('native-second'));
  assert.ok(second.failure({stage:'prompt',disposition:'unknown',code:'RECEIPT_REVIEW_TOOL_NOT_ALLOWED'}));second.abort();
  const before=old.facts();
  const {port}=await app.listen(),origin='http://127.0.0.1:'+port;
  const res=await fetch(origin+'/api/v6/control-tower/runs/'+old.run+'/followup',{method:'POST',headers:{origin,'content-type':'application/json'},
   body:JSON.stringify({role:'review',reviewAssignmentId:second.binding.assignmentId,replaceUnknown:true})});
  assert.equal(res.status,202);
  await new Promise(r=>setTimeout(r,15));
  assert.deepEqual(old.facts().slice(0,before.length),before);
  assert.equal(old.facts().filter(n=>n.phase==='review_assigned').length,3);
  assert.ok(old.facts().some(n=>n.failureCode==='RECEIPT_REVIEW_TOOL_NOT_ALLOWED'));
  assert.ok(old.facts().some(n=>n.phase==='review_passed'));
  assert.equal(second.started('stale-native-second'),false);
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true})}
});
