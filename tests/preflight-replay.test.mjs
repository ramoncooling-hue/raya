import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createRayaMainServer } from '../src/server.mjs'

function makeEnv(prefix = 'raya4-followup-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const docsRoot = path.join(tmpDir, 'docs')
  const ws02 = path.join(docsRoot, '02-raya-control-tower')
  fs.mkdirSync(ws02, { recursive: true })
  fs.writeFileSync(path.join(ws02, 'BRIEF.md'), '# 02-raya-control-tower\n', 'utf8')
  const dataDir = path.join(tmpDir, 'data')
  const geminiDir = path.join(tmpDir, 'gemini-tasks')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })
  const stateFile = path.join(tmpDir, 'control-tower-archived.json')
  return { tmpDir, docsRoot, ws02, dataDir, geminiDir, stateFile }
}

function createAuthedClient(base, apiToken) {
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${apiToken}`,
  }
  return {
    async post(p, body = {}) {
      const res = await fetch(`${base}${p}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
      return { status: res.status, data: await res.json() }
    },
    }
}
async function httpFixture(t){
 const env=makeEnv(),turns=[]
 const app=createRayaMainServer({host:'127.0.0.1',port:0,docsRoot:env.docsRoot,dataDir:env.dataDir,activeMatterRoot:env.ws02,
  enableWatcher:false,disableWatchers:true,disableBrainLocalCli:true,disableOrchAutoWake:true,controlTowerAntigravityBrainDirs:[],
  controlTowerGeminiTasksDir:env.geminiDir,controlTowerStateFilePath:env.stateFile})
 app.runtime.runTurn=x=>turns.push(x)
 t.after(async()=>{await app.close();fs.rmSync(env.tmpDir,{force:true,recursive:true})})
 const {port}=await app.listen()
 const client=createAuthedClient('http://127.0.0.1:'+port,app.apiToken)
 return {app,turns,client,env}
}
test('preflight does not create failed receipts, defeat replay, or duplicate native start',async t=>{
 const {app,turns,env,client}=await httpFixture(t)
 const binary=path.join(env.tmpDir,'gemini-app-run')
 const helper=path.join(env.tmpDir,'gemini-ax-helper')
 fs.writeFileSync(binary,'#!/bin/sh\nexit 70\n',{mode:0o700})
 const offline=()=>fs.writeFileSync(helper,'#!/bin/sh\n[ "$1" = "composer-ready" ] || exit 20\necho \'{"ok":false,"code":11,"gemini_running":true,"composer_ready":false,"error":"未找到 Gemini 主窗口"}\'\nexit 11\n',{mode:0o700})
 offline()
 let cooldown=null
 app.runtime.probeAgents=()=>[{id:'Gemini',kind:'gemini',binary,cooldown},{id:'DSH',kind:'acp',binary:'dsh',cooldown}]
 const post=(change={})=>client.post('/api/v6/control-tower/dispatch',{workspaceId:'02',agent:'Gemini',prompt:'demo',title:'probe',writeScope:'read-only',requestId:'probe-repeat-100',...change})
 const count=()=>['sessions','ct_tasks','ct_runs','ct_a03_request_intents'].map(n=>app.store.db.prepare('SELECT COUNT(*) AS n FROM '+n).get().n)
 const before=count()
 assert.equal((await post()).status,409)
 assert.equal((await post({requestId:undefined})).status,409)
 cooldown={active:true,remainingSec:55,reason:'do-not-expose'}
 const delayed=await post({agent:'DSH'})
 assert.equal(delayed.status,409)
 assert.doesNotMatch(JSON.stringify(delayed.data),/do-not-expose/)
 assert.deepEqual(count(),before)
 assert.equal(turns.length,0)
 cooldown=null
 fs.writeFileSync(helper,'#!/bin/sh\necho \'{"ok":true,"code":0,"composer_ready":true,"gemini_running":true}\'\n',{mode:0o700})
 const [a,b]=await Promise.all([post(),post()])
 assert.equal(a.status,200);assert.equal(b.status,200)
 assert.ok(a.data.runId);assert.equal(a.data.runId,b.data.runId)
 cooldown={active:true,remainingSec:30}
 const replay=await post()
 assert.equal(replay.status,200)
 assert.equal(replay.data.runId,a.data.runId)
 const conflict=await post({prompt:'different'})
 assert.equal(conflict.data.code,'A03_REQUEST_CONFLICT')
 const child=await post({requestId:'child-1',parentRunId:a.data.runId})
 assert.equal(child.data.code,'AGENT_COOLDOWN_ACTIVE')
 assert.equal(turns.length,1)
 assert.deepEqual(count(),before.map(n=>n+1))
})
