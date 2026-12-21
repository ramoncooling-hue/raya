// Display-only legacy owner acknowledgments. Never an input to task acceptance,
// technical review, DAG progress, publishing, or archive actions.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
const sha = (input) => createHash('sha256').update(input).digest('hex')
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const id = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,159}$/.test(value)
const ownerSchema = 'legacy-owner-noncode-delivery-v1'
const nativeId = (x) => typeof x === 'string' && /^\d{8}-\d{6}(?:-\d{2,})?$/.test(x)
function valid(record) {
  return record?.kind === ownerSchema && ['rootRunId','rootTaskId','workspaceId','runId','taskId',
    'deliveredEventId','acceptedEventId','outputVersion','actor'].every(key=>id(record[key])) &&
    record.runId !== record.rootRunId && record.taskId !== record.rootTaskId &&
    record.deliveredEventId !== record.acceptedEventId && nativeId(record.nativeTaskId) &&
    hash(record.artifactSha256) && hash(record.snapshot)
}

export function readLegacyOwnerDeliveries(stateFilePath) {
  try {
    if (!stateFilePath || !process.getuid) return new Map()
    const f = path.join(path.dirname(stateFilePath),'control-tower-verified-owner-deliveries.json')
    const st = fs.lstatSync(f)
    if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || (st.mode & 0o077) ||
        st.size > 64*1024) return new Map()
    const {version,entries} = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (version !== 1 || !Array.isArray(entries) || entries.length > 64) return new Map()
    const results = new Map()
    for (const entry of entries) {
      if (!valid(entry) || results.has(entry.rootRunId)) return new Map()
      results.set(entry.rootRunId,entry)
    }
    return results
  } catch { return new Map() }
}

export function legacyOwnerDeliveryScope(db, record) {
  const rows = db.prepare(`
    SELECT g.task_id tid, g.run_id rid, g.workspace_id ws, g.parent_run_id parent, g.parent_task_id parentTask,
           g.issuer, g.issuer_source, g.conversation_id, t.workspace_id taskWs, t.status taskStatus,
           t.current_run_id currentRun, t.output_version, t.acceptance_mode, t.decisions_json,
           r.id actualRun, r.agent, r.status runStatus, r.superseded_by_run_id replaced, r.last_event_at,
           e.rowid seq, e.event_id eid, e.run_id eventRun, e.type, e.source, e.created_at atTime,
           e.summary, e.decision_text, e.artifacts_json,
           EXISTS (SELECT 1 FROM ct_dependencies d WHERE d.task_id=g.task_id OR d.depends_on_task_id=g.task_id) linked
    FROM ct_receipt_groups g
    LEFT JOIN ct_tasks t ON t.id=g.task_id
    LEFT JOIN ct_runs r ON r.task_id=g.task_id
    LEFT JOIN ct_events e ON e.task_id=g.task_id
    WHERE g.run_id=? OR g.task_id=? OR g.parent_run_id=? OR g.parent_task_id=?
    ORDER BY e.rowid, g.task_id, r.id LIMIT 257
  `).all(record.rootRunId,record.rootTaskId,record.rootRunId,record.rootTaskId)
  const scope = [ownerSchema,record.rootRunId,record.rootTaskId,record.workspaceId,record.runId,record.taskId,
    record.deliveredEventId,record.acceptedEventId,record.outputVersion,record.actor,
    record.nativeTaskId,record.artifactSha256]
  return {rows,snapshot:sha(JSON.stringify([scope,rows]))}
}

function boundText(workspaceRoot, record, node) {
  try {
    const root=fs.realpathSync(workspaceRoot)
    const expected=path.join(root,'.gemini-task',record.nativeTaskId,'result.md')
    if (!Array.isArray(node.files) || node.files.filter(f=>{
      try { return typeof f==='string' && path.isAbsolute(f) && fs.realpathSync(f)===expected } catch { return false }
    }).length!==1 || fs.realpathSync(expected)!==expected) return null
    const fd=fs.openSync(expected, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const st=fs.fstatSync(fd)
      if (!st.isFile() || !st.size || st.size>65536) return null
      const bytes=fs.readFileSync(fd)
      if (bytes.length>65536 || sha(bytes)!==record.artifactSha256) return null
      const document=bytes.toString('utf8').replace(/\r\n/g,'\n').trimEnd()
      if (!document.endsWith('\nDONE')) return null
      return document.slice(0,-5).trim()
    } finally { fs.closeSync(fd) }
  } catch { return null }
}

export function presentLegacyOwnerDelivery(run,db,record) {
  if (!valid(record)||!db?.prepare||run.id!==record.rootRunId||run.taskId!==record.rootTaskId||
      String(run.workspaceId)!==record.workspaceId||run.receiptFlow||run.accepted||run.workCloseout||
      run.needsReview||run.supersededByRunId||run.awaitingReviewerSignature||run.headTone!=='review'||
      Number(run.unresolvedErrorCount||0)>0||!Array.isArray(run.nodes)) return run
  try {
    const {rows,snapshot}=legacyOwnerDeliveryScope(db,record)
    if (!rows.length||rows.length>256||snapshot!==record.snapshot||rows.at(-1).eid!==record.acceptedEventId) return run
    if (rows.some(r=>r.linked||r.replaced||r.ws!==record.workspaceId||r.taskWs!==r.ws||
         r.currentRun!==r.rid||r.actualRun!==r.rid||r.eventRun!==r.rid||!r.eid||
         (r.rid===record.rootRunId?(r.tid!==record.rootTaskId||r.parent||r.parentTask):
           (r.parent!==record.rootRunId||r.parentTask!==record.rootTaskId)))) return run
    const attempt=rows.filter(r=>r.rid===record.runId)
    const delivered=attempt.find(r=>r.eid===record.deliveredEventId)
    const confirmation=attempt.at(-1)
    if (!delivered||!confirmation||confirmation.eid!==record.acceptedEventId||delivered.seq>=confirmation.seq||
        confirmation.tid!==record.taskId||confirmation.taskStatus!=='accepted'||
        confirmation.acceptance_mode!=='human'||confirmation.type!=='accepted'||confirmation.source!=='human'||
        confirmation.output_version!==record.outputVersion||delivered.type!=='delivered'||
        delivered.source!=='control-tower-lifecycle'||attempt.filter(e=>e.type==='delivered').length!==1||
        attempt.filter(e=>e.type==='accepted').length!==1) return run
    const deliveryNodes=run.nodes.filter(n=>n.id==='ctev:'+record.deliveredEventId)
    const ownerNodes=run.nodes.filter(n=>n.id==='ctev:'+record.acceptedEventId)
    if (deliveryNodes.length!==1||ownerNodes.length!==1) return run
    const deliveryNode=deliveryNodes[0],ownerNode=ownerNodes[0]
    if ([deliveryNode,ownerNode].some(n=>n.runId!==record.runId||n.taskId!==record.taskId||
        n.status!=='done'||n.isHistoricalVersion||n.technicalVerdict||n.reviewAssignment||n.qaStarted)||
        deliveryNode.eventType!=='delivered'||deliveryNode.stepType!=='branch'||deliveryNode.reviewStatus!=='pending'||
        ownerNode.eventType!=='accepted'||ownerNode.stepType!=='review'||ownerNode.reviewStatus!=='accepted'||
        ownerNode.reviewer!==record.actor||ownerNode.reviewerSource!=='event.source'||
        run.nodes.some(n=>n.status==='running'||n.status==='pending_approval'||
          (n.status==='failed'&&!n.recovered&&!['healed','ignored'].includes(n.resolvedStatus)))) return run
    const text=boundText(deliveryNode.workspacePath,record,deliveryNode)
    if (!text||text!==String(delivered.summary||'').replace(/\r\n/g,'\n').trim()) return run
    return {...run, headTone:'ok', statusLabel:'文案已验收 · 已收口',
      ownerDeliveryCloseout:{ schemaVersion:1, kind:ownerSchema, rootRunId:run.id, workspaceId:run.workspaceId,
        runId:record.runId, taskId:record.taskId, deliveredEventId:record.deliveredEventId,
        acceptedEventId:record.acceptedEventId, actor:record.actor, outputVersion:record.outputVersion }};
  } catch { return run }
}
