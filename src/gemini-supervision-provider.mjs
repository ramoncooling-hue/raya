// No process starts from this module. The owner pins the installed wrapper
// bytes before a real authority may grant supervised-v1 to a specific dispatch.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
export const SUPERVISION_MODE='supervised-v1'
export const ORDINARY_PASSIVE_SHA256='426cca6480dbde4290caad9e199b43bfc7ab2bef26d6b6101c10119354507c9a'
const flag='--raya-supervision-only'
function readExact(file,lim,mode){
  let fd
  try{
    if(!path.isAbsolute(file)||fs.realpathSync(file)!==file)return null
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const s=fs.fstatSync(fd)
    if(!s.isFile()||s.uid!==process.getuid()||s.nlink!==1||(s.mode&mode)||!s.size||s.size>lim)return null
    const value=fs.readFileSync(fd),end=fs.fstatSync(fd)
    if(end.size!==s.size||end.mtimeMs!==s.mtimeMs||end.ctimeMs!==s.ctimeMs||value.length!==s.size)return null
    return value
  }catch{return null}
  finally{if(fd!==undefined)fs.closeSync(fd)}
}
export function approvedSupervisedGemini(binary,{configPath=path.join(os.homedir(),'.config','raya','gemini-supervised-provider-v1.json')}={}){
  try{
    const cbuf=readExact(configPath,4096,0o077)
    if(!cbuf||path.basename(binary||'')!=='gemini-app-run')return null
    const c=JSON.parse(cbuf),p=fs.realpathSync(binary)
    if(!c||Object.keys(c).length!==3||c.schemaVersion!==1||c.binaryRealPath!==p||!/^[a-f0-9]{64}$/.test(c.binarySha256||''))return null
    const body=readExact(p,1024*1024,0o022)
    if(!body||!body.includes(Buffer.from(flag))||createHash('sha256').update(body).digest('hex')!==c.binarySha256)return null
    return {binary:p,flag,binarySha256:c.binarySha256}
  }catch{return null}
}


// Optional adjacent ordinary-only conductor, independent of ordinary.json,
// dispatcher/reviewer enrollment and every authoritative receipt-write path.
// With no sibling installation, preserve existing policy, not a false claim
// that legacy tasks are supervised. A present but broken release fails closed.
export function ordinaryGeminiWaitProvider(binary, options={}) {
  if(path.basename(binary||'')!=='gemini-app-run')return null
  const parent=fs.realpathSync(binary),sibling=path.join(path.dirname(parent),'gemini-app-run-ordinary-passive')
  const p=approvedSupervisedGemini(binary,options)
  try {fs.lstatSync(sibling)} catch(e) {
    if(e?.code==='ENOENT'&&p?.binarySha256!=='7618a8d5b262aaf8e684e4827d727f5ac74ae4435b3e88832dbc71cb074f21aa')return null
    throw new Error('ORDINARY_WATCH_SIBLING_UNAVAILABLE')
  }
  if(!p||p.binarySha256!=='7618a8d5b262aaf8e684e4827d727f5ac74ae4435b3e88832dbc71cb074f21aa')
    throw new Error('ORDINARY_WATCH_BASE_CHANGED')
  const buf=readExact(sibling,1024*1024,0o022)
  if(!buf||createHash('sha256').update(buf).digest('hex')!==ORDINARY_PASSIVE_SHA256)
    throw new Error('ORDINARY_WATCH_SIBLING_CHANGED')
  fs.accessSync(sibling,fs.constants.X_OK)
  return {binary:sibling,flag:'--raya-ordinary-passive',sha256:ORDINARY_PASSIVE_SHA256}
}
