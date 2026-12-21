// Advisory observation only. No dispatch/review/owner choices are written here.
const table='ct_gemini_ordinary_watch_v1'
const has=db=>!!db.prepare("select 1 from sqlite_master where type='table' and name=?").get(table)
export function markOrdinaryWatch(db,{runId,taskId,sessionId}){
 const b=db.prepare("select r.id from ct_runs r join ct_tasks t on t.id=r.task_id and t.current_run_id=r.id join sessions s on r.session_ref=s.id and t.workspace_id=s.workspace_id where r.id=? and r.task_id=? and s.id=? and s.agent='Gemini' and s.origin='raya' and r.status in ('running','dispatched')").get(runId,taskId,sessionId)
 if(!b)return false
 db.exec('create table if not exists '+table+' (run_id text primary key,task_id text not null,session_id text not null)')
 const a=db.prepare('insert or ignore into '+table+' values (?,?,?)').run(runId,taskId,sessionId)
 return a.changes===1
}
export function activeOrdinaryWatch(db,key,byRun=false){
 if(!has(db))return null
 return db.prepare('select m.run_id as runId,m.session_id as sessionId,m.task_id as taskId from '+table+" m join ct_runs r on r.id=m.run_id and r.task_id=m.task_id and r.session_ref=m.session_id join ct_tasks t on t.id=r.task_id and t.current_run_id=r.id join sessions s on s.id=r.session_ref and s.workspace_id=t.workspace_id where s.origin='raya' and s.agent='Gemini' and r.status in ('running','dispatched') and m."+(byRun?'run_id':'session_id')+'=?').get(key)||null
}
export function describeOrdinaryWatch(db,rows,runtime){
 if(!has(db))return rows
 const marked=db.prepare('select m.run_id as id,m.session_id as sessionId from '+table+" m join ct_runs r on r.id=m.run_id and r.task_id=m.task_id and r.session_ref=m.session_id join ct_tasks t on t.id=r.task_id and t.current_run_id=r.id join sessions s on s.id=r.session_ref and s.workspace_id=t.workspace_id where s.origin='raya' and s.agent='Gemini' and r.status in ('running','dispatched')").all()
 const missing=new Set(marked.filter(m=>runtime?.isOrdinaryPassive?.(m.sessionId)!==true).map(m=>m.id))
 return rows.map(r=>r&&!r.archived&&!r.accepted&&!r.receiptFlow&&missing.has(r.id)?{...r,ordinaryWaitStatus:'disconnected_unknown',statusLabel:'连接中断 · 原生状态未知'}:r)
}
