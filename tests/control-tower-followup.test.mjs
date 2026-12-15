import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createRayaServer } from '../src/server.mjs'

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
    async get(p) {
      const res = await fetch(`${base}${p}`, {
        headers: { authorization: `Bearer ${apiToken}` },
      })
      return { status: res.status, data: await res.json() }
    },
  }
}

test('POST /api/v6/control-tower/runs/:id/followup: 空 prompt 返回 400、不存在 runId 返回 404', async () => {
  const env = makeEnv('raya4-fu-err-')
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: env.dataDir,
    docsRoot: env.docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    controlTowerGeminiTasksDir: env.geminiDir,
    controlTowerStateFilePath: env.stateFile,
  })

  try {
    const { host, port } = await app.listen()
    const client = createAuthedClient(`http://${host}:${port}`, app.apiToken)

    // 1. 空 prompt / 仅空白 -> 400 MISSING_PROMPT
    const rEmpty = await client.post('/api/v6/control-tower/runs/any-run-id/followup', {
      prompt: '   ',
    })
    assert.equal(rEmpty.status, 400)
    assert.equal(rEmpty.data.ok, false)
    assert.equal(rEmpty.data.error, 'MISSING_PROMPT')

    // 2. 不存在的 runId -> 404 RUN_NOT_FOUND
    const rMissing = await client.post('/api/v6/control-tower/runs/non-existent-run-999/followup', {
      prompt: '继续补齐边界测试',
    })
    assert.equal(rMissing.status, 404)
    assert.equal(rMissing.data.ok, false)
    assert.equal(rMissing.data.error, 'RUN_NOT_FOUND')
  } finally {
    await app.close()
    fs.rmSync(env.tmpDir, { recursive: true, force: true })
  }
})

test('POST /api/v6/control-tower/runs/:id/followup: 既有 Gemini 小票原地续发继承上下文、透传 externalSid 且不裂新票', async () => {
  const env = makeEnv('raya4-fu-gem-')
  const convId = 'sidebar.conversation.c_followup001'
  const nowIso = new Date().toISOString()

  fs.writeFileSync(
    path.join(env.geminiDir, '20261215-fu01.json'),
    JSON.stringify({
      task_id: '20261215-fu01',
      dir: env.ws02,
      status: 'done',
      conv_title: 'Gemini 小票原地续发联调',
      conv_id: convId,
      summary: '首轮调研已完成',
      created_at: nowIso,
      updated_at: nowIso,
      finished_at: nowIso,
    }),
    'utf8',
  )

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: env.dataDir,
    docsRoot: env.docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    controlTowerGeminiTasksDir: env.geminiDir,
    controlTowerStateFilePath: env.stateFile,
  })

  const runTurnCalls = []
  app.runtime.runTurn = ({ session, prompt, mode, model, onDone }) => {
    runTurnCalls.push({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      agent: session.agent,
      externalSid: session.externalSid,
      prompt,
      mode,
      model,
    })
    setTimeout(() => {
      onDone({
        summary: `已完成续发：${prompt}`,
        externalSid: session.externalSid,
        steps: [{ op: 'DONE', target: 'followup' }],
        touchedFiles: [],
        durationMs: 10,
      })
    }, 15)
  }

  try {
    const { host, port } = await app.listen()
    const client = createAuthedClient(`http://${host}:${port}`, app.apiToken)
    const runId = 'ext-gemini-20261215-fu01'

    // 第 1 次原地续发（不传 agent，验证自动继承 Gemini 与 externalSid）
    const res1 = await client.post(`/api/v6/control-tower/runs/${encodeURIComponent(runId)}/followup`, {
      prompt: '请补充一份接口错误码对照表',
    })
    assert.equal(res1.status, 200)
    assert.equal(res1.data.ok, true)
    assert.equal(res1.data.runId, runId)
    assert.equal(res1.data.workspaceId, '02')
    assert.equal(res1.data.workspacePath, env.ws02)
    assert.equal(res1.data.agent, 'Gemini')
    assert.equal(res1.data.externalSid, convId)
    assert.equal(res1.data.writeScope, 'workspace-write')
    assert.ok(res1.data.sessionId)
    assert.equal(res1.data.nativeJump, null)

    // 验证 runtime.runTurn 已触发并透传 externalSid（用于 --conv-id 原地续聊）
    assert.equal(runTurnCalls.length, 1)
    assert.equal(runTurnCalls[0].mode, 'control-tower-followup')
    assert.equal(runTurnCalls[0].agent, 'Gemini')
    assert.equal(runTurnCalls[0].externalSid, convId)
    assert.equal(runTurnCalls[0].prompt, '请补充一份接口错误码对照表')

    // SQLite 会话已绑定 externalSid
    const savedSess = app.store.getSession(res1.data.sessionId)
    assert.ok(savedSess)
    assert.equal(savedSess.externalSid, convId)

    await new Promise((r) => setTimeout(r, 60))

    // 验证小票未裂出孤立新票，仍保持 1 张主小票且包含追问节点
    const runsAfter1 = await client.get('/api/v6/control-tower/runs?workspaceId=02')
    assert.equal(runsAfter1.status, 200)
    assert.equal(runsAfter1.data.runs.length, 1, '原地续发不得另开孤立新票')
    assert.equal(runsAfter1.data.runs[0].id, runId)

    // 第 2 次原地续发：应复用同一个 sessionId
    const res2 = await client.post(`/api/v6/control-tower/runs/${encodeURIComponent(runId)}/followup`, {
      prompt: '再补一段 curl 示例',
    })
    assert.equal(res2.status, 200)
    assert.equal(res2.data.sessionId, res1.data.sessionId, '同工作区同 Agent 续发应复用已有会话')
    assert.equal(res2.data.externalSid, convId)
    assert.equal(runTurnCalls.length, 2)
    assert.equal(runTurnCalls[1].externalSid, convId)

    await new Promise((r) => setTimeout(r, 60))
  } finally {
    await app.close()
    fs.rmSync(env.tmpDir, { recursive: true, force: true })
  }
})

test('POST /api/v6/control-tower/runs/:id/followup: 已归档小票续发后自动恢复至主画布并支持 openNative', async () => {
  const env = makeEnv('raya4-fu-restore-')
  const convId = 'sidebar.conversation.c_archived888'
  const nowIso = new Date().toISOString()

  fs.writeFileSync(
    path.join(env.geminiDir, '20261215-arch01.json'),
    JSON.stringify({
      task_id: '20261215-arch01',
      dir: env.ws02,
      status: 'done',
      conv_title: '已归档 Gemini 小票唤醒测试',
      conv_id: convId,
      summary: '已完成并撕下归档',
      created_at: nowIso,
      updated_at: nowIso,
      finished_at: nowIso,
    }),
    'utf8',
  )

  const jumpCalls = []
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: env.dataDir,
    docsRoot: env.docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    controlTowerGeminiTasksDir: env.geminiDir,
    controlTowerStateFilePath: env.stateFile,
    jumpExecFn: async (cmd, args) => {
      jumpCalls.push({ cmd, args })
      return { stdout: '', stderr: '' }
    },
  })

  const runTurnCalls = []
  app.runtime.runTurn = ({ session, prompt, mode, onDone }) => {
    runTurnCalls.push({ sessionId: session.id, externalSid: session.externalSid, prompt, mode })
    setTimeout(() => {
      onDone({
        summary: '归档恢复后执行完毕',
        externalSid: session.externalSid,
        steps: [{ op: 'DONE', target: 'restore-followup' }],
        touchedFiles: [],
        durationMs: 10,
      })
    }, 15)
  }

  try {
    const { host, port } = await app.listen()
    const client = createAuthedClient(`http://${host}:${port}`, app.apiToken)
    const runId = 'ext-gemini-20261215-arch01'

    // 1. 先撕票归档，确认主画布已隐藏
    const tearRes = await client.post(`/api/v6/control-tower/runs/${encodeURIComponent(runId)}/tear`)
    assert.equal(tearRes.status, 200)
    assert.equal(tearRes.data.archived, true)

    const hiddenCheck = await client.get('/api/v6/control-tower/runs?workspaceId=02')
    assert.equal(hiddenCheck.data.runs.length, 0, '归档后默认主画布应不可见')
    assert.equal(hiddenCheck.data.archivedCount, 1)

    // 2. 对已归档小票原地续发（同时验证 openNative: true）
    const fuRes = await client.post(`/api/v6/control-tower/runs/${encodeURIComponent(runId)}/followup`, {
      prompt: '把刚才的结论追加一节风险清单',
      openNative: true,
    })
    assert.equal(fuRes.status, 200)
    assert.equal(fuRes.data.ok, true)
    assert.equal(fuRes.data.agent, 'Gemini')
    assert.equal(fuRes.data.externalSid, convId)
    assert.equal(fuRes.data.nativeJump?.ok, true)
    assert.ok(jumpCalls.length >= 1)
    assert.equal(runTurnCalls.length, 1)
    assert.equal(runTurnCalls[0].externalSid, convId)

    await new Promise((r) => setTimeout(r, 60))

    // 3. 确认已自动贴回主画布（archived: false 且 archivedCount 归零）
    const restoredCheck = await client.get('/api/v6/control-tower/runs?workspaceId=02')
    assert.equal(restoredCheck.status, 200)
    assert.equal(restoredCheck.data.archivedCount, 0)
    assert.equal(restoredCheck.data.runs.length, 1)
    assert.equal(restoredCheck.data.runs[0].id, runId)
    assert.equal(restoredCheck.data.runs[0].archived, false)
  } finally {
    await app.close()
    fs.rmSync(env.tmpDir, { recursive: true, force: true })
  }
})

test('ControlTower: 对 Source B 原票（ext-gemini-*）原地续发时，底层新落盘的 Source B 追问任务归并回父票不再另吐独立小票', async () => {
  const env = makeEnv('raya4-fu-sourceb-')
  const convId = 'sidebar.conversation.c_sourceb001'
  const baseTs = Date.now()
  const parentCreated = new Date(baseTs - 30 * 60 * 1000).toISOString()
  const parentFinished = new Date(baseTs - 20 * 60 * 1000).toISOString()
  const followupTs = new Date(baseTs - 2000).toISOString()

  // 1) 父 Source B 原票（已成功完成）
  fs.writeFileSync(
    path.join(env.geminiDir, '20261215-parent01.json'),
    JSON.stringify({
      task_id: '20261215-parent01',
      dir: env.ws02,
      status: 'done',
      conv_title: 'Source B 父票原地续发归并测试',
      conv_id: convId,
      summary: '首轮完成',
      created_at: parentCreated,
      started_at: parentCreated,
      finished_at: parentFinished,
      updated_at: parentFinished,
    }),
    'utf8',
  )

  // 2) 原地续发失败后底层新落盘的 Source B 追问任务（无 conv_id，带【追问】prompt）
  fs.writeFileSync(
    path.join(env.geminiDir, '20261215-child01.json'),
    JSON.stringify({
      task_id: '20261215-child01',
      dir: env.ws02,
      status: 'failed',
      prompt: '【追问】沿用本对话上下文，读 .gemini-task/20261215-child01/brief.md 照做（工作目录 ' + env.ws02 + '），把本次追问的结果分批写进新的 .gemini-task/20261215-child01/result.md，全部做完最后一行单独写 DONE；回合要结束前先写当前进度（未全部完成不要写 DONE）。',
      error: `原会话 ${convId} 未找到或不可用，无法追问，请改用新派`,
      created_at: followupTs,
      started_at: followupTs,
      updated_at: followupTs,
    }),
    'utf8',
  )

  const app2 = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: env.dataDir,
    docsRoot: env.docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    controlTowerGeminiTasksDir: env.geminiDir,
    controlTowerStateFilePath: env.stateFile,
  })
  app2.runtime.runTurn = ({ onError }) => {
    setTimeout(() => onError(`GeminiDock 退出码 18：原会话 ${convId} 未找到或不可用，无法追问，请改用新派`), 10)
  }

  try {
    const { host, port } = await app2.listen()
    const res = await fetch(`http://${host}:${port}/api/v6/control-tower/runs/ext-gemini-20261215-parent01/followup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${app2.apiToken}` },
      body: JSON.stringify({ prompt: '请针对 Source B 父票的结论再补一页风险说明' }),
    })
    assert.equal(res.status, 200)
    await new Promise((r) => setTimeout(r, 120))
    const snap = app2.controlTower.listRuns({ workspaceId: '02' })
    assert.equal(snap.runs.length, 1, 'Source B 追问票不得另吐独立小票，应归并回父票')
    assert.equal(snap.runs[0].id, 'ext-gemini-20261215-parent01')
    assert.equal(
      snap.runs.some((r) => r.id === 'ext-gemini-20261215-child01'),
      false,
      '底层 Source B 追问任务应被父票吸收',
    )
    const followupNodes = snap.runs[0].nodes.filter((n) => n.stepType !== 'origin' && n.followup)
    assert.equal(followupNodes.length, 1, '父票应保留 1 条追问分支节点')
    assert.equal(followupNodes[0].status, 'failed')
    assert.ok(String(followupNodes[0].errorReason || '').includes('无法追问'))
  } finally {
    await app2.close()
    fs.rmSync(env.tmpDir, { recursive: true, force: true })
  }
})
