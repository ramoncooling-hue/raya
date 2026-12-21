// The local GeminiDock writer is authoritative: strftime base, then idx:02d from 1.
const nativeId = /^\d{8}-\d{6}(?:-(?:0[1-9]|[1-9]\d+))?$/u
export function validGeminiNativeReceiptId(s) {
  return typeof s==='string' && s.length<=240 && !/\s/u.test(s) && nativeId.test(s)
}
export function parseGeminiNativeManifestName(s) {
  if (typeof s!=='string'||s.length>255||!/\.json$/u.test(s)||/\s/u.test(s))return null
  const cut=s.lastIndexOf('-'), key=s.slice(0,cut), pid=s.slice(cut+1,-5)
  if (!validGeminiNativeReceiptId(key)||!/^[1-9]\d{0,8}$/u.test(pid)||Number(pid)<2)return null
  return { nativeId:key, pid:Number(pid) }
}
export function nativeReceiptIdForDelivery(deliveryId,runId) {
  if (typeof deliveryId!=='string'||typeof runId!=='string'||!runId||runId.includes(':'))return null
  const prefix='native-output:'+runId+':'
  if(!deliveryId.startsWith(prefix))return null
  const nativeId=deliveryId.slice(prefix.length)
  return validGeminiNativeReceiptId(nativeId)?nativeId:null
}
