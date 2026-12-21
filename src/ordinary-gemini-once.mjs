// Isolated one-shot. Only a trusted first-party host may supply a NEW scoped public-key mandate.
import {createPublicKey,verify,createHash} from 'node:crypto'
import {reviewPilotGrantBytes} from './current-technical-review-pilot.mjs'
export const kind='raya/ordinary-passive/once/v1'
const sha=x=>createHash('sha256').update(x).digest('hex')
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x)
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k))
const loop=new Set(['127.0.0.1','::ffff:127.0.0.1','::1'])
const reject=()=>{throw Object.assign(new Error('ORDINARY_WATCH_ONESHOT_DENIED'),{code:'ORDINARY_WATCH_ONESHOT_DENIED'})}
const fields=['kind','authorizationRef','operation','issuer','signerSha256','workspaceId','workspaceSha256','agent','writeScope','nativeSid','titleSha256','promptSha256','issuedMs','expiresMs','bridgeSha256']
const form=['ordinaryWatchIntent','workspaceId','agent','writeScope','openNative','title','prompt']
const table='ct_gemini_ordinary_once_v1'
const hashSigned=p=>reviewPilotGrantBytes({domain:kind,payload:p})
export const ordinaryWatchSignatureBytes=hashSigned
export function passiveOnceGate({db,mandate,publicKey,envelope,mandateIsLive,expectedOrigin,clock=Date.now}){
 // Neither a public HTTP parameter nor the shared API credential supplies this context.
 const pk=createPublicKey(publicKey),fp=sha(pk.export({format:'der',type:'spki'}))
 if(pk.asymmetricKeyType!=='ed25519'||!exact(mandate,['purpose','authorizationRef','issuer','signerSha256','projectPath','nativeSid','bridgeSha256'])||
  mandate.purpose!==kind||!id(mandate.authorizationRef)||!id(mandate.issuer)||mandate.signerSha256!==fp||
  !hex(mandate.bridgeSha256)||!/^sidebar\.conversation\.c_[A-Za-z0-9_-]{1,120}$/.test(mandate.nativeSid)||typeof mandateIsLive!=='function')return reject()
 const m=Object.freeze({...mandate}),u=new URL(expectedOrigin);if(u.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(u.hostname)||u.origin!==expectedOrigin)return reject()
 const approved=JSON.parse(JSON.stringify(envelope)),p=approved?.payload
 if(!exact(approved,['payload','signature'])||!exact(p,fields)||typeof approved.signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(approved.signature))return reject()
 const sig=Buffer.from(approved.signature,'base64url')
 if(sig.toString('base64url')!==approved.signature||!verify(null,hashSigned(p),pk,sig)||p.kind!==kind||
    p.authorizationRef!==m.authorizationRef||p.signerSha256!==fp||p.issuer!==m.issuer||!/^ow-[0-9a-f]{32}$/.test(p.operation)||
    p.agent!=='Gemini'||p.writeScope!=='read-only'||p.workspaceId!=='02'||p.nativeSid!==m.nativeSid||
    p.workspaceSha256!==sha(m.projectPath)||p.bridgeSha256!==m.bridgeSha256||!hex(p.titleSha256)||!hex(p.promptSha256))return reject()
 Object.freeze(p)
 const live=()=>{const n=clock();return mandateIsLive()===true&&Number.isSafeInteger(p.issuedMs)&&Number.isSafeInteger(p.expiresMs)&&p.issuedMs<=n&&n<p.expiresMs&&p.expiresMs-p.issuedMs<=300000}
 const known=()=>db.prepare("select 1 from sqlite_master where type='table' and name=?").get(table)
 const proof=sha(hashSigned(p)),answer=Object.freeze({operation:p.operation,proof,issuer:p.issuer,nativeSid:p.nativeSid,bridgeSha256:p.bridgeSha256})
 function validate(req,b,projectPath){
  if(!live()||req.method!=='POST'||req.url!=='/api/v6/control-tower/ordinary-watch-dispatch'||req.headers.origin!==expectedOrigin||req.headers.host!==u.host||
    !loop.has(req.socket.remoteAddress)||!loop.has(req.socket.localAddress)||req.socket.localPort!==Number(u.port||80)||Object.keys(req.headers).some(x=>x==='forwarded'||x.startsWith('x-forwarded-'))||
    (req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')||!exact(b,form)||b.ordinaryWatchIntent!==p.operation||
    b.agent!=='Gemini'||b.workspaceId!=='02'||b.writeScope!=='read-only'||b.openNative!==false||m.projectPath!==projectPath||
    typeof b.title!=='string'||!b.title||b.title.trim()!==b.title||typeof b.prompt!=='string'||!b.prompt||b.prompt.trim()!==b.prompt||
    p.titleSha256!==sha(b.title)||p.promptSha256!==sha(b.prompt)||known()&&db.prepare('select 1 from '+table+' where op=? or approval=?').get(p.operation,p.authorizationRef))return reject()
  return answer
 }
 function bind(a,ids){
  if(!live()||a!==answer||![ids.runId,ids.taskId,ids.sessionId].every(id))return reject()
  const valid=db.prepare("select 1 from ct_runs r join ct_tasks t on t.id=r.task_id and t.current_run_id=r.id join sessions s on s.id=r.session_ref where r.id=? and t.id=? and s.id=? and t.workspace_id='02' and s.workspace_id='02' and s.agent='Gemini' and s.origin='raya' and r.status in ('running','dispatched')").get(ids.runId,ids.taskId,ids.sessionId)
  if(!valid)return reject()
  db.exec('create table if not exists '+table+' (op text primary key, approval text unique not null, run text unique not null, task text unique not null, sess text unique not null, proof text not null, envelope text not null, claimed integer not null default 0)')
  db.prepare('insert into '+table+'(op,approval,run,task,sess,proof,envelope) values(?,?,?,?,?,?,?)').run(p.operation,p.authorizationRef,ids.runId,ids.taskId,ids.sessionId,proof,JSON.stringify(approved))
 }
 function claim(a,k){
  if(a!==answer||!live()||!known())return false
  return db.prepare('update '+table+' set claimed=1 where op=? and run=? and task=? and sess=? and proof=? and claimed=0').run(p.operation,k.runId,k.taskId,k.sessionId,proof).changes===1
 }
 return Object.freeze({validate,bind,claim})
}
