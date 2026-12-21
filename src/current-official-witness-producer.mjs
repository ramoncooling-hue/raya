// Signing side for an ALREADY owned official Codex operation. This adapter
// cannot allocate a turn and does not attach to an arbitrary PID, replay a
// transcript, or read an account's credentials. The original private stdio
// owner supplies a handle and authenticated snapshots via readOwnedOperation.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { officialObservationBytes } from './current-official-witness.mjs'
import { reviewBindingFields } from './current-technical-review-pilot.mjs'
const hash=x=>createHash('sha256').update(x).digest('hex')
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9:@._-]{0,150}$/.test(x)
const sig=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)
const match=(a,b,list)=>!!a&&!!b&&list.every(k=>a[k]!=null&&a[k]===b[k])
const err=code=>{throw Object.assign(new Error(code),{code})}

function safeFile(root,f,max) {
  if(!path.isAbsolute(root)||!path.isAbsolute(f)||root!==fs.realpathSync(root)||f!==fs.realpathSync(f)||
     !f.startsWith(root+'/'))err('PRODUCER_EXACT_PRIVATE_PATH_REQUIRED')
  const d=fs.lstatSync(root)
  if(!d.isDirectory()||d.uid!==process.getuid()||(d.mode&0o077))err('PRODUCER_EXACT_PRIVATE_PATH_REQUIRED')
  const fd=fs.openSync(f,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try{
    const before=fs.fstatSync(fd)
    if(!before.isFile()||before.nlink!==1||before.uid!==process.getuid()||(before.mode&0o022)||
       before.size===0||before.size>max)err('PRODUCER_SEALED_INPUT_REQUIRED')
    const buf=fs.readFileSync(fd),after=fs.fstatSync(fd)
    if(buf.length!==before.size||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)
      err('PRODUCER_INPUT_CHANGED')
    return buf
  }finally{fs.closeSync(fd)}
}

export function prepareExistingReviewWitnessProducer({
  approved,officialBinary,observerPrivateKey,readOwnedOperation,stagingRoot,
  artifactRoot,artifactFile,verifierRoot,verifierFile,clock=Date.now,
}={}) {
  if(!approved||!approved.binding||!reviewBindingFields.every(k=>id(approved.binding[k]))||
     !sig(approved.binding.artifactSha256)||!sig(approved.verifierSha256)||!id(approved.checkId)||
     !officialBinary||officialBinary.teamId!=='2DC432GLL2'||!sig(officialBinary.codeSha256)||
     typeof readOwnedOperation!=='function'||!path.isAbsolute(stagingRoot||'')||
     !path.isAbsolute(artifactRoot||'')||!path.isAbsolute(verifierRoot||'')||
     artifactRoot===verifierRoot||artifactRoot.startsWith(verifierRoot+'/')||verifierRoot.startsWith(artifactRoot+'/'))
    err('PRODUCER_CONFIG_REQUIRED')
  const privateKey=typeof observerPrivateKey==='string'?createPrivateKey(observerPrivateKey):observerPrivateKey
  if(privateKey?.asymmetricKeyType!=='ed25519'||privateKey.type!=='private')err('PRODUCER_WITNESS_KEY_REQUIRED')
  const knownOps=new WeakMap()
  const issued=new Set()
  const values=(obj)=>({binding:{...approved.binding},teamId:officialBinary.teamId,codeSha256:officialBinary.codeSha256,
    checkId:approved.checkId,verifierSha256:approved.verifierSha256,artifactSha256:approved.binding.artifactSha256,
    at:new Date(clock()).toISOString(),...obj})
  const signEnvelope=observation=>({observation,signature:sign(null,officialObservationBytes(observation),privateKey).toString('base64url')})
  function current(handle,target) {
    const s=readOwnedOperation(handle)
    if(s?.ownedPrivateStdio!==true||s.teamId!==officialBinary.teamId||s.codeSha256!==officialBinary.codeSha256||
       !match(s,approved,['officialProfileSha256','model','effort'])||s.serviceTier!=='default'||
       !match(s.binding,approved.binding,reviewBindingFields)||!id(s.transportId)||!id(s.threadId)||!id(s.turnId)||
       s.rerouted||s.permissionRequested||(target&&!match(s,target,['transportId','threadId','turnId'])))
      err('PRODUCER_OWNED_OFFICIAL_OPERATION_REQUIRED')
    return s
  }
  function fromNative(s,p) {
    return {
      transportId:s.transportId,threadId:s.threadId,turnId:s.turnId,model:s.model,effort:s.effort,
      officialProfileSha256:s.officialProfileSha256,serviceTier:s.serviceTier,...p,
    }
  }
  function bind(handle) {
    const s=current(handle)
    const operationKey=[s.transportId,s.threadId,s.turnId].join('/')
    if(issued.has(operationKey)||s.phase!=='running')err('PRODUCER_OPERATION_ALREADY_USED')
    issued.add(operationKey)
    const token=Object.freeze({})
    knownOps.set(token,{handle,native:s,state:'waiting'})
    return {token,transport:signEnvelope(values(fromNative(s,{kind:'openai-official-app-server-owned-stdio'})))}
  }
  async function runLocalVerifier(token,emit) {
    const op=knownOps.get(token)
    if(!op||op.state!=='waiting'||typeof emit!=='function')err('PRODUCER_VERIFIER_ORDER')
    const s=current(op.handle,op.native)
    // Registered fixed function call, provided by the live owned operation—not
    // from a transcript, arbitrary shell/request parameters, or task content.
    if(s.phase!=='tool-call'||s.toolName!=='raya_verify_delivery'||!id(s.callId)||
        !s.toolArgs||typeof s.toolArgs!=='object'||Array.isArray(s.toolArgs)||Object.keys(s.toolArgs).length)
      err('PRODUCER_EXISTING_VERIFIER_CALL_REQUIRED')
    op.state='running';op.callId=s.callId
    let tmp, completion
    try {
      if(process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec'))err('PRODUCER_SUPPORTED_LOCAL_SANDBOX_REQUIRED')
      const artifact=safeFile(artifactRoot,artifactFile,8*1024*1024)
      const code=safeFile(verifierRoot,verifierFile,128*1024)
      if(hash(artifact)!==approved.binding.artifactSha256||hash(code)!==approved.verifierSha256)err('PRODUCER_SEALED_INPUT_CHANGED')
      const r=fs.lstatSync(stagingRoot)
      if(!r.isDirectory()||r.uid!==process.getuid()||(r.mode&0o077)||fs.realpathSync(stagingRoot)!==stagingRoot)err('PRODUCER_PRIVATE_SCRATCH_REQUIRED')
      tmp=fs.mkdtempSync(path.join(stagingRoot,'witness-'))
      const input=path.join(tmp,'artifact.json'),script=path.join(tmp,'verify.mjs')
      fs.writeFileSync(input,artifact,{flag:'wx',mode:0o400})
      fs.writeFileSync(script,code,{flag:'wx',mode:0o400})
      // Only the pre-approved fixed verifier code runs. The delivered artifact
      // is inert bytes. The OS sandbox disables network and disk writes for the
      // verifier; no inherited review key, account home, shell, or broad env.
      const jail='(version 1) (allow default) (deny network*) (deny file-write*)'
      const exec=fs.realpathSync(process.execPath)
      const child=spawn('/usr/bin/sandbox-exec',['-p',jail,exec,'--permission',
        '--allow-fs-read='+script,'--allow-fs-read='+input,script,input],
        {cwd:tmp,env:{HOME:tmp,TMPDIR:tmp,PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','ignore']})
      completion=once(child,'close')
      completion.catch(()=>{})
      let out='',overflow=false
      child.stdout.setEncoding('utf8').on('data',x=>{if(out.length+x.length>4096)overflow=true;else if(!overflow)out+=x})
      await once(child,'spawn')
      if(!Number.isSafeInteger(child.pid)||child.pid<2)err('PRODUCER_VERIFIER_DID_NOT_START')
      current(op.handle,op.native)
      const startDigest=hash(Buffer.from(JSON.stringify([s.threadId,s.turnId,op.callId,child.pid,approved.verifierSha256,approved.binding.artifactSha256])))
      emit(signEnvelope(values(fromNative(s,{kind:'verifier-process-started',callId:op.callId,
        pid:child.pid,processEvidenceSha256:startDigest}))))
      const [actualExitCode,signal]=await completion
      if(signal||overflow)err('PRODUCER_VERIFIER_UNRESOLVED')
      let verdictResult
      try{verdictResult=JSON.parse(out)}catch{err('PRODUCER_VERIFIER_UNRESOLVED')}
      const {verdict,artifactSha256,reason}=verdictResult||{}
      if(artifactSha256!==approved.binding.artifactSha256||
         !((actualExitCode===0&&verdict==='pass')||(actualExitCode===1&&verdict==='return'&&typeof reason==='string'&&reason.trim()&&reason.length<=480)))
        err('PRODUCER_VERIFIER_UNRESOLVED')
      current(op.handle,op.native)
      op.measured={verdict,actualExitCode,reason,processEvidenceSha256:hash(Buffer.from(out+'\n'+actualExitCode+'\n'+startDigest))}
      op.state='measured'
      emit(signEnvelope(values(fromNative(s,{kind:'verifier-process-exited',callId:op.callId,pid:child.pid,
        exitCode:actualExitCode,verdict,reason,processEvidenceSha256:op.measured.processEvidenceSha256}))))
      return Object.freeze({verdict,exitCode:actualExitCode,measuredDigest:op.measured.processEvidenceSha256})
    }catch(e){op.state='needs_reconcile';throw e}
    finally{
      if(completion) await completion.catch(()=>{}) // cannot disturb a real running verifier
      if(tmp)fs.rmSync(tmp,{recursive:true,force:true})
    }
  }
  function confirmOfficialCompletion(token) {
    const op=knownOps.get(token)
    if(!op||op.state!=='measured')err('PRODUCER_VERIFIER_ORDER')
    const s=current(op.handle,op.native)
    if(s.phase!=='completed'||s.officialComplete!==true||s.callId!==op.callId||
       s.verdict!==op.measured.verdict||s.testEvidenceSha256!==op.measured.processEvidenceSha256||
       !sig(s.officialTerminalSha256))err('PRODUCER_OFFICIAL_COMPLETION_REQUIRED')
    op.state='sealed'
    return signEnvelope(values(fromNative(s,{kind:'official-turn-completed',officialComplete:true,
      callId:op.callId,verdict:op.measured.verdict,testEvidenceSha256:op.measured.processEvidenceSha256,
      officialTerminalSha256:s.officialTerminalSha256})))
  }
  return Object.freeze({bind,runLocalVerifier,confirmOfficialCompletion})
}

