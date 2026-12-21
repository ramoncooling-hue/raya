import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { RayaStore } from '../src/store.mjs'
import { TaskGraph } from '../src/task-graph.mjs'
import { ControlTower, computeJumpLabel } from '../src/control-tower.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeTmpDir(prefix = 'raya41-tg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockRegistry(docsRoot) {
  const ws02 = path.join(docsRoot, '02-raya-control-tower')
  fs.mkdirSync(ws02, { recursive: true })
  const list = [
    { id: '02', name: '02-raya-control-tower', desc: 'workspace-demo', path: ws02, mounted: true, openLoopCount: 0 },
  ]
  return {
    docsRoot,
    listWorkspaces: () => list,
    getWorkspaceContext: (id) => list.find((w) => w.id === String(id)) || null,
  }
}

function submitFiveTaskDiamond(tg, workspaceId = '02') {
  return tg.submitPlan({
    workspaceId,
    tasks: [
      { id: 'A', title: '架构设计与任务拆解', assignee: 'Antigravity', goal: '输出架构基线' },
      { id: 'B', title: '后端调度内核开发', assignee: 'Gemini', goal: '完成 TaskGraph' },
      { id: 'C', title: '接口契约与测试补齐', assignee: 'Codex', goal: '完成契约测试' },
      { id: 'D', title: '联调与全量集成验收', assignee: 'DSH', goal: '跑通端到端联调' },
      { id: 'E', title: '打包发布与文档归档', assignee: 'WorkBuddy', goal: '完成发布' },
    ],
    dependencies: [
      { taskId: 'B', dependsOnTaskId: 'A' },
      { taskId: 'C', dependsOnTaskId: 'A' },
      { taskId: 'D', dependsOnTaskId: 'B' },
      { taskId: 'D', dependsOnTaskId: 'C' },
      { taskId: 'E', dependsOnTaskId: 'D' },
    ],
  })
}

test('场景 1: 并行分支 + 汇合节点 + DAG 环路拦截（CYCLE_DETECTED 不落库）', () => {
  const tmp = makeTmpDir()
  const store = new RayaStore(path.join(tmp, 'data'))
  try {
    const tg = new TaskGraph({ db: store.db })

    // 环路计划直接抛 CYCLE_DETECTED 且绝不落库
    assert.throws(
      () =>
        tg.submitPlan({
          workspaceId: '02',
          tasks: [
            { id: 'X', title: '环节点 X' },
            { id: 'Y', title: '环节点 Y' },
          ],
          dependencies: [
            { taskId: 'Y', dependsOnTaskId: 'X' },
            { taskId: 'X', dependsOnTaskId: 'Y' },
          ],
        }),
      /CYCLE_DETECTED/,
    )
    assert.equal(tg.getWorkspaceDag('02').progress.total, 0, '环路拦截后数据库不应残留脏任务')
    assert.equal(tg.getWorkspaceDag('02').progress.label, '待规划')

    // 提交合法的 A -> (B || C) -> D -> E 菱形并行图
    const plan = submitFiveTaskDiamond(tg, '02')
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.readyTaskIds, ['A'])

    // 重复提交幂等返回稳定 ID
    const planAgain = submitFiveTaskDiamond(tg, '02')
    assert.deepEqual(planAgain.taskIds, ['A', 'B', 'C', 'D', 'E'])
    assert.deepEqual(planAgain.readyTaskIds, ['A'])

    // 向既有图追加回边 E -> A，仍应被环路检测拦下
    assert.throws(
      () =>
        tg.submitPlan({
          workspaceId: '02',
          tasks: [],
          dependencies: [{ taskId: 'A', dependsOnTaskId: 'E' }],
        }),
      /CYCLE_DETECTED/,
    )

    // A 完成后同时解锁 B 和 C
    const runA = tg.startOrDispatchRun({ taskId: 'A', agent: 'Antigravity' })
    const accA = tg.recordEvent({
      eventId: 'ev-a-acc',
      runId: runA.run.id,
      taskId: 'A',
      type: 'accepted',
      summary: 'A 架构定稿',
      artifacts: ['docs/arch.md'],
    })
    assert.equal(accA.ok, true)
    assert.deepEqual(accA.unlockedTaskIds.sort(), ['B', 'C'])

    const dag = tg.getWorkspaceDag('02')
    const stageD = dag.stages.find((s) => s.id === 'D')
    assert.equal(stageD.status, 'pending')
    assert.deepEqual(
      stageD.waitingOn.map((w) => w.taskId).sort(),
      ['B', 'C'],
      '汇合节点 D 应清晰列出所缺前置 B、C',
    )
  } finally {
    store.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('场景 2: 阻塞、blockId 精确匹配恢复与决策流转记录', () => {
  const tmp = makeTmpDir()
  const store = new RayaStore(path.join(tmp, 'data'))
  try {
    const tg = new TaskGraph({ db: store.db })
    submitFiveTaskDiamond(tg, '02')

    const runA = tg.startOrDispatchRun({ taskId: 'A', agent: 'Antigravity' })
    tg.recordEvent({ eventId: 'ev-a-1', runId: runA.run.id, taskId: 'A', type: 'accepted' })

    const runC = tg.startOrDispatchRun({ taskId: 'C', agent: 'Codex', sessionRef: 'codex-sid-c1' })
    const blk = tg.recordEvent({
      eventId: 'ev-c-blk',
      runId: runC.run.id,
      taskId: 'C',
      type: 'blocked',
      blockId: 'blk-schema-01',
      summary: '等待确认返回字段命名',
    })
    assert.equal(blk.ok, true)
    assert.equal(blk.task.status, 'blocked')
    assert.equal(blk.run.blockId, 'blk-schema-01')

    // blockId 不匹配时绝不误解阻
    const wrongResume = tg.recordEvent({
      eventId: 'ev-c-res-wrong',
      runId: runC.run.id,
      taskId: 'C',
      type: 'resumed',
      blockId: 'blk-other-99',
      decision: '错误解阻不应生效',
    })
    assert.equal(wrongResume.ok, false)
    assert.equal(wrongResume.code, 'BLOCK_ID_MISMATCH')
    assert.equal(tg.getWorkspaceDag('02').stages.find((s) => s.id === 'C').status, 'blocked')

    // 匹配 blockId 恢复并记录决定
    const okResume = tg.recordEvent({
      eventId: 'ev-c-res-ok',
      runId: runC.run.id,
      taskId: 'C',
      type: 'resumed',
      blockId: 'blk-schema-01',
      decision: '统一采用 camelCase 字段输出',
      source: 'human',
    })
    assert.equal(okResume.ok, true)
    assert.equal(okResume.task.status, 'running')
    assert.equal(okResume.run.blockId, null)
    assert.equal(okResume.task.decisions.length, 1)
    assert.equal(okResume.task.decisions[0].text, '统一采用 camelCase 字段输出')
  } finally {
    store.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('场景 3: 双上游验收仅解锁下游一次 + event_id 幂等去重', () => {
  const tmp = makeTmpDir()
  const store = new RayaStore(path.join(tmp, 'data'))
  try {
    const tg = new TaskGraph({ db: store.db })
    submitFiveTaskDiamond(tg, '02')

    const runA = tg.startOrDispatchRun({ taskId: 'A', agent: 'Antigravity' })
    tg.recordEvent({ eventId: 'ev-a-acc', runId: runA.run.id, taskId: 'A', type: 'accepted' })

    const runB = tg.startOrDispatchRun({ taskId: 'B', agent: 'Gemini', sessionRef: 'sidebar.conversation.b1' })
    const runC = tg.startOrDispatchRun({ taskId: 'C', agent: 'Codex', sessionRef: 'codex-c1' })

    // 仅 B 验收时，D 仍等待 C，不得提前解锁
    const accB = tg.recordEvent({ eventId: 'ev-b-acc', runId: runB.run.id, taskId: 'B', type: 'accepted' })
    assert.deepEqual(accB.unlockedTaskIds, [])
    assert.equal(tg.getWorkspaceDag('02').stages.find((s) => s.id === 'D').status, 'pending')

    // C 验收时，D 首次解锁
    const accC = tg.recordEvent({ eventId: 'ev-c-acc', runId: runC.run.id, taskId: 'C', type: 'accepted' })
    assert.deepEqual(accC.unlockedTaskIds, ['D'])
    assert.equal(tg.getWorkspaceDag('02').stages.find((s) => s.id === 'D').status, 'ready')

    // 重复提交同一 event_id，幂等返回 deduplicated: true，不重复解锁也不递增版本
    const dupC = tg.recordEvent({ eventId: 'ev-c-acc', runId: runC.run.id, taskId: 'C', type: 'accepted' })
    assert.equal(dupC.ok, true)
    assert.equal(dupC.deduplicated, true)
    assert.equal(tg.getWorkspaceDag('02').stages.find((s) => s.id === 'C').outputVersion, 'v1')
  } finally {
    store.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('场景 4: 改派换人 + 迟到旧回执忽略 + 上游发新版触发下游 needs_review', () => {
  const tmp = makeTmpDir()
  const store = new RayaStore(path.join(tmp, 'data'))
  try {
    const tg = new TaskGraph({ db: store.db })
    const registry = makeMockRegistry(path.join(tmp, 'docs'))
    const ct = new ControlTower({
      store,
      registry,
      taskGraph: tg,
      geminiTasksDir: path.join(tmp, 'empty-gemini'),
      stateFilePath: path.join(tmp, 'archived.json'),
    })
    submitFiveTaskDiamond(tg, '02')

    const runA = tg.startOrDispatchRun({ taskId: 'A', agent: 'Antigravity' })
    tg.recordEvent({ eventId: 'ev-a', runId: runA.run.id, taskId: 'A', type: 'accepted' })

    // B 首次派给 Gemini，随后改派给 Codex
    const runB1 = tg.startOrDispatchRun({ taskId: 'B', agent: 'Gemini', sessionRef: 'sidebar.conversation.b1' })
    const runB2 = tg.startOrDispatchRun({ taskId: 'B', agent: 'Codex', sessionRef: 'codex-b2' })
    assert.equal(runB2.supersededRunId, runB1.run.id)

    const dagAfterReassign = tg.getWorkspaceDag('02')
    const oldRun = dagAfterReassign.runs.find((r) => r.id === runB1.run.id)
    assert.equal(oldRun.status, 'superseded')
    assert.equal(oldRun.supersededByRunId, runB2.run.id)

    // 迟到的旧 Run1 报错回执：记录事件但绝不污染当前 B 状态
    const staleRes = tg.recordEvent({
      eventId: 'ev-b1-late-fail',
      runId: runB1.run.id,
      taskId: 'B',
      type: 'failed',
      summary: '旧执行超时失败',
    })
    assert.equal(staleRes.ok, true)
    assert.equal(staleRes.staleRunIgnored, true)
    assert.equal(tg.getWorkspaceDag('02').stages.find((s) => s.id === 'B').status, 'running')

    // B 以 v2 验收，C 以 v1 验收 -> D 基于 B@v2、C@v1 开跑
    tg.recordEvent({
      eventId: 'ev-b2-acc',
      runId: runB2.run.id,
      taskId: 'B',
      type: 'accepted',
      outputVersion: 'v2',
      artifacts: ['src/task-graph.mjs'],
    })
    const runC = tg.startOrDispatchRun({ taskId: 'C', agent: 'Codex', sessionRef: 'codex-c1' })
    tg.recordEvent({ eventId: 'ev-c-acc', runId: runC.run.id, taskId: 'C', type: 'accepted' })

    const runD = tg.startOrDispatchRun({ taskId: 'D', agent: 'DSH' })
    assert.deepEqual(runD.run.inputVersions, { B: 'v2', C: 'v1' })

    // B 重新执行并发布新版 v3 -> 已消费旧版 v2 的 D 自动被标为 needs_review
    const runB3 = tg.startOrDispatchRun({ taskId: 'B', agent: 'Codex', sessionRef: 'codex-b3' })
    const accB3 = tg.recordEvent({
      eventId: 'ev-b3-acc',
      runId: runB3.run.id,
      taskId: 'B',
      type: 'accepted',
      summary: 'B 发布 v3 补丁',
    })
    assert.equal(accB3.task.outputVersion, 'v3')
    assert.deepEqual(accB3.affectedReviewTaskIds, ['D'])
    assert.equal(tg.getWorkspaceDag('02').stages.find((s) => s.id === 'D').status, 'needs_review')

    // ControlTower 小票融合检查：D 携带 needsReview=true 且置顶 P0，旧 B1 带 supersededByRunId
    const ctRes = ct.listRuns({ workspaceId: '02' })
    const dCard = ctRes.runs.find((r) => r.id === runD.run.id)
    assert.equal(dCard.needsReview, true)
    assert.equal(dCard.priority, 'P0')
    assert.equal(dCard.statusLabel, '需复核')

    const b1Card = ctRes.runs.find((r) => r.id === runB1.run.id)
    assert.equal(b1Card.supersededByRunId, runB2.run.id)
  } finally {
    store.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('场景 5: 精准进度口径 2/5 + 撕票不改进度 + 诚实 jumpLabel + HTTP 4 条新路由 E2E', async () => {
  const tmp = makeTmpDir()
  const dataDir = path.join(tmp, 'data')
  const docsRoot = path.join(tmp, 'docs')
  const geminiDir = path.join(tmp, 'gemini-tasks')
  const stateFile = path.join(tmp, 'archived.json')
  fs.mkdirSync(path.join(docsRoot, '02-raya-control-tower'), { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })

  // 诚实 jumpLabel 单元测试
  assert.equal(computeJumpLabel('Gemini', 'sidebar.conversation.xyz'), '打开原会话')
  assert.equal(computeJumpLabel('Gemini', ''), '打开应用')
  assert.equal(computeJumpLabel('DSH', ''), '打开 DSH 终端')
  assert.equal(computeJumpLabel('Codex', 'codex-sid-1'), '打开 Codex 终端')
  assert.equal(computeJumpLabel('Codex', ''), '打开应用')
  assert.equal(computeJumpLabel('Antigravity', 'ag-sid-1'), '打开应用')
  assert.equal(computeJumpLabel('WorkBuddy', ''), '打开应用')

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    controlTowerGeminiTasksDir: geminiDir,
    controlTowerStateFilePath: stateFile,
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1. POST /api/v6/control-tower/plans
    const planRes = await fetch(`${base}/api/v6/control-tower/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        tasks: [
          { id: 'A', title: '架构设计', assignee: 'Antigravity' },
          { id: 'B', title: '核心实现', assignee: 'Gemini' },
          { id: 'C', title: '单测补齐', assignee: 'Codex' },
          { id: 'D', title: '端到端联调', assignee: 'DSH' },
          { id: 'E', title: '打包上线', assignee: 'WorkBuddy' },
        ],
        dependencies: [
          { taskId: 'B', dependsOnTaskId: 'A' },
          { taskId: 'C', dependsOnTaskId: 'A' },
          { taskId: 'D', dependsOnTaskId: 'B' },
          { taskId: 'D', dependsOnTaskId: 'C' },
          { taskId: 'E', dependsOnTaskId: 'D' },
        ],
      }),
    })
    assert.equal(planRes.status, 200)
    const planJson = await planRes.json()
    assert.equal(planJson.ok, true)
    assert.deepEqual(planJson.readyTaskIds, ['A'])

    // 2. POST /api/v6/control-tower/tasks/:id/runs & POST /api/v6/control-tower/events（完成 A 与 B -> 2/5）
    const runARes = await fetch(`${base}/api/v6/control-tower/tasks/A/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'Antigravity' }),
    })
    assert.equal(runARes.status, 200)
    const runAJson = await runARes.json()
    assert.equal(runAJson.ok, true)

    const evARes = await fetch(`${base}/api/v6/control-tower/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        eventId: 'http-ev-a-acc',
        runId: runAJson.run.id,
        taskId: 'A',
        type: 'accepted',
        summary: 'A 验收完成',
      }),
    })
    assert.equal(evARes.status, 200)
    assert.equal((await evARes.json()).ok, true)

    const runBRes = await fetch(`${base}/api/v6/control-tower/tasks/B/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'Gemini', sessionRef: 'sidebar.conversation.b-http' }),
    })
    assert.equal(runBRes.status, 200)
    const runBJson = await runBRes.json()

    const evBRes = await fetch(`${base}/api/v6/control-tower/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        eventId: 'http-ev-b-acc',
        runId: runBJson.run.id,
        taskId: 'B',
        type: 'accepted',
        summary: 'B 验收完成',
      }),
    })
    assert.equal(evBRes.status, 200)
    assert.equal((await evBRes.json()).ok, true)

    // 3. GET /api/v6/control-tower/workspaces/02/dag -> 精准 2/5 (40%)
    const dagRes = await fetch(`${base}/api/v6/control-tower/workspaces/02/dag`)
    assert.equal(dagRes.status, 200)
    const dagJson = await dagRes.json()
    assert.equal(dagJson.ok, true)
    assert.equal(dagJson.progress.label, '2/5')
    assert.equal(dagJson.progress.pct, 40)

    // 检查 runs 接口包含 dag 与诚实 jumpLabel
    const runsRes = await fetch(`${base}/api/v6/control-tower/runs?workspaceId=02`)
    const runsJson = await runsRes.json()
    assert.equal(runsJson.ok, true)
    assert.equal(runsJson.dag.progress.label, '2/5')
    const bReceipt = runsJson.runs.find((r) => r.id === runBJson.run.id)
    assert.ok(bReceipt)
    const gemNode = bReceipt.nodes.find((n) => n.agent === 'Gemini')
    assert.equal(gemNode.jumpLabel, '打开原会话')

    // 4. 撕掉 A 的小票后，精准进度恒定仍为 2/5
    const tearRes = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(runAJson.run.id)}/tear`, {
      method: 'POST',
    })
    assert.equal(tearRes.status, 200)
    assert.equal((await tearRes.json()).ok, true)

    const dagAfterTear = await (await fetch(`${base}/api/v6/control-tower/workspaces/02/dag`)).json()
    assert.equal(dagAfterTear.progress.label, '2/5', '撕票后 DAG 进度仍应恒为 2/5')

    const ovAfterTear = await (await fetch(`${base}/api/v6/control-tower/overview`)).json()
    const ws02 = ovAfterTear.workspaces.find((w) => w.id === '02')
    assert.equal(ws02.progressRatio, '2/5', '总览工作区精准进度口径不受撕票影响')
    assert.equal(ws02.progressPct, 40)
  } finally {
    await app.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
