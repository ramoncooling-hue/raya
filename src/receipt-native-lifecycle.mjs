// Pure identity checks for a managed native continuation / platform restart.
// This module never selects a slot, starts/stops a process, or accepts a review.
const nativeSid=x=>typeof x==='string'&&/^sidebar\.conversation\.c_[a-z0-9_-]{1,120}$/i.test(x)
const cmp=(x,y,fields)=>fields.every(k=>x?.[k]!=null&&x[k]===y?.[k])
export function exactPriorNativeContinuation(policy,facts,workItemId,causeId,requestedSid){
  if(!nativeSid(requestedSid)||!Array.isArray(facts)||!causeId)return null
  const keys=['caseId','rootRunId','workspaceId','planId']
  const attempts=facts.filter(f=>f.type==='dispatch_requested'&&f.workItemId===workItemId&&cmp(f,policy,keys))
  const current=attempts.at(-1)
  const verdict=facts.at(-1)
  // Scope only the current returned attempt; history, late receipts and names
  // cannot mint a continuation. An exact allowed configured different route
  // can remain fresh by omitting this continuation request from its grant.
  if(!current||verdict?.type!=='review_returned'||verdict.eventId!==causeId||
      !cmp(verdict,current,[...keys,'workItemId','attemptId','runId','taskId','sessionId']))return null
  const ds=facts.filter(f=>f.type==='delivered'&&cmp(f,verdict,
     [...keys,'workItemId','attemptId','runId','taskId','sessionId','deliveryId','outputVersion','artifactSha256']))
  if(ds.length!==1||ds[0].nativeSid!==requestedSid||!nativeSid(ds[0].nativeSid))return null
  return ds[0].nativeSid
}
export function protectManagedGeminiOnRestart(db,sessionId){
  // A persisted PID alone is not authority to signal after a daemon restart.
  // Remain fail closed about whether native work is still running.
  if(!db||!sessionId)return false
  try{
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ct_receipt_flow_obs_v1' AND type='table'").get())return false
    return !!db.prepare(`SELECT 1 FROM ct_receipt_flow_obs_v1 o
       JOIN ct_runs r ON r.id=o.run_id AND r.task_id=o.task_id
       JOIN ct_tasks t ON t.id=r.task_id AND t.current_run_id=r.id
       JOIN sessions s ON s.id=r.session_ref AND s.workspace_id=t.workspace_id
       WHERE r.session_ref=? AND s.origin='raya' AND s.agent='Gemini' AND r.status IN ('running','dispatched')
          AND json_extract(o.fact,'$.type')='dispatch_requested'
          AND json_extract(o.fact,'$.sessionId')=s.id LIMIT 1`).get(sessionId)
  }catch{return false}
}

