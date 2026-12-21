import {randomBytes} from 'node:crypto'
import {validGeminiNativeReceiptId} from './gemini-native-receipt-id.mjs'
const states={working:'原会话仍在工作',stopped_unsealed:'原会话已停但尚未交付',needs_attention:'原会话需要确认',native_unverified:'尚未读到原生状态，不判失败'}
export function ordinaryChildChannel(child,{onCheckpoint,onConfirmedStop}){
 let ready=null,line='',pending=null,closed=false,last=0
 function settle(ok){if(!pending)return;clearTimeout(pending.timer);pending.reply(ok);pending=null}
 function accept(t){
  const m=/^\[raya-ordinary-(ready|check|stop)\] ([^\r\n]{2,640})$/.exec(t);if(!m)return
  let v;try{v=JSON.parse(m[2])}catch{return}
  if(!v||v.pid!==child.pid||!validGeminiNativeReceiptId(v.task)||typeof v.sid!=='string'||!/^sidebar\.conversation\.c_[a-zA-Z0-9_-]{1,120}$/.test(v.sid))return
  if(m[1]==='ready'){if(!ready)ready={pid:v.pid,task:v.task,sid:v.sid};return}
  if(!ready||v.sid!==ready.sid||v.task!==ready.task)return
  if(m[1]==='check'&&Number.isSafeInteger(v.number)&&v.number>last&&Object.hasOwn(states,v.state)){
   last=v.number;onCheckpoint('静默巡检 '+last+'：'+states[v.state]);return
  }
  if(m[1]==='stop'&&pending?.id===v.request){if(v.stopped===true)pending.ack=true;else if(v.stopped===false)settle(false)}
 }
 function data(d){const lines=(line+d.toString('utf8')).split('\n');line=lines.pop().slice(-2048);for(const l of lines)if(l.length<=768)accept(l)}
 function cancel(){
  if(closed||!ready||pending||!child.stdin?.writable)return Promise.resolve(false)
  return new Promise(resolve=>{
   const id=randomBytes(16).toString('hex');pending={id,ack:false,reply:resolve,timer:setTimeout(()=>settle(false),22_000)}
   pending.timer.unref?.()
   try{child.stdin.write(JSON.stringify({op:'stop',...ready,request:id})+'\n',e=>{if(e&&pending?.id===id)settle(false)})}catch{settle(false)}
  })
 }
 function close(code){closed=true
  if(code===130&&pending?.ack&&ready){let yes=false;try{yes=onConfirmedStop({...ready,request:pending.id})===true}finally{settle(yes)};return true}
  settle(false);return false
 }
 return Object.freeze({cancel,data,close,nativeAck:()=>!!ready})
}
