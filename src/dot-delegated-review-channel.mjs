// Private, one-delivery technical review delegated within Dot. This is not an
// official Codex App Server identity and never sends or starts a model turn.
import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createHash,createPublicKey,randomBytes,verify} from 'node:crypto'
import {reviewPilotGrantBytes,reviewBindingFields} from './current-technical-review-pilot.mjs'

const B=[...reviewBindingFields]
const kind='raya/dot-max-technical-review/v1'
const label='Max · Dot 验收通道'
const grantKeys=['kind','grantId','authorityId','brokerMandateRef','reviewerId','reviewTaskDigest','reviewerKeySha256',
  'binding','checkId','verifierSha256','issuedAt','startBefore','operation']
const startKeys=['kind','grantId','grantDigest','bindingDigest','requestNonce','at']
const endKeys=['kind','grantId','grantDigest','bindingDigest','testNonce','measuredSha256','verdict','reason','at']
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,162}$/.test(x)
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
const line=(x,max=400)=>typeof x==='string'&&x===x.trim()&&x.length>0&&x.length<=max&&!/[\x00-\x1f\x7f]/.test(x)
const date=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))
const has=(x,a)=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===a.length&&a.every(k=>Object.hasOwn(x,k))
const match=(x,y,a)=>!!x&&!!y&&a.every(k=>x[k]!=null&&x[k]===y[k])
const hash=x=>createHash('sha256').update(x).digest('hex')
const remove=(obj,ks)=>Object.fromEntries(Object.entries(obj).filter(([k])=>!ks.includes(k)))
const err=code=>{throw Object.assign(new Error(code),{code})}
const canonical=reviewPilotGrantBytes
export const dotReviewSigningBytes=x=>canonical({domain:kind,payload:x})
export const dotReviewKeyDigest=x=>hash(createPublicKey(x).export({type:'spki',format:'der'}))
export const dotReviewKind=kind
const permitModes={grant:'grant',start:'start',end:'end'}

function privateBytes(root,filename,lim) {
  if(!path.isAbsolute(root)||!path.isAbsolute(filename)||root!==fs.realpathSync(root)||filename!==fs.realpathSync(filename)||
     !filename.startsWith(root+'/'))err('DOT_REVIEW_PRIVATE_EXACT_FILES_REQUIRED')
  const p=fs.lstatSync(root)
  if(!p.isDirectory()||p.uid!==process.getuid()||(p.mode&0o077))err('DOT_REVIEW_PRIVATE_EXACT_FILES_REQUIRED')
  const d=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try{
    const s=fs.fstatSync(d)
    if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o022)||!s.size||s.size>lim)
      err('DOT_REVIEW_PRIVATE_EXACT_FILES_REQUIRED')
    const b=fs.readFileSync(d),t=fs.fstatSync(d)
    if(b.length!==s.size||s.mtimeMs!==t.mtimeMs||s.ctimeMs!==t.ctimeMs||s.size!==t.size)err('DOT_REVIEW_INPUT_CHANGED')
    return b
  }finally{fs.closeSync(d)}
}
function decode(msg,key,fields){
  if(!has(msg,['payload','signature'])||!has(msg.payload,fields)||
     !/^[A-Za-z0-9_-]{86}$/.test(msg.signature||''))err('DOT_REVIEW_SIGNED_PROOF_REQUIRED')
  const s=Buffer.from(msg.signature,'base64url')
  if(s.toString('base64url')!==msg.signature||!verify(null,dotReviewSigningBytes(msg.payload),key,s))
    err('DOT_REVIEW_SIGNED_PROOF_REQUIRED')
  return msg.payload
}

export function createDotDelegatedReviewChannel({db,config,readCurrent,submit,mandateStillValid,clock=Date.now}={}) {
  if(config?.enabled!==true)return null
  const c=Object.freeze({...config,binding:Object.freeze({...config.binding})})
  if(!db||typeof readCurrent!=='function'||typeof submit!=='function'||typeof mandateStillValid!=='function'||
     !has(c.binding,B)||!B.every(k=>id(c.binding[k]))||!hex(c.binding.artifactSha256)||
     !id(c.authorityId)||!id(c.reviewerId)||!hex(c.reviewTaskDigest)||!id(c.checkId)||!hex(c.verifierSha256)||
     !path.isAbsolute(c.artifactRoot||'')||!path.isAbsolute(c.verifierRoot||'')||
     c.artifactRoot===c.verifierRoot||c.artifactRoot.startsWith(c.verifierRoot+'/')||c.verifierRoot.startsWith(c.artifactRoot+'/'))
    err('DOT_REVIEW_EXACT_CHANNEL_CONFIG_REQUIRED')
  const broker=createPublicKey(c.dotBrokerPublicKey),seat=createPublicKey(c.reviewerPublicKey)
  if(broker.asymmetricKeyType!=='ed25519'||seat.asymmetricKeyType!=='ed25519'||
     dotReviewKeyDigest(c.dotBrokerPublicKey)===dotReviewKeyDigest(c.reviewerPublicKey))
    err('DOT_REVIEW_SEPARATE_PINNED_KEYS_REQUIRED')
  const seatSha=dotReviewKeyDigest(c.reviewerPublicKey),scopeSha=hash(canonical(c.binding))
  const idFor=(g,s)=>'dot-review-'+g.grantId+'-'+s
  const stamp=()=>new Date(clock()).toISOString()
  const eventClock=x=>date(x)&&Date.parse(x)<=clock()+1000&&clock()-Date.parse(x)<10*60_000
  db.exec('CREATE TABLE IF NOT EXISTS ct_dot_delegated_review_v1 ('+
    'grant_id TEXT PRIMARY KEY,authority_id TEXT UNIQUE NOT NULL,delivery_id TEXT UNIQUE NOT NULL,'+
    'state TEXT NOT NULL,job TEXT NOT NULL)')
  const row=()=>db.prepare('SELECT * FROM ct_dot_delegated_review_v1 WHERE authority_id=?').get(c.authorityId)
  const pointers=new WeakMap(),active=new Set()
  function current(g){
    if(mandateStillValid(g,c)!==true)err('DOT_REVIEW_MANDATE_NOT_LIVE')
    const x=readCurrent(c.binding.runId)
    if(x?.active!==true||!match(x.binding,c.binding,B))err('DOT_REVIEW_VERSION_NOT_CURRENT')
    return x
  }
  function update(r,j,state) {
    const o=db.prepare('UPDATE ct_dot_delegated_review_v1 SET state=?,job=? WHERE grant_id=? AND state=?')
      .run(state,JSON.stringify(j),r.grant_id,r.state)
    if(o.changes!==1)err('DOT_REVIEW_WRONG_STATE')
    return {...r,state}
  }
  function state(expect){
    const r=row()
    if(!r||r.state!==expect)err('DOT_REVIEW_WRONG_STATE')
    const j=JSON.parse(r.job)
    current(j.grant)
    return {r,j}
  }
  function role(g){return {assignmentId:idFor(g,'seat'),reviewerId:c.reviewerId,authorityId:c.authorityId,actor:label}}
  function stillAssigned(f) {
    try {
      const r=row()
      if(!r||!['assigned','testing','measured','committing','passed','returned'].includes(r.state))return false
      const j=JSON.parse(r.job)
      if(['passed','returned'].includes(r.state)?!j.finalEventId:!active.has(j.grant.grantId))return false
      current(j.grant)
      return match(f,c.binding,['workspaceId','rootRunId','caseId','planId','workItemId','attemptId','runId','taskId',
            'sessionId','deliveryId','outputVersion','artifactSha256'])&&
        match(f,role(j.grant),['assignmentId','reviewerId','authorityId','actor'])
    }catch{return false}
  }
  function publish(j,type,sourceEventId,extra={}){
    const b=remove(c.binding,['dispatchEventId','deliveryEventId'])
    const eventId=idFor(j.grant,type)
    const token=Object.freeze({})
    pointers.set(token,{...b,...role(j.grant),type,eventId,sourceEventId,
      source:type==='review_assigned'?'review_authority':'reviewer',at:stamp(),...extra})
    try{
      const r=submit(token)
      if(!r?.ok||!r.added||r.eventId!==eventId)err('DOT_REVIEW_JOURNAL_REJECTED')
      return r.eventId
    }finally{pointers.delete(token)}
  }

  function reserve(signedGrant){
    const g=decode(signedGrant,broker,grantKeys)
    const times=date(g.issuedAt)&&date(g.startBefore)&&Date.parse(g.issuedAt)<=clock()+1000&&
      Date.parse(g.startBefore)>clock()&&Date.parse(g.startBefore)-Date.parse(g.issuedAt)<=20*60_000
    if(g.kind!==kind||g.operation!=='technical-only'||!id(g.grantId)||g.grantId.length>65||!id(g.brokerMandateRef)||
       !times||!has(g.binding,B)||!match(g.binding,c.binding,B)||g.reviewerKeySha256!==seatSha||
       !match(g,c,['authorityId','reviewerId','reviewTaskDigest','checkId','verifierSha256']))err('DOT_REVIEW_GRANT_SCOPE_MISMATCH')
    const x=current(g)
    if(x.phase!=='delivered_pending_review'||x.assigned)err('DOT_REVIEW_ALREADY_ASSIGNED')
    const j={grant:g,grantDigest:hash(dotReviewSigningBytes(g))}
    const q=db.prepare('INSERT OR IGNORE INTO ct_dot_delegated_review_v1 VALUES(?,?,?,?,?)')
      .run(g.grantId,c.authorityId,c.binding.deliveryId,'reserved',JSON.stringify(j))
    if(q.changes!==1)err('DOT_REVIEW_GRANT_ALREADY_CONSUMED')
    return {grantId:g.grantId,grantDigest:j.grantDigest,bindingDigest:scopeSha,started:false}
  }

  async function start(signedRequest) {
    let {r,j}=state('reserved')
    const g=j.grant,x=decode(signedRequest,seat,startKeys)
    if(x.kind!==kind+'/start'||!id(x.requestNonce)||!eventClock(x.at)||Date.parse(g.startBefore)<=clock()||
       x.grantId!==g.grantId||x.grantDigest!==j.grantDigest||x.bindingDigest!==scopeSha)
      err('DOT_REVIEW_SIGNED_START_WRONG_SCOPE')
    if(process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec'))err('DOT_REVIEW_NO_SUPPORTED_LOCAL_SANDBOX')
    const artifact=privateBytes(c.artifactRoot,c.artifactFile,16*1024*1024)
    const checker=privateBytes(c.verifierRoot,c.verifierFile,256*1024)
    if(hash(artifact)!==c.binding.artifactSha256||hash(checker)!==c.verifierSha256)err('DOT_REVIEW_INPUT_CHANGED')
    if(!path.isAbsolute(c.stagingRoot||'')||fs.realpathSync(c.stagingRoot)!==c.stagingRoot)err('DOT_REVIEW_PRIVATE_SCRATCH_REQUIRED')
    const storage=fs.lstatSync(c.stagingRoot)
    if(!storage.isDirectory()||storage.uid!==process.getuid()||(storage.mode&0o077))err('DOT_REVIEW_PRIVATE_SCRATCH_REQUIRED')
    j.requestNonce=x.requestNonce
    j.testNonce=randomBytes(20).toString('hex')
    j.testId='dot-check-'+j.testNonce
    r=update(r,j,'assigned')
    active.add(g.grantId)
    let tmp,done
    try {
      publish(j,'review_assigned','dot-grant-'+j.grantDigest.slice(0,44))
      tmp=fs.mkdtempSync(path.join(c.stagingRoot,'run-'))
      const input=path.join(tmp,'artifact.json'),script=path.join(tmp,'approved-check.mjs')
      fs.writeFileSync(input,artifact,{flag:'wx',mode:0o400})
      fs.writeFileSync(script,checker,{flag:'wx',mode:0o400})
      // This is fixed approved code, never dynamic input. The artifact remains
      // inert JSON/bytes. No network, child spawning or saved credentials.
      const jail='(version 1) (allow default) (deny network*) (deny file-write*)'
      const p=spawn('/usr/bin/sandbox-exec',['-p',jail,fs.realpathSync(process.execPath),'--permission',
         '--allow-fs-read='+script,'--allow-fs-read='+input,script,input],
         {cwd:tmp,env:{HOME:tmp,TMPDIR:tmp,PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','ignore']})
      done=once(p,'close')
      done.catch(()=>{})
      let stdout='',oversize=false
      p.stdout.setEncoding('utf8').on('data',x=>{if(stdout.length+x.length>8192)oversize=true;else if(!oversize)stdout+=x})
      await once(p,'spawn')
      if(!Number.isInteger(p.pid)||p.pid<2)err('DOT_REVIEW_NO_REAL_TEST_PROCESS')
      current(g)
      j.process={pid:p.pid,startedAt:stamp(),inputSha256:hash(artifact),verifierSha256:hash(checker)}
      const spawned='dot-local-spawn-'+hash(canonical([j.grantDigest,j.testNonce,j.process])).slice(0,45)
      r=update(r,j,'testing')
      j.startEventId=publish(j,'review_started',spawned,{testId:j.testId})
      const [exitCode,signal]=await done
      if(signal||oversize)err('DOT_REVIEW_LOCAL_RESULT_UNVERIFIED')
      current(g)
      let out
      try{out=JSON.parse(stdout)}catch{err('DOT_REVIEW_LOCAL_RESULT_UNVERIFIED')}
      if(!out||out.artifactSha256!==c.binding.artifactSha256||
         !((exitCode===0&&out.verdict==='pass')||(exitCode===1&&out.verdict==='return'&&line(out.reason))))
        err('DOT_REVIEW_LOCAL_RESULT_UNVERIFIED')
      j.result={pid:p.pid,exitCode,finishedAt:stamp(),stdoutSha256:hash(stdout),verdict:out.verdict,reason:out.reason||null}
      j.measuredSha256=hash(canonical([j.grantDigest,j.bindingDigest||scopeSha,j.testNonce,j.process,j.result]))
      r=update(r,j,'measured')
      return {grantId:g.grantId,grantDigest:j.grantDigest,bindingDigest:scopeSha,testNonce:j.testNonce,
        measuredSha256:j.measuredSha256,verdict:j.result.verdict,reason:j.result.reason,process:j.process,result:j.result}
    }catch(e){
      const last=row()
      if(last&&['assigned','testing','measured'].includes(last.state))update(last,j,'needs_reconcile')
      active.delete(g.grantId)
      throw e
    }finally {
      if(done)await done.catch(()=>{})
      if(tmp)fs.rmSync(tmp,{recursive:true,force:true})
    }
  }

  function conclude(signedConclusion) {
    const {r,j}=state('measured'),f=decode(signedConclusion,seat,endKeys)
    if(!active.has(j.grant.grantId)||f.kind!==kind+'/conclusion'||!eventClock(f.at)||f.at<j.result.finishedAt||
       f.grantId!==j.grant.grantId||f.grantDigest!==j.grantDigest||f.bindingDigest!==scopeSha||
       f.testNonce!==j.testNonce||f.measuredSha256!==j.measuredSha256||
       !match(f,j.result,['verdict'])||f.reason!==j.result.reason)err('DOT_REVIEW_CONCLUSION_UNBOUND')
    const locked=update(r,j,'committing')
    try{
      const final=f.verdict==='pass'?'passed':'returned'
      j.finalEventId=publish(j,'review_'+final,'dot-local-verdict-'+hash(dotReviewSigningBytes(f)).slice(0,43),
        {testId:j.testId,startEventId:j.startEventId,reason:f.reason??undefined})
      update(locked,j,final)
      return {technicalVerdict:f.verdict,businessAccepted:false,sourceLabel:label,finalEventId:j.finalEventId}
    }catch(e){
      const last=row()
      if(last?.state==='committing')update(last,j,'needs_reconcile')
      throw e
    }finally{active.delete(j.grant.grantId)}
  }

  return Object.freeze({reserve,start,conclude,
    status:()=>{const r=row();if(!r)return null
      const lost=['assigned','testing','measured','committing'].includes(r.state)&&!active.has(r.grant_id)
      return {state:lost?'needs_reconcile':r.state,grantId:r.grant_id,sourceLabel:label,businessAccepted:false}},
    extendAuthority(base={}){return Object.freeze({...base,verifyObservation:t=>{
      const p=pointers.get(t);pointers.delete(t)
      return p?{verified:true,fact:p}:base.verifyObservation?.(t)
    },isAssigned:f=>f?.authorityId===c.authorityId?stillAssigned(f):base.isAssigned?.(f)===true})}
  })
}

