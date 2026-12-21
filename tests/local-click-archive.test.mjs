import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import vm from 'node:vm'
import {createHash,randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createRayaServer} from '../src/server.mjs'
function add(app,key,verdict) {
 const g=app.taskGraph,j=app.controlTower.localReceiptV2
 const q={root:'run-'+key,run:'run-'+key,task:'task-'+key,session:'synthetic-'+key,workspace:'02',worker:'Gemini',criteria:'fixture'}
 g.submitPlan({workspaceId:q.workspace,tasks:[{id:q.task,title:q.task,assignee:q.worker}]})
 g.startOrDispatchRun({runId:q.run,taskId:q.task,sessionRef:q.session,agent:q.worker})
 g.recordEvent({eventId:'start-'+key,runId:q.run,taskId:q.task,type:'started',source:'control-tower'})
 g._inTransaction(()=>j.register({...q,startEvent:'start-'+key}))
 g.recordEvent({eventId:'deliver-'+key,runId:q.run,taskId:q.task,type:'delivered',source:'control-tower-lifecycle'})
 const artifactSha256=createHash('sha256').update(key).digest('hex')
 const a=j.attempt(q.run)
 const delivery=j.delivery(a,'deliver-'+key,{outputVersion:'sha256:'+artifactSha256,artifactSha256,
  deliveryId:'delivery-'+key,nativeSid:'sidebar.conversation.c_'+key,nativeReceiptId:'receive-'+key})
 assert.ok(delivery)
 if(verdict){
  const review=j.assign(a,{reviewer:'DSH',delivery}), sid='dsh-fixture-'+key
  assert.ok(review.started(sid))
  const fields=['taskId','runId','assignmentId','deliveryId','outputVersion','criteriaSha256']
  const reply=JSON.stringify({...Object.fromEntries(fields.map(k=>[k,review.binding[k]])),verdict,reason:verdict==='pass'?null:'fixture exception'})
  assert.ok(review.conclude({sid,stopReason:'end_turn',currentArtifactSha256:artifactSha256,reply}))
 }
 return q.run
}
test('ordinary existing local desktop click records read and archive together; exact delivery, failure rollback, restart, independent protected policy',async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'raya-click-archive-'));
 const state=path.join(tmp,'archived.json'),token=randomUUID(), docsRoot=path.join(tmp,'docs')
 for(const dir of [docsRoot,path.join(docsRoot,'02-Agent'),path.join(tmp,'tasks')])fs.mkdirSync(dir,{recursive:true})
 let fail=false
 const cfg={port:0,host:'127.0.0.1',docsRoot,dataDir:path.join(tmp,'data'),apiToken:token,
   disableOrchAutoWake:true,disableBrainLocalCli:true,enableWatcher:false,disableWatchers:true,
   controlTowerStateFilePath:state,controlTowerGeminiTasksDir:path.join(tmp,'tasks'),controlTowerAntigravityBrainDirs:[],
   freshWindowConfigDir:path.join(tmp,'never'),controlTowerPersistArchivedFn({operation,defaultPersist}) {
      if (fail && operation==='read-and-archive') throw new Error('synthetic-write-failure')
      defaultPersist()
   }}
 let app=createRayaServer(cfg)
 try{
  const ok=add(app,'pass','pass'), pending=add(app,'pending'), returned=add(app,'returned','return')
  const protectedId=add(app,'protected','pass')
  // Persist a synthetic protected membership in the same tables the real guard reads.
  app.store.db.exec('CREATE TABLE ct_receipt_flow_cases_v1 (case_id TEXT PRIMARY KEY, root_run_id TEXT UNIQUE NOT NULL, workspace_id TEXT NOT NULL, policy TEXT NOT NULL);CREATE TABLE ct_receipt_flow_obs_v1(seq INTEGER,case_id TEXT,event_id TEXT,run_id TEXT,task_id TEXT,fact TEXT);')
  app.store.db.prepare('INSERT INTO ct_receipt_flow_cases_v1 VALUES(?,?,?,?)').run('safe-test',protectedId,'02','{}')
  app.controlTower.receiptFlowJournal.enabled=true
  const {port}=await app.listen()
  let origin='http://127.0.0.1:'+port
  const post=(id,opts={})=>fetch(origin+'/api/v6/control-tower/runs/'+id+'/tear',{method:'POST',headers:{origin,...opts}})
  const read=async()=> (await (await fetch(origin+'/api/v6/control-tower/runs?includeArchived=1')).json()).runs
  const get=async(id)=>(await read()).find(r=>r.id===id)
  let q=await get(ok)
  assert.equal(q.receiptFlow.readState,'awaiting_read')
  assert.equal((await fetch(origin+'/api/v6/control-tower/runs/'+ok+'/tear',{method:'POST'})).status,403)
  for (const [id,reason] of [[pending,'LOCAL_RECEIPT_REVIEW_REQUIRED'],[returned,'LOCAL_RECEIPT_REVIEW_REQUIRED'],[protectedId,'FLOW_ARCHIVE_AUTHORITY_REQUIRED']])
    assert.equal((await (await post(id)).json()).code,reason)
  const before=app.store.db.prepare('SELECT count(*) n FROM ct_events').get().n
  fail=true;assert.equal((await post(ok)).status,500);fail=false
  assert.equal(fs.existsSync(state),false);assert.equal((await get(ok)).receiptFlow.readState,'awaiting_read')
  const probe = process.env.RAYA_TEST_DESKTOP_PROBE
  async function realDesktop(phase) {
    const {stdout}=await promisify(execFile)(probe,[origin+'/',phase],{timeout:30000})
    assert.match(stdout,/actual wall DOM/); console.log(stdout.trim())
  }
  if(probe)await realDesktop('click')
  else assert.equal((await (await post(ok)).json()).readConfirmed,true)
  assert.equal((await (await post(ok)).json()).idempotent,true)
  assert.equal(app.store.db.prepare('SELECT count(*) n FROM ct_events').get().n,before)
  const disk=JSON.parse(fs.readFileSync(state,'utf8'))
  assert.equal(disk.localReadArchives.length,1)
  assert.deepEqual(disk.archivedIds,[ok])
  assert.equal(disk.localReadArchives[0].reviewEventIds[0],q.receiptFlow.technicalCloseout.sourceEventIds[0])
  q=await get(ok);assert.equal(q.archived,true);assert.equal(q.receiptFlow.readState,'read');assert.equal(q.receiptFlow.businessAcceptance,'pending')
  assert.equal(q.receiptFlow.nodes.find(n=>n.phase==='review_passed').actor,'DSH')
  const wall=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8')
  const getArchivedRuns=wall.match(/      function getArchivedRuns\([\s\S]*?\n      }/)[0]
  assert.deepEqual([...vm.runInNewContext(getArchivedRuns+';getArchivedRuns().map(r=>r.id)',{state:{runs:await read()}})],[ok])
  await app.close();app=createRayaServer(cfg)
  const reopened=await app.listen();origin='http://127.0.0.1:'+reopened.port
  if(probe)await realDesktop('read')
  q=await get(ok);assert.equal(q.archived,true);assert.equal(q.receiptFlow.readState,'read')
  assert.equal((await get(protectedId)).archived,false)
 }finally{await app.close();fs.rmSync(tmp,{recursive:true,force:true})}
})
