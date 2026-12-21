// Single-closure delegated acknowledgement. Never an owner's read or a valid archive prerequisite.
import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {createHash,createPublicKey,verify} from 'node:crypto'
const hash=b=>createHash('sha256').update(b).digest('hex')
const keys=(x,ks)=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k))
const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s)
const ident=s=>typeof s==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9:@._-]{0,139}$/.test(s)
const clockStr=s=>typeof s==='string'&&s.length===24&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s
const refusal=(code)=>{throw Object.assign(new Error(code),{code})}
const scope=['rootRunId','workspaceId','caseId','planId','enrollmentSha256','closureSeal']
const trustKeys=['version','issuerId','issuerPublicKey',...scope]
const grantKeys=['kind','issuerId','delegateId','delegatePublicKey','nonce','issuedAt','expiresAt',...scope]
const sigOk=(s,b,k)=>typeof s==='string'&&/^[A-Za-z0-9_-]{86}$/.test(s)&&Buffer.from(s,'base64url').toString('base64url')===s&&verify(null,b,k,Buffer.from(s,'base64url'))
const DER_HEAD=Buffer.from('302a300506032b6570032100','hex')
function pub(s){
 if(typeof s!=='string'||s.length!==59)return null
 const b=Buffer.from(s,'base64url');if(b.length!==44||!b.subarray(0,12).equals(DER_HEAD)||b.toString('base64url')!==s)return null
 const key=createPublicKey({key:b,format:'der',type:'spki'});return {key,digest:hash(b)}
}
export const grantBytes=g=>Buffer.from(JSON.stringify(['raya/delegate-receipt/authorize-read/v1',...grantKeys.map(k=>g[k])]))
export const ackBytes=(g,s)=>Buffer.from(JSON.stringify(['raya/delegate-receipt/acknowledge/v1',hash(grantBytes(g)),s]))
export const rootId='ctrun-flow-46ec2da56e0a61f89153438ccaae5e88eecc'
const file='/Library/Application Support/Raya/receipt-read-delegate-v1/trust.json'
// Root-controlled, public pin only. No secrets; no env, HTTP, token or user-writable config override.
function noAcl(p){
 if(process.platform!=='darwin')return true
 const words=execFileSync('/bin/ls',['-lden',p],{encoding:'utf8',timeout:1000,maxBuffer:16384,env:{LC_ALL:'C',PATH:'/usr/bin:/bin'}})
 return !words.trimEnd().includes('\n')&&!/^\S{10}[+]/.test(words)
}
// Fixture uses identical checks below its owned test root. Production defines fixed root=/
export function readProtectedDelegateTrust({file:target,uid,root='/'}){
 try{
  if(!path.isAbsolute(root)||path.normalize(root)!==root||!path.isAbsolute(target)||path.normalize(target)!==target)return null
  if(root!=='/'&&!target.startsWith(root+'/'))return null
  let dir=path.dirname(target)
  for(;;){const s=fs.lstatSync(dir);if(!s.isDirectory()||s.uid!==uid||(s.mode&0o022)||fs.realpathSync(dir)!==dir||!noAcl(dir))return null
    if(dir===root)break
    if(dir==='/')return null
    dir=path.dirname(dir)}
  const fd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try{const s=fs.fstatSync(fd);if(!s.isFile()||s.uid!==uid||s.nlink!==1||(s.mode&0o022)||s.size>2048||s.size<1||!noAcl(target))return null
    const raw=fs.readFileSync(fd),t=fs.fstatSync(fd);if(raw.length!==s.size||t.ctimeMs!==s.ctimeMs||t.mtimeMs!==s.mtimeMs||s.uid!==t.uid||s.mode!==t.mode||s.nlink!==t.nlink)return null
    const x=JSON.parse(raw);return x?.rootRunId===rootId?x:null}finally{fs.closeSync(fd)}
 }catch{return null}
}
export function systemReadDelegateTrust(){return readProtectedDelegateTrust({file,uid:0})}
export function delegateReadAuthority({readTrust=systemReadDelegateTrust,getMembership,clock=Date.now}){
 function resolve(ctx){
  try{const t=readTrust(),p=ctx?.policy,m=getMembership?.()
    if(!keys(t,trustKeys)||t.version!==1||t.workspaceId!=='02'||!ident(t.issuerId)||!hex(t.closureSeal)||!hex(t.enrollmentSha256)||
      ![t.rootRunId,t.caseId,t.planId].every(ident)||!p||p.entryMode!=='ordinary-technical-ui-v1'||p.businessMode!=='none'||
      !scope.every(k=>t[k]===(k==='closureSeal'?ctx.closureSeal:p[k]))||!m||
      !['caseId','planId','workspaceId','enrollmentSha256','dispatcherId','reviewerId'].every(k=>p[k]===m[k])||
      !hex(m.reviewerKeySha256)||!hex(m.dispatcherKeySha256)||m.reviewerKeySha256===m.dispatcherKeySha256||
      !ident(m.reviewerId)||!ident(m.dispatcherId)||t.issuerId==='dot'||[m.reviewerId,m.dispatcherId].includes(t.issuerId))return null
    const issuer=pub(t.issuerPublicKey);if(!issuer||[m.reviewerKeySha256,m.dispatcherKeySha256].includes(issuer.digest))return null
    return {t,issuer,m}
  }catch{return null}
 }
 return {
   scopeAllowed:id=>readTrust()?.rootRunId===id,
   enabled:ctx=>!!resolve(ctx),
   verify(ctx,env){
    const a=resolve(ctx),g=env?.grant
    if(!a||!keys(env,['grant','issuerSignature','delegateSignature'])||!keys(g,grantKeys)||
      g.kind!=='read-once'||g.issuerId!==a.t.issuerId||g.delegateId!=='dot'||!scope.every(k=>g[k]===a.t[k])||
      typeof g.nonce!=='string'||!/^[0-9a-f]{32}$/.test(g.nonce)||!clockStr(g.issuedAt)||!clockStr(g.expiresAt))refusal('DELEGATE_READ_DENIED')
    const n=clock(),start=Date.parse(g.issuedAt),end=Date.parse(g.expiresAt)
    if(start>n||end<=n||end-start>5*60_000)refusal('DELEGATE_READ_DENIED')
    const d=pub(g.delegatePublicKey)
    if(!d||[a.issuer.digest,a.m.reviewerKeySha256,a.m.dispatcherKeySha256].includes(d.digest)||
      !sigOk(env.issuerSignature,grantBytes(g),a.issuer.key)||!sigOk(env.delegateSignature,ackBytes(g,env.issuerSignature),d.key))refusal('DELEGATE_READ_DENIED')
    return {issuerId:g.issuerId,issuerKey:a.issuer.digest,delegateKey:d.digest,nonce:g.nonce,grantHash:hash(grantBytes(g)),
      signedEvidence:JSON.stringify({issuerPublicKey:a.t.issuerPublicKey,envelope:env})}
   }
 }
}

