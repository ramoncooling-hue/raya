// Presentation only. Read existing attempt facts without elevating them into
// verified receipt flow, review authority, progress, archive, or a new event.
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,169}$/.test(x)
const date=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))
const src='control-tower-lifecycle'
const terminalKinds=new Set(['delivered','accepted','failed','blocked','cancelled','superseded'])
const rawText=x=>typeof x==='string'?x.trim().slice(0,180):''
const matches=(a,b)=>a&&b&&a.workspaceId===b.workspaceId&&a.caseId===b.caseId&&
  a.rootRunId===b.rootRunId&&a.planId===b.planId&&a.workItemId===b.workItemId

export function presentReceiptTerminalEvidence(run,db) {
  const root=run?.id,task=run?.taskId,ws=run?.workspaceId
  if(!db?.prepare||!id(root)||!id(task)||typeof ws!=='string'||!ws||
     run.archived||run.accepted||run.supersededByRunId||run.needsReview||
     run.technicalCloseout||run.workCloseout||Number(run.unresolvedErrorCount||0)>0||
     !Array.isArray(run.nodes))return run

  const f=run.receiptFlow
  const managed=f?.schemaVersion===1&&f.managed===true
  // Never alter the appearance of a properly verified/open/green/blocked managed flow.
  if(f&&(!managed||f.headerPhase!=='unknown'||f.bindingState!=='unverified'||
    f.technicalCloseout||Number(f.currentIncidentCount||0)>0||f.scope?.rootRunId!==root||
    f.scope?.workspaceId!==ws||!id(f.scope.caseId)||!Array.isArray(f.nodes)))return run

  try{
    // This narrow display only resolves a simple two-attempt exact parent link.
    // Never use matching names, private session IDs, or date proximity.
    const children=db.prepare(`SELECT
      g.task_id,g.run_id,g.parent_task_id,g.workspace_id,
      c.status AS run_status,t.status AS task_status,c.superseded_by_run_id,t.current_run_id
      FROM ct_receipt_groups g
      JOIN ct_runs c ON c.id=g.run_id AND c.task_id=g.task_id
      JOIN ct_tasks t ON t.id=c.task_id AND t.workspace_id=g.workspace_id
      WHERE g.parent_run_id=? AND g.workspace_id=? LIMIT 2`).all(root,ws)
    if(children.length!==1)return run
    const c=children[0]
    if(c.parent_task_id!==task||c.current_run_id!==c.run_id||c.superseded_by_run_id||
       !id(c.run_id)||c.run_id===root||run.nodes.some(n=>n.runId&&n.runId!==root&&n.runId!==c.run_id))return run

    const parent=db.prepare(`SELECT r.id FROM ct_runs r JOIN ct_tasks t ON t.id=r.task_id
      WHERE r.id=? AND r.task_id=? AND t.workspace_id=? AND t.current_run_id=r.id AND r.status='delivered'
      AND (r.superseded_by_run_id IS NULL OR r.superseded_by_run_id='')`).get(root,task,ws)
    if(!parent)return run
    const rows=db.prepare(`SELECT event_id,type,source,created_at,summary
      FROM ct_events WHERE run_id=? AND task_id=? ORDER BY rowid LIMIT 33`).all(c.run_id,c.task_id)
    if(rows.length<2||rows.length>32)return run
    const end=rows.at(-1), start=rows[0]
    if(end.source!==src||!id(end.event_id)||!date(end.created_at)||!date(start.created_at)||
       start.type!=='started'||Date.parse(end.created_at)<Date.parse(start.created_at)||
       rows.slice(1,-1).some(e=>e.type==='started'||terminalKinds.has(e.type)))return run

    const show=(kind,reason='')=>({...run,receiptTerminalDisplay:{schemaVersion:1,kind,round:2,
      workspaceId:ws,rootRunId:root,runId:c.run_id,eventId:end.event_id,time:end.created_at,source:src,reason}})
    if(!managed){
      // The original reader already retains the root delivery. Display, don't count,
      // the native terminal that listAllTaskReceipts omits for the cancelled child.
      if(c.run_status==='cancelled'&&c.task_status==='cancelled'&&end.type==='cancelled'&&
         start.source==='control-tower-followup'&&run.nodes.some(n=>n.runId===root&&n.taskId===task&&n.eventType==='delivered'))
        return show('followup_interrupted',rawText(end.summary))
      return run
    }

    if(c.run_status!=='delivered'||end.type!=='delivered'||start.source!=='control-tower'||
       !run.nodes.some(n=>n.runId===c.run_id&&n.taskId===c.task_id&&n.id==='ctev:'+end.event_id&&n.eventType==='delivered'))return run
    const key=f.scope.caseId
    const tape=db.prepare(`SELECT fact FROM ct_receipt_flow_obs_v1 WHERE case_id=? AND run_id=?
      ORDER BY seq LIMIT 2`).all(key,c.run_id)
    if(tape.length!==1)return run
    const ask=JSON.parse(tape[0].fact)
    if(ask.type!=='dispatch_requested'||ask.source!=='dispatcher'||ask.sourceEventId!==start.event_id||
       ask.workspaceId!==ws||ask.rootRunId!==root||ask.caseId!==key||ask.runId!==c.run_id||ask.taskId!==c.task_id||
       !id(ask.reworkOfEventId)||!f.nodes.some(n=>n.runId===c.run_id&&n.phase==='dispatch_requested'&&n.eventId===ask.eventId))return run
    const prev=db.prepare('SELECT fact FROM ct_receipt_flow_obs_v1 WHERE case_id=? AND event_id=?').get(key,ask.reworkOfEventId)
    const returned=prev&&JSON.parse(prev.fact)
    if(returned?.type!=='review_returned'||returned.runId!==root||!matches(ask,returned)||
       !date(returned.at)||!date(ask.at)||Date.parse(returned.at)>Date.parse(ask.at)||
       !f.nodes.some(n=>n.phase==='review_returned'&&n.eventId===ask.reworkOfEventId))return run
    return show('delivered_without_technical_review')
  }catch{return run}
}

