// Raya current-version receipt protocol. A reducer of host-verified facts;
// it NEVER treats the HTTP request body, prompt, notes, or a screenshot as proof.
import { createHash } from 'node:crypto'

export const SCHEMA_VERSION = 1
export const ORDINARY_TECHNICAL_UI = 'ordinary-technical-ui-v1'
const id = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/.test(x)
const sha = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
const short = (x,max=320) => typeof x === 'string' && x.trim() === x && x.length > 0 && x.length <= max
const fail = code => { throw Object.assign(new Error(code), { code }) }
const date = x => typeof x === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x) && Number.isFinite(Date.parse(x))
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const exact = (a,b,fields) => fields.every(k=>a[k] != null && a[k] === b[k])
const EVIDENCE = Object.freeze({
  dispatch_requested: 'dispatcher', dispatch_queued: 'dispatcher',
  native_acknowledged: 'native', native_live_confirmed: 'native', intake_unverified: 'native_observer',
  delivered: 'delivery', execution_failed: 'lifecycle', execution_cancelled: 'lifecycle',
  execution_interrupted: 'lifecycle', transport_recovered: 'recovery',
  review_assigned: 'review_authority', review_started: 'reviewer', review_returned: 'reviewer', review_passed: 'reviewer',
  read_confirmed: 'read_principal', business_accepted: 'business_principal', archived: 'archive_principal',
})
const rootActions = new Set(['read_confirmed','business_accepted','archived'])
const deliveryFields = ['deliveryId','outputVersion','artifactSha256']
const assignmentFields = ['assignmentId','reviewerId','authorityId']
const factKeys = [
  'type','source','eventId','sourceEventId','at','workspaceId','rootRunId','caseId','planId',
  'workItemId','attemptId','runId','taskId','sessionId','reworkOfEventId','requestEventId',
  'nativeReceiptId','nativeSid','nativeContinuationSid','geminiSupervision','supervisionDigest','deliveryId','outputVersion','artifactSha256',
  'assignmentId','reviewerId','authorityId','testId','startEventId','actor','reason',
  'incidentId','closureSeal','humanId','dispatcherId','enrollmentSha256','dispatchApprovalSha256',
]
const permitted = Object.freeze(Object.assign(Object.create(null),EVIDENCE))
const optional = Object.freeze(['attemptId','runId','taskId','sessionId','reworkOfEventId','requestEventId','nativeReceiptId',
  'nativeSid','nativeContinuationSid','deliveryId','outputVersion','assignmentId','reviewerId','authorityId','testId','startEventId',
  'incidentId','humanId'])
const internalType = new Set(['review_assigned','native_live_confirmed','intake_unverified'])

export function normalizePolicy(p) {
  if (!p || !['caseId','rootRunId','workspaceId','planId'].every(k=>id(p[k])) ||
      !['none','owner_required'].includes(p.businessMode) || !Array.isArray(p.workItems) ||
      !p.workItems.length || p.workItems.length>60) fail('FLOW_POLICY_INVALID')
  const allowed = new Set()
  const workItems = p.workItems.map(w=>{
    if (!w || !id(w.id) || typeof w.required !== 'boolean' || allowed.has(w.id)) fail('FLOW_UNIT_INVALID')
    allowed.add(w.id)
    return {id:w.id,required:w.required}
  })
  if (!workItems.some(w=>w.required)) fail('FLOW_REQUIRED_EMPTY')
  const ordinary=p.entryMode===ORDINARY_TECHNICAL_UI
  if (p.entryMode!=null && !ordinary) fail('FLOW_POLICY_ENTRY_UNSUPPORTED')
  if (ordinary && (p.workspaceId!=='02'||p.businessMode!=='none'||workItems.length!==1||!id(p.reviewerId))) {
    fail('ORDINARY_TECH_REVIEW_POLICY_SCOPE')
  }
  const auditable=ordinary&&(p.dispatcherId!=null||p.enrollmentSha256!=null)
  if(auditable&&(!id(p.dispatcherId)||p.dispatcherId===p.reviewerId||!sha(p.enrollmentSha256)))
    fail('ORDINARY_TECH_REVIEW_POLICY_SCOPE')
  return {caseId:p.caseId,rootRunId:p.rootRunId,workspaceId:p.workspaceId,planId:p.planId,
    businessMode:p.businessMode,workItems,...(ordinary?{entryMode:ORDINARY_TECHNICAL_UI,reviewerId:p.reviewerId}:{}),
    ...(auditable?{dispatcherId:p.dispatcherId,enrollmentSha256:p.enrollmentSha256}:{})}
}

export function normalizeFact(f) {
  if (!f || !Object.hasOwn(permitted,f.type) || permitted[f.type]!==f.source ||
      !['eventId','sourceEventId','workspaceId','rootRunId','caseId','planId'].every(k=>id(f[k])) || !date(f.at) ||
      (f.actor!=null && !short(f.actor,75)) || (f.reason!=null && !short(f.reason,600)) ||
      optional.some(k=>f[k]!=null && !id(f[k])) ||
      (f.artifactSha256!=null && !sha(f.artifactSha256)) || (f.closureSeal!=null && !sha(f.closureSeal))) fail('FLOW_FACT_INVALID')
  const tracksIssuer=f.dispatcherId!=null||f.enrollmentSha256!=null||f.dispatchApprovalSha256!=null
  if(tracksIssuer&&(f.type!=='dispatch_requested'||!id(f.dispatcherId)||!sha(f.enrollmentSha256)||!sha(f.dispatchApprovalSha256)))
    fail('ORDINARY_TECH_REVIEW_DISPATCH_AUDIT_INVALID')
  if (rootActions.has(f.type)) {
    if (!sha(f.closureSeal) || !id(f.humanId) || !short(f.actor,75)) fail('FLOW_OWNER_BINDING_INVALID')
  } else if (!['workItemId','attemptId','runId','taskId','sessionId'].every(k=>id(f[k]))) fail('FLOW_ATTEMPT_BINDING_INVALID')
  if(f.supervisionDigest!=null&&(f.geminiSupervision!=='supervised-v1'||!sha(f.supervisionDigest)))fail('FLOW_GEMINI_SUPERVISION_INVALID')
  if(f.geminiSupervision!=null&&(f.type!=='dispatch_requested'||f.geminiSupervision!=='supervised-v1'))fail('FLOW_GEMINI_SUPERVISION_INVALID')
  if (f.nativeContinuationSid!=null && (f.type!=='dispatch_requested'||!f.reworkOfEventId||
      !/^sidebar\.conversation\.c_[a-z0-9_-]{1,120}$/i.test(f.nativeContinuationSid))) fail('FLOW_NATIVE_CONTINUATION_INVALID')
  return Object.fromEntries(factKeys.filter(k=>f[k]!=null).map(k=>[k,f[k]]))
}

function requiredSummary(s) {
  const units=[...s.units.values()]
  const required=units.filter(x=>x.required)
  const passed=required.filter(w=>s.attempts.get(w.current)?.status==='passed').length
  return {total:required.length,passed,open:required.length-passed}
}

function currentClosure(s) {
  const req=requiredSummary(s)
  if (req.open || [...s.incidents.values()].some(x=>!x.resolvedBy) ||
      [...s.units.values()].some(w=>w.current && s.attempts.get(w.current)?.status!=='passed')) return null
  const resolved = [...s.units.values()].filter(w=>w.required).map(w=>s.attempts.get(w.current))
  const inputs = resolved.map(a=>[
    a.workItemId,a.attemptId,a.runId,a.taskId,a.delivery.deliveryId,a.delivery.outputVersion,a.delivery.artifactSha256,
    a.assignment.assignmentId,a.assignment.reviewerId,a.assignment.authorityId,a.verdict.eventId,
  ]).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)
  return { seal: hash([s.policy.workspaceId,s.policy.rootRunId,s.policy.caseId,s.policy.planId,inputs]),
    at:resolved.map(a=>a.verdict.at).reduce((a,b)=>a>b?a:b),
    sourceEventIds:resolved.map(a=>a.verdict.eventId) }
}

function assertAttempt(s,f) {
  const w=s.units.get(f.workItemId)
  if (!w) fail('FLOW_WORK_ITEM_UNREGISTERED')
  const a=s.attempts.get(f.attemptId)
  if (w.current!==f.attemptId || !a || !exact(f,a,['runId','taskId','sessionId','workItemId'])) fail('FLOW_STALE_ATTEMPT')
  return [w,a]
}
function deliveryMatch(f,a) {
  if (!a.delivery || !exact(f,a.delivery,deliveryFields)) fail('FLOW_WRONG_DELIVERY')
}
function assignmentMatch(f,a) {
  deliveryMatch(f,a)
  if (!a.assignment || !exact(f,a.assignment,assignmentFields)) fail('FLOW_WRONG_ASSIGNMENT')
}
function nativeMatch(f,a) {
  if (!id(f.nativeReceiptId) || !id(f.nativeSid) ||
      (a.request.nativeContinuationSid && a.request.nativeContinuationSid!==f.nativeSid) ||
      (a.ack && !exact(f,a.ack,['nativeReceiptId','nativeSid']))) fail('FLOW_WRONG_NATIVE_BINDING')
  if ([...a._s.attempts.values()].some(o=>o!==a&&(o.ack?.nativeReceiptId===f.nativeReceiptId||
      o.delivery?.nativeReceiptId===f.nativeReceiptId))) fail('FLOW_NATIVE_RECEIPT_REUSED')
}
function base(policy) {
  return { policy,units:new Map(policy.workItems.map(w=>[w.id,{...w,current:null}])),attempts:new Map(),
    incidents:new Map(),byId:new Map(),events:[],repairs:new Map(),read:null,business:null,archive:null }
}
function acceptFact(s, f, clock) {
  if (!exact(f,s.policy,['workspaceId','rootRunId','caseId','planId']) || Date.parse(f.at)>clock+1000) fail('FLOW_SCOPE_MISMATCH')
  const present=s.byId.get(f.eventId)
  if (present) {
    if (JSON.stringify(present)!==JSON.stringify(f)) fail('FLOW_EVENT_CONFLICT')
    return {added:false, eventId:present.eventId}
  }
  if (s.archive && f.type!=='read_confirmed') fail('FLOW_ALREADY_ARCHIVED')
  if (rootActions.has(f.type)) {
    const closure=currentClosure(s)
    if (!closure || closure.seal!==f.closureSeal || Date.parse(f.at)<Date.parse(closure.at)) fail('FLOW_WRONG_CLOSURE')
    const key = f.type==='read_confirmed'?'read':f.type==='business_accepted'?'business':'archive'
    if (s[key]?.closureSeal===closure.seal) return {added:false, eventId:s[key].eventId}
    if (f.type==='business_accepted' && (s.policy.businessMode!=='owner_required' ||
        [...s.attempts.values()].some(a=>a.verdict?.reviewerId===f.humanId))) fail('FLOW_OWNER_REQUIRED')
    if (f.type==='archived' && s.policy.businessMode==='owner_required' && s.business?.closureSeal!==closure.seal) fail('FLOW_BUSINESS_REQUIRED')
    s[key]=f
  } else if (f.type==='dispatch_requested') {
    if ((s.policy.dispatcherId!=null||f.dispatcherId!=null)&&(!exact(f,s.policy,['dispatcherId','enrollmentSha256'])||
        !sha(f.dispatchApprovalSha256)))fail('ORDINARY_TECH_REVIEW_DISPATCH_AUDIT_MISMATCH')
    const w = s.units.get(f.workItemId)
    if (!w || s.attempts.has(f.attemptId) || [...s.attempts.values()].some(a=>a.runId===f.runId)) fail('FLOW_DUP_ATTEMPT')
    const prior=s.attempts.get(w.current)
    if (prior) {
      if (!['returned','failed'].includes(prior.status) || prior.terminal?.eventId!==f.reworkOfEventId ||
          Date.parse(f.at)<Date.parse(prior.terminal.at) || s.repairs.has(f.reworkOfEventId)) fail('FLOW_WRONG_REWORK_CAUSE')
    } else if (f.reworkOfEventId) fail('FLOW_WRONG_REWORK_CAUSE')
    if (prior) s.repairs.set(f.reworkOfEventId,f.runId)
    const a = { _s:s, workItemId:f.workItemId,attemptId:f.attemptId,runId:f.runId,taskId:f.taskId,sessionId:f.sessionId,
      request:f,priorAttemptId:prior?.attemptId??null,latest:f,status:'queued',ack:null,queue:null,
      delivery:null,assignment:null,start:null,verdict:null,terminal:null }
    w.current=f.attemptId
    s.attempts.set(f.attemptId,a)
  } else {
    const [,a]=assertAttempt(s,f)
    if (Date.parse(f.at)<Date.parse(a.latest.at)) fail('FLOW_LATE_FACT')
    switch(f.type) {
      case 'dispatch_queued':
        if (a.status!=='queued'||a.queue || f.requestEventId!==a.request.eventId) fail('FLOW_QUEUE_ORDER')
        a.queue=f
        break
      case 'native_acknowledged':
        nativeMatch(f,a)
        if (f.requestEventId!==a.request.eventId) fail('FLOW_WRONG_DISPATCH')
        if (a.ack) return {added:false,eventId:a.ack.eventId}
        if (!['queued','intake_unverified'].includes(a.status)) fail('FLOW_ACK_ORDER')
        a.ack=f; a.status='developing'
        break
      case 'intake_unverified':
        if (!['queued','developing','intake_unverified'].includes(a.status) || f.requestEventId!==a.request.eventId) fail('FLOW_ACK_ORDER')
        if (a.status==='intake_unverified') return {added:false,eventId:a.latest.eventId}
        a.status='intake_unverified'
        break
      case 'native_live_confirmed':
        if (!a.ack || a.status!=='intake_unverified' || f.requestEventId!==a.request.eventId) fail('FLOW_ACK_ORDER')
        nativeMatch(f,a)
        a.status='developing'
        break
      case 'execution_failed':
        if (!['queued','developing','intake_unverified'].includes(a.status)||!short(f.reason,600)) fail('FLOW_FAILURE_ORDER')
        a.status='failed'; a.terminal=f
        s.incidents.set(f.eventId,{fact:f,resolvedBy:null})
        break
      case 'execution_cancelled':
      case 'execution_interrupted':
        if (!['queued','developing','intake_unverified'].includes(a.status) ||
            !short(f.reason,600)||f.requestEventId!==a.request.eventId) fail('FLOW_INTERRUPTION_ORDER')
        a.status=f.type==='execution_cancelled'?'cancelled':'interrupted'; a.terminal=f
        break
      case 'delivered':
        if (!['queued','developing','intake_unverified'].includes(a.status) || !short(f.outputVersion,160) ||
            !id(f.deliveryId) || !sha(f.artifactSha256) || f.requestEventId!==a.request.eventId ||
            [...s.attempts.values()].some(x=>x.delivery?.deliveryId===f.deliveryId)) fail('FLOW_DELIVERY_ORDER')
        nativeMatch(f,a)
        a.delivery=f; a.status='delivered_pending_review'
        break
      case 'review_assigned':
        deliveryMatch(f,a)
        if (s.policy.entryMode===ORDINARY_TECHNICAL_UI&&f.reviewerId!==s.policy.reviewerId) fail('ORDINARY_TECH_REVIEW_ASSIGNMENT_SCOPE')
        if (!['delivered_pending_review','testing','passed'].includes(a.status) || (s.business && s.business.closureSeal===currentClosure(s)?.seal) ||
            !assignmentFields.every(k=>id(f[k])) || !short(f.actor,75) ||
            s.events.some(x=>x.type==='review_assigned'&&x.assignmentId===f.assignmentId)) fail('FLOW_ASSIGNMENT_ORDER')
        a.assignment=f;a.start=null;a.verdict=null;a.terminal=null;a.status='delivered_pending_review'
        break
      case 'review_started':
        assignmentMatch(f,a)
        if (a.status!=='delivered_pending_review' || !id(f.testId) || f.actor!==a.assignment.actor) fail('FLOW_TEST_ORDER')
        a.start=f;a.status='testing'
        break
      case 'review_returned':
      case 'review_passed':
        assignmentMatch(f,a)
        if (a.status!=='testing'||!a.start || f.testId!==a.start.testId||f.startEventId!==a.start.eventId ||
            f.actor!==a.assignment.actor || (f.type==='review_returned'&&!short(f.reason,600))) fail('FLOW_VERDICT_ORDER')
        a.verdict=f;a.terminal=f;a.status=f.type==='review_returned'?'returned':'passed'
        break
      case 'transport_recovered': {
        deliveryMatch(f,a)
        const incident=s.incidents.get(f.incidentId)
        if (!incident || incident.fact.workItemId!==a.workItemId || !short(f.reason,600)) fail('FLOW_RECOVERY_SCOPE')
        let prev=a.priorAttemptId
        while(prev && prev!==incident.fact.attemptId) prev=s.attempts.get(prev).priorAttemptId
        if (!prev) fail('FLOW_RECOVERY_CHAIN')
        if (incident.resolvedBy) return {added:false,eventId:incident.resolvedBy}
        incident.resolvedBy=f.eventId
        break
      }
      default: fail('FLOW_TYPE_UNKNOWN')
    }
    a.latest=f
  }
  s.events.push(f)
  s.byId.set(f.eventId,f)
  return {added:true,eventId:f.eventId}
}

function view(s) {
  const required=requiredSummary(s)
  const incidentCount=[...s.incidents.values()].filter(x=>!x.resolvedBy).length
  const closure=currentClosure(s)
  const statuses=[...s.units.values()].map(w=>s.attempts.get(w.current)?.status||'unstarted')
  const headerPhase=incidentCount?'blocked':closure?'technical_complete':
    ['returned','interrupted','cancelled','testing','developing','intake_unverified','delivered_pending_review','queued'].find(p=>statuses.includes(p))||'unknown'
  const nodes=s.events.filter(f=>!internalType.has(f.type)).map(f=>{
    const a=s.attempts.get(f.attemptId)
    const n={eventId:f.eventId,sourceEventId:f.sourceEventId,time:f.at,phase:f.type,
      workItemId:f.workItemId??null,attemptId:f.attemptId??null,runId:f.runId??null,
      currentForWorkItem:!!a&&s.units.get(a.workItemId).current===f.attemptId,actor:f.actor??null}
    if (f.type==='dispatch_requested'||f.type==='dispatch_queued') n.reworkOfEventId=a.request.reworkOfEventId??null
    if (f.type==='native_acknowledged') {
      n.nativeReceiptId=f.nativeReceiptId
      n.stillDeveloping=n.currentForWorkItem&&a.status==='developing'
    }
    if (f.deliveryId) Object.assign(n,{deliveryId:f.deliveryId,outputVersion:f.outputVersion})
    if (f.type==='delivered') {
      n.phase='delivered_pending_review'
      n.disposition=({testing:'testing',passed:'passed',returned:'returned'})[a.status]||'awaiting_review'
    }
    if (f.assignmentId) Object.assign(n,{assignmentId:f.assignmentId,testId:f.testId??null,
      currentForAssignment:n.currentForWorkItem&&a.assignment?.assignmentId===f.assignmentId})
    if (f.type==='review_returned') n.causedReworkRunId=s.repairs.get(f.eventId)??null
    if (f.reason) n.reason=f.reason
    if (f.type==='execution_failed'||f.type==='transport_recovered') {
      n.incidentId=f.incidentId??f.eventId
      n.resolvedByEventId=s.incidents.get(n.incidentId)?.resolvedBy??null
    }
    return n
  })
  return {
    schemaVersion:SCHEMA_VERSION,managed:true,
    ...(s.policy.entryMode===ORDINARY_TECHNICAL_UI?{entryMode:ORDINARY_TECHNICAL_UI}:{}),
    scope:{workspaceId:s.policy.workspaceId,rootRunId:s.policy.rootRunId,caseId:s.policy.caseId},
    headerPhase,required,currentIncidentCount:incidentCount,
    readState:!closure?'not_yet_available':s.read?.closureSeal===closure.seal?'read':'awaiting_read',
    businessAcceptance:s.policy.businessMode==='none'?'not_required':
      closure&&s.business?.closureSeal===closure.seal?'accepted':'pending',
    archiveState:closure&&s.archive?.closureSeal===closure.seal?'archived':'active',
    lastVerifiedEventId:s.events.at(-1)?.eventId??null,
    technicalCloseout:closure&&{at:closure.at,sourceEventIds:closure.sourceEventIds},
    nodes,
  }
}

// Strict replay in server journal sequence, not order by browser display time.
export function replayReceiptFlow(spec,facts,{now=Date.now(), append=null}={}) {
  const s=base(normalizePolicy(spec))
  if (!Array.isArray(facts)||facts.length>1000) fail('FLOW_JOURNAL_LIMIT')
  for (const raw of facts) {
    if (!acceptFact(s,normalizeFact(raw),now).added) fail('FLOW_JOURNAL_NONCANONICAL')
  }
  const newObservation=append?acceptFact(s,normalizeFact(append),now):null
  return {view:view(s),closureSeal:currentClosure(s)?.seal??null,newObservation,
    activeAssignments:[...s.attempts.values()].filter(a=>s.units.get(a.workItemId).current===a.attemptId &&
        a.assignment && ['testing','passed','delivered_pending_review'].includes(a.status))
      .map(a=>({...a.assignment,startedEventId:a.start?.eventId??null})),
    activeAttempts:[...s.attempts.values()].filter(a=>s.units.get(a.workItemId).current===a.attemptId)
      .map(a=>({workItemId:a.workItemId,attemptId:a.attemptId,runId:a.runId,taskId:a.taskId,sessionId:a.sessionId,
       status:a.status,terminalSourceId:a.terminal?.sourceEventId??null,deliverySourceId:a.delivery?.sourceEventId??null,deliveryId:a.delivery?.deliveryId??null,
       outputVersion:a.delivery?.outputVersion??null,artifactSha256:a.delivery?.artifactSha256??null})),
  }
}

