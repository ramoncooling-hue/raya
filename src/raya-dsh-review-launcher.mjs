import {createLocalReceiptAcpReviewer} from './local-receipt-acp-review.mjs'
import {fileURLToPath} from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomBytes} from 'node:crypto'
const profilePlugin=fileURLToPath(new URL('./raya-dsh-no-tools-profile.mjs',import.meta.url))
const symbol='RAYA_REVIEW_NO_TOOLS_V1'
export const reviewProfileOverlay=(plugin=profilePlugin)=>[
 {id:'permission',config:{presets:{'raya-review-read-only':{sandbox:'read-only',approval:'ask'}},defaultPreset:'raya-review-read-only'}},
 {insert:[{id:'raya-review-no-tools',name:plugin,inject:['tools','permissionPresets']}]},
]
export function acceptRayaDshPolicyLine(line,challenge,sid){
 return /^[a-f0-9]{32}$/.test(challenge)&&/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,220}$/.test(sid)&&
  line===symbol+' '+challenge+' '+sid
}
export function makeRayaDshReviewLauncher({registry,killGroup,existingHome,whichEnv=process.env,allowPlatform=process.platform==='darwin'}={}){
 // The caller decides whether the current installation has completed its
 // read-only profile preflight. This factory never writes any account settings.
 if(!allowPlatform||!registry?.probeAll)return null
 return async ({binding,artifact,criteria,onStarted,onResult,onFailure})=>{
  let acpEntered=false
  let dir
  try{
  if(binding.actor!=='DSH')throw new Error('RAYA_DSH_REVIEW_PROFILE_UNAVAILABLE')
  const agent=registry.probeAll().find(x=>x.id==='DSH'&&x.kind==='acp'&&x.nativeReady&&x.status==='ready')
  if(!agent||JSON.stringify(agent.args)!==JSON.stringify(['--profile','acp']))throw new Error('RAYA_DSH_REVIEW_PROFILE_UNAVAILABLE')
  const binary=fs.realpathSync(agent.binary),st=fs.lstatSync(binary)
  if(!path.isAbsolute(binary)||!st.isFile()||(st.mode&0o022)||!binary.endsWith('/@deepseek-ai/dsh/lib/bin.js')||
     !fs.lstatSync(profilePlugin).isFile())throw new Error('RAYA_DSH_REVIEW_RUNTIME_UNSUPPORTED')
  dir=fs.mkdtempSync(path.join(os.tmpdir(),'raya-dsh-review-'))
  const challenge=randomBytes(16).toString('hex')
  const overlay=path.join(dir,'read-only-patch.json')
   fs.writeFileSync(overlay,JSON.stringify(reviewProfileOverlay()),{mode:0o600,flag:'wx'})
   const allowed=new Set(['HOME','USER','LOGNAME','PATH','TMPDIR','TEMP','TMP','LANG','SHELL','TERM','DSH_HOME',
    'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'])
   const env={...Object.fromEntries(Object.entries(whichEnv).filter(([key])=>allowed.has(key)||key.startsWith('LC_'))),
    ...(existingHome?{DSH_HOME:existingHome}:{}),RAYA_DSH_REVIEW_CHALLENGE:challenge}
   const args=['--profile','acp','--patch',overlay]
   const run=createLocalReceiptAcpReviewer({killGroup,getExistingProfile:()=>({
    verifiedReviewOnly:true,command:binary,args,cwd:dir,env,requiresPolicyLine:(line,sid)=>acceptRayaDshPolicyLine(line,challenge,sid),
   })})
   acpEntered=true
   return await run({binding,artifact,criteria,onStarted,onResult,onFailure})
  }catch(e){if(!acpEntered)onFailure?.({stage:'launcher',disposition:'not_sent'});throw e}
  finally{if(dir)fs.rmSync(dir,{recursive:true,force:true})}
 }
}
