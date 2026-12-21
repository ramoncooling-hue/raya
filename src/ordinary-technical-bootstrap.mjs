// First-party Raya Core startup composition. Every private feature is optional
// and scoped, independent of App/TCC and the legacy shared Cookie/Bearer.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {createOrdinaryTechnicalReviewAuthority,createOrdinaryTechnicalCommandHost,
  createProtectedStagedOrdinaryApproval} from './ordinary-technical-review-authority.mjs'
import {SUPERVISION_MODE} from './gemini-supervision-provider.mjs'

const fail=code=>{throw Object.assign(new Error(code),{code})}
const sum=b=>createHash('sha256').update(b).digest('hex')
const must=['schemaVersion','enabled','purpose','workspaceId','workspacePath','caseId','planId','workItemId',
  'model','effort','maxAttempts','issuedAt','validUntil','enrollmentId','dispatcherId','dispatcherLabel','reviewerId',
  'dispatcherProfileSha256','reviewerProfileSha256','reviewTaskDigest','checkId','verifierSha256','verifierName',
  'dispatcherPublicKey','reviewerPublicKey','allowNativeContinuation','requireSupervisedGemini','supervisedProviderSha256']
function dir(p){
  const s=fs.lstatSync(p)
  if(fs.realpathSync(p)!==p||!s.isDirectory()||s.uid!==process.getuid()||s.mode&0o077)fail('ORDINARY_BOOTSTRAP_PRIVATE_DIRECTORY_REQUIRED')
}
function read(p){
  if(fs.realpathSync(p)!==p)fail('ORDINARY_BOOTSTRAP_CONFIG_NOT_PRIVATE')
  const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try{
    const a=fs.fstatSync(fd)
    if(!a.isFile()||a.uid!==process.getuid()||a.mode&0o077||a.nlink!==1||!a.size||a.size>32768)
      fail('ORDINARY_BOOTSTRAP_CONFIG_NOT_PRIVATE')
    const b=fs.readFileSync(fd),z=fs.fstatSync(fd)
    if(b.length!==a.size||z.size!==a.size||z.mtimeMs!==a.mtimeMs||z.ctimeMs!==a.ctimeMs)fail('ORDINARY_BOOTSTRAP_CONFIG_CHANGED')
    return b
  }finally{fs.closeSync(fd)}
}
export function loadOrdinaryTechnicalBootstrap({
  directory=path.join(os.homedir(),'.config','raya','ordinary-tech-v1'),
  expectedOrigin='http://127.0.0.1:8790',baseAuthority=null,clock=Date.now,
}={}){
  const file=path.join(directory,'ordinary.json')
  if(!fs.existsSync(file))return null
  dir(directory)
  const buf=read(file), digest=sum(buf), j=JSON.parse(buf)
  if(j?.enabled===false)return null
  if(!j||Array.isArray(j)||Object.keys(j).length!==must.length||!must.every(k=>Object.hasOwn(j,k))||
     j.enabled!==true||j.schemaVersion!==1||!/^[-A-Za-z0-9_]{1,70}\.mjs$/.test(j.verifierName||'')||
     typeof j.allowNativeContinuation!=='boolean'||j.requireSupervisedGemini!==true||
     !/^[a-f0-9]{64}$/.test(j.supervisedProviderSha256||''))fail('ORDINARY_BOOTSTRAP_CONFIG_SCOPE')
  // Files with personal private keys are never installed; public PEMs only.
  if([j.dispatcherPublicKey,j.reviewerPublicKey].some(x=>typeof x!=='string'||!/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(x)))
    fail('ORDINARY_BOOTSTRAP_PUBLIC_KEYS_REQUIRED')
  const stageDir=path.join(directory,'stage'),cmdDir=path.join(directory,'cmd')
  for(const p of [stageDir,cmdDir])dir(p)
  const config=Object.freeze({...j,artifactRoot:path.join(directory,'evidence'),stagingRoot:path.join(directory,'scratch'),
    verifierRoot:path.join(directory,'checker'),verifierFile:path.join(directory,'checker',j.verifierName)})
  const isEnrollmentLive=()=>{
    try{return !fs.existsSync(path.join(directory,'revoked'))&&sum(read(file))===digest}
    catch{return false}
  }
  let app=null, commands=null
  const staged=createProtectedStagedOrdinaryApproval({directory:stageDir,expectedOrigin,
    dispatcherId:j.dispatcherId,dispatcherProfileSha256:j.dispatcherProfileSha256,clock})
  const host=createOrdinaryTechnicalReviewAuthority({config,baseAuthority,clock,isEnrollmentLive,
    getTrustedApproval:(req,p)=>commands?.isReady()&&isEnrollmentLive()?staged(req,p):null,
    isNativeRouteReady:p=>{
      if(!app||!commands?.isReady()||!isEnrollmentLive()||p.agent!=='Gemini'||p.accessMode!=='read'||
         p.geminiSupervision!==SUPERVISION_MODE||p.supervisedProviderSha256!==j.supervisedProviderSha256||
         (p.route==='same_native_followup'&&(!j.allowNativeContinuation||
          !/^sidebar\.conversation\.c_[a-z0-9_-]{1,120}$/i.test(p.nativeContinuationSid||''))))return null
      const c=app.runtime?.geminiSupervisionProof?.()
      return c?.binarySha256===j.supervisedProviderSha256
        ? {ready:true,geminiSupervision:SUPERVISION_MODE,providerSha256:c.binarySha256}:null
    },
  })
  commands=createOrdinaryTechnicalCommandHost({enabled:true,directory:cmdDir,enrollment:config,host,clock})
  return Object.freeze({authority:host.authority, localMembership:()=>host.localMembership(),
    bindApp(x){if(app)fail('ORDINARY_BOOTSTRAP_ALREADY_BOUND');host.bindApp(x);app=x},
    listen:()=>commands.listen(),close:()=>commands.close(),isReady:()=>commands.isReady(),
  })
}
