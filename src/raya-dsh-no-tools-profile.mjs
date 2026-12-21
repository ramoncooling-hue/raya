// Cordis plugin loaded only for Raya's DSH review subprocess. The DSH Agent
// owns the documented local permission preset and tool restrictions; ACP does not.
export const inject=['tools','permissionPresets']
export function apply(ctx){
 const owned=new Map()
 const challenge=process.env.RAYA_DSH_REVIEW_CHALLENGE||''
 if(!/^[a-f0-9]{32}$/.test(challenge))throw new Error('RAYA_REVIEW_CHALLENGE_MISSING')
 const policyOK=agent=>ctx.permissionPresets.current(agent.session)==='raya-review-read-only'&&ctx.tools.getAll(agent).length===0
 ctx.on('agent/created',({agent})=>{
  const sid=String(agent.session.id)
  if(owned.size||!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,220}$/.test(sid))throw new Error('RAYA_REVIEW_SESSION_SCOPE')
  const lift=agent.ctx.tools.restrict({allow:[]})
  if(!policyOK(agent)){lift();throw new Error('RAYA_REVIEW_PROFILE_NOT_READ_ONLY')}
  owned.set(sid,{agent,lift})
  process.stderr.write('RAYA_REVIEW_NO_TOOLS_V1 '+challenge+' '+sid+'\n')
 },{global:true})
 ctx.on('agent/pre-step',({agent},next)=>{
  if(owned.get(agent.session.id)?.agent!==agent||!policyOK(agent))throw new Error('RAYA_REVIEW_PROFILE_CHANGED')
  return next()
 },{prepend:true})
 ctx.on('tools/pre-execute',()=>({kind:'deny',reason:'Raya technical review has no tools'}),{prepend:true})
 ctx.on('agent/disposed',({agent})=>{
  const record=owned.get(agent.session.id);if(record?.agent!==agent)return
  owned.delete(agent.session.id);record.lift()
 },{global:true})
}
