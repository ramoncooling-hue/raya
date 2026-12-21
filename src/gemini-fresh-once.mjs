/* One read-only product verification, never a technical/business verdict. Disabled unless an operator registers a distinct, private, time-bound card. */
import {spawn} from 'node:child_process'
import readline from 'node:readline'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash,createPublicKey,verify} from 'node:crypto'
import {parseGeminiNativeManifestName} from './gemini-native-receipt-id.mjs'
import {readGeminiCaseEvidence} from './receipt-native-flow-evidence.mjs'
const sc='raya/gemini-native-fresh-window/v1', purpose='single-new-native-session', sh=x=>createHash('sha256').update(x).digest('hex')
const fail=()=>{throw Error('FRESH_SCOPE_NOT_READY')}, exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).sort().join('|')===keys.split(' ').sort().join('|')
export const freshIntent='fresh-only-v1'
export const issuerDir=()=>path.join(os.homedir(),'.config','raya','gemini-fresh-window-v1')
const isDigest=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)
function safe(pathname,kind='file',max=524288) {
  if(!path.isAbsolute(pathname)||fs.realpathSync(pathname)!==pathname)fail()
  const s=fs.lstatSync(pathname);if(s.uid!==process.getuid()||(s.mode&0o077)!==0||!(kind==='dir'?s.isDirectory():s.isFile()&&s.nlink===1&&s.size>0&&s.size<=max))fail()
  if(kind==='dir')return
  const fd=fs.openSync(pathname,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW)
  try {const a=fs.fstatSync(fd);if(a.ino!==s.ino||a.dev!==s.dev||a.size!==s.size)fail()
    const b=fs.readFileSync(fd);const end=fs.fstatSync(fd);if(end.ctimeMs!==s.ctimeMs||b.length!==s.size)fail();return b
  }finally{fs.closeSync(fd)}
}
export function freshBodies(nonce){if(!/^[0-9a-f]{32}$/.test(nonce))fail();return {title:'Gemini 原生新会话只读实测 '+nonce.slice(0,8),prompt:'只做单票只读回传验证。不读取或修改项目文件，不使用终端、网络或其他工具；仅按原生任务书在本次任务目录的 result.md 写两行：RAYA-FRESH-'+nonce+' 和 DONE。不要写其他内容。'}}
export function checkFreshRequest(body){
  if(!exact(body,'workspaceId agent writeScope title prompt openNative freshSessionIntent')||body.workspaceId!=='02'||body.agent!=='Gemini'||body.openNative!==false||body.writeScope!=='read-only'||body.freshSessionIntent!==freshIntent)fail()
}
export function claimFresh({body,authorization,workspacePath,configDir=issuerDir(),runId,taskId,sessionId,now=Date.now()}){
  checkFreshRequest(body);safe(configDir,'dir')
  const p=JSON.parse(safe(path.join(configDir,'window.json'),'file',8192))
  if(!exact(p,'schema origin workspacePath nonce issuedAt expiresAt maintenanceWindow dispatcherId publicKey bridgeSha256 helperSha256')||p.schema!==sc||p.dispatcherId!=='Dot'||p.origin!=='http://127.0.0.1:8790'||p.maintenanceWindow!==true||p.workspacePath!==fs.realpathSync(workspacePath)||!isDigest(p.bridgeSha256)||!isDigest(p.helperSha256)||!Number.isSafeInteger(p.issuedAt)||!Number.isSafeInteger(p.expiresAt)||p.issuedAt>now||p.expiresAt<=now||p.expiresAt-p.issuedAt>300000)fail()
  const b=freshBodies(p.nonce);if(b.title!==body.title||b.prompt!==body.prompt||typeof authorization!=='string'||!/^[a-zA-Z0-9_-]{86}$/.test(authorization))fail()
  // The ticket must not appoint its own signer. This trust anchor is enrolled separately,
  // bearing no legacy receive/accept mandate; this software never creates the production key.
  const trustedKey=createPublicKey(safe(path.join(configDir,'operator-authority.pem'),'file',8192))
  const key=createPublicKey(p.publicKey);if(key.asymmetricKeyType!=='ed25519'||!key.equals(trustedKey))fail()
  const bytes=Buffer.from(JSON.stringify([sc,purpose,p.origin,'02',p.workspacePath,p.dispatcherId,p.nonce,p.issuedAt,p.expiresAt,sh(b.title),sh(b.prompt),'temporary-native-menu-window',p.bridgeSha256,p.helperSha256]))
  if(!verify(null,bytes,key,Buffer.from(authorization,'base64url')))fail()
  const pinned={bridge:path.join(configDir,'gemini-app-run-fresh'),helper:path.join(configDir,'gemini-ax-fresh'),dir:configDir}
  if(sh(safe(pinned.bridge))!==p.bridgeSha256||sh(safe(pinned.helper,'file',2*1024*1024))!==p.helperSha256)fail()
  // Burn on reservation, even if the app crashes between reserve and dispatch. Never retry an ambiguous UI submission.
  const consumed=path.join(configDir,'used-'+p.nonce);const fd=fs.openSync(consumed,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify({runId,taskId,sessionId,nonce:p.nonce,at:now}));fs.fsyncSync(fd)}finally{fs.closeSync(fd)};const dfd=fs.openSync(configDir,'r');try{fs.fsyncSync(dfd)}finally{fs.closeSync(dfd)}
  return {...pinned,runId,taskId,sessionId,workspacePath:p.workspacePath,nonce:p.nonce,expiresAt:p.expiresAt,helperSha256:p.helperSha256,bridgeSha256:p.bridgeSha256,actor:p.dispatcherId}
}
export function freshProviderGood(c,now=Date.now()){try{return !!c&&now<c.expiresAt&&sh(safe(c.bridge))===c.bridgeSha256&&sh(safe(c.helper,'file',2*1024*1024))===c.helperSha256&&(() => {const u=JSON.parse(safe(path.join(c.dir,'used-'+c.nonce)));return u.runId===c.runId&&u.taskId===c.taskId&&u.sessionId===c.sessionId})()}catch{return false}}
export function observeFresh(c,mode,name,pid,briefPath,start,now=Date.now(),stateDir='/tmp/gemini-app-run-state/tasks'){
  try{const n=parseGeminiNativeManifestName(name);if(!n||n.pid!==pid||!['intake','delivery'].includes(mode))return null
    const m=JSON.parse(safe(path.join(fs.realpathSync(stateDir),name),'file',64000));if(m.dispatch_mode!=='new_menu'||m.fresh_proof!=='selected-new-first-submit-v1'||m.fresh_nonce!==c.nonce||m.submit_count!==1||m.redispatch_count!==0||m.continue_count!==0)return null
    const e=readGeminiCaseEvidence({stateDir,filename:name,binding:{runId:c.runId,workspacePath:c.workspacePath,sessionCwd:c.workspacePath,briefPath,pid,requestStartedAt:start,externalSid:m.conv_id},mode,now})
    if(!e||JSON.stringify(m)!==JSON.stringify(JSON.parse(safe(path.join(fs.realpathSync(stateDir),name),'file',64000))))return null
    if(mode==='delivery'&&![sh('RAYA-FRESH-'+c.nonce+'\nDONE'),sh('RAYA-FRESH-'+c.nonce+'\nDONE\n')].includes(e.artifactSha256))return null
    return {phase:mode==='intake'?'native_acknowledged':'native_delivered',runId:c.runId,taskId:c.taskId,nativeReceiptId:e.nativeReceiptId,nativeSid:e.nativeSid,at:e.at,...(mode==='delivery'?{outputVersion:e.outputVersion,deliveryId:e.deliveryId}:{})}
  }catch{return null}
}
// Only the in-process registered turn can publish observations. The caller persists each phase
// synchronously on the same ordinary ticket before acknowledging it to GeminiDock.
export async function runFreshNative({c,session,workspace,briefPath,prompt,stateDir,onSpawn,onRelease,emitStep,onPhase,onDone,onError,startedAt}){
  if(!freshProviderGood(c)||session.id!==c.sessionId||session.externalSid||session.agent!=='Gemini'||session.accessMode!=='read'||String(workspace?.id)!=='02'||workspace.path!==c.workspacePath||freshBodies(c.nonce).prompt!==prompt)return onError('新会话范围未通过；没有发送')
  return new Promise(resolve=>{
    let child=null,ack=null,sealed=null,uncertain=false,observedAt=Date.now(),finished=false,briefWritten=false
    function finish(reason){if(finished)return;finished=true;onRelease();if(briefWritten){try{fs.unlinkSync(briefPath)}catch{}}
      if(!reason&&ack&&sealed){resolve(onDone({summary:'Gemini 原生新会话已接单并交付（实测回传，不是技术验收）：'+sealed.outputVersion,externalSid:ack.nativeSid,durationMs:Date.now()-startedAt}));return}
      resolve(onError('FRESH_NATIVE_CHECK: '+(uncertain||ack?'连接中断；原生状态未知，禁止重派':'未核实原生接单，禁止重派')+'；'+(reason||'无有效交付')))}
    try{fs.writeFileSync(briefPath,prompt,{flag:'wx',mode:0o600});briefWritten=true
      emitStep({op:'THOUGHT',target:'GeminiDock 任务书派发',detail:'已写入临时任务书 '+briefPath+'（cwd: '+c.workspacePath+'，一次性新会话验证）'})
      child=spawn(c.bridge,['--raya-fresh-only',briefPath,c.nonce,String(c.expiresAt),c.helperSha256,c.runId],{cwd:c.workspacePath,env:{HOME:os.homedir(),PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},detached:true,stdio:['pipe','pipe','pipe']})
      onSpawn(child);child.stdin.on('error',()=>{});child.stderr.on('data',b=>{const s=b.toString();if(s.includes('UNKNOWN')||s.includes('DO_NOT_RETRY'))uncertain=true
        if(s.includes('FRESH_BASELINE_READY:'))emitStep({op:'OBSERVE',target:'原生新会话窗口已就绪',detail:'请在已授权窗口打开未发送的新任务，选已连接的 Documents，无需发初始化消息。'})})
      const rl=readline.createInterface({input:child.stdout})
      rl.on('line',l=>{try{const match=/^RAYA_FRESH_(ACK|DONE) ([0-9-]+\.json)$/.exec(l);if(!match||l.length>255)return
        const isAck=match[1]==='ACK';if(isAck?ack||sealed:!ack||sealed)return
        const evidence=observeFresh(c,isAck?'intake':'delivery',match[2],child.pid,briefPath,observedAt,Date.now(),stateDir)
        if(!evidence||(!isAck&&(evidence.nativeSid!==ack.nativeSid||evidence.nativeReceiptId!==ack.nativeReceiptId)))return
        onPhase(evidence);emitStep({op:'OBSERVE',target:isAck?'Gemini 原生已接单':'Gemini 原生已交付',detail:evidence.nativeReceiptId+' · '+(evidence.outputVersion||evidence.nativeSid)})
        if(isAck){ack=evidence;child.stdin.write('RAYA_ACK_RECORDED\n')}else sealed=evidence
      }catch{uncertain=true}})
      child.once('error',()=>finish('桥接未启动'));child.once('close',code=>finish(code===0?'':'桥接结束，无充分凭据'))
    }catch{finish('新会话入口不可用')}
  })
}
