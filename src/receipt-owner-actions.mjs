// Private, separately authorized owner read/archive for ONE new ordinary case.
// Signs no business acceptance, never elevates a web Cookie, and has no HTTP mutation path.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import {createHash,createPublicKey,verify} from 'node:crypto'
import {reviewPilotGrantBytes} from './current-technical-review-pilot.mjs'
import {ORDINARY_TECHNICAL_UI} from './receipt-flow.mjs'

const domain='raya/receipt-owner-actions/v1'
const keys=['kind','nonce','issuedAt','validBefore','ownerId','workspaceId','caseId','planId','rootRunId','closureSeal']
const fields=['schemaVersion','enabled','ownerId','ownerLabel','ownerPublicKey','workspaceId','caseId','planId','enrollmentSha256']
const own=(x,ks)=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k))
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,108}$/.test(x)
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)
const stamp=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))
const fail=code=>{throw Object.assign(new Error(code),{code})}
const hash=x=>createHash('sha256').update(x).digest('hex')
export const receiptOwnerKind=Object.freeze({snapshot:domain+'/snapshot',read:domain+'/read',archive:domain+'/archive'})
export const receiptOwnerCommandBytes=p=>reviewPilotGrantBytes({domain,payload:p})
function privateDir(p){
  const s=fs.lstatSync(p)
  if(path.resolve(p)!==p||fs.realpathSync(p)!==p||!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077))fail('FLOW_OWNER_DIR')
}
function readPrivate(p){
  if(fs.realpathSync(p)!==p)fail('FLOW_OWNER_SYMLINK')
  const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try{
    const a=fs.fstatSync(fd)
    if(!a.isFile()||a.uid!==process.getuid()||a.nlink!==1||a.mode&0o077||!a.size||a.size>16384)fail('FLOW_OWNER_FILE')
    const b=fs.readFileSync(fd),z=fs.fstatSync(fd)
    if(b.length!==a.size||a.size!==z.size||a.mtimeMs!==z.mtimeMs||a.ctimeMs!==z.ctimeMs)fail('FLOW_OWNER_FILE_CHANGED')
    return b
  }finally{fs.closeSync(fd)}
}

export function loadReceiptOwnerActions({
  directory=path.join(os.homedir(),'.config','raya','receipt-owner-v1'),
  getEnrollment=()=>null, clock=Date.now,
}={}){
  const file=path.join(directory,'owner.json'), socketPath=path.join(directory,'c.sock')
  if(!fs.existsSync(file))return null
  privateDir(directory)
  const raw=readPrivate(file), fingerprint=hash(raw), c=JSON.parse(raw)
  if(c?.enabled===false)return null
  if(!own(c,fields)||c.schemaVersion!==1||c.enabled!==true||c.workspaceId!=='02'||!hex(c.enrollmentSha256)||
      !['ownerId','caseId','planId'].every(k=>id(c[k]))||
      typeof c.ownerLabel!=='string'||c.ownerLabel.trim()!==c.ownerLabel||!c.ownerLabel||
      c.ownerLabel.length>75||/[\u0000-\u001f\u007f]/.test(c.ownerLabel))fail('FLOW_OWNER_SCOPE')
  const key=createPublicKey(c.ownerPublicKey)
  if(key.asymmetricKeyType!=='ed25519')fail('FLOW_OWNER_KEY')
  const keyDigest=hash(key.export({type:'spki',format:'der'}))
  const stable=()=>{
    try{privateDir(directory);return !fs.existsSync(path.join(directory,'revoked'))&&hash(readPrivate(file))===fingerprint}
    catch{return false}
  }
  function enrollment(){
    const k=getEnrollment()
    if(!k||k.enrollmentSha256!==c.enrollmentSha256||k.caseId!==c.caseId||k.planId!==c.planId||k.workspaceId!==c.workspaceId||
       !hex(k.dispatcherKeySha256)||!hex(k.reviewerKeySha256)||k.dispatcherKeySha256===k.reviewerKeySha256||
       k.dispatcherKeySha256===keyDigest||k.reviewerKeySha256===keyDigest||
       !id(k.dispatcherId)||!id(k.reviewerId)||k.dispatcherId===c.ownerId||k.reviewerId===c.ownerId)return null
    return k
  }
  if(!enrollment())fail('FLOW_OWNER_SEPARATE_ENROLLMENT_REQUIRED')
  function verifyCommand(env){
    if(!stable()||!enrollment()||!own(env,['payload','signature'])||!own(env.payload,keys)||
       !/^[A-Za-z0-9_-]{86}$/.test(env.signature||''))return null
    const p=env.payload, sig=Buffer.from(env.signature,'base64url'), now=clock()
    if(!Object.values(receiptOwnerKind).includes(p.kind)||!id(p.nonce)||!id(p.rootRunId)||p.ownerId!==c.ownerId||
        p.workspaceId!==c.workspaceId||p.caseId!==c.caseId||p.planId!==c.planId||
        !stamp(p.issuedAt)||!stamp(p.validBefore)||Date.parse(p.issuedAt)>now||Date.parse(p.validBefore)<=now||
        Date.parse(p.validBefore)-Date.parse(p.issuedAt)>5*60_000||
        (p.kind===receiptOwnerKind.snapshot?p.closureSeal!==null:!hex(p.closureSeal))||
        sig.toString('base64url')!==env.signature||!verify(null,receiptOwnerCommandBytes(p),key,sig))return null
    return p
  }
  function match(p,policy,k){
    return policy?.entryMode===ORDINARY_TECHNICAL_UI&&policy.businessMode==='none'&&policy.enrollmentSha256===c.enrollmentSha256&&
      policy.reviewerId===k.reviewerId&&policy.dispatcherId===k.dispatcherId&&
      ['rootRunId','workspaceId','caseId','planId'].every(n=>policy[n]===p[n])
  }
  const authorize=(env,policy)=>{
    try{
      const p=verifyCommand(env),k=enrollment()
      if(!p||!k||p.kind===receiptOwnerKind.snapshot||!match(p,policy,k))return null
      return {verified:true,operation:p.kind===receiptOwnerKind.read?'read':'archive',rootRunId:p.rootRunId,
        caseId:p.caseId,workspaceId:p.workspaceId,planId:p.planId,closureSeal:p.closureSeal,nonce:p.nonce,
        humanId:c.ownerId,actor:c.ownerLabel,signingKeySha256:keyDigest,commandSha256:hash(receiptOwnerCommandBytes(p))}
    }catch{return null}
  }
  let app=null,server=null,ownedSocket=null
  const sockets=new Set()
  function bindApp(x){
    if(app||typeof x?.applyReceiptOwnerAction!=='function'||typeof x?.getReceiptFlowActionContext!=='function')fail('FLOW_OWNER_HOST_REQUIRED')
    app=x
  }
  function invoke(env){
    const p=verifyCommand(env)
    if(!p||!app)fail('FLOW_OWNER_SIGNATURE_REQUIRED')
    if(p.kind===receiptOwnerKind.snapshot){
      const ctx=app.getReceiptFlowActionContext(p.rootRunId,'owner')
      const k=enrollment()
      if(!k||!ctx||!match(p,ctx.policy,k)||!ctx.closureSeal)fail('FLOW_OWNER_CURRENT_CLOSURE_REQUIRED')
      return {ok:true,rootRunId:p.rootRunId,caseId:p.caseId,workspaceId:p.workspaceId,planId:p.planId,
        closureSeal:ctx.closureSeal,readState:ctx.readState,archiveState:ctx.archiveState}
    }
    return app.applyReceiptOwnerAction(p.rootRunId,env)
  }
  async function listen(){
    if(!app||server||!stable()||!enrollment())fail('FLOW_OWNER_HOST_REQUIRED')
    if(Buffer.byteLength(socketPath)>100)fail('FLOW_OWNER_SOCKET_PATH_LENGTH')
    // No automatic unlink of an unowned/replaced endpoint. Root closes the
    // original App cleanly; an abandoned socket needs deliberate inspection.
    try{fs.lstatSync(socketPath);fail('FLOW_OWNER_SOCKET_EXISTS')}catch(e){if(e.code!=='ENOENT')throw e}
    const srv=net.createServer(client=>{
      sockets.add(client);client.once('close',()=>sockets.delete(client))
      if(sockets.size>8){client.destroy();return}
      client.setTimeout(2000,()=>client.destroy())
      client.on('error',()=>{})
      let b=Buffer.alloc(0), done=false
      const send=result=>{if(done)return;done=true;client.end(JSON.stringify(result)+'\n')}
      client.on('data',part=>{
        if(done)return
        if(b.length+part.length>8192){send({ok:false,code:'FLOW_OWNER_FRAME_LIMIT'});return}
        b=Buffer.concat([b,part])
        const nl=b.indexOf(10)
        if(nl<0)return
        try{if(nl!==b.length-1)fail('FLOW_OWNER_SINGLE_REQUEST');send(invoke(JSON.parse(b.subarray(0,nl))))}
        catch(e){send({ok:false,code:/^FLOW_OWNER_[A-Z_]{1,80}$/.test(e?.code||'')?e.code:'FLOW_OWNER_REFUSED'})}
      })
    })
    server=srv
    try{
      await new Promise((res,rej)=>{srv.once('error',rej);srv.listen(socketPath,()=>{srv.off('error',rej);res()})})
      const s=fs.lstatSync(socketPath)
      if(!s.isSocket()||s.uid!==process.getuid())fail('FLOW_OWNER_UNEXPECTED_SOCKET')
      ownedSocket={dev:s.dev,ino:s.ino}
      fs.chmodSync(socketPath,0o600)
      srv.on('error',()=>{})
    }catch(e){await close();throw e}
  }
  async function close(){
    const t=server;server=null
    for(const client of sockets)client.destroy()
    if(t)await new Promise(resolve=>t.close(()=>resolve()))
    try{const s=fs.lstatSync(socketPath);if(ownedSocket&&s.isSocket()&&s.dev===ownedSocket.dev&&s.ino===ownedSocket.ino)fs.unlinkSync(socketPath)}
    catch{}
    ownedSocket=null
  }
  return Object.freeze({authorize,bindApp,listen,close,socketPath})
}
