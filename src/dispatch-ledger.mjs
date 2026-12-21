// Read a small, regular user-owned ledger. A partial, linked or unstable read
// cannot justify classifying a directory change as a concurrent registration.
import fs from 'node:fs'
import path from 'node:path'

export function captureLedger(root) {
  let fd
  try {
    fd=fs.openSync(path.join(root,'WORKORDERS.md'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const st=fs.fstatSync(fd)
    if (!st.isFile() || st.uid!==process.getuid() || st.nlink!==1 || st.mode&0o022 || !st.size || st.size>4*1024*1024) return null
    const buf=Buffer.alloc(st.size+1)
    if (fs.readSync(fd,buf,0,buf.length,0)!==st.size || fs.fstatSync(fd).ctimeMs!==st.ctimeMs) return null
    return new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(buf.subarray(0,st.size))
  } catch {return null}
  finally {if(fd!==undefined) fs.closeSync(fd)}
}

const header='| 日期 | 执行者 | 状态 | 承接任务 | 产出路径 | 遗留待办 |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n'
export function verifiedLedgerInsert(before,after,marks) {
  if (!before || !after || after.length<=before.length || after.length-before.length>16384) return false
  const index=before.indexOf(header)
  if(index<0 || before.lastIndexOf(header)!==index)return false
  const cut=index+header.length
  if(!after.startsWith(before.slice(0,cut)) || !after.endsWith(before.slice(cut)))return false
  const addition=after.slice(cut,cut+after.length-before.length)
  if(!addition.endsWith('\n'))return false
  const seen=new Set()
  for(const row of addition.slice(0,-1).split('\n')){
    const m=/^\| (\d{4}-\d\d-\d\d) \| Raya · [^|<>\r]{1,50} \| DOING \| #R-([0-9A-F]{6}) · [^|<>\r]{1,320} \| \[派发与回执\]\((02-work\/[^\s|()<>]+\/result\.md)\) \| (\d\d:\d\d:\d\d) 接单；[^|<>\r]{1,300} \|$/.exec(row)
    if(!m || m[3].includes('..') || m[3].includes('\\') || before.includes(row))return false
    const matching=marks.filter(a=>a.root.slice(-6).toUpperCase()===m[2] &&
      new Date(a.time).toLocaleString('sv-SE',{hour12:false})===m[1]+' '+m[4])
    if(matching.length!==1 || seen.has(matching[0].run))return false
    seen.add(matching[0].run)
  }
  return seen.size>0
}
