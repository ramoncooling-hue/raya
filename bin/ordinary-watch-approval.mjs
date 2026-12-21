#!/usr/bin/env node
// No calls to the Raya server, and no registration/installation destination.
// 'sign' is solely an offline possession proof by the actual approving key holder.
import fs from 'node:fs'
import path from 'node:path'
import proc from 'node:process'
import {createPrivateKey,createPublicKey,randomBytes,sign} from 'node:crypto'
import {createInterface} from 'node:readline/promises'
import {ORDINARY_PASSIVE_SHA256} from '../src/gemini-supervision-provider.mjs'
import {ordinaryWatchSignatureBytes,kind} from '../src/ordinary-gemini-once.mjs'
import {parseRegistration,digest,scope,systemDirectory} from '../src/ordinary-watch-registration.mjs'
const exact=(o,ks)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===ks.length&&ks.every(k=>Object.hasOwn(o,k))
const read=(f,{max=65536,priv=false}={})=>{
 const p=path.resolve(f),fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
 try{
  const a=fs.fstatSync(fd)
  if(!a.isFile()||a.nlink!==1||!a.size||a.size>max||(priv&&(a.uid!==proc.getuid()||a.mode&0o077)))throw Error('BAD_LOCAL_INPUT')
  const b=fs.readFileSync(fd),z=fs.fstatSync(fd)
  if(b.length!==a.size||a.mtimeMs!==z.mtimeMs||a.ctimeMs!==z.ctimeMs)throw Error('INPUT_CHANGED')
  return b
 }finally{fs.closeSync(fd)}
}
const load=f=>JSON.parse(read(f).toString('utf8'))
function save(p,b){fs.writeFileSync(p,b,{flag:'wx',mode:0o600})}
const reqKeys=['serviceUid','origin','projectPath','nativeSid','issuer','authorizationRef','title','prompt']
function request(p){
 if(!exact(p,reqKeys)||!Number.isSafeInteger(p.serviceUid)||p.serviceUid<1||
   !/^http:\/\/127\.0\.0\.1(?::\d{1,5})?$/.test(p.origin||'')||new URL(p.origin).origin!==p.origin||
   !path.isAbsolute(p.projectPath)||path.normalize(p.projectPath)!==p.projectPath||
   !/^sidebar\.conversation\.c_[A-Za-z0-9_-]{1,120}$/.test(p.nativeSid||'')||
   !/^[A-Za-z0-9_-]{1,128}$/.test(p.issuer||'')||!/^auth-[a-f0-9]{32}$/.test(p.authorizationRef||'')||
   typeof p.title!=='string'||p.title.trim()!==p.title||p.title.length<1||p.title.length>80||
   /[\r\n\x00-\x1f]/.test(p.title)||typeof p.prompt!=='string'||p.prompt.trim()!==p.prompt||
   p.prompt.length<1||Buffer.byteLength(p.prompt)>40000||p.prompt.includes('\0'))throw Error('REQUEST_SCOPE_INVALID')
 return p
}
const fields=(r,pk,issuedMs)=>{
 const publicKey=pk.export({format:'pem',type:'spki'}).toString(),fp=digest(pk.export({type:'spki',format:'der'}))
 const payload={kind,authorizationRef:r.authorizationRef,operation:'ow-'+randomBytes(16).toString('hex'),issuer:r.issuer,signerSha256:fp,
  workspaceId:'02',workspaceSha256:digest(r.projectPath),agent:'Gemini',writeScope:'read-only',nativeSid:r.nativeSid,
  titleSha256:digest(r.title),promptSha256:digest(r.prompt),issuedMs,expiresMs:issuedMs+300000,bridgeSha256:ORDINARY_PASSIVE_SHA256}
 return {publicKey,payload}
}
function leaf(r,p,pk,raw){
 const result={schema:scope,serviceUid:r.serviceUid,origin:r.origin,projectPath:r.projectPath,
  publicKey:pk,envelope:{payload:p,signature:Buffer.from(raw).toString('base64url')}}
 parseRegistration(JSON.stringify(result),{serviceUid:r.serviceUid,origin:r.origin})
 return result
}
function review(r,p){
 console.log(JSON.stringify({request:r,signerSha256:p.signerSha256,canonicalContentSha256:digest(ordinaryWatchSignatureBytes(p)),
  operation:p.operation,expiresAt:new Date(p.expiresMs).toISOString(),bridgeSha256:p.bridgeSha256},null,2))
}
async function cli(){
 const [op,...a]=proc.argv.slice(2)
 if(op==='new-ref'&&!a.length){console.log('auth-'+randomBytes(16).toString('hex'));return}
 if(op==='review'&&a.length===1){const r=request(load(a[0]));console.log(JSON.stringify(r,null,2));return}
 if(op==='sign'&&a.length===3){
  if(!proc.stdin.isTTY||!proc.stdout.isTTY)throw Error('SIGNER_TTY_REQUIRED')
  const r=request(load(a[0])),secret=read(a[1],{max:32768,priv:true})
  let pk,k
  try{k=createPrivateKey(secret);pk=createPublicKey(k)}finally{secret.fill(0)}
  if(pk.asymmetricKeyType!=='ed25519')throw Error('DEDICATED_ED25519_KEY_REQUIRED')
  const c=fields(r,pk,Date.now());review(r,c.payload)
  const tag=digest(ordinaryWatchSignatureBytes(c.payload)).slice(0,16)
  const rl=createInterface({input:proc.stdin,output:proc.stdout,terminal:true})
  try{if(await rl.question('Type APPROVE '+tag+' to sign this exact task, or Ctrl-C to stop: ')!=='APPROVE '+tag)throw Error('APPROVER_CANCELLED')}
  finally{rl.close()}
  const out=leaf(r,c.payload,c.publicKey,sign(null,ordinaryWatchSignatureBytes(c.payload),k))
  save(a[2],JSON.stringify(out,null,2)+'\n');console.log('SIGNED '+c.payload.operation+' '+c.payload.signerSha256+' '+new Date(c.payload.expiresMs).toISOString());return
 }
 // Separate key custody option: prepare exact bytes, have a trusted independent
 // signer sign those bytes, then finalize with its raw Ed25519 signature.
 if(op==='prepare'&&a.length===4){
  const r=request(load(a[0])),pk=createPublicKey(read(a[1],{max:32768}))
  if(pk.asymmetricKeyType!=='ed25519')throw Error('DEDICATED_ED25519_KEY_REQUIRED')
  const c=fields(r,pk,Date.now());review(r,c.payload)
  save(a[2],JSON.stringify({request:r,...c},null,2)+'\n');save(a[3],ordinaryWatchSignatureBytes(c.payload));return
 }
 if(op==='finalize'&&a.length===3){
  const p=load(a[0]),r=request(p.request),sig=read(a[1],{max:64})
  if(sig.length!==64||p.payload.titleSha256!==digest(r.title)||p.payload.promptSha256!==digest(r.prompt)||
    p.payload.nativeSid!==r.nativeSid||p.payload.authorizationRef!==r.authorizationRef||p.payload.issuer!==r.issuer)throw Error('SIGNED_REQUEST_DIFFERS')
  const x=leaf(r,p.payload,p.publicKey,sig)
  save(a[2],JSON.stringify(x,null,2)+'\n');console.log('SIGNED '+p.payload.operation+' '+p.payload.signerSha256+' '+new Date(p.payload.expiresMs).toISOString());return
 }
 if(op==='preflight'&&a.length===5){
  // Provide independently verified UID, origin, public-key fingerprint, and exact
  // reviewed request on the installation side. preflight never installs.
  const r=request(load(a[4])),raw=read(a[0],{max:16384})
  const x=parseRegistration(raw,{serviceUid:Number(a[1]),origin:a[2]})
  const p=x.registration.envelope.payload
  if(x.signerSha256!==a[3]||x.registration.serviceUid!==r.serviceUid||x.registration.origin!==r.origin||
    fs.realpathSync(r.projectPath)!==r.projectPath||x.registration.projectPath!==r.projectPath||p.nativeSid!==r.nativeSid||
    p.titleSha256!==digest(r.title)||p.promptSha256!==digest(r.prompt)||p.authorizationRef!==r.authorizationRef||p.issuer!==r.issuer)throw Error('INSTALLATION_REVIEW_MISMATCH')
  console.log(JSON.stringify({valid:true,destination:systemDirectory+'/approval.json',fileSha256:digest(raw),operation:p.operation,
    signerSha256:x.signerSha256,expiresAt:new Date(p.expiresMs).toISOString()}));return
 }
 throw Error('Usage: new-ref | review request.json | sign request.json approver-private.pem approval.json | prepare request.json public.pem pending.json bytes.bin | finalize pending.json raw-signature.bin approval.json | preflight approval.json serviceUid origin expectedSignerSha256 request.json')
}
try{await cli()}catch(e){console.error('[ordinary-watch]',String(e?.message||'FAILED'));proc.exitCode=1}
