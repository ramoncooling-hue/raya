// Owner-reviewed replay of a real legacy review response. Presentation only:
// never supplies TaskGraph acceptance, a managed verdict or a closeout.
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'

const kind='legacy-native-static-review-display-v1'
const outcome='static_pass_functional_untested'
const sha=v=>createHash('sha256').update(v).digest('hex')
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const id=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,159}$/.test(v)
const keyOrder=['rootRunId','rootTaskId','workspaceId','targetRunId','targetTaskId','targetEventId',
 'reviewRunId','reviewTaskId','reviewStartEventId','reviewEventId','reviewSessionId','reviewNativeSid','promptMessageId','replyMessageId']
function valid(r) {
  return r?.kind===kind&&r.outcome===outcome&&r.reviewer==='DSH'&&keyOrder.every(k=>id(r[k]))&&
    new Set([r.rootRunId,r.targetRunId,r.reviewRunId]).size===3&&
    new Set([r.rootTaskId,r.targetTaskId,r.reviewTaskId]).size===3&&
    new Set([r.targetEventId,r.reviewStartEventId,r.reviewEventId]).size===3&&r.promptMessageId!==r.replyMessageId&&
    /^\d{8}-\d{6}(?:-\d{2,})?$/.test(r.nativeTaskId||'')&&
    (r.recordedOutputVersion===''||id(r.recordedOutputVersion))&&
    [r.artifactSha256,r.promptSha256,r.replySha256,r.snapshot].every(hash)
}

export function readLegacyStaticReviewDisplays(stateFilePath) {
  try {
    if (!stateFilePath||!process.getuid)return new Map()
    const f=path.join(path.dirname(stateFilePath),'control-tower-verified-legacy-static-reviews.json')
    const fd=fs.openSync(f,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    try {
      const s=fs.fstatSync(fd)
      if(!s.isFile()||s.uid!==process.getuid()||s.nlink!==1||(s.mode&0o077)||s.size>64*1024)return new Map()
      const {version,entries}=JSON.parse(fs.readFileSync(fd,'utf8'))
      if(version!==1||!Array.isArray(entries)||entries.length>32)return new Map()
      const out=new Map()
      for(const r of entries){if(!valid(r)||out.has(r.rootRunId))return new Map();out.set(r.rootRunId,r)}
      return out
    } finally {fs.closeSync(fd)}
  } catch {return new Map()}
}

export function legacyStaticReviewSnapshot(db,r) {
  // Bound exact group membership, current generations, task scope and event ordering.
  // Do not include unrelated sessions or messages.
  const rows=db.prepare(`
    SELECT g.task_id AS task,g.run_id AS groupedRun,g.workspace_id AS ws,g.parent_run_id AS parent,
      g.parent_task_id AS parentTask,g.issuer,g.issuer_source,t.workspace_id AS taskWs,t.assignee,t.goal,
      t.acceptance_mode,t.acceptance_criteria,t.decisions_json,t.output_version,t.output_ref,
      t.status AS taskStatus,t.current_run_id AS currentRun,
      a.id AS run,a.agent,a.session_ref,a.status AS runStatus,a.superseded_by_run_id AS replaced,
      e.rowid AS seq,e.event_id AS event,e.type,e.source,e.run_id AS eventRun,e.created_at AS at,
      e.summary,e.decision_text,e.artifacts_json,
      EXISTS(SELECT 1 FROM ct_dependencies d WHERE d.task_id=g.task_id OR d.depends_on_task_id=g.task_id) AS linked
    FROM ct_receipt_groups g
    LEFT JOIN ct_tasks t ON t.id=g.task_id
    LEFT JOIN ct_runs a ON a.task_id=g.task_id
    LEFT JOIN ct_events e ON e.task_id=g.task_id
    WHERE g.run_id=? OR g.task_id=? OR g.parent_run_id=? OR g.parent_task_id=?
    ORDER BY e.rowid,g.task_id,a.id LIMIT 129
  `).all(r.rootRunId,r.rootTaskId,r.rootRunId,r.rootTaskId)
  const s=db.prepare(`SELECT id,workspace_id,agent,origin,engine,access_mode,external_sid,active_pid,active_pgid
    FROM sessions WHERE id=?`).get(r.reviewSessionId)
  const messages=db.prepare(`SELECT id,session_id,role,who,content,trace_meta,created_at
    FROM messages WHERE session_id=? ORDER BY created_at,id LIMIT 3`).all(r.reviewSessionId)
  const facts=[kind,r.outcome,r.reviewer,...keyOrder.map(k=>r[k]),r.nativeTaskId,r.recordedOutputVersion,
      r.artifactSha256,r.promptSha256,r.replySha256]
  return {rows,s,messages,snapshot:sha(JSON.stringify([facts,rows,s,messages]))}
}

function boundArtifact(root,r) {
  try{
    const canonical=fs.realpathSync(root)
    const rel='.gemini-task/'+r.nativeTaskId+'/result.md'
    const exact=path.join(canonical,rel)
    if(fs.realpathSync(exact)!==exact)return false
    const fd=fs.openSync(exact,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    try{
      const s=fs.fstatSync(fd)
      if(!s.isFile()||!s.size||s.size>128*1024)return false
      const b=fs.readFileSync(fd)
      return b.length<=128*1024&&sha(b)===r.artifactSha256
    }finally{fs.closeSync(fd)}
  }catch{return false}
}

export function presentLegacyStaticReview(run,db,r) {
  if(!valid(r)||!db?.prepare||run.id!==r.rootRunId||run.taskId!==r.rootTaskId||
    String(run.workspaceId)!==r.workspaceId||run.receiptFlow||run.accepted||run.supersededByRunId||
    run.needsReview||run.awaitingReviewerSignature||run.ownerDeliveryCloseout||run.workCloseout||
    run.headTone!=='review'||Number(run.unresolvedErrorCount||0)>0||!Array.isArray(run.nodes))return run
  try{
    const {rows,s,messages,snapshot}=legacyStaticReviewSnapshot(db,r)
    if(snapshot!==r.snapshot||!rows.length||rows.length>128||rows.at(-1).event!==r.reviewEventId)return run
    if(rows.some(x=>x.ws!==r.workspaceId||x.taskWs!==x.ws||x.linked||x.replaced||x.eventRun!==x.run||
      !x.event||x.run!==x.groupedRun||x.currentRun!==x.run||
      (x.run===r.rootRunId?(x.task!==r.rootTaskId||x.parent||x.parentTask):
       (x.parent!==r.rootRunId||x.parentTask!==r.rootTaskId))))return run
    const target=rows.find(x=>x.event===r.targetEventId)
    const start=rows.find(x=>x.event===r.reviewStartEventId)
    const review=rows.at(-1)
    if(!target||!start||target.task!==r.targetTaskId||target.run!==r.targetRunId||target.agent!=='Gemini'||
      target.type!=='delivered'||target.source!=='control-tower-lifecycle'||target.runStatus!=='delivered'||
      target.taskStatus!=='delivered'||target.output_version!==r.recordedOutputVersion||
      start.run!==r.reviewRunId||start.task!==r.reviewTaskId||start.type!=='started'||
      start.source!=='control-tower'||start.seq<=target.seq||
      review.run!==r.reviewRunId||review.task!==r.reviewTaskId||review.agent!==r.reviewer||
      review.assignee!==r.reviewer||review.session_ref!==r.reviewSessionId||review.type!=='delivered'||
      review.source!=='control-tower-lifecycle'||review.taskStatus!=='delivered'||review.runStatus!=='delivered'||
      rows.filter(x=>x.run===r.reviewRunId).length!==2||start.seq>=review.seq||
      rows.findLast(x=>x.agent==='Gemini'&&x.type==='delivered')!==target)return run
    const [prompt,reply]=messages
    const rel='.gemini-task/'+r.nativeTaskId+'/result.md'
    if(!s||s.workspace_id!==r.workspaceId||s.agent!==r.reviewer||s.engine!=='native'||s.origin!=='raya'||
      s.access_mode!=='read'||s.external_sid!==r.reviewNativeSid||s.active_pid!=null||s.active_pgid!=null||
      messages.length!==2||prompt.id!==r.promptMessageId||prompt.role!=='user'||reply.id!==r.replyMessageId||
      reply.role!=='agent'||reply.who!==r.reviewer||!reply.trace_meta||!(prompt.created_at<reply.created_at&&reply.created_at<=review.at)||
      sha(prompt.content)!==r.promptSha256||sha(reply.content)!==r.replySha256||
      !prompt.content.includes(rel)||!prompt.content.includes(r.artifactSha256)||
      !review.goal.includes(rel)||!review.goal.includes(r.artifactSha256)||review.summary!==reply.content.slice(0,260))return run
    const targetNodes=run.nodes.filter(n=>n.id==='ctev:'+r.targetEventId)
    const reviewNodes=run.nodes.filter(n=>n.id==='ctev:'+r.reviewEventId)
    if(targetNodes.length!==1||reviewNodes.length!==1||run.nodes.some(n=>n.status==='running'||
       n.status==='pending_approval'||(n.status==='failed'&&!n.recovered&&!['healed','ignored'].includes(n.resolvedStatus))))return run
    const [w]=targetNodes,[a]=reviewNodes
    if([w,a].some(n=>n.eventType!=='delivered'||n.stepType!=='branch'||n.status!=='done'||n.isHistoricalVersion||
      n.technicalVerdict||n.reviewAssignment||n.qaStarted)||w.runId!==r.targetRunId||w.taskId!==r.targetTaskId||
      w.agent!=='Gemini'||a.runId!==r.reviewRunId||a.taskId!==r.reviewTaskId||a.agent!==r.reviewer||
      !w.workspacePath||a.workspacePath!==w.workspacePath||!boundArtifact(w.workspacePath,r))return run
    return {...run,statusLabel:'静态审阅已通过 · 功能待验收',legacyStaticReviewDisplay:{
      schemaVersion:1,kind,outcome,rootRunId:run.id,workspaceId:run.workspaceId,reviewer:r.reviewer,
      targetRunId:r.targetRunId,targetTaskId:r.targetTaskId,targetEventId:r.targetEventId,
      outputVersion:'sha256:'+r.artifactSha256,reviewRunId:r.reviewRunId,reviewTaskId:r.reviewTaskId,
      reviewEventId:r.reviewEventId,source:'existing-native-reply-readback'}}
  }catch{return run}
}

