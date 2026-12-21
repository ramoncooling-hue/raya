// Optional, operator-reviewed historical receipts. This is a presentation aid, never a
// signature, task transition or archive operation. No API creates or amends this file.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const digest = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const hash = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)

export function readCloseouts(statePath) {
  try {
    if (!statePath || !process.getuid) return new Map()
    const file = path.join(path.dirname(statePath), 'control-tower-verified-closeouts.json')
    const st = fs.lstatSync(file)
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) || st.nlink !== 1 || st.size > 65536) return new Map()
    const { version, entries } = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (version !== 1 || !Array.isArray(entries)) return new Map()
    const result = new Map()
    for (const entry of entries) {
      if (!entry?.runId || result.has(entry.runId) || !hash(entry.snapshot) || !hash(entry.reportSha256) ||
          !hash(entry.traceSha256) || !entry.failedEventId || !entry.checkpointId || !entry.closureId ||
          entry.checkpointId === entry.closureId || !entry.taskId || !entry.workspaceId || !entry.actor || !entry.source) return new Map()
      result.set(entry.runId, entry)
    }
    return result
  } catch { return new Map() }
}

// Bind the full root + direct children (including cancelled attempts) in a single
// statement, before truncation/UI folding. New work, verdict, version or membership
// invalidates the old receipt. Dependencies are deliberately outside this policy.
export function readCloseoutScope(db, record) {
  const { runId, taskId, workspaceId, failedEventId, checkpointId, closureId, reportSha256, traceSha256 } = record
  const rows = db.prepare(`
    SELECT g.task_id tid, g.run_id rid, g.workspace_id ws, g.parent_run_id parent, g.parent_task_id parentTask,
           g.issuer, g.issuer_source issuerSource, g.conversation_id, t.status taskStatus, t.title, t.output_version,
           t.acceptance_mode, t.current_run_id currentRun, t.workspace_id taskWs, t.updated_at, t.decisions_json,
           r.id actualRun, r.agent, r.status runStatus, r.superseded_by_run_id replaced, r.created_at, r.last_event_at,
           e.event_id eid, e.run_id eventRun, e.type, e.source, e.created_at atTime, e.summary, e.decision_text, e.artifacts_json,
           EXISTS (SELECT 1 FROM ct_dependencies d WHERE d.task_id = g.task_id OR d.depends_on_task_id = g.task_id) linked
    FROM ct_receipt_groups g
      LEFT JOIN ct_tasks t ON t.id=g.task_id
      LEFT JOIN ct_runs r ON r.task_id=g.task_id
      LEFT JOIN ct_events e ON e.task_id=g.task_id
    WHERE g.task_id=? OR g.parent_run_id=? OR g.parent_task_id=?
    ORDER BY e.created_at, e.rowid, g.task_id, r.id
  `).all(taskId, runId, taskId)
  return { rows, snapshot: digest([1, record.actor, record.source, runId, taskId, workspaceId, failedEventId, checkpointId, closureId, reportSha256, traceSha256, rows]) }
}

export function presentCloseout(run, db, record) {
  if (!record || !db || run.accepted || run.supersededByRunId || run.needsReview || run.awaitingReviewerSignature ||
      run.headTone !== 'review' || run.unresolvedErrorCount || run.id !== record.runId || run.taskId !== record.taskId ||
      run.workspaceId !== record.workspaceId || run.issuer !== record.actor) return run
  try {
    const { rows, snapshot } = readCloseoutScope(db, record)
    if (snapshot !== record.snapshot || !rows.length || rows.at(-1).eid !== record.closureId) return run
    const deliveries = new Set()
    const nodes = new Map()
    const decisions = [record.checkpointId, record.closureId]
    for (const row of rows) {
      if (row.linked || row.replaced || row.ws !== record.workspaceId || row.taskWs !== row.ws ||
          row.issuer !== record.actor || row.issuerSource !== record.source || row.currentRun !== row.rid ||
          row.actualRun !== row.rid || row.eventRun !== row.rid || !row.eid) return run
      if (row.rid === run.id) {
        // The only failed attempt allowed is the specific documented non-delivery.
        if (row.tid !== run.taskId || row.parent || row.parentTask || row.runStatus !== 'failed' || row.taskStatus !== 'blocked') return run
        if (row.type === 'started') continue
        if (row.type === 'failed' && row.eid === record.failedEventId && row.source === 'control-tower-lifecycle') {
          nodes.set('ctev:' + row.eid, row)
        } else if (row.type === 'decision' && row.source === record.source && decisions.includes(row.eid)) {
          nodes.set('ctev:' + row.eid, row)
        } else return run
      } else {
        if (row.parent !== run.id || row.parentTask !== run.taskId || row.runStatus !== row.taskStatus) return run
        if (row.runStatus === 'cancelled' && ['started', 'cancelled'].includes(row.type)) continue
        if (row.runStatus !== 'delivered') return run
        deliveries.add(row.rid)
        if (row.type === 'started') continue
        if (row.type !== 'delivered' || row.source !== 'control-tower-lifecycle') return run
        nodes.set('ctev:' + row.eid, row)
      }
    }
    if (!deliveries.size || nodes.size !== deliveries.size + 3 || !nodes.has('ctev:' + record.failedEventId) ||
        !decisions.every(id => nodes.has('ctev:' + id))) return run
    const current = run.nodes.filter(n => n.stepType !== 'origin')
    if (current.length !== nodes.size || new Set(current.map(n => n.id)).size !== nodes.size) return run
    for (const n of current) {
      const row = nodes.get(n.id)
      if (!row || n.taskId !== row.tid || n.runId !== row.rid || n.eventType !== row.type || n.status !== 'done' ||
          n.stepType !== 'branch' || n.isHistoricalVersion || n.qaStarted || n.technicalVerdict || n.reviewInProgress ||
          (n.reviewStatus && n.reviewStatus !== 'pending')) return run
    }
    const closure = { kind: 'verified-work', runId: run.id, eventId: record.closureId, checkpointId: record.checkpointId, actor: record.actor }
    return { ...run, headTone: 'ok', statusLabel: run.archived ? '已完成 · 已归档' : '已完成 · 待查收', workCloseout: closure }
  } catch { return run }
}

