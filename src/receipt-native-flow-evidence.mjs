// Local GeminiDock evidence at its existing file boundary. Default observers
// are closed. No window APIs, shell, contact, process control, nor fallback
// from guessed conversation/time/title or generic status lines.
import {parseGeminiNativeManifestName,validGeminiNativeReceiptId} from './gemini-native-receipt-id.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {parseGeminiDockBriefRunKey} from './adapter-runtime.mjs'

// Both are task-dispatch success modes emitted by GeminiDock. The capability
// still requires the same exact live process/workspace/run and terminal bytes.
// A real followup below additionally requires the separately authorized expected native SID.
// Never import a manual or unrecognized mode as a current observation.
const taskDispatchModes = new Set(['reuse', 'new_menu', 'followup'])
const validNativeFile = x => parseGeminiNativeManifestName(x)!==null
const normalized = x => typeof x==='string' && x.startsWith('/') &&
  !x.split('/').some(p=>p==='..'||p==='.') ? x.replace(/^\/private(?=\/(?:tmp|var)\/)/,'').replace(/\/+$/,'') : ''
const instant = x => typeof x==='number' && Number.isFinite(x)?(x<1e12?x*1000:x):
  typeof x==='string'&&/^\d{4}-\d\d-\d\dT/.test(x)?Date.parse(x):NaN
function privateDir(d) {
  const s=fs.lstatSync(d)
  return s.isDirectory()&&s.uid===process.getuid()&&(s.mode&0o022)===0
}
function readGuarded(filename,maximum) {
  let fd
  try {
    fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const a=fs.fstatSync(fd)
    if (!a.isFile()||a.uid!==process.getuid()||a.nlink!==1||(a.mode&0o022)!==0 || a.size<=0||a.size>maximum) return null
    const bytes=Buffer.alloc(a.size+1)
    const n=fs.readSync(fd,bytes,0,bytes.length,0)
    const b=fs.fstatSync(fd)
    if (n!==a.size||a.size!==b.size||a.mtimeMs!==b.mtimeMs||a.ctimeMs!==b.ctimeMs) return null
    return bytes.subarray(0,n)
  } catch {return null}
  finally{if(fd!==undefined) fs.closeSync(fd)}
}
function manifestAt(dir,file) {
  try{
    const parsed=parseGeminiNativeManifestName(file)
    if (!parsed||!privateDir(dir)||!privateDir(path.dirname(dir))) return null
    const bytes=readGuarded(path.join(dir,file),64_000)
    if(!bytes) return null
    const m=JSON.parse(bytes.toString('utf8'))
    if (m.task_id!==parsed.nativeId||m.pid!==parsed.pid||!/^sidebar\.conversation\.c_[a-z0-9_-]+$/i.test(m.conv_id||'') ||
        !taskDispatchModes.has(m.dispatch_mode)) return null
    return m
  }catch{return null}
}
function workspaceMatch(a,b) {
  try { return !!normalized(a)&&!!normalized(b)&&fs.realpathSync(a)===fs.realpathSync(b) } catch { return false }
}
function ownsManifest(m,b,now,live,maxObservationAgeMs=120_000) {
  const began=instant(m.started_at), sent=instant(m.dispatched_at), observed=instant(m.app_checked_at)
  if(m.dispatch_mode==='followup'
    ? !b?.nativeContinuationSid||b.nativeContinuationSid!==m.conv_id||b.externalSid!==m.conv_id
    : Boolean(b?.nativeContinuationSid)) return false
  if (!b || !b.runId || !b.pid || m.pid!==b.pid ||
      !workspaceMatch(m.dir,b.workspacePath)||!workspaceMatch(b.workspacePath,b.sessionCwd)||
      !normalized(b.briefPath)||normalized(m.brief_src)!==normalized(b.briefPath)||
      parseGeminiDockBriefRunKey(m.brief_src)!==b.runId || (b.externalSid&&b.externalSid!==m.conv_id)||
      !Number.isFinite(sent)||!Number.isFinite(began)||!Number.isFinite(observed)||
      sent<b.requestStartedAt-1000||began<sent-1000||observed<began-1000||observed>now+1000) return false
  try{
    const work=fs.realpathSync(b.workspacePath), mount=fs.realpathSync(m.mount_dir)
    if (work!==mount&&!work.startsWith(mount+'/')) return false
  }catch{return false}
  if(b.geminiSupervision==='supervised-v1'&&m.lifecycle_watch!=='supervised-v1')return false
  if(live==='seal')return m.status==='running'&&m.app_state==='stopped_unsealed'&&now-observed<=120_000
  if(live==='observation')return m.status==='running'&&now-observed<=120_000&&
    m.supervision_native_probe==='bound-readonly-v1'&&['working','needs_attention','stopped_unsealed'].includes(m.app_state)
  return live ? m.status==='running'&&m.app_state==='working'&&now-observed<=120_000 :
    m.status==='done'&&m.app_state==='done'&&instant(m.finished_at)>=began-1000&&
    instant(m.finished_at)<=now+1000&&now-observed<=maxObservationAgeMs
}
export function readGeminiCaseEvidence({stateDir,filename,binding,mode,now=Date.now(),includeArtifact=false,maxObservationAgeMs=120_000}={}) {
  if (!binding || !['intake','delivery','observation'].includes(mode)) return null
  try {
    // Process can update the file by rename; fail closed on multiple matches.
    const files=fs.readdirSync(stateDir).filter(f=>validNativeFile(f)&&f.endsWith('-'+binding.pid+'.json'))
    if (!files.length||files.length>8) return null
    const matches=files.map(f=>({f,m:manifestAt(stateDir,f)})).filter(({m})=>m&&ownsManifest(m,binding,now,mode==='observation'?'observation':mode==='intake',maxObservationAgeMs))
    if(matches.length!==1 || (filename && matches[0].f!==filename)) return null
    const {m}=matches[0]
    const common={nativeReceiptId:m.task_id,nativeSid:m.conv_id,
      at:new Date(instant(mode==='observation'?m.app_checked_at:mode==='intake'?m.started_at:m.finished_at)).toISOString()}
    if(mode==='intake')return common
    if(mode==='observation')return {...common,observedState:m.app_state}
    const root=fs.realpathSync(binding.workspacePath), rel=path.join('.gemini-task',m.task_id,'result.md')
    const expected=path.join(root,rel)
    if (!normalized(m.result_path)||fs.realpathSync(m.result_path)!==expected ||
        !privateDir(path.dirname(expected)) || fs.realpathSync(expected)!==expected) return null
    const file=readGuarded(expected,8*1024*1024)
    if (!file || file.toString('utf8').trimEnd().split(/\r?\n/).at(-1)?.trim()!=='DONE')return null
    const artifactSha256=createHash('sha256').update(file).digest('hex')
    return {...common,artifactSha256,outputVersion:'sha256:'+artifactSha256,
      deliveryId:'native-output:'+binding.runId+':'+m.task_id,...(includeArtifact?{artifact:file}:{})}
  }catch{return null}
}
// The bridge is authorized to write three protocol files for its exact fresh
// task. This is not a project-tree or .gemini-task directory exemption.
export function allowedBoundGeminiProtocolFiles({workspacePath,witness,briefText,requestStartedAt,now=Date.now()}={}){
  const allowed=new Set()
  if(!validGeminiNativeReceiptId(witness?.nativeReceiptId)||!/^sha256:[a-f0-9]{64}$/.test(witness?.outputVersion||'')||
     typeof briefText!=='string'||!Number.isFinite(requestStartedAt))return allowed
  try{
    const root=fs.realpathSync(workspacePath), key=witness.nativeReceiptId, prefix='.gemini-task/'+key
    const target=path.join(root,prefix)
    if(fs.realpathSync(target)!==target||!privateDir(target))return allowed
    const result=readGuarded(path.join(target,'result.md'),8*1024*1024)
    if(!result||'sha256:'+createHash('sha256').update(result).digest('hex')!==witness.outputVersion)return allowed
    allowed.add(prefix+'/result.md')
    const brief=readGuarded(path.join(target,'brief.md'),512*1024)
    if(brief&&brief.equals(Buffer.from(briefText,'utf8')))allowed.add(prefix+'/brief.md')
    const heartbeat=readGuarded(path.join(target,'.alive'),64)
    if(heartbeat&&/^\d{10,13}\.\d{3}\n$/.test(heartbeat.toString('utf8'))){
      const observed=Number(heartbeat.toString('utf8').trim())*1000
      if(observed>=requestStartedAt-1000&&observed<=now+1000)allowed.add(prefix+'/.alive')
    }
  }catch{return new Set()}
  return allowed
}
// Only a previously recorded authentic delivery may use this lookup. It does not
// replace the subsequent full workdir/run/brief/time/result verification.
export function exactProviderPidForRecordedDelivery(stateDir,{nativeReceiptId,nativeSid,runId}={}){
 if(!validGeminiNativeReceiptId(nativeReceiptId)||!nativeSid||!runId)return null
 try{
  const matches=fs.readdirSync(stateDir).map(name=>({name,parsed:parseGeminiNativeManifestName(name)}))
    .filter(x=>x.parsed?.nativeId===nativeReceiptId)
  if(matches.length!==1)return null
  const x=matches[0], m=manifestAt(stateDir,x.name)
  return m?.conv_id===nativeSid&&parseGeminiDockBriefRunKey(m.brief_src)===runId?x.parsed.pid:null
 }catch{return null}
}
export function getGeminiManifestRunId(stateDir,name) {
  const m=manifestAt(stateDir,name)
  return m ? parseGeminiDockBriefRunKey(m.brief_src) : null
}
export function exactRayaGeminiBrief(rows,runId,requestStartedAt) {
  const found=new Set()
  for (const row of rows) {
    const time=instant(row.created_at)
    if(row.role!=='agent'||row.who!=='Gemini'||time<requestStartedAt||!Number.isFinite(time))continue
    let s;try{s=JSON.parse(row.steps_json)}catch{continue}
    if(!Array.isArray(s)||s[0]?.op!=='THOUGHT'||s[0].target!=='GeminiDock 任务书派发')continue
    const b=/^已写入临时任务书 (\/[^\n]+?\.md)（cwd: /.exec(s[0]?.detail||'')?.[1]
    if(b&&parseGeminiDockBriefRunKey(b)===runId)found.add(normalized(b))
  }
  return found.size===1?[...found][0]:null
}


// Narrow transport repair for a managed, read-only JSON response. The native
// process must still finish normally. This function cannot create a delivery.
export function sealStoppedJson({stateDir,filename,binding:b,ack,criteria,now=Date.now()}={}) {
  let fd
  try {
    if (!b?.pid || !ack || !/json/i.test(criteria||'') || !validNativeFile(filename)) return null
    const files=fs.readdirSync(stateDir).filter(f=>validNativeFile(f)&&f.endsWith('-'+b.pid+'.json'))
    if(files.length!==1||files[0]!==filename)return null
    const m=manifestAt(stateDir,filename)
    if(!m || m.status!=='running'||m.app_state!=='stopped_unsealed'||
       m.supervision_native_probe!==(b.nativeContinuationSid?'exact-followup-readonly-v1':'bound-readonly-v1')||
       m.task_id!==ack.nativeReceiptId||m.conv_id!==ack.nativeSid||ack.runId!==b.runId||
       !ownsManifest(m,b,now,'seal'))return null
    const root=fs.realpathSync(b.workspacePath),dir=path.join(root,'.gemini-task',m.task_id)
    const target=path.join(dir,'result.md')
    if(!privateDir(dir)||fs.realpathSync(target)!==target||!normalized(m.result_path)||
       fs.realpathSync(m.result_path)!==target)return null
    const brief=readGuarded(path.join(dir,'brief.md'),512*1024)
    if(!brief||!brief.equals(readGuarded(m.brief_src,512*1024))||!/json/i.test(brief.toString()))return null
    const bytes=readGuarded(target,128*1024-6)
    if(!bytes)return null
    const value=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes))
    if(!value||typeof value!=='object'||!Object.keys(value).length)return null
    const c=fs.constants
    fd=fs.openSync(target,c.O_RDWR|c.O_APPEND|c.O_NOFOLLOW|c.O_NONBLOCK)
    const s=fs.fstatSync(fd), check=Buffer.alloc(bytes.length)
    if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o022)||
       s.size!==bytes.length || s.mtimeMs<instant(m.started_at)-1000 ||
       Math.max(s.ctimeMs,s.mtimeMs)>instant(m.app_checked_at)-5000 ||
       fs.readSync(fd,check,0,check.length,0)!==check.length||!check.equals(bytes)||
       JSON.stringify(manifestAt(stateDir,filename))!==JSON.stringify(m))return null
    const end=fs.lstatSync(target)
    if(end.ino!==s.ino||end.dev!==s.dev||end.ctimeMs!==s.ctimeMs||end.size!==s.size)return null
    if(fs.writeSync(fd,'\nDONE\n')!==6)return null
    return {nativeReceiptId:m.task_id, payloadSha256:createHash('sha256').update(bytes).digest('hex')}
  } catch { return null }
  finally { if(fd!==undefined)fs.closeSync(fd) }
}
