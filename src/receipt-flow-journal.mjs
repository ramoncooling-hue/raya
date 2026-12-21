// Optional namespace for verified receipt observations. This augments exactly
// authorized existing Raya roots; it never runs an Agent, sends a prompt, edits
// historical ct_events/ct_runs or grants acceptance. There is no public writer.
import { normalizePolicy, normalizeFact, replayReceiptFlow, ORDINARY_TECHNICAL_UI } from './receipt-flow.mjs'
import {getGeminiManifestRunId,exactRayaGeminiBrief,readGeminiCaseEvidence} from './receipt-native-flow-evidence.mjs'
import {exactPriorNativeContinuation} from './receipt-native-lifecycle.mjs'
const bad = code=>{ throw Object.assign(new Error(code),{code}) }
const derivedRootActions = new Set(['read_confirmed','business_accepted','archived'])
const reviewerFacts = new Set(['review_assigned','review_started','review_returned','review_passed'])
const actTypes = new Set(['dispatch_requested','dispatch_queued','execution_failed','delivered'])
const interruptionKinds = new Set(['execution_cancelled','execution_interrupted'])
function interruptionFor(e){
  if(e?.type==='cancelled'&&e.source==='control-tower-lifecycle')
    return e.decision_text==='raya-service-close'?'execution_interrupted':'execution_cancelled'
  if(e?.type==='failed'&&e.source==='startup-reconcile'&&e.decision_text==='raya-restart-detached')
    return 'execution_interrupted'
  return null
}

export class VerifiedReceiptFlowJournal {
  constructor({db, graph, authority=null, hasNativeArchive=()=>false, authorizeOwnerAction=null, delegateRead=null, emit=()=>{}, clock=Date.now}) {
    this.db=db;this.graph=graph;this.authority=authority;this.hasNativeArchive=hasNativeArchive;this.emit=emit;this.clock=clock
    this.dispatchPermits=new WeakMap()
    this.authorizeOwnerAction=authorizeOwnerAction;this.delegateRead=delegateRead
    this.enabled=!!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ct_receipt_flow_cases_v1'").get()
    if (!this.enabled && authority) {
      db.exec('CREATE TABLE ct_receipt_flow_cases_v1 (case_id TEXT PRIMARY KEY, root_run_id TEXT UNIQUE NOT NULL, workspace_id TEXT NOT NULL, policy TEXT NOT NULL);'+
        'CREATE TABLE ct_receipt_flow_obs_v1 (seq INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL, event_id TEXT UNIQUE NOT NULL, run_id TEXT, task_id TEXT, fact TEXT NOT NULL);'+
        'CREATE INDEX ct_receipt_flow_obs_case_v1 ON ct_receipt_flow_obs_v1(case_id,seq);'+
        'CREATE INDEX ct_receipt_flow_obs_bind_v1 ON ct_receipt_flow_obs_v1(run_id,task_id);')
      this.enabled=true
    }
  }

  _run(runId) {
    return this.db.prepare('SELECT r.id,r.task_id,r.session_ref,r.status,r.superseded_by_run_id,'+
      't.workspace_id,t.current_run_id,t.acceptance_mode FROM ct_runs r JOIN ct_tasks t ON t.id=r.task_id WHERE r.id=?').get(runId)
  }
  _event(eventId) {
    return this.db.prepare('SELECT event_id,run_id,task_id,type,source,created_at,summary,decision_text FROM ct_events WHERE event_id=?').get(eventId)
  }
  _withinRoot(r,scope) {
    if (!r || r.workspace_id!==scope.workspaceId) return false
    if (r.id===scope.rootRunId) return true
    const parent=this._run(scope.rootRunId)
    return !!parent&&parent.workspace_id===scope.workspaceId && !!this.db.prepare(
      "SELECT 1 FROM ct_receipt_groups WHERE task_id=? AND run_id=? AND workspace_id=? AND (parent_run_id=? OR (parent_run_id='' AND parent_task_id=?))"
    ).get(r.task_id,r.id,scope.workspaceId,scope.rootRunId,parent.task_id)
  }
  _rootRow(id) {
    return this.enabled?this.db.prepare('SELECT * FROM ct_receipt_flow_cases_v1 WHERE root_run_id=?').get(id):null
  }
  _caseRow(id) {
    return this.enabled?this.db.prepare('SELECT * FROM ct_receipt_flow_cases_v1 WHERE case_id=?').get(id):null
  }
  _facts(caseId) {
    return this.db.prepare('SELECT fact FROM ct_receipt_flow_obs_v1 WHERE case_id=? ORDER BY seq').all(caseId).map(r=>JSON.parse(r.fact))
  }

  // Scope is explicit and authenticated, not "any user with the shared API token".
  enroll(envelope) {
    if (!this.enabled || !this.authority?.verifyPolicy) bad('FLOW_AUTHORITY_UNAVAILABLE')
    const v=this.authority.verifyPolicy(envelope)
    if (v?.verified!==true) bad('FLOW_POLICY_NOT_AUTHORIZED')
    const p=normalizePolicy(v.policy)
    if(p.entryMode===ORDINARY_TECHNICAL_UI)bad('ORDINARY_TECH_REVIEW_NEW_DISPATCH_ONLY')
    return this.graph._inTransaction(()=>{
      const root=this._run(p.rootRunId)
      if (!root || root.workspace_id!==p.workspaceId || root.acceptance_mode!=='human' ||
          root.current_run_id!==p.rootRunId || root.status!=='running' || this.hasNativeArchive(p.rootRunId) ||
          this.db.prepare("SELECT 1 FROM ct_events WHERE run_id=? AND type IN ('delivered','failed','cancelled','accepted')").get(p.rootRunId) ||
          this._rootRow(p.rootRunId) || this._caseRow(p.caseId)) bad('FLOW_ROOT_NOT_ELIGIBLE')
      this.db.prepare('INSERT INTO ct_receipt_flow_cases_v1(case_id,root_run_id,workspace_id,policy) VALUES(?,?,?,?)')
        .run(p.caseId,p.rootRunId,p.workspaceId,JSON.stringify(p))
      return {ok:true,scope:{caseId:p.caseId,workspaceId:p.workspaceId,rootRunId:p.rootRunId}}
    })
  }

  // Optional guard for existing generic mutation paths; even if the authority
  // disappears after restart, enrolled roots and attempts do not fall back.
  tracks(runId='',taskId='') {
    if (!this.enabled) return false
    if (runId && this._rootRow(String(runId))) return true
    return !!this.db.prepare(
      'SELECT 1 FROM ct_receipt_flow_obs_v1 WHERE run_id=? OR task_id=? UNION ALL '+
      'SELECT 1 FROM ct_receipt_flow_cases_v1 c JOIN ct_runs r ON r.id=c.root_run_id WHERE r.task_id=? LIMIT 1'
    ).get(String(runId||''),String(taskId||''),String(taskId||''))
  }

  ordinaryTechnicalSession(sessionId) {
    if (!this.enabled||!sessionId) return false
    return !!this.db.prepare(
      "SELECT 1 FROM ct_receipt_flow_obs_v1 o JOIN ct_receipt_flow_cases_v1 c ON c.case_id=o.case_id " +
      "WHERE json_extract(c.policy,'$.entryMode')=? AND json_extract(o.fact,'$.type')='dispatch_requested' " +
      "AND json_extract(o.fact,'$.sessionId')=? LIMIT 1"
    ).get(ORDINARY_TECHNICAL_UI,String(sessionId))
  }

  hasObservedManagedCancellation(runId){
    if(!this.enabled||!runId)return false
    return !!this.db.prepare(`SELECT 1 FROM ct_receipt_flow_obs_v1 WHERE run_id=? AND
      json_extract(fact,'$.type') IN ('execution_cancelled','execution_interrupted') LIMIT 1`).get(runId)
  }

  #ownerTablesPresent(){
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ct_receipt_owner_actions_v1' AND type='table'").get()
  }

  #ownerArchiveMarker(p,seal){
    if(p.entryMode!==ORDINARY_TECHNICAL_UI||!seal||!this.#ownerTablesPresent())return false
    return !!this.db.prepare(`SELECT 1 FROM ct_receipt_owner_actions_v1
      WHERE operation='archive' AND root_run_id=? AND case_id=? AND closure_seal=?`).get(p.rootRunId,p.caseId,seal)
  }

  #ownerActionRecorded(f,p){
    if(f.type==='business_accepted'||!this.#ownerTablesPresent())return false
    return !!this.db.prepare(`SELECT 1 FROM ct_receipt_owner_actions_v1 WHERE action_id=? AND case_id=? AND
      root_run_id=? AND closure_seal=? AND human_id=? AND actor=? AND operation=?`).get(
        f.sourceEventId,p.caseId,p.rootRunId,f.closureSeal,f.humanId,f.actor,f.type==='read_confirmed'?'read':'archive')
  }

  _checkFact(f,p,before) {
    if (derivedRootActions.has(f.type)) {
      // The authority already checked original owner/native or approved explicit
      // read/archival operation for exactly this current aggregate. Native archive
      // must independently exist in the original ledger before we label it done.
      if(p.entryMode===ORDINARY_TECHNICAL_UI){
        if(!this.#ownerActionRecorded(f,p))bad('FLOW_OWNER_PRIVATE_ACTION_REQUIRED')
      }else if (f.type==='archived'&&!this.hasNativeArchive(p.rootRunId)) bad('FLOW_NATIVE_ARCHIVE_MISSING')
      return
    }
    const r=this._run(f.runId)
    if (!this._withinRoot(r,p)||r.current_run_id!==f.runId||r.superseded_by_run_id||
        r.task_id!==f.taskId||r.session_ref!==f.sessionId||r.acceptance_mode!=='human') bad('FLOW_RAYA_ATTEMPT_MISMATCH')
    if (actTypes.has(f.type)) {
      const e=this._event(f.sourceEventId)
      const expected=({dispatch_requested:'started',dispatch_queued:'started',execution_failed:'failed',delivered:'delivered'})[f.type]
      if (!e||e.run_id!==f.runId||e.task_id!==f.taskId||e.type!==expected||
          (['execution_failed','delivered'].includes(f.type) && e.source!=='control-tower-lifecycle') ||
          (expected==='started'&&!['control-tower','control-tower-followup'].includes(e.source))) bad('FLOW_RAYA_EVENT_MISMATCH')
      if (f.type==='delivered'&&r.status!=='delivered') bad('FLOW_RAYA_NOT_DELIVERED')
      if (f.type==='execution_failed'&&!['blocked','failed'].includes(r.status)) bad('FLOW_RAYA_NOT_FAILED')
    }
    if(interruptionKinds.has(f.type)){
      const e=this._event(f.sourceEventId)
      const why=(typeof e?.summary==='string'?e.summary.trim().slice(0,580).trim():'')||'本地执行桥已中断'
      if(e?.run_id!==f.runId||e.task_id!==f.taskId||interruptionFor(e)!==f.type||
          f.reason!==why||!['cancelled','failed','blocked'].includes(r.status))bad('FLOW_WRONG_INTERRUPTION_SOURCE')
    }
    if (reviewerFacts.has(f.type)) {
      if (r.status!=='delivered'||this.authority?.isAssigned?.(Object.freeze({...f}))!==true) bad('FLOW_REVIEW_ASSIGNMENT_NOT_LIVE')
      const d=before.activeAttempts.find(a=>a.attemptId===f.attemptId)
      const live=this._event(d?.deliverySourceId||'')
      if (!live||live.type!=='delivered'||live.source!=='control-tower-lifecycle'||live.run_id!==f.runId||
          d.deliveryId!==f.deliveryId||d.outputVersion!==f.outputVersion||d.artifactSha256!==f.artifactSha256) bad('FLOW_RAYA_DELIVERY_CHANGED')
    }
  }

  append(envelope) {
    if (!this.enabled || !this.authority?.verifyObservation) bad('FLOW_AUTHORITY_UNAVAILABLE')
    const v=this.authority.verifyObservation(envelope)
    // v is returned by trusted in-process host, not a public JSON argument.
    if (v?.verified!==true) bad('FLOW_UNVERIFIED_OBSERVATION')
    const f=normalizeFact(v.fact)
    // Technical reviewer authority, a legacy observation, and the protected
    // owner action are different trust domains even for the same case.
    if(derivedRootActions.has(f.type)){
      const scope=this._caseRow(f.caseId)
      if(scope&&normalizePolicy(JSON.parse(scope.policy)).entryMode===ORDINARY_TECHNICAL_UI)
        bad('FLOW_OWNER_PRIVATE_ACTION_REQUIRED')
    }
    return this.#recordFact(f)
  }

  #addInCurrentTransaction(p,f) {
    const all=this._facts(p.caseId)
    const existing=all.find(it=>it.eventId===f.eventId)
    if(existing&&interruptionKinds.has(f.type)&&existing.type===f.type&&existing.runId===f.runId&&
       existing.attemptId===f.attemptId&&existing.sourceEventId===f.sourceEventId&&existing.reason===f.reason)
      return {ok:true,added:false,eventId:existing.eventId}
    if (existing && f.type==='native_acknowledged' && existing.type===f.type &&
      existing.nativeReceiptId===f.nativeReceiptId && existing.nativeSid===f.nativeSid &&
      existing.sourceEventId===f.sourceEventId && existing.runId===f.runId && existing.attemptId===f.attemptId) {
      return {ok:true,added:false,eventId:existing.eventId}
    }
    const clock=this.clock()
    const before=replayReceiptFlow(p,all,{now:clock})
    this._checkFact(f,p,before)
    const after=replayReceiptFlow(p,all,{append:f,now:clock})
    if (!after.newObservation.added) return {ok:true,added:false,eventId:after.newObservation.eventId}
    this.db.prepare('INSERT INTO ct_receipt_flow_obs_v1(case_id,event_id,run_id,task_id,fact) VALUES(?,?,?,?,?)')
      .run(p.caseId,f.eventId,f.runId??null,f.taskId??null,JSON.stringify(f))
    return {ok:true,added:true,eventId:f.eventId}
  }

  #recordFact(f) {
    const stored=this._caseRow(f.caseId)
    if (!stored) bad('FLOW_CASE_UNKNOWN')
    const p=normalizePolicy(JSON.parse(stored.policy))
    const result=this.graph._inTransaction(()=>this.#addInCurrentTransaction(p,f))
    if (result.added) this.emit('controlTower.updated',{reason:'verified_receipt_flow_observed',
      workspaceId:p.workspaceId,runId:p.rootRunId,at:f.at,eventId:f.eventId})
    return result
  }

  // Private exact delivery context for the signed technical-review adapter.
  // Deliberately excludes business signing, archive, and actor identity data.
  currentTechnicalContext(runId) {
    try {
      const binding=this._localManagedRequest(runId)
      if(!binding||binding.r.status!=='delivered')return null
      const {p,f}=binding
      const result=replayReceiptFlow(p,this._facts(p.caseId),{now:this.clock()})
      const a=result.activeAttempts.find(x=>x.runId===runId)
      if(!a?.deliverySourceId||!a.deliveryId||this.authority.checkCurrentDelivery?.(Object.freeze({...a}),p)!==true)return null
      const raw=this.db.prepare(
        "SELECT event_id,type,source FROM ct_events WHERE run_id=? AND (type<>'decision' OR source='dot-qa') ORDER BY rowid DESC LIMIT 1"
      ).get(runId)
      if(raw?.event_id!==a.deliverySourceId||raw.type!=='delivered'||raw.source!=='control-tower-lifecycle'||
          this.hasNativeArchive(p.rootRunId))return null
      return {active:true,phase:a.status,assigned:result.activeAssignments.some(x=>x.attemptId===a.attemptId),
        binding:{workspaceId:p.workspaceId,rootRunId:p.rootRunId,caseId:p.caseId,planId:p.planId,
          workItemId:f.workItemId,attemptId:a.attemptId,runId:a.runId,taskId:a.taskId,sessionId:a.sessionId,
          dispatchEventId:f.sourceEventId,deliveryEventId:a.deliverySourceId,
          deliveryId:a.deliveryId,outputVersion:a.outputVersion,artifactSha256:a.artifactSha256}}
    }catch{return null}
  }

  currentActionContext(rootRunId, lane=null) {
    // Private context for the authorised local bridge, never sent to generic HTML/HTTP.
    const e=this._rootRow(rootRunId)
    if (!e || !this.authority) return null
    const p=normalizePolicy(JSON.parse(e.policy))
    const r=replayReceiptFlow(p,this._facts(p.caseId),{now:this.clock()})
    if (!this._activeBindings(r,p)) return null
    const ctx={rootRunId:p.rootRunId,caseId:p.caseId,workspaceId:p.workspaceId,planId:p.planId,closureSeal:r.closureSeal}
    if(lane==='owner'){
      if(p.entryMode!==ORDINARY_TECHNICAL_UI||p.businessMode!=='none'||this.hasNativeArchive(rootRunId))return null
      return {...ctx,policy:p,readState:r.view.readState,archiveState:r.view.archiveState}
    }
    return ctx
  }

  #delegateView(p,result,run){
    if(p.entryMode!==ORDINARY_TECHNICAL_UI||p.businessMode!=='none'||result.view.headerPhase!=='technical_complete'||
       !result.closureSeal||run.supersededByRunId)return {}
    if(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ct_delegated_read_v1'").get()){
      const row=this.db.prepare('SELECT verified_at FROM ct_delegated_read_v1 WHERE root_run_id=? AND case_id=? AND closure_seal=?')
        .get(p.rootRunId,p.caseId,result.closureSeal)
      if(row)return {...(result.view.readState==='awaiting_read'?{readState:'read_delegated'}:{}),delegatedRead:{actor:'Dot',at:row.verified_at}}
    }
    if(run.accepted||run.archived||this.hasNativeArchive(p.rootRunId)||result.view.archiveState!=='active'||
       result.view.readState!=='awaiting_read')return {}
    return this.delegateRead?.enabled({policy:p,closureSeal:result.closureSeal})===true?{delegateReadOffered:true}:{}
  }

  // Query only this root's verified facts, task identity and directly associated group IDs.
  recordDelegateRead(id,envelope){
    if(!this.delegateRead)bad('DELEGATE_READ_DENIED')
    const result=this.graph._inTransaction(()=>{
      const row=this._rootRow(id)
      if(!row)bad('DELEGATE_READ_DENIED')
      const p=normalizePolicy(JSON.parse(row.policy)),ctx=this.currentActionContext(id,'owner')
      if(!ctx?.closureSeal||ctx.readState!=='awaiting_read'||ctx.archiveState!=='active')bad('DELEGATE_READ_NOT_AVAILABLE')
      const base=this._run(id)
      if(!base||base.workspace_id!==p.workspaceId||base.current_run_id!==id||base.superseded_by_run_id||
         base.acceptance_mode!=='human'||base.status!=='delivered')bad('DELEGATE_READ_NOT_AVAILABLE')
      const rootGroup=this.db.prepare('SELECT conversation_id FROM ct_receipt_groups WHERE task_id=? AND run_id=? AND workspace_id=?').get(base.task_id,id,p.workspaceId)
      if(!rootGroup)bad('DELEGATE_READ_NOT_AVAILABLE')
      const linked=this.db.prepare("SELECT run_id FROM ct_receipt_groups WHERE workspace_id=? AND (parent_run_id=? OR parent_task_id=? OR (conversation_id<>'' AND conversation_id=?))")
        .all(p.workspaceId,id,base.task_id,rootGroup.conversation_id)
      const roots=this._facts(p.caseId).filter(f=>f.type==='dispatch_requested')
      if(linked.some(g=>g.run_id!==id&&!roots.some(f=>f.runId===g.run_id)))bad('DELEGATE_READ_NOT_AVAILABLE')
      const r=this.project({id,workspaceId:p.workspaceId,archived:false,accepted:false,nodes:[]}),v=r.receiptFlow
      if(!r||r.id!==id||r.supersededByRunId||r.archived||r.accepted||v?.bindingState!=='verified'||
         v.headerPhase!=='technical_complete'||v.archiveState!=='active'||v.readState!=='awaiting_read'||
         v.delegateReadOffered!==true||!v.required?.total||v.required.open!==0||v.currentIncidentCount!==0)bad('DELEGATE_READ_NOT_AVAILABLE')
      const a=this.delegateRead.verify(ctx,envelope)
      this.db.exec(`CREATE TABLE IF NOT EXISTS ct_delegated_read_v1 (
        root_run_id TEXT NOT NULL, case_id TEXT NOT NULL, closure_seal TEXT NOT NULL, issuer_id TEXT NOT NULL,
        issuer_key TEXT NOT NULL, delegate_key TEXT NOT NULL, grant_hash TEXT UNIQUE NOT NULL,
        nonce TEXT UNIQUE NOT NULL, verified_at TEXT NOT NULL, evidence TEXT NOT NULL,
        PRIMARY KEY(root_run_id,closure_seal))`)
      const at=new Date(this.clock()).toISOString()
      this.db.prepare('INSERT INTO ct_delegated_read_v1 VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id,p.caseId,ctx.closureSeal,a.issuerId,a.issuerKey,a.delegateKey,a.grantHash,a.nonce,at,a.signedEvidence)
      return {ok:true,operation:'delegated_read',rootRunId:id,actor:'Dot',at}
    })
    this.emit('controlTower.updated',{reason:'delegated_read_recorded',runId:id,at:result.at})
    return result
  }

  applyOwnerAction(rootRunId,envelope){
    if(typeof this.authorizeOwnerAction!=='function')bad('FLOW_OWNER_NOT_CONFIGURED')
    const row=this._rootRow(rootRunId)
    if(!row)bad('FLOW_OWNER_SCOPE_MISMATCH')
    const p=normalizePolicy(JSON.parse(row.policy))
    const v=this.authorizeOwnerAction(envelope,p)
    if(v?.verified!==true||!['read','archive'].includes(v.operation)||p.entryMode!==ORDINARY_TECHNICAL_UI||
       p.businessMode!=='none'||['rootRunId','caseId','workspaceId','planId'].some(k=>v[k]!==p[k])||
       !/^[a-zA-Z0-9._:@-]{1,109}$/.test(v.nonce||'')||!['closureSeal','commandSha256','signingKeySha256'].every(k=>/^[0-9a-f]{64}$/.test(v[k]||'')))
      bad('FLOW_OWNER_SIGNATURE_REQUIRED')
    const at=new Date(this.clock()).toISOString()
    const rowId='owner-'+v.nonce
    const result=this.graph._inTransaction(()=>{
      if(this.hasNativeArchive(rootRunId))bad('FLOW_OWNER_NATIVE_ARCHIVE_CONFLICT')
      const now=this.currentActionContext(rootRunId,'owner')
      if(!now?.closureSeal||now.closureSeal!==v.closureSeal)bad('FLOW_OWNER_WRONG_CLOSURE')
      this.db.exec(`CREATE TABLE IF NOT EXISTS ct_receipt_owner_actions_v1 (
        action_id TEXT PRIMARY KEY, root_run_id TEXT NOT NULL, case_id TEXT NOT NULL, closure_seal TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('read','archive')), human_id TEXT NOT NULL,
        actor TEXT NOT NULL, signer_sha256 TEXT NOT NULL, command_sha256 TEXT NOT NULL, verified_at TEXT NOT NULL,
        UNIQUE (root_run_id,closure_seal,operation))`)
      if(this.db.prepare('SELECT 1 FROM ct_receipt_owner_actions_v1 WHERE action_id=?').get(rowId))bad('FLOW_OWNER_DUPLICATE_COMMAND')
      if(now.archiveState==='archived')bad('FLOW_OWNER_ALREADY_ARCHIVED')
      if(v.operation==='read'&&now.readState!=='awaiting_read')bad('FLOW_OWNER_ALREADY_READ')
      if(v.operation==='archive'&&now.readState!=='read')bad('FLOW_OWNER_READ_FIRST')
      this.db.prepare('INSERT INTO ct_receipt_owner_actions_v1 VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(rowId,rootRunId,p.caseId,v.closureSeal,v.operation,v.humanId,v.actor,v.signingKeySha256,v.commandSha256,at)
      const f=normalizeFact({type:v.operation==='read'?'read_confirmed':'archived',
        source:v.operation==='read'?'read_principal':'archive_principal',at,eventId:rowId,sourceEventId:rowId,
        rootRunId,caseId:p.caseId,planId:p.planId,workspaceId:p.workspaceId,humanId:v.humanId,actor:v.actor,closureSeal:v.closureSeal})
      return this.#addInCurrentTransaction(p,f)
    })
    if(!result.added)bad('FLOW_OWNER_ALREADY_RECORDED')
    this.emit('controlTower.updated',{reason:v.operation==='read'?'verified_owner_read':'verified_owner_archived',
      workspaceId:p.workspaceId,runId:rootRunId,at,eventId:result.eventId})
    return {ok:true,operation:v.operation,rootRunId,eventId:result.eventId,businessAcceptance:'unchanged'}
  }


  // This capability is installed in-process by the existing authorized host,
  // never provided by HTTP. The old fixed pilot does not enable ordinary UI.
  hasOrdinaryTechnicalAuthority() {
    const a=this.authority
    return this.enabled && ['verifyOrdinaryTechnicalRequest','checkScope','checkWorkspace','checkCurrentDelivery',
      'verifyObservation','isAssigned'].every(k=>typeof a?.[k]==='function')
  }

  #ordinaryReturnedCause(p,facts,id) {
    const f=facts.find(x=>x.eventId===id&&x.type==='review_returned')
    const attempt=f&&replayReceiptFlow(p,facts,{now:this.clock()}).activeAttempts.find(x=>x.attemptId===f.attemptId)
    const current=f&&this.currentTechnicalContext(f.runId)
    if (!f||attempt?.status!=='returned'||attempt.runId!==f.runId||
        current?.active!==true||current.phase!=='returned'||current.binding.caseId!==p.caseId||
        current.binding.deliveryId!==f.deliveryId||current.binding.outputVersion!==f.outputVersion||
        current.binding.artifactSha256!==f.artifactSha256||
        facts.some(x=>x.type==='dispatch_requested'&&x.reworkOfEventId===id)) {
      bad('ORDINARY_TECH_REVIEW_RETURN_REQUIRED')
    }
  }

  // Invoke only from the existing authorized dispatch handler before creating
  // the Raya session/task or calling the provider. A request body is not a grant.
  prepareDispatch(request,proposal) {
    const ordinary=proposal.entryMode===ORDINARY_TECHNICAL_UI
    if (ordinary&&!this.hasOrdinaryTechnicalAuthority()) bad('ORDINARY_TECH_REVIEW_NOT_CONFIGURED')
    if (!this.enabled || (!ordinary&&!this.authority?.verifyDispatchRequest)) bad('FLOW_DISPATCH_AUTHORITY_REQUIRED')
    if (ordinary && (proposal.workspaceId!=='02'||proposal.agent!=='Gemini'||proposal.accessMode!=='read'||
                      proposal.openNative||proposal.intent!=null)) bad('ORDINARY_TECH_REVIEW_POLICY_SCOPE')
    const candidate=Object.freeze({...proposal})
    const v=ordinary
      ? this.authority.verifyOrdinaryTechnicalRequest(request,candidate)
      : this.authority.verifyDispatchRequest(request,candidate)
    if (ordinary && (v?.dispatcherAuthenticated!==true||v.nativeBindingReady!==true||v.maxReviewerReady!==true||
        v.reviewModel!=='gpt-6.3-astra'||v.reviewEffort!=='max'||!v.reviewerId||!v.actor||
        !v.dispatcherId||v.reviewerId===v.dispatcherId)) bad('ORDINARY_TECH_REVIEW_AUTHORITY_REQUIRED')
    if (v?.verified!==true || v.intentId==null || v.workspaceId!==proposal.workspaceId ||
        v.workspacePath!==proposal.workspacePath || v.runId!==proposal.runId ||
        v.sessionId!==proposal.sessionId || v.taskId!==proposal.taskId ||
        v.agent!=='Gemini' || v.accessMode!=='read'||proposal.agent!=='Gemini'||proposal.accessMode!=='read'||
        proposal.openNative || this.authority.checkWorkspace?.(proposal.workspaceId,proposal.workspacePath)!==true) bad('FLOW_DISPATCH_AUTHORITY_REQUIRED')
    const row=proposal.parentRunId?this._rootRow(proposal.parentRunId):null
    if (proposal.parentRunId && !row) bad('FLOW_PARENT_MISSING')
    const auditScope=ordinary&&v.enrollmentSha256!=null?{dispatcherId:v.dispatcherId,enrollmentSha256:v.enrollmentSha256}:null
    const p=normalizePolicy(row?JSON.parse(row.policy):(ordinary?{...v.policy,entryMode:ORDINARY_TECHNICAL_UI,
      reviewerId:v.reviewerId,...auditScope}:v.policy))
    if(ordinary&&(p.enrollmentSha256!=null||auditScope)&&(!auditScope||
        p.enrollmentSha256!==v.enrollmentSha256||p.dispatcherId!==v.dispatcherId))bad('ORDINARY_TECH_REVIEW_DISPATCH_AUDIT_MISMATCH')
    if ((p.entryMode===ORDINARY_TECHNICAL_UI)!==ordinary) bad('FLOW_WRONG_ADMISSION_CHANNEL')
    if (ordinary && (p.reviewerId!==v.reviewerId||
        (row ? (!proposal.reworkOfEventId||v.reworkOfEventId!==proposal.reworkOfEventId) : !!(proposal.reworkOfEventId||v.reworkOfEventId)))) {
      bad('ORDINARY_TECH_REVIEW_RETURN_REQUIRED')
    }
    if (p.workspaceId!==proposal.workspaceId || p.rootRunId!==(proposal.parentRunId||proposal.runId) ||
        p.caseId!==v.caseId || p.planId!==v.planId || this.authority.checkScope?.(p)!==true) bad('FLOW_PARENT_MISMATCH')
    const facts=row?this._facts(p.caseId):[]
    if (ordinary&&row) this.#ordinaryReturnedCause(p,facts,proposal.reworkOfEventId)
    // The privileged verifier must expressly grant this particular SID. Derive it
    // again from the current authentic returned delivery instead of trusting a browser.
    const requestedSid=v.nativeContinuationSid
    const nativeContinuationSid=requestedSid!=null&&ordinary&&row
      ?exactPriorNativeContinuation(p,facts,v.workItemId,v.reworkOfEventId,requestedSid):null
    if(requestedSid!=null&&!nativeContinuationSid)bad('FLOW_NATIVE_CONTINUATION_WRONG_SCOPE')
    if(v.geminiSupervision!=null&&(!ordinary||v.geminiSupervision!=='supervised-v1'))bad('FLOW_GEMINI_SUPERVISION_INVALID')
    if (!row&&(this._caseRow(p.caseId)||this._rootRow(p.rootRunId))) bad('FLOW_DUP_CASE')
    const f=normalizeFact({type:'dispatch_requested',source:'dispatcher',eventId:'intent-'+v.intentId,
      sourceEventId:'prepared-ledger-ref',at:new Date(this.clock()).toISOString(),workspaceId:p.workspaceId,
      rootRunId:p.rootRunId,caseId:p.caseId,planId:p.planId,workItemId:v.workItemId,attemptId:'attempt-'+proposal.runId,
      runId:proposal.runId,taskId:proposal.taskId,sessionId:proposal.sessionId,reworkOfEventId:v.reworkOfEventId||undefined,
      actor:v.actor,...(auditScope?{...auditScope,dispatchApprovalSha256:v.dispatchApprovalSha256}:{}),...(nativeContinuationSid?{nativeContinuationSid}:{}),...(v.geminiSupervision?{geminiSupervision:v.geminiSupervision,...(v.supervisionDigest?{supervisionDigest:v.supervisionDigest}:{})}:{})})
    if(this.db.prepare('SELECT 1 FROM ct_receipt_flow_obs_v1 WHERE event_id=?').get(f.eventId))bad('FLOW_DUP_DISPATCH_INTENT')
    replayReceiptFlow(p,facts,{now:this.clock(),append:f})
    const permit=Object.freeze({})
    this.dispatchPermits.set(permit,{p,f,newRoot:!row})
    return permit
  }

  ordinaryDispatchActor(permit) {
    const planned=this.dispatchPermits.get(permit)
    return planned?.p.entryMode===ORDINARY_TECHNICAL_UI ? planned.f.actor : null
  }

  ordinaryDispatchSupervision(permit) {
    const f=this.dispatchPermits.get(permit)?.f
    return f?.geminiSupervision?{mode:f.geminiSupervision,digest:f.supervisionDigest||null}:null
  }

  ordinaryDispatchNativeSid(permit) {
    const planned=this.dispatchPermits.get(permit)
    return planned?.p.entryMode===ORDINARY_TECHNICAL_UI ? planned.f.nativeContinuationSid||null : null
  }

  // Bind the preflight permit to the *real* Raya request row, then persist the
  // cause before the existing startTurn call. No second dispatch entry point.
  commitDispatch(permit,sourceEventId) {
    const planned=this.dispatchPermits.get(permit)
    if(!planned)bad('FLOW_DISPATCH_PERMIT_MISSING')
    this.dispatchPermits.delete(permit)
    const {p,f,newRoot}=planned
    const fact=normalizeFact({...f,sourceEventId})
    const result=this.graph._inTransaction(()=>{
      if (newRoot) this.db.prepare('INSERT INTO ct_receipt_flow_cases_v1(case_id,root_run_id,workspace_id,policy) VALUES(?,?,?,?)')
        .run(p.caseId,p.rootRunId,p.workspaceId,JSON.stringify(p))
      if (!newRoot&&p.entryMode===ORDINARY_TECHNICAL_UI) {
        this.#ordinaryReturnedCause(p,this._facts(p.caseId),fact.reworkOfEventId)
      }
      return this.#addInCurrentTransaction(p,fact)
    })
    if (result.added&&!this.db.isTransaction) this.emit('controlTower.updated',{reason:'verified_dispatch_recorded',
      workspaceId:p.workspaceId,runId:p.rootRunId,at:fact.at,eventId:fact.eventId})
    return result
  }

  _localManagedRequest(runId) {
    if(!this.enabled||!this.authority) return null
    const row=this.db.prepare("SELECT fact FROM ct_receipt_flow_obs_v1 WHERE run_id=? AND json_extract(fact,'$.type')='dispatch_requested' LIMIT 2").all(runId)
    if(row.length!==1)return null
    const f=normalizeFact(JSON.parse(row[0].fact))
    const c=this._caseRow(f.caseId)
    if(!c)return null
    const p=normalizePolicy(JSON.parse(c.policy))
    const r=this._run(f.runId)
    if(this.authority.checkScope?.(p)!==true||!this._withinRoot(r,p)||r.current_run_id!==f.runId||
      r.session_ref!==f.sessionId||r.task_id!==f.taskId||r.superseded_by_run_id)return null
    return {p,f,r}
  }

  _nativeAttemptSession(id){
    return this.db.prepare('SELECT id,workspace_id,agent,active_pid,source_cwd,origin,external_sid FROM sessions WHERE id=?').get(id)
  }

  _nativeAttemptWitness(f,s,stateDir,workspacePath,mode,activePid,filename,now=this.clock()){
    const launch=this._event(f.sourceEventId)
    if(launch?.type!=='started'||launch.run_id!==f.runId||launch.task_id!==f.taskId)return null
    const started=Date.parse(launch.created_at)
    const rows=this.db.prepare("SELECT role,who,created_at,steps_json FROM messages WHERE session_id=? AND role='agent' ORDER BY created_at DESC LIMIT 16").all(f.sessionId)
    return readGeminiCaseEvidence({stateDir,filename,mode,now,binding:{
      runId:f.runId,pid:mode==='delivery'?activePid:s.active_pid,workspacePath,sessionCwd:s.source_cwd,
      externalSid:s.external_sid,nativeContinuationSid:f.nativeContinuationSid,geminiSupervision:f.geminiSupervision,requestStartedAt:started,
      briefPath:exactRayaGeminiBrief(rows,f.runId,started)}})
  }

  // Bounded read-only inspection by the dispatcher. A missed witness never
  // stops, reassigns, or marks a task failed. Its one durable timestamp is
  // deduped across service restarts independendently of dispatch/receipt facts.
  checkLongGemini({stateDir,workspacePathFor,now=this.clock()}={}){
    if(!this.enabled||!this.authority||typeof workspacePathFor!=='function')return []
    const interval=30*60*1000
    const due=this.db.prepare(`SELECT o.run_id FROM ct_receipt_flow_obs_v1 o
      JOIN ct_runs r ON r.id=o.run_id AND r.task_id=o.task_id
      JOIN ct_tasks t ON t.id=r.task_id AND t.current_run_id=r.id
      WHERE r.status IN ('running','dispatched') AND coalesce(r.superseded_by_run_id,'')=''
      AND json_extract(o.fact,'$.type')='dispatch_requested'
      AND json_extract(o.fact,'$.geminiSupervision')='supervised-v1'
      AND julianday(json_extract(o.fact,'$.at'))<=julianday(?)
      ORDER BY o.seq LIMIT 256`).all(new Date(now-interval).toISOString())
    if(due.length===0)return []
    this.db.exec('CREATE TABLE IF NOT EXISTS ct_receipt_gemini_supervision_v1 (run_id TEXT NOT NULL, slot INTEGER NOT NULL, check_json TEXT NOT NULL, PRIMARY KEY(run_id,slot))')
    const found=[]
    for(const row of due){
      try{
        const m=this._localManagedRequest(row.run_id)
        if(!m||m.f.geminiSupervision!=='supervised-v1'||!['running','dispatched'].includes(m.r.status))continue
        const elapsed=now-Date.parse(m.f.at), slot=Math.floor(elapsed/interval)
        if(slot<1||this.db.prepare('SELECT 1 FROM ct_receipt_gemini_supervision_v1 WHERE run_id=? AND slot=?').get(row.run_id,slot))continue
        const s=this._nativeAttemptSession(m.f.sessionId)
        if(s?.workspace_id!==m.f.workspaceId||s.agent!=='Gemini'||s.origin!=='raya')continue
        const realPath=workspacePathFor(m.f.workspaceId)
        const witness=realPath&&s.active_pid
          ? this._nativeAttemptWitness(m.f,s,stateDir,realPath,'observation',null,null,now):null
        const status=witness?.observedState==='working'?'native_working':
          witness?.observedState==='needs_attention'?'waiting_attention':
          witness?.observedState==='stopped_unsealed'?'stopped_without_delivery':'native_unverified'
        const j={runId:row.run_id,attemptId:m.f.attemptId,workspaceId:m.f.workspaceId,rootRunId:m.f.rootRunId,
          checkedAt:new Date(now).toISOString(),slot,status,nextCheckAt:new Date(Date.parse(m.f.at)+(slot+1)*interval).toISOString()}
        const saved=this.db.prepare('INSERT OR IGNORE INTO ct_receipt_gemini_supervision_v1 VALUES(?,?,?)')
          .run(row.run_id,slot,JSON.stringify(j))
        if(saved.changes===1){
          found.push(j)
          this.emit('controlTower.updated',{reason:'gemini_dispatcher_supervision_checked',runId:j.rootRunId,
           workspaceId:j.workspaceId,at:j.checkedAt,status:j.status})
        }
      }catch{/* missing or invalid observation is never success and shouldn't disturb existing work */}
    }
    return found
  }

  recentGeminiSupervision(result,p){
    if(!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ct_receipt_gemini_supervision_v1' AND type='table'").get())return []
    return result.activeAttempts.flatMap(a=>{
      const row=this.db.prepare('SELECT check_json FROM ct_receipt_gemini_supervision_v1 WHERE run_id=? ORDER BY slot DESC LIMIT 1').get(a.runId)
      if(!row) return []
      const j=JSON.parse(row.check_json)
      return j.rootRunId===p.rootRunId&&j.workspaceId===p.workspaceId&&j.runId===a.runId&&j.attemptId===a.attemptId?[j]:[]
    })
  }

  // A typed local callback, called only from original Control Tower/settle
  // hooks. Live ACK and terminal matching use readGeminiCaseEvidence below.
  observeLocalGemini({type,stateDir,filename,runId,activePid,workspacePath,eventId,reason}) {
    try {
      if (!this.enabled||!this.authority||!['native','done','failed','interrupted'].includes(type)) return null
      if(type==='native') runId=getGeminiManifestRunId(stateDir,filename)
      if(!runId)return null
      const managed=this._localManagedRequest(runId)
      if(!managed)return null
      const {f,r}=managed
      const s=this._nativeAttemptSession(f.sessionId)
      if(s?.workspace_id!==f.workspaceId||s.agent!=='Gemini'||s.origin!=='raya')return null
      const e=type==='native'?null:this._event(eventId)
      const seenAt=new Date(this.clock()).toISOString()
      const packet = {workspaceId:f.workspaceId,rootRunId:f.rootRunId,caseId:f.caseId,planId:f.planId,
        workItemId:f.workItemId,attemptId:f.attemptId,runId:f.runId,taskId:f.taskId,sessionId:f.sessionId,
        requestEventId:f.eventId,at:seenAt}
      if(type==='interrupted'){
        const factType=interruptionFor(e)
        if(!factType)return null
        const why=(typeof e.summary==='string'?e.summary.trim().slice(0,580).trim():'')||'本地执行桥已中断'
        return this.#recordFact(normalizeFact({...packet,type:factType,source:'lifecycle',
          actor:'Raya 原生桥',eventId:'verified-'+e.event_id,sourceEventId:e.event_id,reason:why}))
      }
      if (type==='failed') {
        if(e?.type!=='failed'||e.source!=='control-tower-lifecycle')return null
        const why=(typeof reason==='string'&&reason.trim())||'原生执行中断'
        return this.#recordFact(normalizeFact({...packet,type:'execution_failed',source:'lifecycle',
          actor:'原生桥',eventId:'verified-'+e.event_id,sourceEventId:e.event_id,reason:why.slice(0,580).trim()}))
      }
      if(type==='done'&&(e?.type!=='delivered'||e.source!=='control-tower-lifecycle'))return null
      if(type==='native'&&r.status!=='running')return null
      const found=this._nativeAttemptWitness(f,s,stateDir,workspacePath,type==='native'?'intake':'delivery',activePid,filename)
      if(!found)return null
      if(type==='native'){
        const link='geminidock-run-'+found.nativeReceiptId+'-'+f.runId
        return this.#recordFact(normalizeFact({...packet,type:'native_acknowledged',source:'native',
          actor:'Gemini',eventId:link,sourceEventId:link,nativeReceiptId:found.nativeReceiptId,nativeSid:found.nativeSid}))
      }
      const identity={deliveryId:found.deliveryId,outputVersion:found.outputVersion,artifactSha256:found.artifactSha256}
      const result=this.#recordFact(normalizeFact({...packet,type:'delivered',source:'delivery',
        actor:'Gemini',eventId:'verified-'+e.event_id,sourceEventId:e.event_id,
        nativeReceiptId:found.nativeReceiptId,nativeSid:found.nativeSid,...identity}))
      // Only explicit, already verified same-work rework ancestors can be covered.
      // This is a replacement delivery disposition, not a claim the old ACP or
      // permission problem disappeared, nor a reviewer verdict.
      const facts=this._facts(f.caseId)
      const look=new Map(facts.map(x=>[x.eventId,x]))
      const covered=new Set(facts.filter(x=>x.type==='transport_recovered').map(x=>x.incidentId))
      let prior=look.get(f.reworkOfEventId)
      const visited=new Set()
      while(prior && !visited.has(prior.eventId) && prior.workItemId===f.workItemId) {
        visited.add(prior.eventId)
        if(prior.type==='execution_failed'&&!covered.has(prior.eventId)) {
          const replacement='covered-'+prior.eventId.slice(-100)+'-'+found.nativeReceiptId
          this.#recordFact(normalizeFact({...packet,type:'transport_recovered',source:'recovery',actor:'原生桥',
            eventId:replacement,sourceEventId:e.event_id,incidentId:prior.eventId,...identity,
            reason:'同一工作项的接替轮次已真实交付；原故障保留'}))
        }
        const request=facts.find(x=>x.type==='dispatch_requested'&&x.attemptId===prior.attemptId)
        prior=look.get(request?.reworkOfEventId)
      }
      return result
    }catch{return null} // proof unavailable is never passed/failed merely because this observer could not establish it
  }

  _activeBindings(result,p) {
    if (!this.authority || this.authority.checkScope?.(p)!==true) return false
    for (const a of result.activeAttempts) {
      const r=this._run(a.runId)
      if (!this._withinRoot(r,p)||r.current_run_id!==a.runId||r.task_id!==a.taskId||r.session_ref!==a.sessionId||
          r.superseded_by_run_id||r.acceptance_mode!=='human') return false
      const expected=a.status==='failed'?['failed','blocked']:a.status==='cancelled'?['cancelled']:
        a.status==='interrupted'?['cancelled','failed','blocked']:a.deliverySourceId?['delivered']:['running','dispatched']
      if(['cancelled','interrupted'].includes(a.status)){
        const e=this._event(a.terminalSourceId)
        const type=a.status==='cancelled'?'execution_cancelled':'execution_interrupted'
        if(e?.run_id!==a.runId||e.task_id!==a.taskId||interruptionFor(e)!==type)return false
      }
      if (!expected.includes(r.status)) return false
      if (a.deliverySourceId) {
        const latest=this.db.prepare(
          "SELECT event_id,type FROM ct_events WHERE run_id=? AND (type<>'decision' OR source='dot-qa') ORDER BY rowid DESC LIMIT 1"
        ).get(r.id)
        if (latest?.event_id!==a.deliverySourceId||latest.type!=='delivered'||
            this.authority.checkCurrentDelivery?.(Object.freeze({...a}),p)!==true) return false
      }
    }
    return result.activeAssignments.every(a=>this.authority.isAssigned?.(Object.freeze({...a}))===true)
  }

  // Same actual read entry point used by current Raya. No writes in projection.
  project(run) {
    const e=this._rootRow(run.id)
    if (!e) return run
    try {
      const p=normalizePolicy(JSON.parse(e.policy))
      const all=this._facts(p.caseId)
      const result=replayReceiptFlow(p,all,{now:this.clock()})
      const supervision=this.recentGeminiSupervision(result,p)
      const extra={...(supervision.length?{supervision}:{}),...(p.entryMode===ORDINARY_TECHNICAL_UI?{ownerActionMode:'private_owner'}:{})}
      const known=new Set(all.filter(f=>f.type==='dispatch_requested').map(f=>f.runId))
      const foreign=(run.nodes||[]).some(n=>n.runId && n.runId!==p.rootRunId && !known.has(n.runId) &&
        (n.eventType==='started'||n.eventType==='delivered'||n.eventType==='failed'||n.status==='running'))
      const historicOwnerArchive=p.workspaceId===String(run.workspaceId)&&!foreign&&result.view.archiveState==='archived'&&
        this.#ownerArchiveMarker(p,result.closureSeal)
      const archiveExists=p.entryMode===ORDINARY_TECHNICAL_UI?historicOwnerArchive:this.hasNativeArchive(run.id)
      if (p.workspaceId!==String(run.workspaceId)||foreign||!this._activeBindings(result,p)||
          (result.view.archiveState==='archived')!==Boolean(archiveExists)) {
        return {...run,...(historicOwnerArchive?{archived:true}:{}),receiptFlow:{...result.view,...extra,
          headerPhase:result.view.currentIncidentCount?'blocked':'unknown',
          required:{total:result.view.required.total,passed:0,open:result.view.required.total},
          technicalCloseout:null,readState:historicOwnerArchive?'read':'not_yet_available',
          businessAcceptance:p.businessMode==='none'?'not_required':'pending',
          archiveState:historicOwnerArchive?'archived':'active',
          ...(historicOwnerArchive?{archiveAuthority:'owner_recorded'}:{}),
          bindingState:'unverified',
          nodes:result.view.nodes.map(n=>({...n,currentForWorkItem:false,currentForAssignment:false,stillDeveloping:false}))}}
      }
      return {...run,...(historicOwnerArchive?{archived:true}:{}),receiptFlow:{...result.view,...extra,
        ...(historicOwnerArchive?{archiveAuthority:'owner_recorded'}:{}),...this.#delegateView(p,result,run),bindingState:'verified'}}
    } catch {
      return {...run,receiptFlow:{schemaVersion:1,managed:true,
        scope:{workspaceId:String(run.workspaceId),rootRunId:run.id,caseId:e.case_id},headerPhase:'unknown',
        required:{total:0,passed:0,open:0},currentIncidentCount:0,technicalCloseout:null,
        readState:'not_yet_available',businessAcceptance:'pending',archiveState:'active',
        lastVerifiedEventId:null,bindingState:'unverified',nodes:[]}}
    }
  }
}

