// Optional local bootstrap for ONE current-version case. Default file absence
// is inert. No browser/App hooks, TCC changes, public review endpoint, model
// commands, or generic role/user authorization.
import {nativeReceiptIdForDelivery} from './gemini-native-receipt-id.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import {createHash,createPublicKey,verify} from 'node:crypto'
import {createDotDelegatedReviewChannel,dotReviewKeyDigest} from './dot-delegated-review-channel.mjs'
import {reviewPilotGrantBytes,reviewBindingFields} from './current-technical-review-pilot.mjs'

const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,155}$/.test(x)
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
const pureFile=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,80}\.mjs$/.test(x)
const hash=x=>createHash('sha256').update(x).digest('hex')
const fail=code=>{throw Object.assign(new Error(code),{code})}
const exact=(x,ks)=>!!x&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k))
const equal=(x,y,ks)=>!!x&&!!y&&ks.every(k=>x[k]===y[k])
const goodTime=(x,n,ms)=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&Date.parse(x)>n&&Date.parse(x)-n<=ms
const commandDomain='raya/current-dot-local-pilot-command/v1'
export const dotLocalPilotCommandBytes=p=>reviewPilotGrantBytes({domain:commandDomain,payload:p})
const askKeys=['kind','nonce','validBefore','caseId','workspaceId','parentRunId','reworkOfEventId','titleSha256','promptSha256']
const viewKeys=['kind','nonce','validBefore','caseId','runId']
const onlyCaseCfg=['schemaVersion','enabled','caseId','planId','workspaceId','workspacePath','workItemId','authorityId',
 'reviewerId','reviewTaskDigest','checkId','verifierName','verifierSha256','dotBrokerPublicKey','reviewerPublicKey','maxReviewRounds']
const under=(p,root)=>p.startsWith(root+'/')

function privateDir(dir) {
  const s=fs.lstatSync(dir)
  if(fs.realpathSync(dir)!==dir||!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077))
    fail('DOT_LOCAL_PROTECTED_DIR_REQUIRED')
}
function bytes(file,maximum,{strict=true}={}) {
  let fd
  try {
    if(fs.realpathSync(file)!==file)fail('DOT_LOCAL_NO_SYMLINK_INPUT')
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const a=fs.fstatSync(fd)
    if(!a.isFile()||a.uid!==process.getuid()||a.nlink!==1||(a.mode&(strict?0o077:0o022))||
       a.size<1||a.size>maximum)fail('DOT_LOCAL_FILE_NOT_PROTECTED')
    const b=fs.readFileSync(fd),t=fs.fstatSync(fd)
    if(b.length!==a.size||a.size!==t.size||a.mtimeMs!==t.mtimeMs||a.ctimeMs!==t.ctimeMs)fail('DOT_LOCAL_INPUT_CHANGED')
    return b
  }finally{if(fd!==undefined)fs.closeSync(fd)}
}

export function loadLocalDotTechnicalPilot({
 directory=path.join(os.homedir(),'.config','raya','dot-current-pilot-v1'), clock=Date.now,
}={}) {
  if(!path.isAbsolute(directory))fail('DOT_LOCAL_PROTECTED_DIR_REQUIRED')
  const file=path.join(directory,'pilot.json')
  if(!fs.existsSync(file))return null
  privateDir(directory)
  const raw=bytes(file,32_000), boundConfigDigest=hash(raw)
  const c=JSON.parse(raw)
  if(c?.enabled===false)return null
  if(!exact(c,onlyCaseCfg)||c.schemaVersion!==1||c.enabled!==true||
    !['caseId','planId','workspaceId','workItemId','authorityId','reviewerId','checkId'].every(k=>id(c[k]))||
    c.authorityId.length>110||![1,2].includes(c.maxReviewRounds)||
    !hex(c.reviewTaskDigest)||!hex(c.verifierSha256)||!pureFile(c.verifierName)||
    !path.isAbsolute(c.workspacePath)||fs.realpathSync(c.workspacePath)!==c.workspacePath)
    fail('DOT_LOCAL_ONE_CASE_CONFIG_REQUIRED')
  const broker=createPublicKey(c.dotBrokerPublicKey),reviewer=createPublicKey(c.reviewerPublicKey)
  if(broker.asymmetricKeyType!=='ed25519'||reviewer.asymmetricKeyType!=='ed25519'||
    dotReviewKeyDigest(c.dotBrokerPublicKey)===dotReviewKeyDigest(c.reviewerPublicKey))fail('DOT_LOCAL_PINNED_TWO_KEYS_REQUIRED')
  const fixedPolicy={caseId:c.caseId,planId:c.planId,workspaceId:c.workspaceId,
    workItems:[{id:c.workItemId,required:true}],businessMode:'none'}
  const verifierRoot=path.join(directory,'approved-check'),stagingRoot=path.join(directory,'scratch'),
    artifactRoot=path.join(directory,'evidence'),verifierFile=path.join(verifierRoot,c.verifierName),
    socketFile=path.join(directory,'command.sock')
  for(const d of [verifierRoot,stagingRoot,artifactRoot])privateDir(d)
  if(hash(bytes(verifierFile,256*1024))!==c.verifierSha256)fail('DOT_LOCAL_VERIFIER_CHANGED')
  let app=null,server=null,socketReady=false
  const hosts=new Map()
  const authorityPrefix=c.authorityId+'-d-'
  const authorityFor=b=>authorityPrefix+hash(reviewPilotGrantBytes(b)).slice(0,32)
  const exactCase=b=>b?.workspaceId===c.workspaceId&&b.caseId===c.caseId&&
    b.planId===c.planId&&b.workItemId===c.workItemId
  function roundRows(){
    if(!app?.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ct_dot_delegated_review_v1'").get())return []
    return app.store.db.prepare(`SELECT grant_id, authority_id, job FROM ct_dot_delegated_review_v1
      WHERE substr(authority_id,1,?)=? LIMIT ?`).all(authorityPrefix.length,authorityPrefix,c.maxReviewRounds+1)
  }
  // Disabling/replacing the configuration stops new proof, even without
  // reloading the long-running app. No fallback to shared credentials.
  function stable(){
    try{return !fs.existsSync(path.join(directory,'revoked'))&&hash(bytes(file,32_000))===boundConfigDigest&&
      hash(bytes(verifierFile,256*1024))===c.verifierSha256}catch{return false}
  }
  function checked(input,ks){
    if(!exact(input,['payload','signature'])||!exact(input.payload,ks)||
       !/^[A-Za-z0-9_-]{86}$/.test(input.signature||''))fail('DOT_LOCAL_ROOT_SIGNATURE_REQUIRED')
    const data=Buffer.from(input.signature,'base64url')
    if(data.toString('base64url')!==input.signature||
       !verify(null,dotLocalPilotCommandBytes(input.payload),broker,data))fail('DOT_LOCAL_ROOT_SIGNATURE_REQUIRED')
    return input.payload
  }
  function proofBytes(a,includeBytes=false){
    try{
      if(!stable()||!id(a.runId)||!hex(a.artifactSha256)||a.outputVersion!=='sha256:'+a.artifactSha256)return null
      const nativeId=nativeReceiptIdForDelivery(a.deliveryId,a.runId)
      if(!nativeId)return null
      const folder=path.join(c.workspacePath,'.gemini-task',nativeId),target=path.join(folder,'result.md')
      if(!under(target,c.workspacePath)||fs.realpathSync(folder)!==folder)return null
      const b=bytes(target,8*1024*1024,{strict:false})
      if(hash(b)!==a.artifactSha256||b.toString('utf8').trimEnd().split(/\r?\n/).at(-1)?.trim()!=='DONE')return null
      return includeBytes?b:true
    }catch{return null}
  }
  const authority=Object.freeze({
    checkScope:p=>stable()&&p.caseId===c.caseId&&p.workspaceId===c.workspaceId&&p.planId===c.planId&&p.businessMode==='none'&&
      Array.isArray(p.workItems)&&p.workItems.length===1&&p.workItems[0].id===c.workItemId&&p.workItems[0].required===true,
    checkWorkspace:(id,physical)=>stable()&&id===c.workspaceId&&physical===c.workspacePath,
    checkCurrentDelivery:(a,p)=>authority.checkScope(p) && proofBytes(a)===true,
    verifyObservation:t=>{
      for(const r of hosts.values()){
        const checked=r.authority.verifyObservation(t)
        if(checked?.verified===true)return checked
      }
      return null
    },
    isAssigned:f=>hosts.get(f?.authorityId)?.authority.isAssigned(f)===true,
    verifyDispatchRequest:(request,p)=>{
      if(!app||!socketReady||!authority.checkWorkspace(p.workspaceId,p.workspacePath)||
         !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.socket?.remoteAddress))return null
      let signed
      try{signed=checked(p.intent,askKeys)}catch{return null}
      if(signed.kind!==commandDomain+'/dispatch-once'||!id(signed.nonce)||
        !goodTime(signed.validBefore,clock(),10*60_000)||signed.caseId!==c.caseId||signed.workspaceId!==c.workspaceId||
        signed.parentRunId!==p.parentRunId||p.agent!=='Gemini'||p.accessMode!=='read'||p.openNative||
        signed.titleSha256!==hash(Buffer.from(p.title))||signed.promptSha256!==hash(Buffer.from(p.prompt))||
        (p.parentRunId?!id(signed.reworkOfEventId):signed.reworkOfEventId!==null))return null
      const caseRow=app.store.db.prepare('SELECT root_run_id FROM ct_receipt_flow_cases_v1 WHERE case_id=?').get(c.caseId)
      if(p.parentRunId
        ? caseRow?.root_run_id!==p.parentRunId||roundRows().length>=c.maxReviewRounds
        : !!caseRow||roundRows().length) return null
      return {verified:true,agent:p.agent,accessMode:p.accessMode,workspaceId:c.workspaceId,workspacePath:c.workspacePath,
       runId:p.runId,sessionId:p.sessionId,taskId:p.taskId,intentId:signed.nonce,caseId:c.caseId,planId:c.planId,
       workItemId:c.workItemId,reworkOfEventId:signed.reworkOfEventId,actor:'Dot（现版单票）',
       policy:{...fixedPolicy,rootRunId:p.parentRunId||p.runId}}
    },
  })

  function arm(binding){
    if(!exactCase(binding))fail('DOT_LOCAL_WRONG_CURRENT_DELIVERY')
    const authorityId=authorityFor(binding)
    if(hosts.has(authorityId))fail('DOT_LOCAL_REVIEW_ALREADY_ARMED')
    const name='sealed-'+binding.artifactSha256+'.bin'
    const disk=path.join(artifactRoot,name)
    const body=proofBytes(binding,true)
    if(!body)fail('DOT_LOCAL_NO_CURRENT_NATIVE_ARTIFACT')
    try{fs.writeFileSync(disk,body,{flag:'wx',mode:0o400})}
    catch(e){if(e.code!=='EEXIST')throw e}
    if(hash(bytes(disk,8*1024*1024))!==binding.artifactSha256)fail('DOT_LOCAL_SEAL_MISMATCH')
    const host=createDotDelegatedReviewChannel({db:app.store.db,
      config:{enabled:true,authorityId,reviewerId:c.reviewerId,reviewTaskDigest:c.reviewTaskDigest,binding,
        checkId:c.checkId,verifierSha256:c.verifierSha256,dotBrokerPublicKey:c.dotBrokerPublicKey,reviewerPublicKey:c.reviewerPublicKey,
        artifactRoot,artifactFile:disk,verifierRoot,verifierFile,stagingRoot},
      readCurrent:id=>app.getReceiptFlowTechnicalContext(id),
      submit:t=>app.observeReceiptFlow(t),
      mandateStillValid:()=>stable()&&proofBytes(binding)===true,
      clock})
    if(!host)fail('DOT_LOCAL_NO_REVIEW_HOST')
    hosts.set(authorityId,{host,authority:host.extendAuthority()})
    return host
  }

  function bindApp(x){
    if(app||!x?.store?.db||typeof x.getReceiptFlowTechnicalContext!=='function')fail('DOT_LOCAL_ORIGINAL_RAYA_HOST_REQUIRED')
    app=x
    app.store.db.exec('CREATE TABLE IF NOT EXISTS ct_dot_pilot_snapshot_nonce_v1 (nonce TEXT PRIMARY KEY,created_at TEXT NOT NULL);')
    const prior=roundRows()
    if(prior.length<=c.maxReviewRounds)for(const row of prior){
      // Old versions remain durable, but are not rearmed after a newer attempt.
      try{
        const g=JSON.parse(row.job).grant
        if(!exactCase(g?.binding)||g.authorityId!==row.authority_id||
           g.authorityId!==authorityFor(g.binding))continue
        const live=app.getReceiptFlowTechnicalContext(g.binding.runId)
        if(live?.active&&equal(live.binding,g.binding,reviewBindingFields))arm(live.binding)
      }catch{/* missing/corrupt authority is not a verified accept or restart */}
    }
  }

  async function serve(command){
    if(!app||!stable()||!exact(command,['op','envelope']))fail('DOT_LOCAL_PILOT_UNAVAILABLE')
    const {op,envelope}=command
    if(op==='snapshot'){
      const r=checked(envelope,viewKeys)
      if(r.kind!==commandDomain+'/current-delivery'||r.caseId!==c.caseId||!id(r.nonce)||!id(r.runId)||
         !goodTime(r.validBefore,clock(),3*60_000))fail('DOT_LOCAL_WRONG_CURRENT_DELIVERY')
      const live=app.getReceiptFlowTechnicalContext(r.runId)
      if(!live?.active||!exactCase(live.binding))fail('DOT_LOCAL_WRONG_CURRENT_DELIVERY')
      const q=app.store.db.prepare('INSERT OR IGNORE INTO ct_dot_pilot_snapshot_nonce_v1 VALUES(?,?)')
        .run(r.nonce,new Date(clock()).toISOString())
      if(q.changes!==1)fail('DOT_LOCAL_NONCE_REUSED')
      return {binding:live.binding,technicalAuthorityId:authorityFor(live.binding),phase:live.phase,assigned:live.assigned}
    }
    if(op==='reserve'){
      const g=envelope?.payload
      // The canonical channel validates the root grant before any test/phase.
      // This early signature verification prevents creating even an escrow
      // directory/file on an unauthenticated reserve request.
      if(!g?.binding||typeof envelope?.signature!=='string'||!(/^[A-Za-z0-9_-]{86}$/.test(envelope.signature)))
        fail('DOT_LOCAL_ROOT_SIGNATURE_REQUIRED')
      const s=Buffer.from(envelope.signature,'base64url')
      if(s.toString('base64url')!==envelope.signature||
        !verify(null,reviewPilotGrantBytes({domain:'raya/dot-max-technical-review/v1',payload:g}),broker,s))
        fail('DOT_LOCAL_ROOT_SIGNATURE_REQUIRED')
      const cur=app.getReceiptFlowTechnicalContext(g.binding.runId)
      if(!cur?.active||!exactCase(cur.binding)||!equal(cur.binding,g.binding,reviewBindingFields)||
         cur.phase!=='delivered_pending_review'||g.authorityId!==authorityFor(cur.binding))
        fail('DOT_LOCAL_WRONG_CURRENT_DELIVERY')
      const rounds=roundRows()
      if(rounds.some(row=>row.authority_id===g.authorityId||row.grant_id===g.grantId))
        fail('DOT_LOCAL_REVIEW_ALREADY_ARMED')
      if(rounds.length>=c.maxReviewRounds)fail('DOT_LOCAL_REVIEW_ROUND_LIMIT')
      const host=arm(cur.binding)
      try{return host.reserve(envelope)}catch(e){
        if(!host.status())hosts.delete(g.authorityId)
        throw e
      }
    }
    if(!['start','conclude'].includes(op))fail('DOT_LOCAL_OP_UNSUPPORTED')
    const g=envelope?.payload?.grantId
    if(!id(g))fail('DOT_LOCAL_NO_CURRENT_TECHNICAL_REVIEW')
    const row=roundRows().find(r=>r.grant_id===g)
    const host=hosts.get(row?.authority_id)?.host
    if(!host)fail('DOT_LOCAL_NO_CURRENT_TECHNICAL_REVIEW')
    return op==='start'?host.start(envelope):host.conclude(envelope)
  }

  function listen(){
    if(!app||server||!stable())fail('DOT_LOCAL_PILOT_UNAVAILABLE')
    // Directory is 0700. Never remove or claim an existing socket path.
    try{fs.lstatSync(socketFile);fail('DOT_LOCAL_SOCKET_ALREADY_EXISTS')}catch(e){if(e.code!=='ENOENT')throw e}
    server=net.createServer({allowHalfOpen:true},sock=>{
      sock.setEncoding('utf8')
      let input='',done=false
      const reply=(payload)=>{if(!sock.destroyed)sock.end(JSON.stringify(payload)+'\n')}
      sock.on('error',()=>{})
      sock.on('end',()=>{if(!done)sock.end()})
      sock.setTimeout(8000,()=>{if(!done)sock.destroy()})
      sock.on('data',chunk=>{
        if(done)return
        input+=chunk
        if(Buffer.byteLength(input)>48_000){done=true;reply({ok:false,code:'DOT_LOCAL_REQUEST_TOO_LARGE'});return}
        const i=input.indexOf('\n')
        if(i===-1)return
        done=true
        if(input.slice(i+1).trim()){reply({ok:false,code:'DOT_LOCAL_ONE_COMMAND_ONLY'});return}
        let o
        try{o=JSON.parse(input.slice(0,i))}catch{reply({ok:false,code:'DOT_LOCAL_INVALID_JSON'});return}
        serve(o).then(data=>reply({ok:true,data}),e=>reply({ok:false,code:e?.code||'DOT_LOCAL_PILOT_REFUSED'}))
      })
    })
    server.maxConnections=12
    return new Promise((resolve,reject)=>{
      server.once('error',reject)
      server.listen(socketFile,()=>{
        try{
          const x=fs.lstatSync(socketFile)
          if(!x.isSocket()||x.uid!==process.getuid())fail('DOT_LOCAL_SOCKET_UNSAFE')
          fs.chmodSync(socketFile,0o600)
          server.on('error',()=>{socketReady=false})
          socketReady=true
          resolve(socketFile)
        }catch(e){server.close();reject(e)}
      })
    })
  }
  return Object.freeze({authority,bindApp,listen,close:()=>new Promise(resolve=>{socketReady=false;return server?server.close(()=>resolve()):resolve()})})
}

