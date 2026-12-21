#!/usr/bin/env node
// Offline work packet tool. No HTTP, no private key I/O, no enrollment or app mutations.
import fs from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {randomBytes,createPublicKey,verify,createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {rootId,grantBytes,ackBytes} from '../src/delegated-receipt-read.mjs'
import {replayReceiptFlow} from '../src/receipt-flow.mjs'
const j=s=>JSON.parse(fs.readFileSync(s,'utf8'))
const k=s=>{const b=Buffer.from(s,'base64url');if(b.length!==44||b.toString('base64url')!==s||b.subarray(0,12).toString('hex')!=='302a300506032b6570032100')throw Error('Expected public Ed25519 SPKI DER in base64url');return createPublicKey({key:b,format:'der',type:'spki'})}
const sig=s=>{if(typeof s!=='string'||s.length!==86||Buffer.from(s,'base64url').toString('base64url')!==s)throw Error('Expected detached Ed25519 signature in base64url');return Buffer.from(s,'base64url')}
export function draft(argv){
 const [op,...a]=argv
 if(op==='scope'&&a.length===3){
  const [dbfile,issuerId,issuerPublicKey]=a
  if(!/^[a-zA-Z0-9][a-zA-Z0-9:@._-]{0,139}$/.test(issuerId)||issuerId==='dot')throw Error('Invalid issuer ID')
  k(issuerPublicKey)
  const db=new DatabaseSync(dbfile,{readOnly:true})
  try{
   db.exec('PRAGMA query_only=ON;BEGIN')
   const row=db.prepare('SELECT case_id,policy FROM ct_receipt_flow_cases_v1 WHERE root_run_id=? AND workspace_id=?').get(rootId,'02')
   if(!row)throw Error('Target does not exist')
   const p=JSON.parse(row.policy),xs=db.prepare('SELECT fact FROM ct_receipt_flow_obs_v1 WHERE case_id=? ORDER BY seq').all(row.case_id).map(r=>JSON.parse(r.fact))
   const flow=replayReceiptFlow(p,xs)
   if(p.rootRunId!==rootId||p.workspaceId!=='02'||p.businessMode!=='none'||p.entryMode!=='ordinary-technical-ui-v1'||flow.view.readState!=='awaiting_read'||flow.view.archiveState!=='active'||flow.view.headerPhase!=='technical_complete'||!flow.closureSeal)throw Error('Verified technical closure required')
   return {version:1,issuerId,issuerPublicKey,workspaceId:p.workspaceId,rootRunId:rootId,caseId:p.caseId,planId:p.planId,enrollmentSha256:p.enrollmentSha256,closureSeal:flow.closureSeal}
  }finally{db.close()}
 }
 if(op==='grant'&&a.length===2){
  const t=j(a[0]);k(a[1]);k(t.issuerPublicKey)
  if(t.rootRunId!==rootId||t.workspaceId!=='02'||t.version!==1)throw Error('Wrong receipt')
  const {workspaceId,rootRunId,caseId,planId,enrollmentSha256,closureSeal,issuerId}=t
  return {kind:'read-once',issuerId,delegateId:'dot',delegatePublicKey:a[1],nonce:randomBytes(16).toString('hex'),issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+240000).toISOString(),workspaceId,rootRunId,caseId,planId,enrollmentSha256,closureSeal}
 }
 if(op==='issuer-bytes'&&a.length===1)return grantBytes(j(a[0])).toString('base64')
 if(op==='delegate-bytes'&&a.length===3){
  const t=j(a[0]),g=j(a[1])
  if(!verify(null,grantBytes(g),k(t.issuerPublicKey),sig(a[2])))throw Error('Wrong issuer signature')
  return ackBytes(g,a[2]).toString('base64')
 }
 if(op==='pack'&&a.length===4){
  const t=j(a[0]),g=j(a[1])
  if(g.rootRunId!==rootId||!['rootRunId','workspaceId','caseId','planId','enrollmentSha256','closureSeal','issuerId'].every(f=>g[f]===t[f])||Date.parse(g.expiresAt)<=Date.now())throw Error('Grant expired or misbound')
  if(!verify(null,grantBytes(g),k(t.issuerPublicKey),sig(a[2]))||!verify(null,ackBytes(g,a[2]),k(g.delegatePublicKey),sig(a[3])))throw Error('Both signatures required')
  return {grant:g,issuerSignature:a[2],delegateSignature:a[3]}
 }
 throw Error('Commands: scope SQLITE ISSUER_ID PUBLIC_SPKI | grant TRUST_JSON DELEGATE_PUBLIC_SPKI | issuer-bytes GRANT_JSON | delegate-bytes TRUST_JSON GRANT_JSON ISSUER_SIG | pack TRUST_JSON GRANT_JSON ISSUER_SIG DELEGATE_SIG')
}
if(process.argv[1]===fileURLToPath(import.meta.url)){try{const x=draft(process.argv.slice(2));console.log(typeof x==='string'?x:JSON.stringify(x,null,2))}catch(e){console.error(e.message);process.exitCode=2}}

