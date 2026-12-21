import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ControlTower } from '../src/control-tower.mjs'
import { TaskGraph } from '../src/task-graph.mjs'
import { RayaStore } from '../src/store.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeWorkspaceEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raya-multibranch-'))
  const docsRoot = path.join(tmpDir, 'docs')
  const ws02 = path.join(docsRoot, '02-demo-project')
  fs.mkdirSync(ws02, { recursive: true })
  fs.writeFileSync(path.join(ws02, 'BRIEF.md'), '# Demo Project\n', 'utf8')
  const dataDir = path.join(tmpDir, 'data')
  const geminiDir = path.join(tmpDir, 'gemini-tasks')
  const brainDir = path.join(tmpDir, 'ag-brain')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })
  const stateFile = path.join(tmpDir, 'control-tower-archived.json')
  return { tmpDir, docsRoot, ws02, dataDir, geminiDir, brainDir, stateFile }
}

test('ControlTower: 同 Antigravity transcript 归属的多条 GeminiDock 任务与控制塔派单自动融合成单张多分支小票', () => {
  const env = makeWorkspaceEnv()
  const store = new RayaStore(env.dataDir)
  try {
    const taskGraph = new TaskGraph({ db: store.db })
    const registry = {
      listWorkspaces: () => [{ id: '02', name: '02-demo-project', path: env.ws02 }],
    }

    const agConvId = 'ag-conv-fusion-001'
    const now = Date.now()
    const t1 = new Date(now - 120000).toISOString()
    const t2 = new Date(now - 60000).toISOString()
    const t3 = new Date(now - 30000).toISOString()

    // 两条来自不同 Gemini.app 槽位、标题不命中静态主题桶的 GeminiDock 任务
    fs.writeFileSync(
      path.join(env.geminiDir, '20261215-br0001.json'),
      JSON.stringify({
        task_id: '20261215-br0001',
        dir: env.ws02,
        conv_id: 'sidebar.conversation.slotA',
        title: '梳理接口字段清单',
        status: 'done',
        summary: '已完成字段清单梳理',
        created_at: t1,
        finished_at: t2,
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(env.geminiDir, '20261215-br0002.json'),
      JSON.stringify({
        task_id: '20261215-br0002',
        dir: env.ws02,
        conv_id: 'sidebar.conversation.slotB',
        title: '补齐状态机单测',
        status: 'running',
        step: '正在执行测试',
        created_at: t2,
        updated_at: t3,
      }),
      'utf8',
    )

    // Antigravity transcript.jsonl 中工具调用记录归属同一主会话 agConvId
    const logsDir = path.join(env.brainDir, agConvId, '.system_generated', 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', role: 'user', text: '请并行派发两个任务' }),
        JSON.stringify({ type: 'TOOL_RESULT', tool_name: 'gemini-app-run', result: { task_id: '20261215-br0001' } }),
        JSON.stringify({ type: 'TOOL_CALL', tool_name: 'gemini-app-run', args: { brief: '.gemini-task/20261215-br0002/brief.md' } }),
      ].join('\n'),
      'utf8',
    )

    const ct = new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir: env.geminiDir,
      stateFilePath: env.stateFile,
      antigravityBrainDirs: [env.brainDir],
    })

    // 再叠加一条控制塔直派的 DSH 分支，绑定同一 conversationId
    taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'ct-02-dsh-1', title: 'DSH 并发安全复核', assignee: 'DSH' }],
    })
    const dshRun = taskGraph.startOrDispatchRun({ taskId: 'ct-02-dsh-1', agent: 'DSH', sessionRef: 'sess-dsh-1' })
    ct.registerDispatchGroup({
      taskId: 'ct-02-dsh-1',
      runId: dshRun.run.id,
      workspaceId: '02',
      conversationId: agConvId,
    })
    taskGraph.recordEvent({ runId: dshRun.run.id, taskId: 'ct-02-dsh-1', type: 'delivered', summary: 'DSH 复核通过' })

    const listed = ct.listRuns({ workspaceId: '02' })
    assert.equal(listed.runs.length, 1, '同主会话的 2 条 GeminiDock + 1 条 DSH 必须融合成 1 张多分支主小票')
    const receipt = listed.runs[0]
    const branchNodes = receipt.nodes.filter((n) => n.stepType !== 'origin' && n.stepType !== 'merge')
    assert.equal(branchNodes.length, 3, '融合主小票应包含 3 条分支节点（2 Gemini + 1 DSH）')
    assert.equal(branchNodes.filter((n) => n.agent === 'Gemini').length, 2)
    assert.equal(branchNodes.filter((n) => n.agent === 'DSH').length, 1)
    assert.equal(branchNodes.filter((n) => n.status === 'done').length, 2)
    assert.equal(branchNodes.filter((n) => n.status === 'running').length, 1)
    assert.equal(receipt.statusLabel, '1 进行中')
  } finally {
    store.close()
    fs.rmSync(env.tmpDir, { recursive: true, force: true })
  }
})

test('HTTP E2E: POST /api/v6/control-tower/dispatch 支持 conversationId / parentRunId 多分支归集 + startTurn 终态自动回写（无僵尸进行中）', async () => {
  const env = makeWorkspaceEnv()
  const app = createRayaServer({
    port: 0,
    dataDir: env.dataDir,
    docsRoot: env.docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    controlTowerGeminiTasksDir: env.geminiDir,
    controlTowerStateFilePath: env.stateFile,
  })

  // Stub runtime.runTurn 以精确控制完成、失败与挂起（待取消）三种生命周期
  let turnBehavior = 'done'
  const pendingCancels = new Map()
  app.runtime.runTurn = ({ session, onDone, onError }) => {
    if (turnBehavior === 'done') {
      setTimeout(() => {
        onDone({
          summary: `${session.agent} 执行完毕`,
          steps: [{ op: 'DONE', target: session.title }],
          touchedFiles: ['02-work/out.md'],
          durationMs: 12,
        })
      }, 15)
    } else if (turnBehavior === 'fail') {
      setTimeout(() => {
        onError('mock_process_exit_1')
      }, 15)
    } else if (turnBehavior === 'hang') {
      pendingCancels.set(session.id, { onError })
    }
  }
  app.runtime.abort = async (sessionId) => {
    pendingCancels.delete(sessionId)
    return { ok: true }
  }

  const { port } = await app.listen()
  const base = `http://127.0.0.1:${port}`
  const postJson = async (p, body = {}) => {
    const res = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${app.apiToken}`,
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, data: await res.json() }
  }
  const getJson = async (p) => {
    const res = await fetch(`${base}${p}`, {
      headers: { authorization: `Bearer ${app.apiToken}` },
    })
    return { status: res.status, data: await res.json() }
  }

  try {
    // 1. 同 conversationId 派发两个分支（Gemini + DSH），均正常完成 -> 自动回写 delivered，合并为 1 张小票
    turnBehavior = 'done'
    const d1 = await postJson('/api/v6/control-tower/dispatch', {
      workspaceId: '02',
      agent: 'Gemini',
      title: '前端小票交互修复',
      prompt: '修复多分支轨显示',
      conversationId: 'ag-conv-e2e-1',
    })
    assert.equal(d1.status, 200)
    assert.equal(d1.data.grouped, false)

    const d2 = await postJson('/api/v6/control-tower/dispatch', {
      workspaceId: '02',
      agent: 'DSH',
      title: '后端接口回归检查',
      prompt: '检查接口回归',
      conversationId: 'ag-conv-e2e-1',
    })
    assert.equal(d2.status, 200)
    assert.equal(d2.data.grouped, true)
    assert.equal(d2.data.parentRunId, d1.data.runId)

    // 2. 通过 parentRunId 再挂入第 3 个分支（Codex）且模拟失败 -> 自动回写 failed，仍归入同一张主小票
    turnBehavior = 'fail'
    const d3 = await postJson('/api/v6/control-tower/dispatch', {
      workspaceId: '02',
      agent: 'Codex',
      title: '边界单测校验',
      prompt: '执行单测',
      parentRunId: d1.data.runId,
    })
    assert.equal(d3.status, 200)
    assert.equal(d3.data.grouped, true)
    assert.equal(d3.data.parentRunId, d1.data.runId)

    await new Promise((r) => setTimeout(r, 80))

    const runsAfter1 = await getJson('/api/v6/control-tower/runs?workspaceId=02')
    assert.equal(runsAfter1.data.runs.length, 1, '3 条同源分支应归集为 1 张主小票而非 3 张碎票')
    const mainReceipt = runsAfter1.data.runs[0]
    assert.equal(mainReceipt.id, d1.data.runId)
    const branches = mainReceipt.nodes.filter((n) => n.stepType !== 'origin' && n.stepType !== 'merge')
    assert.equal(branches.length, 3, '主小票应包含 3 个分支节点')
    assert.equal(branches.filter((n) => n.status === 'done').length, 2, '2 个成功分支应已自动回写 delivered -> done')
    assert.equal(branches.filter((n) => n.status === 'failed').length, 1, '1 个失败分支应已自动回写 failed')
    assert.equal(branches.filter((n) => n.status === 'running').length, 0, '不应残留任何僵尸进行中分支')
    assert.equal(mainReceipt.statusLabel, '1 报错')

    // 3. 单独派发一条挂起任务后人工取消 -> 自动回写 cancelled，不再挂在看板“进行中”
    turnBehavior = 'hang'
    const d4 = await postJson('/api/v6/control-tower/dispatch', {
      workspaceId: '02',
      agent: 'DSH',
      title: '可取消的长耗时巡检',
      prompt: '执行长耗时任务',
    })
    assert.equal(d4.status, 200)

    const beforeCancel = await getJson('/api/v6/control-tower/runs?workspaceId=02')
    const hung=beforeCancel.data.runs.find(r=>r.id===d4.data.runId)
    assert.equal(hung.statusLabel,'待接单')
    assert.equal(hung.receiptFlow.headerPhase,'queued')
    assert.equal(hung.receiptFlow.nodes.some(n=>n.phase==='native_acknowledged'),false)

    const cancelRes = await postJson(`/api/v6/sessions/${d4.data.sessionId}/cancel`, {})
    assert.equal(cancelRes.status, 200)

    const afterCancel = await getJson('/api/v6/control-tower/runs?workspaceId=02')
    assert.equal(
      afterCancel.data.runs.some((r) => r.id === d4.data.runId),
      false,
      '人工取消后的任务应自动回写 cancelled，不再残留僵尸进行中小票',
    )
  } finally {
    await app.close()
    fs.rmSync(env.tmpDir, { recursive: true, force: true })
  }
})
