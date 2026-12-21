// Ordinary Raya receipts. Server-produced view only; never enrolls in or bypasses
// the separately authorized signed journal. No public verdict writer.
import {createHash,randomUUID} from 'node:crypto'
const sha=(x)=>createHash('sha256').update(x).digest('hex')
const code=(c)=>Object.assign(new Error(c),{code:c})
const okId=x=>typeof x==='string'&&/^[a-z0-9][a-z0-9._:@-]{0,220}$/i.test(x)
const labels={queued:'待接单',developing:'正在开发',delivered_pending_review:'已交付 · 待验收',
 testing:'正在验收',returned:'已退回 · 待返工',technical_complete:'技术通过 · 待查收',
 delivery_unverified:'已回传 · 待确认交付',legacy_returned:'原流程已退回',legacy_accepted:'原流程已验收',waiting_approval:'等待审批',blocked:'阻塞 · 待处理',interrupted:'本轮中断 · 未交付',intake_unverified:'原生连接待确认'}
const safeString=x=>typeof x==='string'&&x.trim().length>0&&Buffer.byteLength(x)<=128*1024
const technicalVerdict=f=>f.phase==='review_passed'||f.phase==='review_returned'
const reviewResult=f=>technicalVerdict(f)||f.phase==='review_static_only'
const reviewFailureStages=new Set(['launcher','initialize','session_setup','profile_check','prompt','terminal','unknown'])
const reviewFailureCodes=new Set(['RECEIPT_REVIEW_PROMPT_REQUIRED','RECEIPT_REVIEW_TOOL_NOT_ALLOWED',
 'RECEIPT_REVIEW_PERMISSION_NOT_ALLOWED','RECEIPT_REVIEW_ASSIGNMENT_EXPIRED','RECEIPT_REVIEW_REPLY_TOO_LONG',
 'RECEIPT_REVIEW_REQUIRES_OWN_SESSION','RECEIPT_REVIEW_SESSION_NOT_PROVIDED','RECEIPT_REVIEW_NO_SCOPED_POLICY',
 'RECEIPT_REVIEW_MODEL_NOT_AVAILABLE','RECEIPT_REVIEW_INCOMPLETE','RECEIPT_REVIEW_UNBOUND_VERDICT',
 'ACP_PROVIDER_REJECTED','ACP_AUTHENTICATION_ERROR','ACP_PROCESS_EXITED','ACP_CONNECTION_ERROR']);
const positiveRetry=x=>x?.disposition==='not_sent'||x?.disposition==='provider_terminal'
const actorFor=x=>['DSH','Gemini','Codex','Antigravity','WorkBuddy'].includes(x)
const enabledEntry='local-receipt-v2'

export class LocalReceiptV2 {
 #live=new Map()
 constructor({db,graph,emit=()=>{},clock=Date.now,liveApprovalsFor=()=>[]}){
  this.db=db;this.graph=graph;this.emit=emit;this.clock=clock;this.liveApprovalsFor=liveApprovalsFor
  db.exec(`CREATE TABLE IF NOT EXISTS ct_local_receipt_v2(
   seq INTEGER PRIMARY KEY, root TEXT NOT NULL, run TEXT UNIQUE NOT NULL, task TEXT NOT NULL,
   session TEXT NOT NULL, workspace TEXT NOT NULL, worker TEXT NOT NULL, criteria TEXT NOT NULL,
   work_item TEXT NOT NULL,
   auto_review INTEGER NOT NULL, start_event TEXT NOT NULL, parent_cause TEXT, rework_sid TEXT);
   CREATE TABLE IF NOT EXISTS ct_local_receipt_v2_facts(
   seq INTEGER PRIMARY KEY, run TEXT NOT NULL, event TEXT UNIQUE NOT NULL, phase TEXT NOT NULL, body TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS ct_local_receipt_v2_by_root ON ct_local_receipt_v2(root,seq);
   CREATE INDEX IF NOT EXISTS ct_local_receipt_v2_facts_by_run ON ct_local_receipt_v2_facts(run,seq);`)
 }
 root(id){return this.db.prepare('SELECT * FROM ct_local_receipt_v2 WHERE root=? AND run=root').get(id)||null}
 ownsSession(session){return !!this.db.prepare('SELECT 1 FROM ct_local_receipt_v2 WHERE session=? LIMIT 1').get(session)}
 liveApproval(ap,waiter){
  if(!ap||ap.kind!=='approval'||ap.status!=='pending'||waiter?.sessionId!==ap.session_id)return false
  const a=this.attempt(waiter.runId)
  if(a?.session!==waiter.sessionId||a.task!==waiter.taskId||a.workspace!==ap.workspace_id||!this.current(a))return false
  const state=this.db.prepare("SELECT json_extract(state_json,'$.phase') AS phase,json_extract(state_json,'$.dispatchId') AS dispatch,json_extract(state_json,'$.requiresAction.approval') AS approvals FROM sessions WHERE id=?").get(a.session)
  return ['running','waiting_approval'].includes(state?.phase)&&Number(state.approvals)>0&&state.dispatch===waiter.dispatchId
 }
 assignedTask(task){
  return this.db.prepare('SELECT r.run FROM ct_local_receipt_v2 r JOIN ct_tasks t ON t.id=r.task AND t.current_run_id=r.run WHERE r.task=?').get(task)?.run||null
 }
 attempt(id){return this.db.prepare('SELECT * FROM ct_local_receipt_v2 WHERE run=?').get(id)||null}
 latest(root,lane){return this.db.prepare('SELECT * FROM ct_local_receipt_v2 WHERE root=? AND work_item=? ORDER BY seq DESC LIMIT 1').get(root,lane)||null}
 facts(run){return this.db.prepare('SELECT body FROM ct_local_receipt_v2_facts WHERE run=? ORDER BY seq').all(run).map(x=>JSON.parse(x.body))}
 dispatchMarks(run){
  const a=this.attempt(run)
  if(!this.current(a))return []
  // Include simultaneous siblings whose terminal callback may already have run.
  return this.db.prepare(`SELECT a.root,a.run,json_extract(f.body,'$.time') AS time
    FROM ct_local_receipt_v2 a JOIN ct_local_receipt_v2_facts f ON f.run=a.run
    JOIN ct_events start ON start.event_id=?
    WHERE a.workspace=? AND a.worker='Gemini' AND f.phase='native_acknowledged'
      AND json_extract(f.body,'$.time')>=start.created_at`).all(a.start_event,a.workspace)
 }
 current(a){if(!a||this.latest(a.root,a.work_item)?.run!==a.run)return false
  const r=this.db.prepare('SELECT r.*,t.current_run_id,t.workspace_id FROM ct_runs r JOIN ct_tasks t ON t.id=r.task_id WHERE r.id=?').get(a.run)
  return !!r&&r.task_id===a.task&&r.session_ref===a.session&&r.workspace_id===a.workspace&&
   r.current_run_id===r.id&&!r.superseded_by_run_id&&r.status!=='cancelled'
 }
 deliveryCurrent(a,d){
  if(!d||!this.current(a))return false
  const last=this.db.prepare("SELECT event_id,type,source FROM ct_events WHERE run_id=? AND type IN ('delivered','failed','cancelled','started','reopened') ORDER BY rowid DESC LIMIT 1").get(a.run)
  return last?.event_id===d.sourceEventId&&last.type==='delivered'&&last.source==='control-tower-lifecycle'
 }
 source(id,a,type,source){
  const e=this.db.prepare('SELECT * FROM ct_events WHERE event_id=?').get(id)
  return e&&e.run_id===a.run&&e.task_id===a.task&&e.type===type&&e.source===source?e:null
 }
 #record(a,event,phase,fields={}){
  const f={phase,eventId:event,runId:a.run,taskId:a.task,attemptId:'attempt-'+a.run,workItemId:a.work_item,
   time:new Date(this.clock()).toISOString(),...fields}
  this.db.prepare('INSERT INTO ct_local_receipt_v2_facts(run,event,phase,body) VALUES(?,?,?,?)')
    .run(a.run,event,phase,JSON.stringify(f));return f
 }
 #change(a,f){if(f&&!this.db.isTransaction)this.emit('controlTower.updated',{reason:'local_receipt_'+f.phase,
  runId:a.root,workspaceId:a.workspace,eventId:f.eventId});return f}
 currentAcpVersion(runId,taskId){
  const a=this.attempt(runId)
  if(a?.worker!=='DSH'||a.task!==taskId||!this.current(a))return null
  const d=this.facts(runId).find(f=>f.phase==='delivered_pending_review')
  return d?.deliveryId==='acp-output:'+runId&&this.deliveryCurrent(a,d)?d.outputVersion:null
 }
 returnFor(root,event){
  if(!okId(event))return null
  const row=this.db.prepare("SELECT run FROM ct_local_receipt_v2_facts WHERE event=? AND phase IN ('review_returned','execution_failed')").get(event)
  const a=row&&this.attempt(row.run);if(a?.root!==root||!this.current(a))return null
  const f=this.facts(a.run),verdict=f.findLast(x=>x.phase==='review_returned'||x.phase==='review_passed')
  // Only a pre-send rejection on an already bound continuation may be
  // continued. No timeout, ambiguous exit 18, or post-ACK failure qualifies.
  const last=f.at(-1)
  if(last?.phase==='execution_failed'&&last.eventId===event&&a.worker==='Gemini'&&
     a.parent_cause&&a.rework_sid&&f.length===2&&f[0].phase==='dispatch_requested'&&
     /^sidebar\.conversation\.c_[a-z0-9_-]+$/i.test(a.rework_sid)){
   const failure=this.source(event.slice('lrv2:end:'.length),a,'failed','control-tower-lifecycle')
   const expected='GeminiDock 退出码 18：派发失败（退出码 18）：原会话 '+a.rework_sid+' 仍在运行中，无法追问，请改用新派'
   const selection='GeminiDock 退出码 14：派发失败（退出码 14）：原会话后台选择失败；未发送，请改用新派'
   if(failure?.summary===last.reason&&[expected,selection].includes(last.reason)&&
      this.db.prepare("SELECT status FROM ct_runs WHERE id=?").get(a.run)?.status==='failed')
     return {attempt:a,verdict:last,nativeSid:a.rework_sid,unsent:true}
  }
  return verdict?.phase==='review_returned'&&verdict.eventId===event?{attempt:a,verdict,
   nativeSid:f.find(x=>x.phase==='native_acknowledged'||x.phase==='delivered_pending_review')?.nativeSid||null}:null
 }
 register({root,run,task,session,workspace,worker,criteria,autoReview=false,startEvent,parentCause=null,reworkSid=null,
            startSource='control-tower'}){
  const a={root,run,task,session,workspace,worker}
  if(!this.db.isTransaction||![root,run,task,session,workspace,startEvent].every(okId)||
     !actorFor(worker)||!safeString(criteria)||!['control-tower','control-tower-followup'].includes(startSource)||
     !this.source(startEvent,a,'started',startSource))throw code('RECEIPT_V2_START_UNBOUND')
  const existing=this.root(root), prior=parentCause?this.returnFor(root,parentCause):null
  if(root===run?(existing||parentCause||reworkSid):!existing||existing.workspace!==workspace||
     (parentCause&&(!prior||prior.nativeSid!==reworkSid||prior.attempt.worker!==worker)))
   throw code('RECEIPT_V2_RETURN_UNBOUND')
  a.work_item=prior?.attempt.work_item||run
  this.db.prepare('INSERT INTO ct_local_receipt_v2(root,run,task,session,workspace,worker,criteria,work_item,auto_review,start_event,parent_cause,rework_sid) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
   .run(root,run,task,session,workspace,worker,criteria,a.work_item,Number(autoReview),startEvent,parentCause,reworkSid)
  if(!this.current(a))throw code('RECEIPT_V2_START_UNBOUND')
  this.#record(a,'lrv2:dispatch:'+startEvent,'dispatch_requested',{reworkOfEventId:parentCause,sourceEventId:startEvent,actor:'Raya'})
 }
 validNative(a,witness){
  return a.worker==='Gemini'&&okId(witness?.nativeReceiptId)&&
    /^sidebar\.conversation\.c_[a-z0-9_-]+$/i.test(witness.nativeSid||'')&&
    (!a.rework_sid||a.rework_sid===witness.nativeSid)
 }
 native(a,witness){
  if(!this.current(a)||!this.validNative(a,witness))return null
  const f=this.graph._inTransaction(()=>{
   const facts=this.facts(a.run)
   if(facts.some(x=>['delivery_unverified','delivered_pending_review','execution_failed','execution_interrupted'].includes(x.phase)))return null
   const old=facts.find(x=>x.phase==='native_acknowledged')
   if(old)return old.nativeReceiptId===witness.nativeReceiptId&&old.nativeSid===witness.nativeSid?old:null
   return this.#record(a,'lrv2:ack:'+a.run,'native_acknowledged',{actor:a.worker,...witness})
  });return this.#change(a,f)
 }
 nativeAcp(a,sid){
  if(!this.current(a)||a.worker!=='DSH'||!okId(sid))return null
  const f=this.graph._inTransaction(()=>{
   const facts=this.facts(a.run)
   if(facts.some(x=>['delivery_unverified','delivered_pending_review','execution_failed','execution_interrupted'].includes(x.phase)))return null
   const old=facts.find(x=>x.phase==='native_acknowledged')
   if(old)return old.nativeSid===sid?old:null
   return this.#record(a,'lrv2:ack:'+a.run,'native_acknowledged',{actor:a.worker,nativeSid:sid,nativeReceiptId:'acp:'+sid})
  });return this.#change(a,f)
 }
 // Only a native end_turn callback on the accepted ACP session can bind
 // its final text to this execution. Review remains a separate decision.
 acpWitness(a,terminal,summary){
  if(a.worker!=='DSH'||!this.current(a)||!safeString(terminal?.text)||terminal.text!==summary)return null
  const ack=this.facts(a.run).find(n=>n.phase==='native_acknowledged')
  if(!ack||ack.nativeSid!==terminal.sid||ack.nativeReceiptId!=='acp:'+terminal.sid)return null
  const artifactSha256=sha(summary)
  return {nativeSid:ack.nativeSid,nativeReceiptId:ack.nativeReceiptId,artifactSha256,
    outputVersion:'sha256:'+artifactSha256,deliveryId:'acp-output:'+a.run,acpText:summary}
 }
 delivery(a,sourceEvent,witness,report='',{reconciles=null,guardId=null,heldSha=null}={}){
  // A public decision/display label never establishes this private delivery.
  if(!this.current(a)||!this.source(sourceEvent,a,'delivered','control-tower-lifecycle'))return null
  const f=this.graph._inTransaction(()=>{
   const events=this.facts(a.run)
   const held=events.find(x=>x.phase==='delivery_unverified')
   const ack=events.find(x=>x.phase==='native_acknowledged')
   if(events.some(x=>['delivered_pending_review','execution_failed','execution_interrupted'].includes(x.phase)) ||
      !this.deliveryCurrent(a,{sourceEventId:sourceEvent}))return null
   if(reconciles){
    if(!witness||held?.eventId!==reconciles||held.sourceEventId!==sourceEvent||events.at(-1)!==held||
       !ack||!guardId||(held.guardId && held.guardId!==guardId)||
       (held.heldSha && held.heldSha!==witness.artifactSha256))return null
   }else if(held)return null
   if(witness){
    if(!/^sha256:[a-f0-9]{64}$/.test(witness.outputVersion||'')||
      witness.artifactSha256!==witness.outputVersion.slice(7)||!okId(witness.deliveryId)||
      !(this.validNative(a,witness)||(a.worker==='DSH'&&ack&&safeString(witness.acpText)&&
        witness.deliveryId==='acp-output:'+a.run&&sha(witness.acpText)===witness.artifactSha256))||
      (ack&&(ack.nativeSid!==witness.nativeSid||ack.nativeReceiptId!==witness.nativeReceiptId)))return null
    // A fast terminal artifact proves delivery only. Do not manufacture an earlier ACK.
   }
   return this.#record(a,(reconciles?'lrv2:reconciled:':'lrv2:delivery:')+sourceEvent,witness?'delivered_pending_review':'delivery_unverified',{
    ...(guardId?{guardId}:{}),...(reconciles?{reconciles}:{}),...(heldSha?{heldSha}:{}),
    actor:a.worker,sourceEventId:sourceEvent,...(!witness?{report:String(report||'').slice(0,650)}:{}),
    ...(a.worker==='DSH'&&witness?{report:witness.acpText.slice(0,650)}:{}),
    ...(witness?{deliveryId:witness.deliveryId,outputVersion:witness.outputVersion,artifactSha256:witness.artifactSha256,nativeSid:witness.nativeSid,nativeReceiptId:witness.nativeReceiptId,
      ...(Number.isSafeInteger(witness.verifiedProviderPid)&&witness.verifiedProviderPid>0?{verifiedProviderPid:witness.verifiedProviderPid}:{})}:{})})
  });return this.#change(a,f)
 }
 interruption(a,sourceEvent,type,reason){
  if(!a||this.latest(a.root,a.work_item)?.run!==a.run||
    !['failed','cancelled'].includes(type)||!this.source(sourceEvent,a,type,'control-tower-lifecycle'))return null
  const f=this.graph._inTransaction(()=>this.#record(a,'lrv2:end:'+sourceEvent,
   type==='failed'?'execution_failed':'execution_interrupted',{actor:a.worker,reason:String(reason||'').slice(0,500)}))
  return this.#change(a,f)
 }
 // Only in-process bridge gets closures; HTTP has no endpoint for either.
 // New assignment revokes previous generation without deleting old history.
 retryTarget(runId,assignmentId,{replaceUnknown=false}={}){
  if(!okId(runId)||!okId(assignmentId)||this.#live.has(runId))return null
  const a=this.attempt(runId)
  if(!this.current(a)||a.worker!=='Gemini'||a.auto_review!==1||
     this.db.prepare('SELECT status FROM ct_runs WHERE id=?').get(runId)?.status!=='delivered')return null
  const fs=this.facts(runId), prior=fs.findLast(f=>f.phase==='review_assigned')
  const delivery=fs.find(f=>f.phase==='delivered_pending_review')
  const failure=fs.find(f=>f.phase==='review_attempt_issue'&&f.assignmentId===assignmentId)
  if(prior?.assignmentId!==assignmentId||prior.actor!=='DSH'||fs.some(reviewResult)||
     fs.filter(f=>f.phase==='review_assigned').length>=3||
     (replaceUnknown?(positiveRetry(failure)):
       (!positiveRetry(failure)||!Number.isSafeInteger(delivery?.verifiedProviderPid)||delivery.verifiedProviderPid<=0))||
     !this.deliveryCurrent(a,delivery)||
     ['deliveryId','outputVersion','artifactSha256'].some(k=>!delivery[k]||delivery[k]!==prior[k]||(failure&&delivery[k]!==failure[k]))||
     prior.criteriaSha256!==sha(a.criteria)||(failure&&failure.criteriaSha256!==prior.criteriaSha256))return null
  return {attempt:a,delivery}
 }
 assign(a,{reviewer,delivery,retryAssignmentId=null,replaceUnknown=false}={}){
  if(!this.current(a)||!actorFor(reviewer)||reviewer===a.worker||
     !delivery?.outputVersion||!delivery.artifactSha256||!delivery.deliveryId)return null
  const continued=this.graph._inTransaction(()=>{
   const fs=this.facts(a.run)
   const current=fs.find(x=>x.phase==='delivered_pending_review')
   const prior=fs.findLast(x=>x.phase==='review_assigned')
   if(current?.eventId!==delivery.eventId||current.outputVersion!==delivery.outputVersion||
     fs.some(reviewResult)||
     (prior?(!retryAssignmentId||reviewer!=='DSH'||!this.retryTarget(a.run,retryAssignmentId,{replaceUnknown})):(retryAssignmentId!==null||replaceUnknown)))return null
   const assignmentId='lrv2:review:'+randomUUID()
   return this.#record(a,assignmentId,'review_assigned',{assignmentId,actor:reviewer,
    deliveryId:delivery.deliveryId,outputVersion:delivery.outputVersion,artifactSha256:delivery.artifactSha256,
    criteriaSha256:sha(a.criteria),...(retryAssignmentId?(replaceUnknown?{replacesUnknownAssignmentId:retryAssignmentId}:{retryOfAssignmentId:retryAssignmentId}):{})})
  })
  if(!continued)return null
  const permission=Object.freeze({});this.#live.set(a.run,permission)
  const gate=()=>{
   if(!this.current(a)||this.#live.get(a.run)!==permission)return null
   const f=this.facts(a.run), active=f.findLast(k=>k.phase==='review_assigned')
   const current=f.find(k=>k.phase==='delivered_pending_review')
   if(active?.assignmentId!==continued.assignmentId||current?.eventId!==delivery.eventId||
      !this.deliveryCurrent(a,delivery)||f.some(x=>x.phase==='review_attempt_issue'&&x.assignmentId===continued.assignmentId))return null
   return f
  }
  const bind={...continued,runId:a.run,taskId:a.task,sourceEventId:delivery.sourceEventId}
  const redact=()=>{
   if(this.#live.get(a.run)!==permission)return
   this.#live.delete(a.run)
   if(!this.facts(a.run).some(x=>x.assignmentId===continued.assignmentId&&reviewResult(x)))
    this.emit('controlTower.updated',{reason:'local_receipt_review_connection_unknown',runId:a.root,workspaceId:a.workspace})
  }
  return Object.freeze({binding:Object.freeze(bind),abort:redact,
   failure:({stage,disposition,code:failureCode}={})=>{
    if(!reviewFailureStages.has(stage)||!['not_sent','provider_terminal','unknown'].includes(disposition)||
       (disposition==='provider_terminal'&&stage!=='terminal')||
       (disposition==='not_sent'&&!['launcher','initialize','session_setup','profile_check'].includes(stage)))return false
    const failed=this.graph._inTransaction(()=>{
     const fs=gate()
     if(!fs||fs.some(x=>reviewResult(x)&&x.assignmentId===continued.assignmentId)||
        disposition==='not_sent'&&fs.some(x=>x.phase==='review_started'&&x.assignmentId===continued.assignmentId))return null
     return this.#record(a,continued.assignmentId+':issue','review_attempt_issue',{actor:reviewer,
      assignmentId:continued.assignmentId,stage,disposition,...(reviewFailureCodes.has(failureCode)?{failureCode}:{}),deliveryId:delivery.deliveryId,outputVersion:delivery.outputVersion,
      artifactSha256:delivery.artifactSha256,criteriaSha256:continued.criteriaSha256})
    });this.#change(a,failed);return !!failed
   },
   started:sid=>{
    if(!okId(sid)||!gate())return false
    const f=this.graph._inTransaction(()=>{
     const fs=gate();if(!fs)return null
     const prev=fs.find(x=>x.phase==='review_started'&&x.assignmentId===continued.assignmentId)
     if(prev)return prev.reviewerSid===sid?prev:null
     return this.#record(a,continued.assignmentId+':start','review_started',{
      assignmentId:continued.assignmentId,actor:reviewer,reviewerSid:sid,
      deliveryId:delivery.deliveryId,outputVersion:delivery.outputVersion})
    });this.#change(a,f);return !!f
   },conclude:({sid,stopReason,reply,currentArtifactSha256}={})=>{
    if(!okId(sid)||stopReason!=='end_turn'||!safeString(reply)||Buffer.byteLength(reply)>16*1024||
       currentArtifactSha256!==delivery.artifactSha256)return false
    let v;try{v=JSON.parse(reply)}catch{return false}
    const fields=['taskId','runId','assignmentId','deliveryId','outputVersion','criteriaSha256','verdict','reason']
    if(!v||Array.isArray(v)||Object.keys(v).length!==fields.length||!fields.every(k=>Object.hasOwn(v,k))||
       !fields.slice(0,6).every(k=>v[k]===bind[k])||
       !(v.verdict==='pass'&&v.reason===null||['return','static_only'].includes(v.verdict)&&
        typeof v.reason==='string'&&v.reason.trim()&&v.reason.length<=400))return false
    const f=this.graph._inTransaction(()=>{
     const fs=gate();if(!fs)return null
     const started=fs.find(x=>x.phase==='review_started'&&x.assignmentId===continued.assignmentId)
     if(started?.reviewerSid!==sid)return null
     const prior=fs.find(x=>reviewResult(x)&&x.assignmentId===continued.assignmentId)
     const phase=v.verdict==='pass'?'review_passed':v.verdict==='return'?'review_returned':'review_static_only'
     if(prior)return prior.phase===phase&&prior.reason===v.reason?prior:null
     if(fs.some(technicalVerdict))return null
     return this.#record(a,continued.assignmentId+':verdict',phase,{assignmentId:continued.assignmentId,
      actor:reviewer,reviewerSid:sid,outputVersion:delivery.outputVersion,deliveryId:delivery.deliveryId,reason:v.reason})
    });this.#change(a,f);return !!f
   }})
 }
 recordMultiBranchCloseout({rootRunId,qaRunId=null,source='qa_branch',commander='',summary='',resolvedRunIds=[]}={}){
  const root=this.root(rootRunId)
  if(!root)return {ok:false,code:'LOCAL_RECEIPT_NOT_FOUND',error:'找不到对应的本地小票。'}
  if(!['qa_branch','local_desktop_owner'].includes(source))
   return {ok:false,code:'LOCAL_CLOSEOUT_INVALID_SOURCE',error:'不支持的收口来源。'}
  const attempts=this.db.prepare('SELECT * FROM ct_local_receipt_v2 WHERE root=? ORDER BY seq').all(rootRunId)
  const activeByLane=new Map(attempts.map(a=>[a.work_item,a]))
  const activeAttempts=[...activeByLane.values()]
  const all=this.db.prepare(`SELECT f.body FROM ct_local_receipt_v2_facts f
    JOIN ct_local_receipt_v2 a ON a.run=f.run WHERE a.root=? ORDER BY f.seq`).all(rootRunId).map(x=>JSON.parse(x.body))
  const resolvedSet=new Set((Array.isArray(resolvedRunIds)?resolvedRunIds:[]).map(x=>String(x||'').trim()).filter(Boolean))
  const isConfirmedFailed=a=>all.some(f=>f.runId===a.run&&f.phase==='execution_failed')
  const deliverables=[]
  for(const a of activeAttempts){
   const fs=all.filter(x=>x.runId===a.run)
   const end=fs.find(x=>x.phase==='execution_failed'||x.phase==='execution_interrupted')
   if(end?.phase==='execution_failed'&&resolvedSet.has(a.run))continue
   if(end?.phase==='execution_failed')
    return {ok:false,code:'UNRESOLVED_FAILURE',error:`分支 ${a.run} 存在未处置故障，不能收口。`}
   if(end?.phase==='execution_interrupted')
    return {ok:false,code:'BRANCH_INTERRUPTED',error:`分支 ${a.run} 已中断未交付，不能收口。`}
   const verdict=fs.find(technicalVerdict)
   if(verdict?.phase==='review_returned')
    return {ok:false,code:'BRANCH_RETURNED',error:`分支 ${a.run} 已被退回，不能收口。`}
   if(this.liveApprovalsFor(a).length>0)
    return {ok:false,code:'PENDING_APPROVAL',error:`分支 ${a.run} 仍有待审批项，不能收口。`}
   const verified=fs.find(x=>x.phase==='delivered_pending_review')
   const unverified=fs.find(x=>x.phase==='delivery_unverified'&&safeString(x.report))
   if(!verified&&!unverified)
    return {ok:false,code:'BRANCH_UNDELIVERED',error:`分支 ${a.run} 尚未完成交付，不能收口。`}
   const hasAutoReviewAssignment=fs.some(x=>x.phase==='review_assigned')
   if(a.auto_review===1&&hasAutoReviewAssignment&&verdict?.phase!=='review_passed')
    return {ok:false,code:'AUTO_REVIEW_REQUIRED',error:`分支 ${a.run} 已分配自动验收，须由自动验收记录通过结论。`}
   deliverables.push({attempt:a,facts:fs,verdict,delivery:verified||unverified,hasVerified:Boolean(verified)})
  }
  if(deliverables.length<1)
   return {ok:false,code:'NO_DELIVERABLE_BRANCH',error:'没有可收口的已交付分支。'}
  let cleanCommander=String(commander||'').trim().slice(0,40)
  let qaAttempt=null
  if(source==='qa_branch'){
   if(!qaRunId||!activeAttempts.some(a=>a.run===qaRunId))
    return {ok:false,code:'INVALID_QA_BRANCH',error:'QA 分支必须属于本票当前活跃分支。'}
   qaAttempt=activeAttempts.find(a=>a.run===qaRunId)
   if(!['DSH','Codex'].includes(qaAttempt.worker))
    return {ok:false,code:'INVALID_QA_WORKER',error:'QA 分支执行者仅限 DSH 或 Codex。'}
   const qaFacts=all.filter(x=>x.runId===qaAttempt.run)
   const qaDelivery=qaFacts.find(x=>x.phase==='delivered_pending_review')
   if(!qaDelivery||!/^sha256:[a-f0-9]{64}$/.test(qaDelivery.outputVersion||'')||qaDelivery.artifactSha256!==qaDelivery.outputVersion.slice(7))
    return {ok:false,code:'QA_DELIVERY_UNVERIFIED',error:'QA 分支缺少有效的已核验交付版本或摘要。'}
   if(isConfirmedFailed(qaAttempt))
    return {ok:false,code:'INVALID_QA_BRANCH',error:'已失败的分支不能作为 QA 验收证据。'}
   const hasIndependentWorker=deliverables.some(d=>d.attempt.worker!==qaAttempt.worker)
   if(!hasIndependentWorker&&!['Antigravity','Codex','Owner'].includes(cleanCommander))
    return {ok:false,code:'COMMANDER_SIGN_OFF_REQUIRED',error:'所有分支均与 QA 同席位，必须显式指定指挥官签收（Antigravity/Codex/Owner）。'}
  }else{
   cleanCommander=cleanCommander||'Owner'
  }
  const cleanSummary=String(summary||'').trim().slice(0,400)
  const actor=source==='local_desktop_owner'?'Owner':qaAttempt.worker
  const written=this.graph._inTransaction(()=>{
   const out=[]
   for(const d of deliverables){
    const a=d.attempt
    if(d.verdict?.phase==='review_passed')continue
    const eventId=`lrv2:closeout:${rootRunId}:${a.run}:verdict`
    const exists=this.db.prepare('SELECT 1 FROM ct_local_receipt_v2_facts WHERE event=?').get(eventId)
    if(exists)continue
    const delivery=d.delivery
    const f=this.#record(a,eventId,'review_passed',{
     actor,
     closeoutSource:source,
     qaRunId:qaRunId||null,
     commander:cleanCommander,
     summary:cleanSummary,
     deliveryId:delivery.deliveryId||`unverified:${a.run}`,
     outputVersion:delivery.outputVersion||`report:${sha(delivery.report||a.run)}`,
     reason:null,
    })
    out.push(f)
   }
   return out
  })
  if(written.length>0&&!this.db.isTransaction){
   this.emit('controlTower.updated',{reason:'local_receipt_closeout',runId:rootRunId,workspaceId:root.workspace,passedCount:deliverables.length})
  }
  return {ok:true,runId:rootRunId,passedCount:deliverables.length,writtenCount:written.length,qaRunId:qaRunId||null,commander:cleanCommander,headerPhase:'technical_complete'}
 }
 project(run){
  const root=this.root(run.id);if(!root||run.receiptFlow)return run
  const attempts=this.db.prepare('SELECT * FROM ct_local_receipt_v2 WHERE root=? ORDER BY seq').all(run.id)
  const all=this.db.prepare(`SELECT f.body FROM ct_local_receipt_v2_facts f
    JOIN ct_local_receipt_v2 a ON a.run=f.run WHERE a.root=? ORDER BY f.seq`).all(run.id).map(x=>JSON.parse(x.body))
  const withWaits=!!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ct_unsent_wait'").get()
  const detached=new Set(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ct_readonly_pending'").get()?
    this.db.prepare('SELECT run FROM ct_readonly_pending WHERE detached=1').all().map(x=>x.run):[])
  const resolvedFailedMap=new Map()
  for(const n of (run.nodes||[])){
   if(n&&n.runId&&n.status==='failed'&&n.eventType==='failed'&&(n.resolvedStatus==='ignored'||n.resolvedStatus==='healed')){
    resolvedFailedMap.set(n.runId,{status:n.resolvedStatus,reason:String(n.resolvedReason||'')})
   }
  }
  const activeByLane=new Map(attempts.map(a=>[a.work_item,a]))
  const known=new Set(attempts.map(a=>a.run))
  const unknownBranches=(run.nodes||[]).filter(n=>n.runId&&!known.has(n.runId)&&['started','delivered','failed'].includes(n.eventType))
  const states=new Map([...activeByLane.values()].map(a=>{
   const now=all.filter(x=>x.runId===a.run), assigned=now.findLast(x=>x.phase==='review_assigned')
   const active=assigned?.assignmentId
   const verdict=now.find(technicalVerdict)
   const latestResult=now.find(x=>reviewResult(x)&&x.assignmentId===active)
   const previouslyStarted=now.some(x=>x.phase==='review_started'&&x.assignmentId===active)
   const durableCurrent=this.current(a), delivery=now.find(x=>x.phase==='delivered_pending_review')
   const currentDelivery=this.deliveryCurrent(a,delivery), transportLive=this.#live.has(a.run)
   const testing=durableCurrent&&currentDelivery&&previouslyStarted&&transportLive&&!latestResult
   const end=now.find(x=>x.phase==='execution_failed'||x.phase==='execution_interrupted')
   const rawPhase=end?(end.phase==='execution_failed'?'blocked':'interrupted'):
    detached.has(a.run)||!durableCurrent||(delivery&&!currentDelivery)?'intake_unverified':verdict?.phase==='review_passed'?'technical_complete':
    verdict?.phase==='review_returned'?'returned':testing?'testing':delivery?'delivered_pending_review':
    now.some(x=>x.phase==='delivery_unverified')?'delivery_unverified':
    now.some(x=>x.phase==='native_acknowledged')?'developing':'queued'
   const disposedFailure=rawPhase==='blocked'&&resolvedFailedMap.has(a.run)?resolvedFailedMap.get(a.run):null
   const phase=disposedFailure?'disposed_failure':rawPhase
   return [a.run,{phase,verdict,testing,...(disposedFailure?{disposedFailure}:{}),availability:delivery&&!delivery.outputVersion?'delivery_proof_missing':
    latestResult?.phase==='review_static_only'?'static_only':
    historyState(testing,Boolean(active),transportLive,Boolean(verdict)),
    activeAssignment:active,latestResult,
    showAssignment:!!assigned&&durableCurrent&&currentDelivery&&assigned.deliveryId===delivery.deliveryId&&
      assigned.outputVersion===delivery.outputVersion&&assigned.artifactSha256===delivery.artifactSha256,
    assignmentView:latestResult?'result_recorded':previouslyStarted?(transportLive?'started':'started_connection_unknown'):
      transportLive?'awaiting_start':'connection_unknown'}]
  }))
  const activeApprovals=[...activeByLane.values()].flatMap(a=>this.liveApprovalsFor(a))
  const legacyReturned=(run.nodes||[]).filter(n=>n.reviewStatus==='changes_requested'&&n.eventType==='decision'&&states.has(n.runId))
  const legacyAccepted=run.accepted===true&&Boolean(run.reviewer)&&Boolean(run.reviewerSource)
  const legacyReturn=legacyReturned.findLast(n=>{
   if(states.get(n.runId)?.phase==='technical_complete'||!n.id?.startsWith('ctev:'))return false
   const e=this.db.prepare("SELECT event_id,type FROM ct_events WHERE run_id=? AND (type IN ('delivered','accepted','failed','cancelled') OR (type='decision' AND source='dot-qa')) ORDER BY rowid DESC LIMIT 1").get(n.runId)
   return e?.type==='decision'&&'ctev:'+e.event_id===n.id
  })||null
  const legacyReview=legacyAccepted?{state:'accepted',actor:run.reviewer}:legacyReturn?{
   state:'returned',actor:legacyReturn.reviewer||'',reason:String(legacyReturn.summary||'').slice(0,600)}:null
  const current=[...states.values()], activeDeliverable=current.filter(x=>x.phase!=='disposed_failure')
  const passed=activeDeliverable.filter(x=>x.phase==='technical_complete')
  const issues=current.filter(x=>x.phase==='blocked').length
  const unknownCount=new Set(unknownBranches.map(x=>x.runId)).size
  const newPhase=activeDeliverable.length
   ?(['returned','interrupted','intake_unverified','delivery_unverified','testing','developing','queued','delivered_pending_review'].find(p=>activeDeliverable.some(x=>x.phase===p))||'intake_unverified')
   :'blocked'
  const allowLegacy=['delivered_pending_review','delivery_unverified'].includes(newPhase)
  const headerPhase=issues?'blocked':activeApprovals.length?'waiting_approval':unknownCount?'intake_unverified':
   (activeDeliverable.length>0&&passed.length===activeDeliverable.length)?'technical_complete':
   allowLegacy&&legacyReview?.state==='accepted'?'legacy_accepted':
   allowLegacy&&legacyReview?.state==='returned'?'legacy_returned':newPhase
  const total=activeDeliverable.length+unknownCount
  const supersededUnknown=new Set(all.map(n=>n.replacesUnknownAssignmentId).filter(Boolean))
  const reconciled=new Set(all.filter(f=>f.phase==='delivered_pending_review').map(f=>f.reconciles).filter(Boolean))
  const nodes=all.filter(n=>{
   if(reconciled.has(n.eventId))return false
   if(n.phase!=='review_assigned')return true
   const s=states.get(n.runId)
   return (!s&&all.some(f=>reviewResult(f)&&f.runId===n.runId&&f.assignmentId===n.assignmentId))||
     supersededUnknown.has(n.assignmentId)||(s?.showAssignment===true&&s.activeAssignment===n.assignmentId)
  }).map(n=>{
   const s=states.get(n.runId)
   if(n.phase==='review_assigned'){
    const {phase,eventId,time,actor,runId,taskId,workItemId,attemptId,assignmentId,deliveryId,outputVersion}=n
    const replaced=supersededUnknown.has(assignmentId)
    return {phase,eventId,time,actor,runId,taskId,workItemId,attemptId,assignmentId,deliveryId,outputVersion,
      currentForWorkItem:!!s,currentForAssignment:!!s&&!replaced&&!s.latestResult,
      reviewAssignmentState:replaced?'superseded_unknown':s?.assignmentView||'result_recorded',
      reviewRetryAvailable:!replaced&&!run.archived&&unknownBranches.length===0&&!!this.retryTarget(n.runId,n.assignmentId),
      reviewNewAssignmentAvailable:!replaced&&!run.archived&&unknownBranches.length===0&&
        !!this.retryTarget(n.runId,n.assignmentId,{replaceUnknown:true})}
   }
   if(n.phase==='review_attempt_issue'){
    const {phase,eventId,time,actor,runId,assignmentId,stage,disposition,failureCode}=n
    return {phase,eventId,time,actor,runId,assignmentId,stage,disposition,...(failureCode?{failureCode}:{}),currentForWorkItem:!!s}
   }
   if(n.phase==='dispatch_requested'&&n.reworkOfEventId&&withWaits){
    const waits=this.db.prepare('SELECT delay FROM ct_unsent_wait WHERE run=? ORDER BY ordinal').all(n.runId).map(x=>x.delay/1000)
    if(!waits.length){
     // Pre-upgrade receipts have only the original adapter trace. Display
     // it as history, never use trace text to authorize any action.
     const row=this.db.prepare(`SELECT m.steps_json FROM messages m JOIN ct_local_receipt_v2 a ON m.session_id=a.session
       WHERE a.run=? AND m.role='agent' AND m.who='Gemini' ORDER BY m.rowid LIMIT 1`).get(n.runId)
     try{for(const step of JSON.parse(row?.steps_json||'[]')){
       if(step.op==='OBSERVE'&&step.target==='原会话暂不可用 · 尚未发送'&&
          step.detail==='等待 '+[5,15,30][waits.length]+' 秒后再核对同一席位')waits.push([5,15,30][waits.length])
     }}catch{}
    }
    if(waits.length)return {...n,waitSeconds:waits,currentForWorkItem:!!s,branchPhase:s?.phase}
   }
   if(n.phase==='execution_failed'){
    const successor=attempts.find(x=>x.parent_cause===n.eventId)
    const delivered=successor&&all.find(x=>x.workItemId===n.workItemId&&states.has(x.runId)&&x.phase==='delivered_pending_review')
    const manual=resolvedFailedMap.get(n.runId)
    return {...n,currentForWorkItem:!!s,canRetryUnsent:!!s&&!run.archived&&!!this.returnFor(run.id,n.eventId)?.unsent,
     ...(successor?{causedReworkRunId:successor.run}:{}),...(delivered?{resolvedByEventId:delivered.eventId}:{}),
     ...(manual?{resolvedByManual:true,resolvedStatus:manual.status,resolvedReason:manual.reason}:{})}
   }
   const rework=n.phase==='review_returned'&&attempts.find(x=>x.parent_cause===n.eventId)
   const pass=all.find(x=>x.runId===n.runId&&['review_returned','review_passed'].includes(x.phase))
   const {verifiedProviderPid:privatePid,heldSha,guardId,...visible}=n
   return n.phase==='delivered_pending_review'?{...visible,currentForWorkItem:!!s,disposition:pass?.phase==='review_passed'?'passed':
    headerPhase==='legacy_accepted'&&s&&n.actor==='DSH'?'legacy_accepted':
    pass?.phase==='review_returned'?'returned':s?.testing?'testing':
    s?.phase==='delivered_pending_review'&&s.latestResult?.phase==='review_static_only'?'static_only':null}:
    {...visible,currentForWorkItem:!!s,branchPhase:s?.phase,
     ...(rework?{causedReworkRunId:rework.run}:{}),stillDeveloping:s?.phase==='developing',
     ...(n.phase==='review_started'?{currentForAssignment:s?.activeAssignment===n.assignmentId&&!s.latestResult}:{})}
  })
  const complete=headerPhase==='technical_complete'
  const attention=['waiting_approval','returned','legacy_returned','delivery_unverified','intake_unverified','interrupted'].includes(headerPhase)
  const running=['queued','developing','testing'].includes(headerPhase)
  const tone=issues?'err':attention?'warn':running?'run':complete||headerPhase==='legacy_accepted'?'ok':'review'
  const last=all.at(-1)?.time
  const ledgerRuns=new Set(all.filter(f=>f.reconciles).map(f=>f.runId))
  const sourceNodes=(run.nodes||[]).map(n=>ledgerRuns.has(n.runId)&&n.eventType==='delivered'?
    {...n,files:(n.files||[]).filter(f=>f!=='WORKORDERS.md')}:n)
  const latestCloseout=complete?passed.map(x=>x.verdict).sort((a,b)=>Date.parse(a.time||0)-Date.parse(b.time||0)).at(-1):null
  return {...run,nodes:sourceNodes,statusLabel:issues?`${issues} 报错`:labels[headerPhase],tone,headTone:tone,
   updatedAt:Date.parse(last)>Date.parse(run.updatedAt)?last:run.updatedAt,
   priority:issues||attention?'P0':running||complete||headerPhase==='legacy_accepted'?'P2':'P1',needsReview:attention,
   completedBranchCount:passed.length,totalBranchCount:total,unresolvedErrorCount:issues,receiptFlow:{schemaVersion:1,managed:true,entryMode:enabledEntry,
   bindingState:'local',scope:{workspaceId:root.workspace,rootRunId:run.id},headerPhase,required:{total,passed:passed.length,open:total-passed.length},
   activeApprovals,legacyReview,currentIncidentCount:issues,technicalCloseout:complete?{at:latestCloseout?.time,sourceEventIds:passed.map(x=>x.verdict.eventId).sort(),
    ...(latestCloseout?.commander?{commander:latestCloseout.commander}:{}),
    ...(latestCloseout?.summary?{summary:latestCloseout.summary}:{}),
    ...(latestCloseout?.qaRunId?{qaRunId:latestCloseout.qaRunId}:{}),
    ...(latestCloseout?.closeoutSource?{closeoutSource:latestCloseout.closeoutSource}:{})}:null,
   readState:complete?'awaiting_read':'not_yet_available',businessAcceptance:'pending',archiveState:run.archived?'archived':'active',
   reviewerAvailability:activeDeliverable.find(s=>s.phase===headerPhase)?.availability||'not_connected',
   unmatchedBranches:unknownBranches.map(n=>({runId:n.runId,title:String(n.title||'').slice(0,120),status:n.eventType})),nodes}}
 }
}
function historyState(live,assigned,transportLive,verdict){
 return verdict?'completed':live?'active':assigned?(transportLive?'waiting_for_native':'connection_unknown'):'not_connected'
}
