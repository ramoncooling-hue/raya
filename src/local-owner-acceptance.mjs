// A real owner's explicit business acceptance is separate from DSH technical
// testing. Read the existing event API's audit; never mint a technical verdict.
export function localOwnerAcceptance(run, journal, db) {
  const f = run?.receiptFlow
  if (!journal || !db || f?.entryMode !== 'local-receipt-v2' || f.bindingState !== 'local' ||
      f.scope?.rootRunId !== run.id || f.scope.workspaceId !== run.workspaceId || run.supersededByRunId ||
      !['legacy_accepted','delivered_pending_review','technical_complete'].includes(f.headerPhase) ||
      f.currentIncidentCount !== 0 || f.activeApprovals?.length || f.unmatchedBranches?.length) return null
  const root = journal.root(run.id)
  if (!root) return null
  const event = db.prepare("SELECT * FROM ct_events WHERE run_id=? AND type IN ('accepted','delivered','failed','cancelled','started','reopened') ORDER BY rowid DESC LIMIT 1").get(run.id)
  if (event?.type !== 'accepted' || event.source !== 'owner-confirmation' || event.task_id !== root.task) return null
  let d
  try { d = JSON.parse(event.decision_text) } catch { return null }
  if (d?.acceptanceKind !== 'owner-business' || typeof d.reviewer !== 'string' || !d.reviewer.trim() ||
      typeof d.sourceMessageId !== 'string' || !d.sourceMessageId.trim() || !Array.isArray(d.deliveries)) return null
  const attempts = db.prepare('SELECT * FROM ct_local_receipt_v2 WHERE root=? ORDER BY seq').all(root.root)
    .filter(a => journal.latest(a.root,a.work_item)?.run === a.run)
  if (!attempts.length || attempts.length !== f.required?.total || d.deliveries.length !== attempts.length) return null
  const deliveries = []
  for (const a of attempts) {
    const delivery = journal.facts(a.run).findLast(x => x.phase === 'delivered_pending_review')
    if (!journal.deliveryCurrent(a,delivery) || !delivery.outputVersion || !delivery.deliveryId || !delivery.artifactSha256) return null
    const wanted = {runId:a.run,taskId:a.task,deliveryId:delivery.deliveryId,
      outputVersion:delivery.outputVersion,artifactSha256:delivery.artifactSha256,sourceEventId:delivery.sourceEventId}
    const matches = d.deliveries.filter(x => Object.entries(wanted).every(([k,v]) => x?.[k] === v))
    if (matches.length !== 1) return null
    const source = db.prepare('SELECT rowid FROM ct_events WHERE event_id=?').get(delivery.sourceEventId)
    const acceptance = db.prepare('SELECT rowid FROM ct_events WHERE event_id=?').get(event.event_id)
    if (!source || source.rowid >= acceptance.rowid) return null
    deliveries.push(wanted)
  }
  return {eventId:event.event_id,at:event.created_at,actor:d.reviewer.trim(),sourceMessageId:d.sourceMessageId,deliveries}
}

export function presentLocalOwnerAcceptance(run, owner) {
  if (!owner) return run
  const f=run.receiptFlow
  return {...run,headTone:'ok',tone:'ok',priority:'P2',needsReview:false,statusLabel:'本人验收通过 · 待查阅',
    receiptFlow:{...f,headerPhase:'legacy_accepted',legacyReview:{state:'accepted',actor:owner.actor},
      businessAcceptance:'accepted',ownerAcceptance:owner,readState:'awaiting_read',
      nodes:[...f.nodes.map(n=>n.phase==='delivered_pending_review'&&owner.deliveries.some(d=>d.deliveryId===n.deliveryId&&d.runId===n.runId)?{...n,disposition:'owner_accepted'}:n),{phase:'business_accepted',eventId:owner.eventId,runId:run.id,actor:owner.actor,time:owner.at,
        reason:'按本人明确确认验收；原技术验收结论保留，不替代未做的功能测试。'}]}}
}
