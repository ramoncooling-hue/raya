// Narrow opt-in authority for new ordinary Raya technical-review receipts.
// Installed by a first-party host, never discovered from HTTP, shared login
// tokens, model output, source notes, or the human/business acceptance path.
import {nativeReceiptIdForDelivery} from './gemini-native-receipt-id.mjs'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import {createHash,createPublicKey,verify} from 'node:crypto'
import {ORDINARY_TECHNICAL_UI} from './receipt-flow.mjs'
import {reviewPilotGrantBytes,reviewBindingFields} from './current-technical-review-pilot.mjs'
import {createDotDelegatedReviewChannel,dotReviewKind,dotReviewKeyDigest,dotReviewSigningBytes} from './dot-delegated-review-channel.mjs'

const domain='raya/ordinary-technical-authority/v1'
const purpose='new-02-gemini-readonly-technical'
const dispatchKeys=['kind','enrollmentId','operationRef','dispatcherId','dispatcherProfileSha256',
  'reviewerId','reviewerProfileSha256','workspaceId','workspaceSha256','caseId','planId','workItemId',
  'agent','accessMode','model','route','geminiSupervision','supervisedProviderSha256','titleSha256','promptSha256','parentRunId','reworkOfEventId','priorBindingSha256','issuedAt','expiresAt']
const reviewGrantKeys=['kind','grantId','authorityId','brokerMandateRef','reviewerId','reviewTaskDigest','reviewerKeySha256',
  'binding','checkId','verifierSha256','issuedAt','startBefore','operation']
const viewKeys=['kind','enrollmentId','caseId','runId','nonce','issuedAt','expiresAt']
const readyKeys=['kind','enrollmentId','reviewerId','reviewerProfileSha256','dispatchSha256','issuedAt','expiresAt']
const bindings=reviewBindingFields
const ownKeys=(x,ks)=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k))
const id=(x,n=110)=>typeof x==='string'&&x.length<=n&&/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(x)
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
const stamp=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))
const display=x=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=75&&!/[\u0000-\u001f\u007f]/.test(x)
const hash=x=>createHash('sha256').update(x).digest('hex')
const die=code=>{throw Object.assign(new Error(code),{code})}
const match=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]!=null&&a[k]===b[k])
const reviewPrefix='ordinary-max-v1-'
const supervision='supervised-v1'
const loopback=new Set(['127.0.0.1','::1','::ffff:127.0.0.1'])
export const ordinaryTechnicalCommandBytes=p=>reviewPilotGrantBytes({domain,payload:p})
export const ordinaryTechnicalAuthorityKind=Object.freeze({dispatch:domain+'/dispatch',ready:domain+'/ready',currentDelivery:domain+'/current-delivery',purpose})

function parseProof(envelope,key,fields,bytes=ordinaryTechnicalCommandBytes){
  if(!ownKeys(envelope,['payload','signature'])||(fields&&!ownKeys(envelope.payload,fields))||
     !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature||''))return null
  const sig=Buffer.from(envelope.signature,'base64url')
  return sig.toString('base64url')===envelope.signature&&verify(null,bytes(envelope.payload),key,sig)?envelope.payload:null
}
const fresh=(p,now,max)=>stamp(p?.issuedAt)&&stamp(p?.expiresAt)&&Date.parse(p.issuedAt)<=now&&
  Date.parse(p.expiresAt)>now&&Date.parse(p.expiresAt)-Date.parse(p.issuedAt)<=max
function directory(dir,{privateOnly=true}={}){
  const x=fs.lstatSync(dir)
  if(!path.isAbsolute(dir)||fs.realpathSync(dir)!==dir||!x.isDirectory()||
     x.uid!==process.getuid()||x.mode&(privateOnly?0o077:0o022))die('ORDINARY_TECH_UNSAFE_DIRECTORY')
}
function bytes(filename,lim,{privateOnly=false}={}){
  if(fs.realpathSync(filename)!==filename)die('ORDINARY_TECH_UNSAFE_FILE')
  const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try{
    const a=fs.fstatSync(fd)
    if(!a.isFile()||a.uid!==process.getuid()||a.nlink!==1||a.mode&(privateOnly?0o077:0o022)||a.size<1||a.size>lim)
      die('ORDINARY_TECH_UNSAFE_FILE')
    const out=Buffer.alloc(a.size+1)
    const n=fs.readSync(fd,out,0,out.length,0),b=fs.fstatSync(fd)
    if(n!==a.size||b.size!==a.size||b.mtimeMs!==a.mtimeMs||b.ctimeMs!==a.ctimeMs)die('ORDINARY_TECH_FILE_CHANGED')
    return out.subarray(0,n)
  }finally{fs.closeSync(fd)}
}

// No web token or signing endpoint: the approved Dot broker stages one
// signed package in a canonical 0700 directory. The form can only trigger
// that exact operation; its cookie/body do not attest the person's identity.
// Commit consumes the signed operation reference in the existing journal.
export function createProtectedStagedOrdinaryApproval({
  directory:dir,expectedOrigin,dispatcherId,dispatcherProfileSha256,clock=Date.now,
}={}){
  let location
  try{location=new URL(expectedOrigin)}catch{die('ORDINARY_TECH_LOCAL_ORIGIN_REQUIRED')}
  if(location.origin!==expectedOrigin||location.protocol!=='http:'||
     !['127.0.0.1','[::1]','localhost'].includes(location.hostname)||
     !id(dispatcherId)||!hex(dispatcherProfileSha256))die('ORDINARY_TECH_LOCAL_ORIGIN_REQUIRED')
  directory(dir)
  const file=path.join(dir,'staged-dispatch.json')
  return (req,p)=>{
    try{
      if(req?.method!=='POST'||req.url!=='/api/v6/control-tower/dispatch'||
         !loopback.has(req.socket?.remoteAddress)||!loopback.has(req.socket?.localAddress)||
         req.socket.localPort!==Number(location.port||80)||req.headers?.host!==location.host||
         req.headers?.origin!==location.origin||req.headers.forwarded!=null||
         Object.keys(req.headers).some(k=>k.startsWith('x-forwarded-'))||
         (req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin'))return null
      directory(dir)
      const o=JSON.parse(bytes(file,24*1024,{privateOnly:true}).toString('utf8'))
      const a=o.dispatch?.payload
      if(!ownKeys(o,['dispatch','reviewerReady'])||!a||!fresh(a,clock(),5*60_000)||
         a.dispatcherId!==dispatcherId||a.dispatcherProfileSha256!==dispatcherProfileSha256||
         a.workspaceId!==p.workspaceId||a.workspaceSha256!==hash(p.workspacePath)||
         a.agent!==p.agent||a.accessMode!==p.accessMode||a.model!==(p.model??null)||
         a.titleSha256!==hash(p.title)||a.promptSha256!==hash(p.prompt)||
         a.parentRunId!==(p.parentRunId||null)||a.reworkOfEventId!==(p.reworkOfEventId||null)||!id(a.operationRef))return null
      // Authorization (both actual signatures and seat/mandate scope) is
      // checked by createOrdinaryTechnicalReviewAuthority, not by this reader.
      return Object.freeze({principalId:dispatcherId,profileSha256:dispatcherProfileSha256,operationRef:a.operationRef,
        dispatch:o.dispatch,reviewerReady:o.reviewerReady})
    }catch{return null}
  }
}

export function createOrdinaryTechnicalReviewAuthority({
  config=null,baseAuthority=null,getTrustedApproval,isEnrollmentLive,isNativeRouteReady,clock=Date.now,
}={}){
  if(config?.enabled!==true)return null
  const c=Object.freeze({...config})
  if(c.purpose!==purpose||c.workspaceId!=='02'||c.model!=='gpt-6.3-astra'||c.effort!=='max'||
     !['enrollmentId','dispatcherId','reviewerId','checkId','caseId','planId','workItemId'].every(k=>id(c[k]))||
     !stamp(c.issuedAt)||!stamp(c.validUntil)||Date.parse(c.validUntil)<=Date.parse(c.issuedAt)||
     Date.parse(c.validUntil)-Date.parse(c.issuedAt)>2*60*60_000||
     ![1,2].includes(c.maxAttempts)||
     (c.requireSupervisedGemini===true&&!hex(c.supervisedProviderSha256))||
     (c.supervisedProviderSha256!=null&&!hex(c.supervisedProviderSha256))||
     c.dispatcherId===c.reviewerId||!display(c.dispatcherLabel)||
     !['dispatcherProfileSha256','reviewerProfileSha256','reviewTaskDigest','verifierSha256'].every(k=>hex(c[k]))||
     c.dispatcherProfileSha256===c.reviewerProfileSha256||
     [getTrustedApproval,isEnrollmentLive,isNativeRouteReady].some(x=>typeof x!=='function'))
    die('ORDINARY_TECH_EXPLICIT_ENROLLMENT_REQUIRED')
  for(const d of ['workspacePath','artifactRoot','verifierRoot','stagingRoot']){
    directory(c[d],{privateOnly:d!=='workspacePath'})
  }
  const dirs=[c.workspacePath,c.artifactRoot,c.verifierRoot,c.stagingRoot]
  if(dirs.some((x,i)=>dirs.some((y,j)=>i!==j&&(x===y||x.startsWith(y+'/'))))||
     path.dirname(c.verifierFile)!==c.verifierRoot||
     hash(bytes(c.verifierFile,256*1024,{privateOnly:true}))!==c.verifierSha256)die('ORDINARY_TECH_INVALID_APPROVED_VERIFIER')
  const dispatcher=createPublicKey(c.dispatcherPublicKey),reviewer=createPublicKey(c.reviewerPublicKey)
  const dispatcherKeySha256=dotReviewKeyDigest(c.dispatcherPublicKey),reviewerKeySha256=dotReviewKeyDigest(c.reviewerPublicKey)
  if(dispatcher.asymmetricKeyType!=='ed25519'||reviewer.asymmetricKeyType!=='ed25519'||dispatcherKeySha256===reviewerKeySha256)
    die('ORDINARY_TECH_INDEPENDENT_IDENTITIES_REQUIRED')
  const workspaceSha256=hash(c.workspacePath)
  const membership=Object.freeze({enrollmentId:c.enrollmentId,dispatcherId:c.dispatcherId,reviewerId:c.reviewerId,
    dispatcherKeySha256,reviewerKeySha256,dispatcherProfileSha256:c.dispatcherProfileSha256,
    reviewerProfileSha256:c.reviewerProfileSha256,workspaceId:c.workspaceId,purpose,
    caseId:c.caseId,planId:c.planId,workItemId:c.workItemId,issuedAt:c.issuedAt,validUntil:c.validUntil,maxAttempts:c.maxAttempts,
    allowNativeContinuation:c.allowNativeContinuation===true,requireSupervisedGemini:c.requireSupervisedGemini===true,
    supervisedProviderSha256:c.supervisedProviderSha256??null})
  // History uses the original enrollment digest; if revoked, block new facts,
  // don't overwrite an already recorded verdict or identify it as current work.
  const enrollmentSha256=hash(reviewPilotGrantBytes(membership))
  let app=null
  const hosts=new Map()
  const sameEnrollment=p=>p?.entryMode===ORDINARY_TECHNICAL_UI&&p.workspaceId===c.workspaceId&&
    p.businessMode==='none'&&p.reviewerId===c.reviewerId&&p.dispatcherId===c.dispatcherId&&
    p.caseId===c.caseId&&p.planId===c.planId&&p.enrollmentSha256===enrollmentSha256&&
    p.workItems?.length===1&&p.workItems[0]?.id===c.workItemId&&p.workItems[0]?.required===true
  const live=()=>{try{return !!app&&clock()>=Date.parse(c.issuedAt)&&clock()<Date.parse(c.validUntil)&&isEnrollmentLive(membership)===true&&
    hash(bytes(c.verifierFile,256*1024,{privateOnly:true}))===c.verifierSha256}catch{return false}}
  const caseFor=caseId=>{
    if(!app||!id(caseId))return null
    const row=app.store.db.prepare('SELECT policy FROM ct_receipt_flow_cases_v1 WHERE case_id=?').get(caseId)
    return row?JSON.parse(row.policy):null
  }
  const proofBytes=(b)=>{
    if(!id(b?.runId,155)||!hex(b.artifactSha256)||b.outputVersion!=='sha256:'+b.artifactSha256)return null
    const nativeId=nativeReceiptIdForDelivery(b.deliveryId,b.runId)
    if(!nativeId)return null
    const taskRoot=path.join(c.workspacePath,'.gemini-task')
    const folder=path.join(taskRoot,nativeId)
    try{
      directory(taskRoot,{privateOnly:false});directory(folder,{privateOnly:false})
      const out=bytes(path.join(folder,'result.md'),8*1024*1024)
      return hash(out)===b.artifactSha256&&out.toString('utf8').trimEnd().split(/\r?\n/).at(-1)?.trim()==='DONE'?out:null
    }catch{return null}
  }
  function persistedDispatch(b){
    const r=app.store.db.prepare(
      "SELECT fact FROM ct_receipt_flow_obs_v1 WHERE case_id=? AND run_id=? AND task_id=? AND json_extract(fact,'$.type')='dispatch_requested' LIMIT 2"
    ).all(b.caseId,b.runId,b.taskId)
    if(r.length!==1)return null
    const f=JSON.parse(r[0].fact)
    return f.sourceEventId===b.dispatchEventId&&f.sessionId===b.sessionId&&f.dispatcherId===c.dispatcherId&&
      f.enrollmentSha256===enrollmentSha256&&hex(f.dispatchApprovalSha256)?f:null
  }
  function currentReturn(caseId,parentRunId,causeId){
    if(!id(causeId,155))return null
    const row=app.store.db.prepare('SELECT fact FROM ct_receipt_flow_obs_v1 WHERE case_id=? AND event_id=?').get(caseId,causeId)
    const back=row?JSON.parse(row.fact):null
    if(back?.type!=='review_returned'||back.rootRunId!==parentRunId||back.reviewerId!==c.reviewerId)return null
    const cur=app.getReceiptFlowTechnicalContext(back.runId)
    if(cur?.active!==true||cur.phase!=='returned'||!match(cur.binding,back,[
      'caseId','rootRunId','planId','workItemId','runId','attemptId','taskId','sessionId','deliveryId','outputVersion','artifactSha256'
    ]))return null
    const delivered=app.store.db.prepare(
      "SELECT fact FROM ct_receipt_flow_obs_v1 WHERE case_id=? AND run_id=? AND json_extract(fact,'$.type')='delivered' LIMIT 2"
    ).all(caseId,cur.binding.runId)
    if(delivered.length!==1)return null
    const d=JSON.parse(delivered[0].fact)
    if(!id(d.nativeSid,155)||d.sourceEventId!==cur.binding.deliveryEventId||
       !match(d,cur.binding,['attemptId','sessionId','deliveryId','outputVersion','artifactSha256']))return null
    return Object.freeze({binding:cur.binding,returnEventId:causeId,priorNativeSid:d.nativeSid})
  }
  const returnDigest=r=>hash(reviewPilotGrantBytes(r))
  function verifyOrdinaryTechnicalRequest(request,p){
    try{
      if(!live()||p.entryMode!==ORDINARY_TECHNICAL_UI||
         !loopback.has(request.socket?.remoteAddress)||
         p.workspaceId!==c.workspaceId||p.workspacePath!==c.workspacePath||p.agent!=='Gemini'||
         p.accessMode!=='read'||p.openNative||!p.title||!p.prompt)return null
      // This trusted transport resolves the exact first-party operation for
      // THIS request. Public bodies have no (and cannot set) this host hook.
      const g=getTrustedApproval(request,p)
      if(g?.principalId!==c.dispatcherId||g.profileSha256!==c.dispatcherProfileSha256)return null
      const a=parseProof(g.dispatch,dispatcher,dispatchKeys),s=parseProof(g.reviewerReady,reviewer,readyKeys)
      const now=clock()
      if(!a||!s||a.kind!==ordinaryTechnicalAuthorityKind.dispatch||s.kind!==ordinaryTechnicalAuthorityKind.ready||
         !fresh(a,now,5*60_000)||!fresh(s,now,5*60_000)||Date.parse(s.expiresAt)>Date.parse(a.expiresAt)||
         Date.parse(a.expiresAt)>Date.parse(c.validUntil)||
         !match(a,membership,['enrollmentId','dispatcherId','reviewerId','dispatcherProfileSha256','reviewerProfileSha256',
           'workspaceId','caseId','planId','workItemId'])||
         !match(s,membership,['enrollmentId','reviewerId','reviewerProfileSha256'])||
         !['operationRef','caseId','planId','workItemId'].every(k=>id(a[k]))||
         a.operationRef!==g.operationRef||a.workspaceSha256!==workspaceSha256||
         a.titleSha256!==hash(p.title)||a.promptSha256!==hash(p.prompt)||
         a.agent!==p.agent||a.accessMode!==p.accessMode||a.model!==(p.model??null)||
         !['new_attempt','same_native_followup'].includes(a.route)||
         (!c.requireSupervisedGemini&&a.geminiSupervision===null?a.supervisedProviderSha256!==null:
            (a.geminiSupervision!==supervision||!hex(c.supervisedProviderSha256)||a.supervisedProviderSha256!==c.supervisedProviderSha256))||
         (a.route==='same_native_followup'&&(!c.allowNativeContinuation||!p.parentRunId||p.model!=null))||
         a.parentRunId!==(p.parentRunId||null)||a.reworkOfEventId!==(p.reworkOfEventId||null)||
         s.dispatchSha256!==hash(ordinaryTechnicalCommandBytes(a)))return null
      const prior=caseFor(a.caseId)
      let nativeContinuationSid
      if(p.parentRunId){
        const attempts=app.store.db.prepare(
          "SELECT COUNT(*) n FROM ct_receipt_flow_obs_v1 WHERE case_id=? AND json_extract(fact,'$.type')='dispatch_requested'"
        ).get(a.caseId).n
        if(attempts>=c.maxAttempts)return null
        if(!sameEnrollment(prior)||prior.rootRunId!==p.parentRunId||prior.planId!==a.planId||
           prior.workItems[0].id!==a.workItemId)return null
        const returned=currentReturn(a.caseId,p.parentRunId,p.reworkOfEventId)
        if(!returned||a.priorBindingSha256!==returnDigest(returned))return null
        if(a.route==='same_native_followup')nativeContinuationSid=returned.priorNativeSid
      }else if(prior||a.priorBindingSha256!==null)return null
      const native=isNativeRouteReady(Object.freeze({workspaceId:c.workspaceId,workspacePath:c.workspacePath,
        agent:p.agent,accessMode:p.accessMode,runId:p.runId,parentRunId:p.parentRunId||null,model:p.model??null,
        route:a.route,geminiSupervision:a.geminiSupervision,supervisedProviderSha256:a.supervisedProviderSha256,
        ...(nativeContinuationSid?{nativeContinuationSid}:{})}))
      if(a.geminiSupervision===supervision
        ? (native?.ready!==true||native.geminiSupervision!==supervision||native.providerSha256!==c.supervisedProviderSha256)
        : (native!==true&&native?.ready!==true))return null
      const auditDigest=hash(reviewPilotGrantBytes([g.dispatch,g.reviewerReady]))
      return {verified:true,dispatcherAuthenticated:true,nativeBindingReady:true,maxReviewerReady:true,
        reviewModel:c.model,reviewEffort:c.effort,reviewerId:c.reviewerId,dispatcherId:c.dispatcherId,actor:c.dispatcherLabel,
        enrollmentSha256,dispatchApprovalSha256:auditDigest,intentId:a.operationRef,
        ...(nativeContinuationSid?{nativeContinuationSid}:{}),
        ...(a.geminiSupervision===supervision?{geminiSupervision:supervision,supervisionDigest:a.supervisedProviderSha256}:{}),
        workspaceId:c.workspaceId,workspacePath:c.workspacePath,agent:p.agent,accessMode:p.accessMode,
        runId:p.runId,sessionId:p.sessionId,taskId:p.taskId,
        caseId:a.caseId,planId:a.planId,workItemId:a.workItemId,reworkOfEventId:a.reworkOfEventId,
        policy:{caseId:a.caseId,planId:a.planId,rootRunId:p.parentRunId||p.runId,workspaceId:c.workspaceId,
          workItems:[{id:a.workItemId,required:true}],businessMode:'none'}}
    }catch{return null}
  }
  function authorityIdFor(b){return reviewPrefix+hash(reviewPilotGrantBytes([enrollmentSha256,b])).slice(0,44)}
  function rowFor(a){
    if(!app.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ct_dot_delegated_review_v1'").get())return null
    return app.store.db.prepare('SELECT authority_id,state,job FROM ct_dot_delegated_review_v1 WHERE authority_id=?').get(a)
  }
  function checkBound(b){
    const p=caseFor(b?.caseId)
    if(!sameEnrollment(p)||p.rootRunId!==b.rootRunId||p.planId!==b.planId||p.workItems[0].id!==b.workItemId||
       !ownKeys(b,bindings))return null
    const f=persistedDispatch(b)
    return f&&proofBytes(b)?f:null
  }
  function arm(b,{previouslySealed=false}={}){
    const f=checkBound(b)
    if(!f)die('ORDINARY_TECH_BOUND_DELIVERY_REQUIRED')
    const aid=authorityIdFor(b)
    if(hosts.has(aid))return hosts.get(aid)
    const content=proofBytes(b)
    if(!content)die('ORDINARY_TECH_BOUND_DELIVERY_REQUIRED')
    const file=path.join(c.artifactRoot,aid+'.bin')
    if(!previouslySealed){
      try{fs.writeFileSync(file,content,{flag:'wx',mode:0o400})}
      catch(e){if(e.code!=='EEXIST')throw e}
    }
    if(hash(bytes(file,8*1024*1024,{privateOnly:true}))!==b.artifactSha256)die('ORDINARY_TECH_SEALED_ARTIFACT_CHANGED')
    const host=createDotDelegatedReviewChannel({db:app.store.db,
      config:{enabled:true,authorityId:aid,binding:b,reviewerId:c.reviewerId,reviewTaskDigest:c.reviewTaskDigest,
        checkId:c.checkId,verifierSha256:c.verifierSha256,dotBrokerPublicKey:c.dispatcherPublicKey,
        reviewerPublicKey:c.reviewerPublicKey,artifactRoot:c.artifactRoot,artifactFile:file,verifierRoot:c.verifierRoot,
        verifierFile:c.verifierFile,stagingRoot:c.stagingRoot},
      readCurrent:rid=>app.getReceiptFlowTechnicalContext(rid),submit:token=>app.observeReceiptFlow(token),
      mandateStillValid:g=>{
        const row=rowFor(aid)
        return (['passed','returned'].includes(row?.state)||live())&&
          g.brokerMandateRef==='ordinary-dispatch-'+f.dispatchApprovalSha256&&!!checkBound(b)
      },clock})
    const h=Object.freeze({host,authority:host.extendAuthority()})
    hosts.set(aid,h)
    return h
  }
  function restore(aid){
    if(!id(aid)||!aid.startsWith(reviewPrefix))return null
    const found=hosts.get(aid)
    if(found)return found
    try{
      const row=rowFor(aid)
      if(!row)return null
      const g=JSON.parse(row.job).grant
      if(g.authorityId!==aid||authorityIdFor(g.binding)!==aid||!checkBound(g.binding))return null
      const actual=app.getReceiptFlowTechnicalContext(g.binding.runId)
      // Reopening is read-only. The sealed file must already exist; a
      // projection, revoked approval or restarted verifier cannot create it.
      if(!actual?.active||!match(actual.binding,g.binding,bindings)||
         hash(bytes(path.join(c.artifactRoot,aid+'.bin'),8*1024*1024,{privateOnly:true}))!==g.binding.artifactSha256)return null
      return arm(actual.binding,{previouslySealed:true})
    }catch{return null}
  }
  function getBoundReview(runId){
    if(!live())die('ORDINARY_TECH_ENROLLMENT_NOT_LIVE')
    const x=app.getReceiptFlowTechnicalContext(runId), f=x?.active&&checkBound(x.binding)
    if(!f)die('ORDINARY_TECH_BOUND_DELIVERY_REQUIRED')
    let reworkProposal
    if(x.phase==='returned'){
      const attempts=app.store.db.prepare(
        "SELECT COUNT(*) n FROM ct_receipt_flow_obs_v1 WHERE case_id=? AND json_extract(fact,'$.type')='dispatch_requested'"
      ).get(x.binding.caseId).n
      const decisions=app.store.db.prepare(
        "SELECT event_id FROM ct_receipt_flow_obs_v1 WHERE case_id=? AND run_id=? AND json_extract(fact,'$.type')='review_returned' LIMIT 2"
      ).all(x.binding.caseId,x.binding.runId)
      const prior=attempts<c.maxAttempts&&decisions.length===1
        ?currentReturn(x.binding.caseId,x.binding.rootRunId,decisions[0].event_id):null
      if(prior)reworkProposal={parentRunId:x.binding.rootRunId,reworkOfEventId:prior.returnEventId,
        priorBindingSha256:returnDigest(prior)}
    }
    return {binding:x.binding,phase:x.phase,assigned:x.assigned,authorityId:authorityIdFor(x.binding),
      ...(reworkProposal?{reworkProposal}:{}),
      brokerMandateRef:'ordinary-dispatch-'+f.dispatchApprovalSha256,
      reviewerId:c.reviewerId,reviewerKeySha256,reviewTaskDigest:c.reviewTaskDigest,
      checkId:c.checkId,verifierSha256:c.verifierSha256}
  }
  function reserve(envelope){
    const g=parseProof(envelope,dispatcher,reviewGrantKeys,dotReviewSigningBytes)
    if(!g?.binding||g.kind!==dotReviewKind||g.operation!=='technical-only'||!live()||!id(g.grantId,65)||
       !fresh({issuedAt:g.issuedAt,expiresAt:g.startBefore},clock(),20*60_000)||
       Date.parse(g.startBefore)>Date.parse(c.validUntil))
      die('ORDINARY_TECH_SIGNED_DELEGATION_REQUIRED')
    const x=getBoundReview(g.binding.runId)
    if(x.phase!=='delivered_pending_review'||x.assigned||!ownKeys(g.binding,bindings)||
       !match(x.binding,g.binding,bindings)||!match(x,g,['authorityId','brokerMandateRef','reviewerId','reviewerKeySha256',
       'reviewTaskDigest','checkId','verifierSha256']))die('ORDINARY_TECH_WRONG_CURRENT_DELEGATION')
    if(rowFor(x.authorityId))die('ORDINARY_TECH_DELIVERY_ALREADY_RESERVED')
    return arm(x.binding).host.reserve(envelope)
  }
  function jobHost(grantId) {
    if(!live()||!id(grantId,65))die('ORDINARY_TECH_ENROLLMENT_NOT_LIVE')
    if(!app.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ct_dot_delegated_review_v1'").get())
      die('ORDINARY_TECH_UNKNOWN_DELEGATION')
    const row=app.store.db.prepare('SELECT authority_id FROM ct_dot_delegated_review_v1 WHERE grant_id=?').get(grantId)
    const h=restore(row?.authority_id)
    if(!h)die('ORDINARY_TECH_UNKNOWN_DELEGATION')
    return h.host
  }
  function readMode(id) {
    try{return caseFor(id)?.entryMode===ORDINARY_TECHNICAL_UI}catch{return false}
  }
  const authority=Object.freeze({...baseAuthority,verifyOrdinaryTechnicalRequest,
    checkScope:p=>p?.entryMode===ORDINARY_TECHNICAL_UI?sameEnrollment(p):baseAuthority?.checkScope?.(p)===true,
    checkWorkspace:(id,physical)=>id===c.workspaceId&&physical===c.workspacePath||
      baseAuthority?.checkWorkspace?.(id,physical)===true,
    checkCurrentDelivery:(a,p)=>p?.entryMode===ORDINARY_TECHNICAL_UI?sameEnrollment(p)&&!!proofBytes(a):
      baseAuthority?.checkCurrentDelivery?.(a,p)===true,
    verifyObservation:t=>{
      for(const h of hosts.values()){
        const v=h.authority.verifyObservation(t)
        if(v?.verified===true)return readMode(v.fact?.caseId)?v:null
      }
      const v=baseAuthority?.verifyObservation?.(t)
      return v?.verified===true&&!readMode(v.fact?.caseId)?v:null
    },
    isAssigned:f=>readMode(f?.caseId)?restore(f.authorityId)?.authority.isAssigned(f)===true:
      baseAuthority?.isAssigned?.(f)===true,
  })
  const localMembership=Object.freeze({...membership,enrollmentSha256})
  return Object.freeze({authority,
    // Protected in-process API used by the separate owner closure host.
    // No proof material or write authority can be obtained from this.
    localMembership:()=>app?localMembership:null,
    bindApp(x){if(app||!x?.store?.db||typeof x.getReceiptFlowTechnicalContext!=='function'||
      typeof x.observeReceiptFlow!=='function')die('ORDINARY_TECH_REAL_RAYA_HOST_REQUIRED')
      app=x
    },
    getBoundReview,reserve,
    start:o=>jobHost(o?.payload?.grantId).start(o),
    conclude:o=>jobHost(o?.payload?.grantId).conclude(o),
    // Trusted caller only. Useful for the existing authorized UI adapter to
    // sign the prior exact delivered/returned snapshot, not to pick a SID.
    priorReturnEvidence:(caseId,parentRunId,cause)=>live()?currentReturn(caseId,parentRunId,cause):null,
  })
}

// Optional protected operator/reviewer IPC. Same original Raya process, no
// HTTP endpoint, no credentials written, no model launch, no owner/business
// actions. A process with only shared Raya HTTP access cannot call it.
export function createOrdinaryTechnicalCommandHost({enabled=false,directory:dir,enrollment,host,clock=Date.now}={}){
  if(enabled!==true)return null
  directory(dir)
  if(!enrollment||!id(enrollment.caseId)||!id(enrollment.enrollmentId)||
     !['getBoundReview','reserve','start','conclude'].every(k=>typeof host?.[k]==='function'))
    die('ORDINARY_TECH_COMMAND_SCOPE_REQUIRED')
  const dispatcher=createPublicKey(enrollment.dispatcherPublicKey)
  if(dispatcher.asymmetricKeyType!=='ed25519')die('ORDINARY_TECH_COMMAND_SCOPE_REQUIRED')
  const caseId=enrollment.caseId,enrollmentId=enrollment.enrollmentId
  const sockFile=path.join(dir,'cmd.sock')
  let server=null,ready=false
  const seen=new Map()
  async function execute(raw){
    if(!ready||!ownKeys(raw,['op','envelope']))die('ORDINARY_TECH_COMMAND_NOT_READY')
    const e=raw.envelope
    if(raw.op==='snapshot'){
      const g=parseProof(e,dispatcher,viewKeys),n=clock()
      if(!g||g.kind!==ordinaryTechnicalAuthorityKind.currentDelivery||g.enrollmentId!==enrollmentId||
         g.caseId!==caseId||!id(g.runId,155)||!id(g.nonce)||!fresh(g,n,3*60_000))die('ORDINARY_TECH_COMMAND_SNAPSHOT_SCOPE')
      for(const [k,v] of seen)if(v<=n)seen.delete(k)
      if(seen.has(g.nonce)||seen.size>=32)die('ORDINARY_TECH_COMMAND_SNAPSHOT_NONCE')
      const current=host.getBoundReview(g.runId)
      if(current.binding?.caseId!==caseId)die('ORDINARY_TECH_COMMAND_SNAPSHOT_SCOPE')
      seen.set(g.nonce,Date.parse(g.expiresAt))
      return current
    }
    if(raw.op==='reserve')return host.reserve(e)
    if(raw.op==='start')return host.start(e)
    if(raw.op==='conclude')return host.conclude(e)
    die('ORDINARY_TECH_COMMAND_TECHNICAL_ONLY')
  }
  async function listen(){
    if(server)die('ORDINARY_TECH_COMMAND_ALREADY_STARTED')
    directory(dir)
    try{fs.lstatSync(sockFile);die('ORDINARY_TECH_COMMAND_PATH_IN_USE')}
    catch(e){if(e.code!=='ENOENT')throw e}
    server=net.createServer({allowHalfOpen:true},s=>{
      s.setEncoding('utf8')
      let packet='',dispatched=false
      s.on('error',()=>{})
      s.on('end',()=>{if(!dispatched)s.end()})
      s.setTimeout(5000,()=>{if(!dispatched)s.destroy()})
      const reply=data=>{if(!s.destroyed)s.end(JSON.stringify(data)+'\n')}
      s.on('data',buf=>{
        if(dispatched)return
        packet+=buf
        if(Buffer.byteLength(packet)>24*1024){
          dispatched=true;reply({ok:false,code:'ORDINARY_TECH_COMMAND_INPUT_TOO_LARGE'});return
        }
        const end=packet.indexOf('\n')
        if(end<0)return
        dispatched=true
        if(packet.slice(end+1).trim()){reply({ok:false,code:'ORDINARY_TECH_COMMAND_ONE_OPERATION'});return}
        let msg
        try{msg=JSON.parse(packet.slice(0,end))}
        catch{reply({ok:false,code:'ORDINARY_TECH_COMMAND_PARSE_REFUSED'});return}
        execute(msg).then(value=>reply({ok:true,value}),e=>reply({ok:false,code:e?.code||'ORDINARY_TECH_COMMAND_REFUSED'}))
      })
    })
    server.maxConnections=8
    return new Promise((resolve,reject)=>{
      server.once('error',reject)
      server.listen(sockFile,()=>{
        try{
          const x=fs.lstatSync(sockFile)
          if(!x.isSocket()||x.uid!==process.getuid())die('ORDINARY_TECH_COMMAND_UNSAFE_PATH')
          fs.chmodSync(sockFile,0o600)
          server.on('error',()=>{ready=false})
          ready=true;resolve(sockFile)
        }catch(e){server.close();reject(e)}
      })
    })
  }
  return Object.freeze({listen,isReady:()=>ready,close:()=>new Promise(resolve=>{
    ready=false
    return server?server.close(()=>resolve()):resolve()
  })})
}
