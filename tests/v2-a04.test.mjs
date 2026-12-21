import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createRayaServer } from '../src/server.mjs'

function makeEnv(prefix = 'raya4-followup-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const docsRoot = path.join(tmpDir, 'docs')
  const ws02 = path.join(docsRoot, '02-raya-control-tower')
  fs.mkdirSync(ws02, { recursive: true })
  fs.writeFileSync(path.join(ws02, 'BRIEF.md'), '# 02-raya-control-tower\n', 'utf8')
  const dataDir = path.join(tmpDir, 'data')
  const geminiDir = path.join(tmpDir, 'gemini-tasks')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })
  const stateFile = path.join(tmpDir, 'control-tower-archived.json')
  return { tmpDir, docsRoot, ws02, dataDir, geminiDir, stateFile }
}

function createAuthedClient(base, apiToken) {
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${apiToken}`,
  }
  return {
    async post(p, body = {}) {
      const res = await fetch(`${base}${p}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
      return { status: res.status, data: await res.json() }
    },
    async get(p) {
      const res = await fetch(`${base}${p}`, {
        headers: { authorization: `Bearer ${apiToken}` },
      })
      return { status: res.status, data: await res.json() }
    },
  }
}
import {captureLedger,verifiedLedgerInsert} from '../src/dispatch-ledger.mjs'
import {ControlTower} from '../src/control-tower.mjs'
import {DatabaseSync} from 'node:sqlite'
import {LocalReceiptV2} from '../src/local-receipt-v2.mjs'
import {TaskGraph} from '../src/task-graph.mjs'
import vm from 'node:vm'

const html=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8')
function ui(name,extras={}) {
  const i=html.indexOf('      function '+name+'(')
  assert.ok(i>=0)
  return vm.runInNewContext('('+html.slice(i,html.indexOf('\n      }',i)+8)+')',{state:{connected:true},...extras})
}
const header='| 日期 | 执行者 | 状态 | 承接任务 | 产出路径 | 遗留待办 |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n'
test('two concurrent dispatch rows require exact root codes and ACK times, preserving every old byte',()=>{
 const tmp=makeEnv(),f=path.join(tmp.ws02,'WORKORDERS.md')
 try{
  const before=header+'original\n', marks=['12ab34','10abcd'].map((id,i)=>({root:'ctrun-'+id,run:'attempt-'+i,time:'2026-12-19T15:56:4'+i}))
  const rows=marks.map((m,i)=>'| 2026-12-19 | Raya · Agent | DOING | #R-'+m.root.slice(-6).toUpperCase()+' · 任务 | [派发与回执](02-work/test/result.md) | 15:56:4'+i+' 接单；待验收 |'+'\n').join('')
  const after=header+rows+'original\n'
  fs.writeFileSync(f,after)
  assert.equal(verifiedLedgerInsert(before,captureLedger(tmp.ws02),marks),true)
  for(const bad of [after.replace('original','edited'),after.replace('12AB34','12AB35'),after.replace('56:40','56:45'),after.replace('DOING','DONE'),after.replace('test','..'),after.replace(rows,rows+rows)])
   assert.equal(verifiedLedgerInsert(before,bad,marks),false)
  assert.equal(verifiedLedgerInsert(before,after,marks.slice(1)),false)
  fs.renameSync(f,f+'.saved');fs.symlinkSync(f+'.saved',f)
  assert.equal(captureLedger(tmp.ws02),null)
 }finally{fs.rmSync(tmp.tmpDir,{recursive:true,force:true})}
})
function graphFixture(t){
 const db=new DatabaseSync(':memory:'),g=new TaskGraph({db}),j=new LocalReceiptV2({db,graph:g})
 t.after(()=>db.close())
 function create(run,root=run){
  const a={root,run,task:'task-'+run,session:'session-'+run,workspace:'02',worker:'Gemini',criteria:'fixture'}
  g.submitPlan({workspaceId:'02',tasks:[{id:a.task,title:a.task,assignee:a.worker}]})
  g.startOrDispatchRun({taskId:a.task,runId:run,agent:a.worker,sessionRef:a.session})
  g.recordEvent({eventId:'start-'+run,runId:run,taskId:a.task,type:'started',source:'control-tower'})
  g._inTransaction(()=>j.register({...a,startEvent:'start-'+run}))
  const proof={nativeReceiptId:'20261219-123456',nativeSid:'sidebar.conversation.c_test',artifactSha256:'c'.repeat(64),
    deliveryId:'native-output:'+run+':20261219-123456',outputVersion:'sha256:'+'c'.repeat(64)}
  const end=()=>g.recordEvent({eventId:'done-'+run,runId:run,taskId:a.task,type:'delivered',source:'control-tower-lifecycle'})
  return {a:j.attempt(run),proof,end}
 }
 return {j,create}
}
test('rapid delivery bypasses ACK, late ACK ignored and same-attempt native report remains reachable',t=>{
 const {j,create}=graphFixture(t),{a,proof,end}=create('root')
 end();assert.ok(j.delivery(a,'done-root',proof));assert.equal(j.native(a,proof),null)
 assert.deepEqual(j.facts('root').map(n=>n.phase),['dispatch_requested','delivered_pending_review'])
 const file='.gemini-task/'+proof.nativeReceiptId+'/result.md'
 const run=j.project({id:'root',workspaceId:'02',nodes:[{id:'root:origin',stepType:'origin',workspacePath:'/work'},
  {id:'ctev:done-root',workspacePath:'/work',runId:'root',status:'done',eventType:'delivered',stepType:'branch',agent:'Gemini',files:[file],externalSid:proof.nativeSid}]})
 const rf=run.receiptFlow,actions=ui('managedDeliveryActions')
 assert.equal(actions(run,rf,rf.nodes.at(-1)).file,file)
 assert.equal(actions(run,rf,{...rf.nodes.at(-1),runId:'other'}),null)
 assert.equal(ui('getProjectTicketState')(run),'pending')
})
test('guard holds only this branch, original ACK required, correction idempotent and ordered',t=>{
 const {j,create}=graphFixture(t),one=create('root'),two=create('child','root')
 assert.ok(j.native(two.a,two.proof))
 assert.ok(j.native(one.a,one.proof))
 assert.equal(j.dispatchMarks('root').length,2)
 one.end()
 const held=j.delivery(one.a,'done-root',null,'held',{guardId:'g',heldSha:one.proof.artifactSha256})
 const project=()=>j.project({id:'root',tone:'ok',nodes:[]})
 const view=project()
 assert.equal(view.tone,'warn');assert.equal(view.receiptFlow.headerPhase,'delivery_unverified')
 assert.deepEqual(view.receiptFlow.nodes.map(x=>x.runId),['root','child','child','root','root'])
 assert.equal(view.receiptFlow.nodes[2].branchPhase,'developing')
 assert.equal(ui('getManagedRailNodeMeta')(view.receiptFlow.nodes[2],view.receiptFlow).cls,'status-running')
 const settle=(proof,guardId='g')=>j.delivery(one.a,'done-root',proof,'',{guardId,reconciles:held.eventId})
 assert.equal(settle(one.proof,'wrong'),null)
 assert.equal(settle({...one.proof,nativeSid:'sidebar.conversation.c_other'}),null)
 assert.ok(settle(one.proof));assert.equal(settle(one.proof),null)
 assert.equal(project().receiptFlow.headerPhase,'developing')
 assert.equal(project().receiptFlow.nodes.some(n=>n.phase==='delivery_unverified'),false)
 assert.ok(j.facts('root').some(n=>n.phase==='delivery_unverified'))
})
test('ambiguous old exit 18, different workspace and conflicting immutable identifiers cannot fuse',()=>{
 const api=ControlTower.prototype
 const sid='sidebar.conversation.c_x',time=new Date().toISOString(),id='ext-gemini-parent'
 const parent={id,parentRunId:id,workspaceId:'02',nodes:[{id:id+':gemini',externalSid:sid},{taskId:'ct-fu-1',agent:'Gemini',eventType:'failed',externalSid:sid,errorReason:'GeminiDock 退出码 18：reason',time}]}
 const child={id:'ext-gemini-c1',workspaceId:'02',nodes:[{},{failedFollowupSid:sid,status:'failed',followup:true,errorReason:'reason',time}]}
 for(const children of [[child,{...child,id:'ext-gemini-c2'}],[{...child,workspaceId:'04'}],[{...child,archived:true}]])
  assert.equal(api._coDisplayRejectedFollowups([parent],children).sourceBRuns.length,children.length)
 assert.equal(api._matchSourceBToTaskGraphAttempt({ws:{id:'02'},explicitRunId:'a',briefSrc:'raya-gemini-brief-run_b__1223_x.md'},{byRunId:new Map([['a',{runId:'a',workspaceId:'02'}]])}),null)
})
async function httpFixture(t){
 const env=makeEnv(),turns=[]
 const app=createRayaServer({host:'127.0.0.1',port:0,docsRoot:env.docsRoot,dataDir:env.dataDir,activeMatterRoot:env.ws02,
  enableWatcher:false,disableWatchers:true,disableBrainLocalCli:true,disableOrchAutoWake:true,controlTowerAntigravityBrainDirs:[],
  controlTowerGeminiTasksDir:env.geminiDir,controlTowerStateFilePath:env.stateFile})
 app.runtime.runTurn=x=>turns.push(x)
 t.after(async()=>{await app.close();fs.rmSync(env.tmpDir,{force:true,recursive:true})})
 const {port}=await app.listen()
 const client=createAuthedClient('http://127.0.0.1:'+port,app.apiToken)
 const dispatch=async(agent='Gemini')=>{
  const r=await client.post('/api/v6/control-tower/dispatch',{agent,workspaceId:'02',accessMode:'read',title:'fixture',prompt:'isolated task'})
  assert.equal(r.status,200);return r.data
 }
 return {app,turns,client,dispatch,env}
}
test('HTTP success and old SID do not imply ACK; exit 13 with report remains failed',async t=>{
 const {app,turns,dispatch}=await httpFixture(t),ticket=await dispatch()
 const j=app.controlTower.localReceiptV2,get=()=>j.project({id:ticket.runId,nodes:[]})
 assert.equal(get().receiptFlow.headerPhase,'queued')
 turns[0].onError('GeminiDock 退出码 13：report and DONE')
 assert.equal(get().receiptFlow.headerPhase,'blocked')
 assert.equal(get().priority,'P0')
 assert.deepEqual(j.facts(ticket.runId).map(x=>x.phase),['dispatch_requested','execution_failed'])
})
test('late events and postflight decision cannot interrupt a later turn in the same session',async t=>{
 const {app,turns,client,dispatch}=await httpFixture(t),ticket=await dispatch()
 const old=turns[0],sid=ticket.sessionId
 old.onDone({summary:'test',steps:[],readonlyViolation:['code.js'],touchedFiles:['code.js']})
 const [ap]=app.store.listPendingApprovals('02')
 assert.equal(ap.kind,'readonly_review')
 assert.equal((await client.post('/api/v6/sessions/'+sid+'/send',{text:'second assignment'})).status,200)
 const current=app.store.getSession(sid).state
 assert.equal(turns.length,2)
 old.onError('stale failure');old.onDone({summary:'stale',steps:[]});old.onSpawn({pid:198700,pgid:198700})
 assert.equal((await old.onPermissionRequest({toolCall:{kind:'read'}})).approved,false)
 const endpoint='/api/v6/approvals/'+ap.id+'/decide'
 const result=await client.post(endpoint,{decision:'reject',reason:'禁止越界写入'})
 assert.equal(result.status,200);assert.equal(result.data.resumedLiveTurn,false)
 assert.equal((await client.post(endpoint,{decision:'approve'})).status,409)
 assert.deepEqual(app.store.getSession(sid).state,current)
 assert.ok(!app.store.getSession(sid).activePid)
 turns[1].onDone({summary:'second',steps:[]})
})
test('live report guard can only release the original bytes and cannot dispatch new work',async t=>{
 const {app,turns,client,dispatch,env}=await httpFixture(t)
 const ticket=await dispatch(),turn=turns[0],pid=24534
 const sid='sidebar.conversation.c_mock',nativeReceiptId='20261219-150001'
 const brief=path.join(env.tmpDir,'raya-gemini-brief-run_'+ticket.runId+'__12345_demo.md')
 const protocol=path.join(env.ws02,'.gemini-task',nativeReceiptId)
 fs.mkdirSync(protocol,{recursive:true,mode:0o700})
 const result=path.join(protocol,'result.md')
 fs.writeFileSync(result,'original\nDONE\n',{mode:0o600})
 const at=new Date().toISOString(),steps=[{op:'THOUGHT',target:'GeminiDock 任务书派发',detail:'已写入临时任务书 '+brief+'（cwd: '+env.ws02+'）'}]
 fs.writeFileSync(path.join(env.geminiDir,nativeReceiptId+'-'+pid+'.json'),JSON.stringify({
  task_id:nativeReceiptId,pid,conv_id:sid,dispatch_mode:'reuse',dir:env.ws02,mount_dir:env.docsRoot,brief_src:brief,result_path:result,
  started_at:at,dispatched_at:at,app_checked_at:at,finished_at:at,status:'done',app_state:'done'}),{mode:0o600})
 const j=app.controlTower.localReceiptV2
 assert.ok(j.native(j.attempt(ticket.runId),{nativeSid:sid,nativeReceiptId}))
 turn.onSpawn({pid,pgid:pid})
 turn.onDone({summary:'original',steps,externalSid:sid,touchedFiles:['code.js'],readonlyViolation:['code.js']})
 const view=()=>j.project({id:ticket.runId,nodes:[]}).receiptFlow
 assert.equal(view().headerPhase,'waiting_approval')
 const endpoint='/api/v6/approvals/'+view().activeApprovals[0].approvalId+'/decide'
 const approve=()=>client.post(endpoint,{decision:'approve',reason:'test'})
 fs.writeFileSync(result,'other\nDONE\n')
 assert.equal((await approve()).status,409)
 fs.writeFileSync(result,'original\nDONE\n')
 const response=await approve()
 assert.equal(response.data.deliveryVerified,true)
 assert.equal(response.data.resumedLiveTurn,false)
 assert.equal(view().headerPhase,'delivered_pending_review')
 assert.equal(view().activeApprovals.length,0)
 assert.equal(turns.length,1)
})
import {AdapterRuntime} from '../src/adapter-runtime.mjs'
test('actual Gemini adapter isolates dispatcher bookkeeping but still flags an unrelated write',async t=>{
 const env=makeEnv()
 t.after(()=>fs.rmSync(env.tmpDir,{force:true,recursive:true}))
 const file=path.join(env.ws02,'WORKORDERS.md')
 const binary=path.join(env.tmpDir,'gemini-app-run')
 const adapter=new AdapterRuntime()
 adapter.probeAgents=()=>[{id:'Gemini',kind:'gemini',binary}]
 const row='| 2026-12-19 | Raya · Agent | DOING | #R-ABCDEF · 任务 | [派发与回执](02-work/test/result.md) | 15:56:41 接单；待验收 |\n'
 for(const extra of [false,true]){
  fs.writeFileSync(file,header+'original')
  fs.writeFileSync(binary,'#!'+process.execPath+'\nconst fs=require("node:fs");if(process.env.GEMINI_APP_RUN_DISABLE_AUTO_RESTART!=="1")process.exit(12);fs.writeFileSync("WORKORDERS.md",'+JSON.stringify(header+row+'original')+');'+(extra?'fs.writeFileSync("code.js","unexpected");':'')+'console.log("OK")',{mode:0o700})
  let out
  await adapter.runTurn({session:{id:'session',workspaceId:'02',agent:'Gemini',accessMode:'read'},workspace:{id:'02',path:env.ws02},
    prompt:'isolated test',onStep(){},onDone:x=>{out=x},onError:assert.fail,turnBinding:{runId:'ctrun-abcdef',
      observeLedger:()=>captureLedger(env.ws02),isDispatchLedger:before=>verifiedLedgerInsert(before,captureLedger(env.ws02),[{root:'ctrun-abcdef',run:'ctrun-abcdef',time:'2026-12-19T15:56:41'}]),
      allowOwnGeminiProtocolWrites:()=>new Set(['.gemini-task/20261219-150001/result.md'])}})
  assert.deepEqual(out.readonlyViolation,extra?['code.js']:[])
  assert.deepEqual(out.touchedFiles,extra?['code.js']:[])
  assert.ok(out.steps.some(s=>s.target==='并发接单登记'))
 }
})

import {sealStoppedJson} from '../src/receipt-native-flow-evidence.mjs'
test('8F0248: exact stopped JSON continuation can seal only its own stable transport once',t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'raya-json-')))
 t.after(()=>fs.rmSync(root,{force:true,recursive:true}))
 const stateDir=path.join(root,'states'),id='20261219-202727',pid=76376,sid='sidebar.conversation.c_correct'
 const filename=id+'-'+pid+'.json',manifest=path.join(stateDir,filename)
 const dir=path.join(root,'.gemini-task',id),result=path.join(dir,'result.md')
 fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(stateDir)
 const runId='ctrun-json',briefPath=path.join(root,'raya-gemini-brief-run_ctrun-json__1234_test.md')
 for(const file of [briefPath,path.join(dir,'brief.md')])fs.writeFileSync(file,'纯 JSON')
 const time=Date.now(),now=time+10000
 const binding={pid,runId,workspacePath:root,sessionCwd:root,briefPath,externalSid:sid,nativeContinuationSid:sid,requestStartedAt:time-1000}
 const ack={runId,nativeReceiptId:id,nativeSid:sid}
 const opts={binding,stateDir,ack,filename,now,criteria:'返回 JSON'}
 const state={pid,task_id:id,conv_id:sid,dispatch_mode:'followup',started_at:time,dispatched_at:time,
  dir:root,mount_dir:root,result_path:result,brief_src:briefPath,app_checked_at:now,status:'running',
  app_state:'stopped_unsealed',supervision_native_probe:'exact-followup-readonly-v1'}
 const trySeal=(delta={},extra={})=>{
  fs.writeFileSync(manifest,JSON.stringify({...state,...delta}))
  return sealStoppedJson({...opts,...extra})
 }
 for(const value of ['{"partial":','{}','false','[1] extra','[1]\nDONE']){
  fs.writeFileSync(result,value);assert.equal(trySeal(),null);assert.equal(fs.readFileSync(result,'utf8'),value)
 }
 const value='{"cases":[1,2]}'
 fs.writeFileSync(result,value)
 for(const delta of [{app_state:'working'},{app_checked_at:time},{status:'timeout'},{conv_id:sid+'X'},{pid:2},{supervision_native_probe:null}])assert.equal(trySeal(delta),null)
 assert.equal(trySeal({},{ack:{...ack,runId:'other'}}),null)
 assert.equal(trySeal({},{criteria:'essay'}),null)
 assert.equal(trySeal().nativeReceiptId,id)
 assert.equal(trySeal(),null);assert.equal(fs.readFileSync(result,'utf8'),value+'\nDONE\n')
})
test('DSH final ACP text requires the actual accepted session and identical summary',async t=>{
 const {app,turns,dispatch}=await httpFixture(t),ticket=await dispatch('DSH')
 const j=app.controlTower.localReceiptV2,a=j.attempt(ticket.runId),turn=turns[0],sid='real-test-sid'
 const summary='sum=14'
 assert.equal(j.acpWitness(a,{sid,text:summary},summary),null)
 turn.turnBinding.onLocalAcpAccepted({sid})
 assert.equal(j.acpWitness(a,{sid:'other',text:summary},summary),null)
 assert.equal(j.acpWitness(a,{sid,text:'different'},summary),null)
 turn.turnBinding.onLocalAcpDelivery({sid,text:summary})
 turn.onDone({summary,steps:[]})
 const result=j.facts(a.run).at(-1)
 assert.equal(result.phase,'delivered_pending_review')
 assert.equal(result.report,summary);assert.equal(result.nativeSid,sid)
})
test('a rework request cannot silently become another standalone dispatch',async t=>{
 const {turns,client,dispatch}=await httpFixture(t),ticket=await dispatch()
 for(const parentRunId of [undefined,ticket.runId]){
  const r=await client.post('/api/v6/control-tower/dispatch',{agent:'Gemini',workspaceId:'02',title:'test',prompt:'redo',
    requestId:'rework-invalid-01234',reworkOfEventId:'missing',parentRunId})
  assert.equal(r.status,409)
 }
 assert.equal(turns.length,1)
})
test('only definitive pre-send busy on the original SID can wait, once per bounded slot',async t=>{
 const env=makeEnv()
 t.after(()=>fs.rmSync(env.tmpDir,{force:true,recursive:true}))
 const binary=path.join(env.tmpDir,'gemini-app-run'),trace=path.join(env.tmpDir,'log')
 const sid='sidebar.conversation.c_same'
 fs.writeFileSync(binary,'#!'+process.execPath+'\n'+`
 const fs=require('node:fs'),file=${JSON.stringify(trace)}
 const arg=name=>process.argv[process.argv.indexOf(name)+1]
 fs.appendFileSync(file,arg('--conv-id')+' '+arg('--brief')+'\\n')
 if(fs.readFileSync(file,'utf8').trim().split('\\n').length===1){
   console.error('派发失败（退出码 18）：原会话 ${sid} 仍在运行中，无法追问，请改用新派');process.exit(18)
 }
 console.log('OK')`,{mode:0o700})
 const adapter=new AdapterRuntime()
 adapter.probeAgents=()=>[{id:'Gemini',kind:'gemini',binary}]
 let result,checks=0
 await adapter.runTurn({session:{id:'my-session',workspaceId:'02',agent:'Gemini',accessMode:'read',sourceCwd:env.ws02,externalSid:sid},
  workspace:{id:'02',path:env.ws02},prompt:'test',onStep(){},onSpawn(){},onDone:r=>{result=r},onError:assert.fail,
  turnBinding:{runId:'ctrun-busy',mayWaitForGemini:id=>{checks++;return id===sid}}})
 assert.equal(checks,2);assert.ok(result)
 const calls=fs.readFileSync(trace,'utf8').trim().split('\n')
 assert.equal(calls.length,2);assert.equal(calls[0],calls[1])
 assert.ok(calls[0].startsWith(sid+' '));assert.equal(fs.existsSync(calls[0].slice(sid.length+1)),false)
})
test('same return and same request ID replay once, never duplicate the branch or reopen a consumed verdict',async t=>{
 const {app,client,turns,dispatch}=await httpFixture(t)
 const root=await dispatch(),j=app.controlTower.localReceiptV2,a=j.attempt(root.runId)
 const nativeSid='sidebar.conversation.c_rework',nativeReceiptId='20261219-150001'
 const artifactSha256='b'.repeat(64)
 assert.ok(j.native(a,{nativeSid,nativeReceiptId}))
 const event=app.taskGraph.recordEvent({runId:a.run,taskId:a.task,type:'delivered',source:'control-tower-lifecycle'})
 const delivery=j.delivery(a,event.eventId,{nativeSid,nativeReceiptId,artifactSha256,outputVersion:'sha256:'+artifactSha256,deliveryId:'native-output:'+a.run+':'+nativeReceiptId})
 const review=j.assign(a,{reviewer:'DSH',delivery})
 assert.ok(review.started('review-session'))
 const {taskId,runId,assignmentId,deliveryId,outputVersion,criteriaSha256}=review.binding
 const reply=JSON.stringify({taskId,runId,assignmentId,deliveryId,outputVersion,criteriaSha256,verdict:'return',reason:'missing count'})
 assert.ok(review.conclude({sid:'review-session',stopReason:'end_turn',currentArtifactSha256:artifactSha256,reply}))
 review.abort()
 const cause=j.facts(a.run).at(-1)
 const payload={workspaceId:'02',agent:'Gemini',parentRunId:a.run,reworkOfEventId:cause.eventId,
  prompt:'add count',title:'report',writeScope:'read-only',requestId:'rework-'+cause.eventId}
 const send=(extra={})=>client.post('/api/v6/control-tower/dispatch',{...payload,...extra})
 const first=await send();assert.equal(first.status,200,JSON.stringify(first.data))
 const replay=await send();assert.equal(replay.status,200,JSON.stringify(replay.data))
 assert.equal(replay.data.runId,first.data.runId)
 assert.equal((await send({prompt:'changed'})).status,409)
 assert.equal((await send({requestId:'another-attempt-key'})).status,409)
 assert.equal(turns.length,2)
 const next=j.attempt(first.data.runId)
 assert.equal(next.work_item,a.work_item);assert.equal(next.rework_sid,nativeSid)
 assert.equal(next.criteria,a.criteria)
 turns[1].onError('GeminiDock 退出码 18：状态不明')
 assert.equal(j.returnFor(a.run,j.facts(next.run).at(-1).eventId),null)
})

import {takeDirectorySnapshot} from '../src/fs-guard.mjs'
import {setTimeout as wait} from 'node:timers/promises'
async function coldFixture(t){
 const env=makeEnv('raya-cold-'),turns=[],reviews=[]
 let app,client
 async function boot(){
  app=createRayaServer({host:'127.0.0.1',port:0,docsRoot:env.docsRoot,dataDir:env.dataDir,activeMatterRoot:env.ws02,
   enableWatcher:false,disableWatchers:true,disableBrainLocalCli:true,disableOrchAutoWake:true,controlTowerAntigravityBrainDirs:[],
   controlTowerGeminiTasksDir:env.geminiDir,controlTowerStateFilePath:env.stateFile,
   launchLocalReceiptReview:async({binding,onStarted,onResult,artifact})=>{
    reviews.push(binding.runId)
    const {taskId,runId,assignmentId,deliveryId,outputVersion,criteriaSha256}=binding
    const sid='review-'+reviews.length
    assert.ok(onStarted(sid))
    const reject=artifact.toString().startsWith('incomplete')
    assert.ok(onResult({sid,stopReason:'end_turn',reply:JSON.stringify({taskId,runId,assignmentId,deliveryId,outputVersion,criteriaSha256,
      verdict:reject?'return':'pass',reason:reject?'missing field':null})}))
   }})
  app.runtime.runTurn=x=>{x.turnBinding.saveReadBoundary(takeDirectorySnapshot(env.ws02));turns.push(x)}
  const {port}=await app.listen()
  client=createAuthedClient('http://127.0.0.1:'+port,app.apiToken)
 }
 await boot()
 t.after(async()=>{await app.close();fs.rmSync(env.tmpDir,{recursive:true,force:true})})
 const post=async(p,body)=>client.post('/api/v6/control-tower/'+p,body)
 const view=async id=>(await client.get('/api/v6/control-tower/runs?workspaceId=02')).data.runs.find(r=>r.id===id)
 const facts=id=>app.controlTower.localReceiptV2.facts(id)
 function begin(index){
  const turn=turns[index],id=turn.turnBinding.runId,pid=2099921+index
  const sid='sidebar.conversation.c_test',key='20261219-21000'+index
  const dir=path.join(env.ws02,'.gemini-task',key)
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'brief.md'),turn.prompt)
  const brief=path.join(env.tmpDir,'raya-gemini-brief-run_'+id+'__123456_xyz.md')
  const step={op:'THOUGHT',target:'GeminiDock 任务书派发',detail:'已写入临时任务书 '+brief+'（cwd: '+env.ws02+'）'}
  turn.onStep(step,[step]);turn.onSpawn({pid,pgid:pid})
  const result=path.join(dir,'result.md'),at=new Date().toISOString()
  const filename=key+'-'+pid+'.json'
  const manifest={task_id:key,pid,conv_id:sid,dispatch_mode:index?'followup':'reuse',dir:env.ws02,mount_dir:env.docsRoot,brief_src:brief,
      result_path:result,started_at:at,dispatched_at:at,app_checked_at:at,status:'running',app_state:'working'}
  const save=m=>fs.writeFileSync(path.join(env.geminiDir,filename),JSON.stringify(m))
  save(manifest);app.controlTower.onReceiptFlowManifest(filename)
  assert.equal(facts(id).at(-1).phase,'native_acknowledged')
  return {id,finish(body,offline=false,extra={}){
   const time=new Date().toISOString()
   fs.writeFileSync(result,body+'\nDONE\n')
   save({...manifest,finished_at:time,app_checked_at:time,status:'done',app_state:'done',...extra})
   if(!offline)turn.onDone({summary:body,steps:[step],externalSid:sid})
  }}
 }
 return {env,view,post,turns,reviews,facts,begin,restart:async f=>{await app.close();f?.();await boot()}}
}
test('DAG plan: prerequisite, duplicate, one authorized rework only and no replay at cold boot',async t=>{
 const x=await coldFixture(t)
 const plan={workspaceId:'02',issuer:'Codex',issuerSource:'codex-cli',requestId:'plan-001',tasks:[
  {id:'first-task',goal:'draft',assignee:'Gemini',acceptanceCriteria:'2 fields'},
  {id:'blocked-child',goal:'later',dependsOn:['first-task']}]}
 const posted=await x.post('plans',plan)
 assert.equal(posted.status,200,JSON.stringify(posted.data))
 const body={receiptContract:'raya-local-v2',requestId:'run-001',autoReworkPrompt:'complete the report'}
 assert.equal((await x.post('tasks/blocked-child/runs',body)).status,409)
 assert.equal(x.turns.length,0)
 const send=()=>x.post('tasks/first-task/runs',body)
 const initial=await send();assert.equal(initial.status,200,JSON.stringify(initial.data))
 assert.equal(initial.data.issuer,'Codex')
 assert.equal((await send()).data.runId,initial.data.runId)
 assert.equal((await x.post('tasks/first-task/runs',{...body,autoReworkPrompt:'drift'})).status,409)
 assert.equal(x.turns.length,1)
 const a=x.begin(0);a.finish('incomplete')
 for(let i=0;i<100&&x.turns.length<2;i++)await wait(20)
 assert.equal(x.turns.length,2,JSON.stringify(x.facts(a.id).map(n=>n.phase)))
 assert.equal(x.turns[1].prompt,body.autoReworkPrompt)
 assert.equal(x.turns[1].session.externalSid,'sidebar.conversation.c_test')
 const b=x.begin(1);b.finish('incomplete again')
 await wait(80)
 assert.equal(x.facts(b.id).at(-1).phase,'review_returned')
 await x.restart();await wait(80)
 assert.equal(x.turns.length,2);assert.equal(x.reviews.length,2)
 assert.equal((await x.view(a.id)).receiptFlow.headerPhase,'returned')
})
for(const mode of ['offline','late','foreign','guard'])test('cold boot and bound delivery: '+mode,async t=>{
 const x=await coldFixture(t)
 const dispatch=()=>x.post('dispatch',{workspaceId:'02',title:'test',prompt:'read',writeScope:'read-only',agent:'Gemini',requestId:'cold-001'})
 const first=await dispatch()
 const a=x.begin(0)
 await x.restart(()=>{
  if(mode==='guard')fs.writeFileSync(path.join(x.env.ws02,'unexpected.md'),'unrelated')
  if(mode!=='late')a.finish('report',true,mode==='foreign'?{conv_id:'sidebar.conversation.c_other'}:{})
 })
 if(mode==='late'){
  assert.equal((await x.view(a.id)).receiptFlow.headerPhase,'intake_unverified')
  a.finish('report',true)
  for(let i=0;i<50&&!x.reviews.length;i++)await wait(100)
 }
 await wait(50)
 assert.equal((await dispatch()).data.runId,first.data.runId)
 const expected=mode==='foreign'?'intake_unverified':mode==='guard'?'waiting_approval':'technical_complete'
 assert.equal((await x.view(a.id)).receiptFlow.headerPhase,expected,JSON.stringify(x.facts(a.id).map(n=>n.phase)))
 await x.restart();await wait(40)
 assert.equal((await x.view(a.id)).receiptFlow.headerPhase,expected)
 assert.equal(x.reviews.length,expected==='technical_complete'?1:0)
 assert.equal(x.turns.length,1)
})
test('restart inside a confirmed unsent wait: resume same authorized attempt once, keep retry budget',async t=>{
 const x=await coldFixture(t)
 const plan={workspaceId:'02',issuer:'Codex',requestId:'wait-plan',tasks:[
  {id:'wait-task',goal:'draft',assignee:'Gemini',acceptanceCriteria:'2 fields'}]}
 assert.equal((await x.post('plans',plan)).status,200)
 const body={receiptContract:'raya-local-v2',requestId:'wait-run',autoReworkPrompt:'deliver complete'}
 assert.equal((await x.post('tasks/wait-task/runs',body)).status,200)
 const a=x.begin(0);a.finish('incomplete')
 for(let i=0;i<80&&x.turns.length<2;i++)await wait(25)
 assert.equal(x.turns.length,2)
 const turn=x.turns[1],binding=turn.turnBinding
 assert.ok(binding.mayWaitForGemini(turn.session.externalSid))
 assert.equal(binding.rememberUnsent(1,5000),true)
 turn.onSpawn({pid:null,pgid:null})
 await x.restart()
 assert.equal(x.turns.length,2,'do not bypass the original delay')
 for(let i=0;i<90&&x.turns.length<3;i++)await wait(100)
 assert.equal(x.turns.length,3)
 const retry=x.turns[2]
 assert.equal(retry.session.id,turn.session.id)
 assert.equal(retry.turnBinding.runId,binding.runId)
 assert.equal(retry.turnBinding.resumeWaitCount,1)
 assert.equal(retry.prompt,body.autoReworkPrompt)
 const b=x.begin(2);b.finish('complete')
 await wait(100)
 const card=(await x.view(a.id)).receiptFlow
 assert.equal(card.headerPhase,'technical_complete')
 assert.deepEqual(card.nodes.find(n=>n.runId===b.id&&n.phase==='dispatch_requested').waitSeconds,[5])
 assert.equal(card.nodes.filter(n=>n.phase==='dispatch_requested').length,2)
 await x.restart();await wait(100)
 assert.equal(x.turns.length,3)
 assert.equal(x.reviews.length,2)
})
