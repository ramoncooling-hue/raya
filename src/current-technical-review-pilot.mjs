// One current-version, technical-only named review, never enabled by start-up.
// This does not launch Codex, open an App, expose HTTP, enroll owner keys, or
// treat a generic note/Bearer as authority. It consumes an already authenticated
// official operation through the injected host adapter.
import {createHash, createPublicKey, verify} from 'node:crypto'

const KIND='raya/current-version/named-technical-pilot/v1'
const B=['workspaceId','rootRunId','caseId','planId','workItemId','attemptId','runId','taskId','sessionId',
  'dispatchEventId','deliveryEventId','deliveryId','outputVersion','artifactSha256']
const F=['kind','grantId','pilotId','approvalRef','issuedAt','claimBefore','binding','reviewerId',
  'officialProfileSha256','model','effort','checkId','verifierSha256','operation']
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,169}$/.test(x)
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)
const line=(x,n=180)=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=n&&!/[\x00-\x1f\x7f]/.test(x)
const iso=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))
const keys=(obj,fields)=>!!obj&&typeof obj==='object'&&!Array.isArray(obj)&&
  Object.keys(obj).length===fields.length&&fields.every(k=>Object.hasOwn(obj,k))
const pick=(obj,fields)=>Object.fromEntries(fields.map(k=>[k,obj[k]]))
const eq=(obj,peer,fields)=>!!obj&&!!peer&&fields.every(k=>obj[k]!=null&&obj[k]===peer[k])
const digest=x=>createHash('sha256').update(x).digest('hex')
const error=code=>{throw Object.assign(new Error(code),{code})}
const canon=x=>Array.isArray(x)?x.map(canon):x&&typeof x==='object'?
  Object.fromEntries(Object.keys(x).sort().map(k=>[k,canon(x[k])])):x
export const reviewPilotGrantBytes=g=>Buffer.from(JSON.stringify(canon(g)))
export const reviewBindingFields=Object.freeze([...B])

export function createCurrentTechnicalReviewPilot({
  db,config=null,readCurrent,verifyExistingTransport,verifyWitness,submit,
  now=Date.now,isAuthorized=()=>false,
}={}) {
  if(config==null||config.enabled!==true)return null
  if(!db||typeof readCurrent!=='function'||typeof verifyExistingTransport!=='function'||
     typeof verifyWitness!=='function'||typeof submit!=='function'||
     !id(config.pilotId)||!id(config.checkId)||!hex(config.verifierSha256)||
     !keys(config.binding,B)||!B.every(k=>id(config.binding[k]))||
     !hex(config.binding.artifactSha256)||!id(config.reviewerId)||!line(config.reviewerLabel,60)||
     !hex(config.officialProfileSha256)||!id(config.model)||!id(config.effort)||
     !hex(config.officialCodeSha256))error('PILOT_EXACT_CONFIGURATION_REQUIRED')
  const pub=createPublicKey(config.approvalBrokerPublicKey)
  if(pub.asymmetricKeyType!=='ed25519')error('PILOT_BROKER_KEY_REQUIRED')
  const pinned=Object.freeze({...config,binding:Object.freeze({...config.binding})})
  db.exec('CREATE TABLE IF NOT EXISTS ct_current_named_review_pilot_v1 ('+
    'grant_id TEXT PRIMARY KEY,pilot_id TEXT UNIQUE NOT NULL,delivery_id TEXT UNIQUE NOT NULL,'+
    'scope_digest TEXT UNIQUE NOT NULL,approval_ref TEXT NOT NULL,state TEXT NOT NULL,job TEXT NOT NULL);')
  const scoped=()=>db.prepare('SELECT * FROM ct_current_named_review_pilot_v1 WHERE pilot_id=?').get(pinned.pilotId)
  const op=new WeakMap()
  const activeGrantIds=new Set()
  const attestations=new WeakMap()
  // An attestation pointer can exist only inside this process, and is consumed
  // by the existing journal's private verifier. JSON cannot mint one.
  const verifyObservation=token=>{
    const f=attestations.get(token)
    attestations.delete(token)
    return f?{verified:true,fact:f}:null
  }
  const baseAuthorization=g=>{
    if(isAuthorized(g,pinned)!==true)return false
    const a=readCurrent(g.binding.runId)
    return a?.active===true&&eq(a.binding,g.binding,B)
  }
  const buildId=(g,s)=>'ident-'+g.grantId+'-'+s
  const identity=g=>({assignmentId:buildId(g,'assignment'),reviewerId:pinned.reviewerId,authorityId:pinned.pilotId,actor:pinned.reviewerLabel})
  const isAssigned=f=>{
    try {
      const row=scoped()
      if(!row||!['assigned','testing','measured','committing','passed','returned'].includes(row.state))return false
      const job=JSON.parse(row.job)
      if (['passed','returned'].includes(row.state)) {
        if (!job.journalFinalEventId) return false
      } else if(!activeGrantIds.has(job.grant.grantId)) return false
      return eq(f,job.grant.binding,['workspaceId','rootRunId','caseId','workItemId','attemptId','runId','taskId','sessionId',
        'deliveryId','outputVersion','artifactSha256'])&&eq(f,identity(job.grant),['assignmentId','reviewerId','authorityId','actor'])&&
        baseAuthorization(job.grant)
    }catch{return false}
  }
  function signed(envelope) {
    if(!keys(envelope,['grant','signature'])||typeof envelope.signature!=='string'||
       !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature))error('PILOT_SIGNED_APPROVAL_REQUIRED')
    const g=envelope.grant
    if(!keys(g,F)||g.kind!==KIND||g.operation!=='technical-review-only'||
       !id(g.grantId)||g.grantId.length>80||!id(g.approvalRef)||!iso(g.issuedAt)||!iso(g.claimBefore)||
       !keys(g.binding,B)||!eq(g.binding,pinned.binding,B)||
       !eq(g,pinned,['pilotId','reviewerId','officialProfileSha256','model','effort','checkId','verifierSha256']))
      error('PILOT_GRANT_SCOPE_MISMATCH')
    const signature=Buffer.from(envelope.signature,'base64url')
    if(signature.toString('base64url')!==envelope.signature||
       !verify(null,reviewPilotGrantBytes(g),pub,signature))error('PILOT_SIGNED_APPROVAL_REQUIRED')
    const started=Date.parse(g.issuedAt),expires=Date.parse(g.claimBefore),today=now()
    if(started>today+1000||expires<=today||expires-started>15*60_000||expires<=started)error('PILOT_GRANT_EXPIRED')
    return g
  }
  function approve(envelope) {
    const g=signed(envelope)
    if(!baseAuthorization(g))error('PILOT_DELIVERY_OR_GRANT_STALE')
    const a=readCurrent(g.binding.runId)
    if(a.phase!=='delivered_pending_review'||a.assigned)error('PILOT_DELIVERY_ALREADY_ASSIGNED')
    const grantDigest=digest(reviewPilotGrantBytes(g))
    const changed=db.prepare('INSERT OR IGNORE INTO ct_current_named_review_pilot_v1 VALUES(?,?,?,?,?,?,?)')
      .run(g.grantId,pinned.pilotId,g.binding.deliveryId,grantDigest,g.approvalRef,'reserved',JSON.stringify({grant:g,grantDigest}))
    if(changed.changes!==1)error('PILOT_GRANT_ALREADY_USED')
    return {ok:true,grantId:g.grantId,nativeTestStarted:false,businessAccepted:false}
  }
  function jobFor(expected) {
    const row=scoped()
    if(!row||row.state!==expected)error('PILOT_WITNESS_ORDER')
    const job=JSON.parse(row.job)
    if(!baseAuthorization(job.grant))error('PILOT_DELIVERY_OR_GRANT_STALE')
    return {row,job}
  }
  function update(row,job,state) {
    const x=db.prepare('UPDATE ct_current_named_review_pilot_v1 SET state=?,job=? WHERE grant_id=? AND state=?')
      .run(state,JSON.stringify(job),row.grant_id,row.state)
    if(x.changes!==1)error('PILOT_WITNESS_ORDER')
    return {...row,state}
  }
  function publish(job,type,{at,sourceEventId,testId,startEventId,reason}={}) {
    const g=job.grant
    const {dispatchEventId,deliveryEventId,...bound}=g.binding
    const f={...bound,...identity(g),type,source:type==='review_assigned'?'review_authority':'reviewer',
      eventId:buildId(g,type),sourceEventId,at,testId,startEventId,reason}
    const pointer=Object.freeze({})
    attestations.set(pointer,f)
    try {
      const result=submit(pointer)
      if(!result?.ok||result.added!==true||result.eventId!==f.eventId)error('PILOT_JOURNAL_REJECTED')
      return result.eventId
    } finally {attestations.delete(pointer)}
  }
  const actualTime=t=>iso(t)&&Date.parse(t)<=now()+1000
  const stamp=()=>new Date(now()).toISOString()

  // The verified transport must be the actual existing controlled official
  // stdio turn and independently attested binary/profile/model. No observation
  // can be manufactured from saved text, window titles or an arbitrary callback.
  function bindExistingOperation(opaqueTransport) {
    const {row,job}=jobFor('reserved'),g=job.grant
    if(Date.parse(g.claimBefore)<=now())error('PILOT_GRANT_EXPIRED')
    const v=verifyExistingTransport(opaqueTransport,Object.freeze({...g.binding}))
    if(v?.verified!==true||v.kind!=='openai-official-app-server-owned-stdio'||
       v.teamId!=='2DC432GLL2'||v.codeSha256!==pinned.officialCodeSha256||
       !eq(v,g,['model','effort','officialProfileSha256'])||
       !eq(v.binding,g.binding,B)||!id(v.threadId)||v.threadId.length>100||!id(v.turnId)||v.turnId.length>100||
       !id(v.transportId)||v.serviceTier!=='default')error('PILOT_OFFICIAL_TRANSPORT_REQUIRED')
    job.native=pick(v,['transportId','threadId','turnId','model','effort','officialProfileSha256'])
    job.boundAt=stamp()
    const locked=update(row,job,'assigned')
    activeGrantIds.add(g.grantId)
    try{publish(job,'review_assigned',{at:job.boundAt,sourceEventId:'official-turn-'+digest(JSON.stringify(job.native)).slice(0,38)})}
    catch(e){activeGrantIds.delete(g.grantId);update(locked,job,'needs_reconcile');throw e}
    const handle=Object.freeze({})
    op.set(handle,{...job.native,grantId:g.grantId})
    return handle
  }
  function witness(handle,external,status,kind) {
    const {row,job}=jobFor(status),g=job.grant
    const own=op.get(handle)
    const f=own&&verifyWitness(external,Object.freeze({...own}))
    if(!own||own.grantId!==g.grantId||f?.verified!==true||f.kind!==kind||
       !eq(f,job.native,['transportId','threadId','turnId'])||!eq(f.binding,g.binding,B)||
       !id(f.callId)||f.callId.length>100||f.checkId!==pinned.checkId||
       f.verifierSha256!==g.verifierSha256||f.artifactSha256!==g.binding.artifactSha256||
       !actualTime(f.at))error('PILOT_WITNESS_UNBOUND')
    return {row,job,f}
  }
  function started(handle,source) {
    const {row,job,f}=witness(handle,source,'assigned','verifier-process-started')
    if(!Number.isSafeInteger(f.pid)||f.pid<2||!hex(f.processEvidenceSha256)||f.at<job.boundAt)
      error('PILOT_PROCESS_START_REQUIRED')
    job.start=pick(f,['callId','pid','at','processEvidenceSha256'])
    job.start.testId='t-'+digest(JSON.stringify([job.grantDigest,job.native,job.start])).slice(0,42)
    const locked=update(row,job,'testing')
    try{
      const startEventId=publish(job,'review_started',{at:f.at,testId:job.start.testId,
        sourceEventId:'local-process-start-'+job.start.processEvidenceSha256.slice(0,38)})
      return {ok:true,startEventId}
    }catch(e){activeGrantIds.delete(job.grant.grantId);update(locked,job,'needs_reconcile');throw e}
  }
  function measured(handle,source) {
    const {row,job,f}=witness(handle,source,'testing','verifier-process-exited')
    if(!eq(f,job.start,['callId','pid'])||!hex(f.processEvidenceSha256)||f.at<job.start.at||
       !((f.verdict==='pass'&&f.exitCode===0)||(f.verdict==='return'&&f.exitCode===1))||
       (f.verdict==='return'&&!line(f.reason,480)))error('PILOT_PROCESS_END_REQUIRED')
    job.end=pick(f,['callId','pid','at','processEvidenceSha256','exitCode','verdict','reason'])
    update(row,job,'measured')
    return {ok:true,technicalVerdictEmitted:false}
  }
  function decided(handle,source) {
    const {row,job,f}=witness(handle,source,'measured','official-turn-completed')
    if(f.officialComplete!==true||!eq(f,job.end,['callId','verdict'])||f.at<job.end.at||
       f.testEvidenceSha256!==job.end.processEvidenceSha256||f.rerouted===true||f.permissionRequested===true||
       !hex(f.officialTerminalSha256))error('PILOT_OFFICIAL_VERDICT_REQUIRED')
    job.verdict=pick(f,['callId','at','verdict','officialTerminalSha256'])
    // No replay on any exception between separate SQLite stores. A crash in
    // committing stays sealed for reconciliation, not another agent turn.
    const locked=update(row,job,'committing')
    const final=f.verdict==='pass'?'passed':'returned'
    try{
      const eventId=publish(job,'review_'+final,{at:f.at,testId:job.start.testId,
        startEventId:buildId(job.grant,'review_started'),
        sourceEventId:'official-terminal-'+job.verdict.officialTerminalSha256.slice(0,38),reason:job.end.reason})
      job.journalFinalEventId=eventId
      update(locked,job,final)
      activeGrantIds.delete(job.grant.grantId)
      op.delete(handle)
      return {ok:true,eventId,technicalVerdict:f.verdict,businessAccepted:false}
    }catch(e){
      const latest=scoped()
      if(latest&&['committing',final].includes(latest.state))update(latest,job,'needs_reconcile')
      activeGrantIds.delete(job.grant.grantId)
      op.delete(handle)
      throw e
    }
  }
  function decorateAuthority(base={}) {
    return Object.freeze({...base,verifyObservation:token=>verifyObservation(token)??base.verifyObservation?.(token),
      isAssigned:f=>f?.authorityId===pinned.pilotId?isAssigned(f):base.isAssigned?.(f)===true})
  }
  // Only attach these methods to the in-process host. No grants are read from an
  // arbitrary workspace, and not a single external tool invocation is inherent.
  return Object.freeze({approve,bindExistingOperation,started,measured,decided,decorateAuthority,
    status:()=>{const r=scoped();if(!r)return null
      const needsReconcile=['assigned','testing','measured','committing'].includes(r.state)&&!activeGrantIds.has(r.grant_id)
      return {state:needsReconcile?'needs_reconcile':r.state,grantId:r.grant_id,businessAccepted:false}}})
}

export const currentTechnicalPilotKind = KIND

