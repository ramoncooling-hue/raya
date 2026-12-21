// Production import for ordinary *one-shot monitoring* only. No keys are written here.
import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {createHash,createPublicKey} from 'node:crypto'
import {passiveOnceGate,kind} from './ordinary-gemini-once.mjs'
import {ORDINARY_PASSIVE_SHA256} from './gemini-supervision-provider.mjs'
export const systemDirectory='/Library/Application Support/Raya/ordinary-watch-once-v1'
export const approvalName='approval.json'
export const scope='raya/ordinary-passive/local-registration/v1'
export const digest=b=>createHash('sha256').update(b).digest('hex')
const deny=()=>Object.assign(new Error('ORDINARY_WATCH_ONESHOT_DENIED'),{code:'ORDINARY_WATCH_ONESHOT_DENIED'})
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k))
function requireNoWriteAcl(target){
 if(process.platform!=='darwin')return
 const block=execFileSync('/bin/ls',['-lden',target],{encoding:'utf8',timeout:1000,maxBuffer:16384,env:{LC_ALL:'C',PATH:'/usr/bin:/bin'}})
 // Mode bits do not represent an ACL. For this privileged trust path, no ACL is allowed.
 if(block.trimEnd().includes('\n')||/^\S{10}[+]/.test(block))throw deny()
}
function safeDirectory(dir,uid){
 if(!path.isAbsolute(dir)||dir!==path.normalize(dir)||fs.realpathSync(dir)!==dir)throw deny()
 for(let d=dir;;d=path.dirname(d)){
  const s=fs.lstatSync(d)
  if(!s.isDirectory()||s.uid!==uid||s.mode&0o022)throw deny()
  requireNoWriteAcl(d)
  if(d===path.dirname(d))break
 }
}
function safeRead(file,uid){
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
 try{
  const a=fs.fstatSync(fd)
  if(!a.isFile()||a.uid!==uid||a.nlink!==1||a.mode&0o022||!a.size||a.size>16384)throw deny()
  const b=fs.readFileSync(fd),z=fs.fstatSync(fd)
  requireNoWriteAcl(file)
  if(b.length!==a.size||z.size!==a.size||z.mtimeMs!==a.mtimeMs||z.ctimeMs!==a.ctimeMs||a.uid!==z.uid||a.mode!==z.mode||a.nlink!==z.nlink)throw deny()
  return b
 }finally{fs.closeSync(fd)}
}
function revoked(dir){
 try{fs.lstatSync(path.join(dir,'revoked'));return true}
 catch(e){if(e?.code==='ENOENT')return false;throw e}
}
export function parseRegistration(raw,{serviceUid,origin,clock=Date.now,requireFresh=true}={}){
 const r=JSON.parse(Buffer.isBuffer(raw)?raw.toString('utf8'):raw)
 if(!exact(r,['schema','serviceUid','origin','projectPath','publicKey','envelope'])||r.schema!==scope||
    r.serviceUid!==serviceUid||!Number.isSafeInteger(serviceUid)||serviceUid<1||
    r.origin!==origin||!r.projectPath||!path.isAbsolute(r.projectPath)||r.projectPath!==path.normalize(r.projectPath))throw deny()
 const o=new URL(r.origin);if(o.protocol!=='http:'||o.hostname!=='127.0.0.1'||o.origin!==r.origin)throw deny()
 const pk=createPublicKey(r.publicKey);if(pk.asymmetricKeyType!=='ed25519')throw deny()
 const signerSha256=digest(pk.export({type:'spki',format:'der'}))
 const p=r.envelope?.payload
 if(!p||p.bridgeSha256!==ORDINARY_PASSIVE_SHA256||p.signerSha256!==signerSha256||
   (requireFresh&&(!Number.isSafeInteger(p.issuedMs)||!Number.isSafeInteger(p.expiresMs)||p.issuedMs>clock()||p.expiresMs<=clock()||p.expiresMs-p.issuedMs>300000)))throw deny()
 const mandate={purpose:kind,authorizationRef:p.authorizationRef,issuer:p.issuer,signerSha256,projectPath:r.projectPath,nativeSid:p.nativeSid,bridgeSha256:p.bridgeSha256}
 // Verify the actual allowlist, mandate, domain and proof even in offline preflight.
 passiveOnceGate({db:null,mandate,publicKey:r.publicKey,envelope:r.envelope,mandateIsLive:()=>false,expectedOrigin:r.origin,clock})
 return {registration:r,mandate,signerSha256}
}
// Only the composition root may select the real directory/owner. Test injection
// is from code in the isolated runner, not a request, shell variable, or URL.
export function makeRegistrationGate({db,dir=systemDirectory,uid=0,serviceUid=process.getuid(),origin,clock=Date.now,directoryCheck=safeDirectory}={}){
 const owned=()=>directoryCheck(dir,uid)
 const file=path.join(dir,approvalName), grants=new WeakMap()
 function load(){
  owned();if(revoked(dir))throw deny()
  const bytes=safeRead(file,uid),sum=digest(bytes)
  const r=parseRegistration(bytes,{serviceUid,origin,clock})
  const live=()=>{try{owned();return !revoked(dir)&&digest(safeRead(file,uid))===sum}catch{return false}}
  const gate=passiveOnceGate({db,mandate:r.mandate,publicKey:r.registration.publicKey,envelope:r.registration.envelope,mandateIsLive:live,expectedOrigin:origin,clock})
  return gate
 }
 return Object.freeze({
  validate(req,b,p){const gate=load(),answer=gate.validate(req,b,p);grants.set(answer,gate);return answer},
  bind(a,k){const g=grants.get(a);if(!g)throw deny();return g.bind(a,k)},
  claim(a,k){const g=grants.get(a);grants.delete(a);return g?.claim(a,k)===true},
 })
}
