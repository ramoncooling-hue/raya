import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs';import path from 'node:path';import os from 'node:os'
import {createHash,randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process';import {promisify} from 'node:util'
import {createRayaServer} from '../src/server.mjs'
function add(app,key) {
 const g=app.taskGraph,j=app.controlTower.localReceiptV2
 const q={root:'run-'+key,run:'run-'+key,task:'task-'+key,session:'synthetic-'+key,workspace:'02',worker:'Gemini',criteria:'fixture'}
 g.submitPlan({workspaceId:q.workspace,tasks:[{id:q.task,title:q.task,assignee:q.worker}]})
 g.startOrDispatchRun({runId:q.run,taskId:q.task,sessionRef:q.session,agent:q.worker})
 g.recordEvent({eventId:'start-'+key,runId:q.run,taskId:q.task,type:'started',source:'control-tower'})
 g._inTransaction(()=>j.register({...q,autoReview:true,startEvent:'start-'+key}))
 g.recordEvent({eventId:'deliver-'+key,runId:q.run,taskId:q.task,type:'delivered',source:'control-tower-lifecycle'})
 const artifactSha256=createHash('sha256').update(key).digest('hex'),a=j.attempt(q.run)
 const d=j.delivery(a,'deliver-'+key,{outputVersion:'sha256:'+artifactSha256,artifactSha256,
  deliveryId:'delivery-'+key,nativeSid:'sidebar.conversation.c_'+key,nativeReceiptId:'receive-'+key})
 const review=j.assign(a,{reviewer:'DSH',delivery:d}),sid='dsh-fixture-'+key
 assert.ok(review.started(sid))
 const fields=['taskId','runId','assignmentId','deliveryId','outputVersion','criteriaSha256']
 assert.ok(review.conclude({sid,stopReason:'end_turn',currentArtifactSha256:artifactSha256,
  reply:JSON.stringify({...Object.fromEntries(fields.map(k=>[k,review.binding[k]])),verdict:'static_only',reason:'静态通过，未做浏览器功能验证'})}))
 return {...q,delivery:d}
}
function ownerEvent(app,q,overrides={}) {
 const {delivery:d}=q
 const decision={acceptanceKind:'owner-business',reviewer:'Owner',sourceMessageId:'synthetic-owner-confirmation',
  deliveries:[{runId:q.run,taskId:q.task,deliveryId:d.deliveryId,outputVersion:d.outputVersion,artifactSha256:d.artifactSha256,sourceEventId:d.sourceEventId}],...overrides}
 return app.taskGraph.recordEvent({eventId:'accept-'+q.run,runId:q.run,taskId:q.task,type:'accepted',source:'owner-confirmation',
  summary:'本人明确验收此版本并授权归档；不代表 DSH 做了功能测试',outputVersion:d.outputVersion,decision:JSON.stringify(decision)})
}
test('owner confirmation archives only exact current ordinary delivery through the real tear endpoint, keeping original DSH findings',async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'raya-owner-archive-')),state=path.join(tmp,'archived.json')
 const docsRoot=path.join(tmp,'docs');fs.mkdirSync(path.join(docsRoot,'02-Agent'),{recursive:true});fs.mkdirSync(path.join(tmp,'tasks'))
 let fail=false
 const cfg={port:0,host:'127.0.0.1',docsRoot,dataDir:path.join(tmp,'data'),apiToken:randomUUID(),
   disableOrchAutoWake:true,disableBrainLocalCli:true,enableWatcher:false,disableWatchers:true,
   controlTowerStateFilePath:state,controlTowerGeminiTasksDir:path.join(tmp,'tasks'),controlTowerAntigravityBrainDirs:[],
   freshWindowConfigDir:path.join(tmp,'never'),controlTowerPersistArchivedFn({operation,defaultPersist}) {
    if(fail&&operation==='read-and-archive')throw new Error('synthetic-write-failure');defaultPersist()
   }}
 let app=createRayaServer(cfg)
 try {
  const own=add(app,'owner'),pending=add(app,'pending'),wrong=add(app,'wrong'),generic=add(app,'generic'),newWork=add(app,'newwork'),stale=add(app,'stale'),protectedQ=add(app,'protected')
  ownerEvent(app,own);ownerEvent(app,wrong,{deliveries:[]});ownerEvent(app,newWork);ownerEvent(app,stale);ownerEvent(app,protectedQ)
  app.taskGraph.recordEvent({runId:generic.run,taskId:generic.task,type:'accepted',source:'Owner',outputVersion:generic.delivery.outputVersion})
  app.taskGraph.recordEvent({runId:newWork.run,taskId:newWork.task,type:'started',source:'control-tower'})
  app.taskGraph.recordEvent({runId:stale.run,taskId:stale.task,type:'delivered',source:'control-tower-lifecycle'})
  app.store.db.exec('CREATE TABLE ct_receipt_flow_cases_v1 (case_id TEXT PRIMARY KEY, root_run_id TEXT UNIQUE NOT NULL, workspace_id TEXT NOT NULL, policy TEXT NOT NULL);CREATE TABLE ct_receipt_flow_obs_v1(seq INTEGER,case_id TEXT,event_id TEXT,run_id TEXT,task_id TEXT,fact TEXT);')
  app.store.db.prepare('INSERT INTO ct_receipt_flow_cases_v1 VALUES(?,?,?,?)').run('safe-test',protectedQ.run,'02','{}');app.controlTower.receiptFlowJournal.enabled=true
  let origin='http://127.0.0.1:'+(await app.listen()).port
  const read=async()=> (await (await fetch(origin+'/api/v6/control-tower/runs?includeArchived=1')).json()).runs
  const get=async q=>(await read()).find(r=>r.id===q.run)
  const post=async q=>await (await fetch(origin+'/api/v6/control-tower/runs/'+q.run+'/tear',{method:'POST',headers:{origin}})).json()
  for (const q of [pending,wrong,generic,newWork,stale])assert.equal((await post(q)).code,'LOCAL_RECEIPT_REVIEW_REQUIRED',q.run)
  assert.equal((await post(protectedQ)).code,'FLOW_ARCHIVE_AUTHORITY_REQUIRED')
  let r=await get(own)
  assert.equal(r.receiptFlow.businessAcceptance,'accepted');assert.equal(r.receiptFlow.required.passed,0)
  assert.equal(r.receiptFlow.technicalCloseout,null)
  assert.equal(r.receiptFlow.nodes.filter(n=>n.phase==='review_static_only').length,1)
  assert.equal(r.receiptFlow.nodes.find(n=>n.phase==='delivered_pending_review').disposition,'owner_accepted')
  assert.equal(r.receiptFlow.nodes.find(n=>n.phase==='business_accepted').actor,'Owner')
  assert.equal((await fetch(origin+'/api/v6/control-tower/runs/'+own.run+'/tear',{method:'POST'})).status,403)
  fail=true;assert.equal((await post(own)).code,'archive_persist_failed');fail=false
  assert.equal((await get(own)).archived,false);assert.equal(fs.existsSync(state),false)
  const facts=app.controlTower.localReceiptV2.facts(own.run)
  const probe=process.env.RAYA_TEST_OWNER_DESKTOP_PROBE
  async function realDesktop(phase){const{stdout}=await promisify(execFile)(probe,[origin+'/',phase],{timeout:30000});assert.match(stdout,/actual wall DOM/);console.log(stdout.trim())}
  if(probe)await realDesktop('click');else assert.equal((await post(own)).readConfirmed,true)
  assert.equal((await post(own)).idempotent,true)
  r=await get(own);assert.equal(r.archived,true);assert.equal(r.receiptFlow.readState,'read');assert.equal(r.statusLabel,'本人验收通过 · 已查阅归档')
  assert.deepEqual(app.controlTower.localReceiptV2.facts(own.run),facts,'no fabricated/rewritten DSH facts')
  const disk=JSON.parse(fs.readFileSync(state));assert.deepEqual(disk.archivedIds,[own.run]);assert.equal(disk.localReadArchives[0].acceptanceKind,'owner-business')
  await app.close();app=createRayaServer(cfg);origin='http://127.0.0.1:'+(await app.listen()).port
  if(probe)await realDesktop('read')
  r=await get(own);assert.equal(r.receiptFlow.businessAcceptance,'accepted');assert.equal(r.receiptFlow.readState,'read')
  for(const q of [pending,wrong,generic,newWork,stale,protectedQ])assert.equal((await get(q)).archived,false)
 }finally{await app.close();fs.rmSync(tmp,{recursive:true,force:true})}
})
