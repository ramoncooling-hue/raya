import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { RayaStore } from '../src/store.mjs'
import { TaskGraph } from '../src/task-graph.mjs'
import { ControlTower } from '../src/control-tower.mjs'
import {
  buildGeminiDockBriefPath,
  parseGeminiDockBriefRunKey,
} from '../src/adapter-runtime.mjs'

function makeFixtureEnv(prefix = 'raya-single-ticket-') {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const dataDir = path.join(rootDir, 'data')
  const geminiTasksDir = path.join(rootDir, 'gemini-tasks')
  const stateFilePath = path.join(dataDir, 'control-tower-archived.json')
  const ws02Path = path.join(rootDir, 'ws-02')
  const ws04Path = path.join(rootDir, 'ws-04')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(geminiTasksDir, { recursive: true })
  fs.mkdirSync(ws02Path, { recursive: true })
  fs.mkdirSync(ws04Path, { recursive: true })

  const store = new RayaStore(dataDir)
  const taskGraph = new TaskGraph({ db: store.db })
  const workspaces = [
    { id: '02', name: '02-工作区Beta', path: ws02Path },
    { id: '04', name: '04-工作区Delta', path: ws04Path },
  ]
  const registry = { listWorkspaces: () => workspaces }

  const makeTower = (extra = {}) =>
    new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir,
      stateFilePath,
      antigravityBrainDirs: [],
      ...extra,
    })

  const writeManifest = (taskId, payload) => {
    const filePath = path.join(geminiTasksDir, `${taskId}.json`)
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8')
    return filePath
  }

  const cleanup = () => {
    try {
      store.close?.()
    } catch {
      // ignore
    }
    fs.rmSync(rootDir, { recursive: true, force: true })
  }

  return {
    rootDir,
    dataDir,
    geminiTasksDir,
    stateFilePath,
    ws02Path,
    ws04Path,
    store,
    taskGraph,
    registry,
    makeTower,
    writeManifest,
    cleanup,
  }
}

test('场景 1：1 张主小票 + 4 条同工作区 Gemini 分支回执精确折叠为 1 张主小票，且逐节点独立回填原生证据', () => {
  const env = makeFixtureEnv('raya-st-s1-')
  try {
    // 验证关联键编解码与无绑定兼容路径
    const sampleBrief = buildGeminiDockBriefPath({
      runId: 'ctrun_alpha_01',
      now: 1797400000000,
      nonce: 'abc123',
      tmpDir: env.rootDir,
    })
    assert.equal(parseGeminiDockBriefRunKey(sampleBrief), 'ctrun_alpha_01')
    const legacyBrief = buildGeminiDockBriefPath({
      runId: null,
      now: 1797400000000,
      tmpDir: env.rootDir,
    })
    assert.equal(path.basename(legacyBrief), 'raya-gemini-brief-1797400000000.md')
    assert.equal(parseGeminiDockBriefRunKey(legacyBrief), null)

    const tower = env.makeTower()
    const branchSpecs = [
      { taskId: 'st-b1', title: 'Raya 4.0 分支一：架构方案', conv: 'sidebar.conversation.fake-branch-1', status: 'done' },
      { taskId: 'st-b2', title: 'Raya 4.0 分支二：接口梳理', conv: 'sidebar.conversation.fake-branch-2', status: 'done' },
      { taskId: 'st-b3', title: 'Raya 4.0 分支三：异常排查', conv: 'sidebar.conversation.fake-branch-3', status: 'failed' },
      { taskId: 'st-b4', title: 'Raya 4.0 分支四：测试清单', conv: 'sidebar.conversation.fake-branch-4', status: 'done' },
    ]

    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: branchSpecs.map((b) => ({
        id: b.taskId,
        title: b.title,
        assignee: 'Gemini',
      })),
    })

    const dispatchedRuns = []
    let parentRunId = ''
    for (let i = 0; i < branchSpecs.length; i++) {
      const spec = branchSpecs[i]
      const res = env.taskGraph.startOrDispatchRun({
        taskId: spec.taskId,
        agent: 'Gemini',
        sessionRef: `sess-fake-${i + 1}`,
      })
      if (!parentRunId) parentRunId = res.run.id
      tower.registerDispatchGroup({
        taskId: spec.taskId,
        runId: res.run.id,
        workspaceId: '02',
        parentRunId,
        parentTaskId: branchSpecs[0].taskId,
        conversationId: 'ag-conv-main-01',
        issuer: 'Antigravity',
        issuerSource: 'explicit-dispatch',
      })
      if (spec.status === 'failed') {
        env.taskGraph.recordEvent({
          runId: res.run.id,
          taskId: spec.taskId,
          type: 'failed',
          summary: '简短失败原因',
          source: 'test',
        })
      } else {
        env.taskGraph.recordEvent({
          runId: res.run.id,
          taskId: spec.taskId,
          type: 'delivered',
          summary: `分支 ${i + 1} 已交付`,
          source: 'test',
        })
      }

      const resultFile = path.join(env.ws02Path, '.gemini-task', `20261216-fake0${i + 1}`, 'result.md')
      fs.mkdirSync(path.dirname(resultFile), { recursive: true })
      fs.writeFileSync(resultFile, `分支 ${i + 1} 原生交付摘要内容\nDONE\n`, 'utf8')

      const briefSrc = buildGeminiDockBriefPath({
        runId: res.run.id,
        now: 1797400001000 + i * 1000,
        nonce: `n${i + 1}`,
        tmpDir: env.rootDir,
      })

      env.writeManifest(`20261216-fake0${i + 1}`, {
        task_id: `20261216-fake0${i + 1}`,
        dir: env.ws02Path,
        title: spec.title,
        status: spec.status,
        conv_id: spec.conv,
        brief_src: briefSrc,
        result_path: resultFile,
        summary: spec.status === 'done' ? `分支 ${i + 1} 完整原生回执摘要` : undefined,
        error: spec.status === 'failed' ? '分支 3 原生详细报错：沙箱构建超时并附带完整堆栈信息' : undefined,
        created_at: new Date(Date.now() - (5000 - i * 1000)).toISOString(),
        updated_at: new Date(Date.now() - (4000 - i * 1000)).toISOString(),
      })

      dispatchedRuns.push({ spec, runId: res.run.id, resultFile })
    }

    const listed = tower.listRuns({ workspaceId: '02', includeArchived: true })
    assert.equal(listed.runs.length, 1, '4 条分支回执应全部折叠进同 1 张主小票，不得分裂出影子票')
    const mainTicket = listed.runs[0]
    assert.equal(mainTicket.id.startsWith('ext-'), false)
    assert.equal(mainTicket.issuer, 'Antigravity')
    assert.equal(mainTicket.issuerLabel, 'Antigravity')
    assert.equal(mainTicket.issuerSource, 'explicit-dispatch')

    // 精确校验每条 Gemini 执行节点独立回填，绝不串挂到第一条同 Agent 节点
    const geminiNodes = mainTicket.nodes.filter((n) => n.stepType !== 'origin' && n.stepType !== 'merge')
    assert.equal(geminiNodes.length, 4, '不得新增重复分支节点')
    for (const item of dispatchedRuns) {
      const node = geminiNodes.find((n) => n.runId === item.runId)
      assert.ok(node, `应存在 runId=${item.runId} 的精确执行节点`)
      assert.equal(node.externalSid, item.spec.conv)
      assert.equal(node.jumpLabel, '打开原会话')
      assert.ok(node.files.includes(item.resultFile), '应回填去重后的原生 result_path')
      if (item.spec.status === 'failed') {
        assert.match(node.errorReason || '', /分支 3 原生详细报错/)
      }
    }
  } finally {
    env.cleanup()
  }
})

test('场景 2：同标题、同秒发起但无关联键的独立 Gemini 任务不得被吞并', () => {
  const env = makeFixtureEnv('raya-st-s2-')
  try {
    const tower = env.makeTower()
    const sameTitle = '独立巡检与性能对比报告'
    const nowIso = new Date().toISOString()

    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'st-indep-tg', title: sameTitle, assignee: 'Gemini' }],
    })
    const dispatched = env.taskGraph.startOrDispatchRun({
      taskId: 'st-indep-tg',
      agent: 'Gemini',
      sessionRef: 'sess-indep-tg',
    })
    env.taskGraph.recordEvent({
      runId: dispatched.run.id,
      taskId: 'st-indep-tg',
      type: 'delivered',
      summary: 'TaskGraph 独立交付',
      source: 'test',
    })

    // 同一秒、同工作区、完全同标题的外部 Gemini 任务，但无关联键且无匹配历史证据
    env.writeManifest('20261216-indep01', {
      task_id: '20261216-indep01',
      dir: env.ws02Path,
      title: sameTitle,
      status: 'done',
      conv_id: 'sidebar.conversation.indep-solo-1',
      brief_src: path.join(env.rootDir, 'raya-gemini-brief-unrelated.md'),
      summary: '独立外部任务的完整交付',
      created_at: nowIso,
      updated_at: nowIso,
    })

    const listed = tower.listRuns({ workspaceId: '02', includeArchived: true })
    assert.equal(listed.runs.length, 2, '无精确证据的同名同秒独立任务不得被 90s 猜测吞并')
    const tgTicket = listed.runs.find((r) => r.id === dispatched.run.id)
    const extTicket = listed.runs.find((r) => r.id === 'ext-gemini-20261216-indep01')
    assert.ok(tgTicket, 'TaskGraph 主票应保留')
    assert.ok(extTicket, '独立外部 Gemini 票应保持独立')
    const tgExec = tgTicket.nodes.find((n) => n.runId === dispatched.run.id)
    assert.equal(tgExec.externalSid, 'sess-indep-tg', '不得把独立任务的 conv_id 串写进 TaskGraph 主票')
  } finally {
    env.cleanup()
  }
})

test('场景 3：跨工作区错配关联键必须硬拒绝，不得跨工作区串单或回退误并', () => {
  const env = makeFixtureEnv('raya-st-s3-')
  try {
    const tower = env.makeTower()
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'st-ws02-task', title: '工作区 02 专属派发', assignee: 'Gemini' }],
    })
    const dispatched = env.taskGraph.startOrDispatchRun({
      taskId: 'st-ws02-task',
      agent: 'Gemini',
      sessionRef: 'sess-ws02-only',
    })
    env.taskGraph.recordEvent({
      runId: dispatched.run.id,
      taskId: 'st-ws02-task',
      type: 'delivered',
      summary: '02 工作区已交付',
      source: 'test',
    })

    // 落在 04 工作区的 manifest 却错误携带了 02 工作区 ct_run 的关联键
    const forgedBrief = buildGeminiDockBriefPath({
      runId: dispatched.run.id,
      now: 1797400005000,
      nonce: 'ws04x',
      tmpDir: env.rootDir,
    })
    env.writeManifest('20261216-wrongws', {
      task_id: '20261216-wrongws',
      dir: env.ws04Path,
      title: '工作区 04 误带 02 关联键的任务',
      status: 'done',
      conv_id: 'sidebar.conversation.wrong-ws-99',
      brief_src: forgedBrief,
      summary: '来自 04 工作区的原生回执',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })

    const ws02Listed = tower.listRuns({ workspaceId: '02', includeArchived: true })
    const ws04Listed = tower.listRuns({ workspaceId: '04', includeArchived: true })
    assert.equal(ws02Listed.runs.length, 1)
    const ws02Node = ws02Listed.runs[0].nodes.find((n) => n.runId === dispatched.run.id)
    assert.equal(ws02Node.externalSid, 'sess-ws02-only', '跨工作区错配回执不得污染 02 主票')
    assert.equal(ws04Listed.runs.length, 1, '被硬拒绝的回执应保留在自身 04 工作区独立显示')
    assert.equal(ws04Listed.runs[0].id, 'ext-gemini-20261216-wrongws')
  } finally {
    env.cleanup()
  }
})

test('场景 4：reload/重启 + tearRun/restoreRun 保持主票 ID 稳定、0 影子复活，且保护 01-R2 原子归档与 06 issuer 语义', () => {
  const env = makeFixtureEnv('raya-st-s4-')
  try {
    const tower1 = env.makeTower()
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'st-p0-keep', title: '核心主票稳定与归档守卫', assignee: 'Gemini' }],
    })
    const dispatched = env.taskGraph.startOrDispatchRun({
      taskId: 'st-p0-keep',
      agent: 'Gemini',
      sessionRef: 'sess-p0-keep',
    })
    tower1.registerDispatchGroup({
      taskId: 'st-p0-keep',
      runId: dispatched.run.id,
      workspaceId: '02',
      issuer: 'Owner',
      issuerSource: 'raya-app-manual',
    })
    env.taskGraph.recordEvent({
      runId: dispatched.run.id,
      taskId: 'st-p0-keep',
      type: 'failed',
      summary: 'P0 阻塞报错待处置',
      source: 'test',
    })

    const briefSrc = buildGeminiDockBriefPath({
      runId: dispatched.run.id,
      now: 1797400008000,
      nonce: 'keep1',
      tmpDir: env.rootDir,
    })
    env.writeManifest('20261216-keep01', {
      task_id: '20261216-keep01',
      dir: env.ws02Path,
      title: '核心主票稳定与归档守卫',
      status: 'failed',
      conv_id: 'sidebar.conversation.keep-01',
      brief_src: briefSrc,
      error: '原生失败详情：依赖服务连接超时',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })

    const beforeTear = tower1.listRuns({ workspaceId: '02', includeArchived: true })
    assert.equal(beforeTear.runs.length, 1)
    const stableId = beforeTear.runs[0].id
    assert.equal(beforeTear.runs[0].priority, 'P0')
    assert.equal(beforeTear.runs[0].accepted, false)
    assert.equal(beforeTear.runs[0].issuer, 'Owner')
    assert.equal(beforeTear.runs[0].issuerLabel, 'Owner')
    assert.equal(beforeTear.runs[0].issuerSource, 'raya-app-manual')

    // 01-R2 原子归档失败回滚守卫
    const failingTower = env.makeTower({
      persistArchivedFn: () => {
        throw new Error('simulated_disk_full')
      },
    })
    const failedTear = failingTower.tearRun(stableId)
    assert.equal(failedTear.ok, false)
    assert.equal(failedTear.code, 'archive_persist_failed')
    assert.equal(failingTower.archivedIds.has(stableId), false)

    // 正常归档 tearRun
    const tearRes = tower1.tearRun(stableId)
    assert.equal(tearRes.ok, true)
    assert.equal(tearRes.archived, true)

    // 模拟重启重建 ControlTower 实例
    const towerAfterRestart = env.makeTower()
    const hiddenView = towerAfterRestart.listRuns({ workspaceId: '02', includeArchived: false })
    assert.equal(hiddenView.runs.length, 0, '主票归档重启后不得复活影子票')
    assert.equal(hiddenView.archivedP0Count, 1, '01-R2：已归档 P0 必须计入 archivedP0Count')
    assert.equal(hiddenView.queues.p0.length, 1, '01-R2：窄轨 HUD P0 队列必须保留已归档 P0 票')
    assert.equal(hiddenView.queues.p0[0].id, stableId)
    assert.equal(hiddenView.queues.p0[0].accepted, false, '归档不得篡改业务 accepted')

    // restoreRun 恢复后主票 ID 稳定且仍只有 1 张
    const restoreRes = towerAfterRestart.restoreRun(stableId)
    assert.equal(restoreRes.ok, true)
    const restoredView = towerAfterRestart.listRuns({ workspaceId: '02', includeArchived: false })
    assert.equal(restoredView.runs.length, 1)
    assert.equal(restoredView.runs[0].id, stableId)
    assert.equal(restoredView.archivedP0Count, 0)
    assert.equal(restoredView.runs[0].issuer, 'Owner')
    assert.equal(restoredView.runs[0].issuerLabel, 'Owner')
  } finally {
    env.cleanup()
  }
})

test('场景 5：指向 superseded 或 cancelled ct_run 的过期原生回执绝不污染活跃分支，也不冒出影子票', () => {
  const env = makeFixtureEnv('raya-st-s5-')
  try {
    const tower = env.makeTower()
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [
        { id: 'st-sup-task', title: '可重开被接替任务', assignee: 'Gemini' },
        { id: 'st-cancel-task', title: '已取消任务', assignee: 'Gemini' },
      ],
    })

    // 1) superseded run -> 新 run2 接替
    const run1 = env.taskGraph.startOrDispatchRun({
      taskId: 'st-sup-task',
      agent: 'Gemini',
      sessionRef: 'sess-sup-old',
    })
    const run2 = env.taskGraph.startOrDispatchRun({
      taskId: 'st-sup-task',
      agent: 'Gemini',
      sessionRef: 'sess-sup-new',
    })
    env.taskGraph.recordEvent({
      runId: run2.run.id,
      taskId: 'st-sup-task',
      type: 'delivered',
      summary: '活跃新分支已交付',
      source: 'test',
    })

    // 2) cancelled run
    const cancelRun = env.taskGraph.startOrDispatchRun({
      taskId: 'st-cancel-task',
      agent: 'Gemini',
      sessionRef: 'sess-cancel-1',
    })
    env.store.db.prepare("UPDATE ct_runs SET status = 'cancelled' WHERE id = ?").run(cancelRun.run.id)
    env.store.db.prepare("UPDATE ct_tasks SET status = 'cancelled' WHERE id = ?").run('st-cancel-task')

    // 迟到的旧回执指向被接替的 run1
    env.writeManifest('20261216-stale-sup', {
      task_id: '20261216-stale-sup',
      dir: env.ws02Path,
      title: '可重开被接替任务',
      status: 'failed',
      conv_id: 'sidebar.conversation.stale-old-run1',
      brief_src: buildGeminiDockBriefPath({ runId: run1.run.id, now: 1797400010000, nonce: 'old1', tmpDir: env.rootDir }),
      error: '旧 run1 的迟到失败信息',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })

    // 迟到的回执指向已取消的 cancelRun
    const lateFolder=path.join(env.ws02Path,'.gemini-task','20261216-stale-cancel')
    fs.mkdirSync(lateFolder,{recursive:true})
    fs.writeFileSync(path.join(lateFolder,'result.md'),'late evidence')
    env.writeManifest('20261216-stale-cancel', {
      task_id: '20261216-stale-cancel',
      dir: env.ws02Path,
      title: '已取消任务',
      status: 'done',
      conv_id: 'sidebar.conversation.stale-cancel-1',
      brief_src: buildGeminiDockBriefPath({ runId: cancelRun.run.id, now: 1797400011000, nonce: 'can1', tmpDir: env.rootDir }),
      summary: '已取消任务的迟到完成回执',
      result_path: path.join(env.ws02Path, '.gemini-task', '20261216-stale-cancel', 'result.md'),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })

    const listed = tower.listRuns({ workspaceId: '02', includeArchived: true })
    const shadowTickets = listed.runs.filter((r) => r.id.startsWith('ext-'))
    assert.equal(shadowTickets.length, 0, '指向 superseded/cancelled 的迟到回执不得冒出影子票')
    assert.equal(listed.runs.some((r) => r.id === cancelRun.run.id), false)
    const cancelledInHistory = listed.dag.runs.find((r) => r.id === cancelRun.run.id)
    assert.equal(cancelledInHistory?.status, 'cancelled')
    assert.equal(cancelledInHistory.lateNativeReceipts[0]?.nativeTaskId, '20261216-stale-cancel')
    assert.deepEqual(cancelledInHistory.lateNativeReceipts[0]?.files, [
      path.join(env.ws02Path, '.gemini-task', '20261216-stale-cancel', 'result.md'),
    ])
    assert.deepEqual(listed.dag.progress, env.taskGraph.getWorkspaceDag('02').progress)
    assert.equal(env.taskGraph.getWorkspaceDag('02').runs.find((r) => r.id === cancelRun.run.id).lateNativeReceipts, undefined)

    const activeTicket = listed.runs.find((r) => r.id === run2.run.id)
    assert.ok(activeTicket, '活跃新分支主票应存在')
    const activeNode = activeTicket.nodes.find((n) => n.runId === run2.run.id)
    assert.equal(activeNode.externalSid, 'sess-sup-new', '过期回执绝不得污染活跃分支')
    assert.equal(activeNode.status, 'done')

    const supersededTicket = listed.runs.find((r) => r.id === run1.run.id)
    assert.ok(supersededTicket && supersededTicket.supersededByRunId === run2.run.id)
    const oldNode = supersededTicket.nodes.find((n) => n.runId === run1.run.id)
    assert.equal(oldNode.externalSid, 'sidebar.conversation.stale-old-run1', '过期回执仅可附着在对应被接替的历史记录上')
  } finally {
    env.cleanup()
  }
})

test('场景 6：历史读兼容——唯一精确 brief_src/result_path 证据自动折叠，存在歧义时安全不并', () => {
  const env = makeFixtureEnv('raya-st-s6-')
  try {
    const tower = env.makeTower()
    const baseMs = Date.parse('2026-12-16T01:00:00.000Z')
    const iso = (offset) => new Date(baseMs + offset).toISOString()
    const setMessageTime = env.store.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?')
    const setRunTime = env.store.db.prepare('UPDATE ct_runs SET created_at = ?, last_event_at = ? WHERE id = ?')
    const setEventTime = env.store.db.prepare('UPDATE ct_events SET created_at = ? WHERE event_id = ?')
    const pinWindow = (run, start, end, eventId) => {
      setRunTime.run(iso(start), iso(end), run.id)
      setEventTime.run(iso(end), eventId)
    }

    // A) 唯一历史证据：通过持久化 messages.steps_json 中的精确 brief_src 在 [startTs, terminalTs] 区间内命中单条 ct_run
    const uniqSessionId = 'sess-hist-unique-1'
    env.store.createSession({
      id: uniqSessionId,
      workspaceId: '02',
      title: '历史单次派发会话',
      agent: 'Gemini',
      state: { phase: 'idle', epoch: 0 },
    })
    const uniqueLegacyBrief = path.join(env.rootDir, 'raya-gemini-brief-1797399000001.md')

    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'st-hist-uniq', title: '历史唯一证据任务', assignee: 'Gemini' }],
    })
    const histRun = env.taskGraph.startOrDispatchRun({
      taskId: 'st-hist-uniq',
      agent: 'Gemini',
      sessionRef: uniqSessionId,
    })
    env.store.addMessage({
      id: 'msg-hist-1',
      sessionId: uniqSessionId,
      role: 'assistant',
      who: 'Gemini',
      content: '历史回执完成',
      steps: [{ kind: 'dispatch', brief_src: uniqueLegacyBrief }],
    })
    const uniqueDelivery = env.taskGraph.recordEvent({
      runId: histRun.run.id,
      taskId: 'st-hist-uniq',
      type: 'delivered',
      summary: '历史任务已交付',
      source: 'test',
    })

    pinWindow(histRun.run, 1000, 3000, uniqueDelivery.eventId)
    setMessageTime.run(iso(2000), 'msg-hist-1')

    env.writeManifest('20261216-hist-uniq', {
      task_id: '20261216-hist-uniq',
      dir: env.ws02Path,
      title: '历史唯一证据任务',
      status: 'done',
      conv_id: 'sidebar.conversation.hist-uniq-1',
      brief_src: uniqueLegacyBrief,
      summary: '历史原生回执摘要',
      created_at: iso(2000),
      updated_at: iso(4000),
    })

    // B) 两条共享 sessionRef 的已终止区间重叠，证据落在重叠内部。
    // 过去依赖 Date.now()；跨毫秒时消息可能只落入一条，测试就退化成了唯一归属。
    const sharedSessionId = 'sess-hist-shared-ambig'
    env.store.createSession({
      id: sharedSessionId,
      workspaceId: '02',
      title: '共享历史会话',
      agent: 'Gemini',
      state: { phase: 'idle', epoch: 0 },
    })
    const ambiguousBrief = path.join(env.rootDir, 'raya-gemini-brief-1797399000999.md')
    env.store.addMessage({
      id: 'msg-hist-ambig',
      sessionId: sharedSessionId,
      role: 'assistant',
      who: 'Gemini',
      content: '共享会话历史记录',
      steps: [{ kind: 'dispatch', brief_src: ambiguousBrief }],
    })

    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [
        { id: 'st-ambig-1', title: '歧义任务 A', assignee: 'Gemini' },
        { id: 'st-ambig-2', title: '歧义任务 B', assignee: 'Gemini' },
      ],
    })
    const ambigRun1 = env.taskGraph.startOrDispatchRun({
      taskId: 'st-ambig-1',
      agent: 'Gemini',
      sessionRef: sharedSessionId,
    })
    const ambigRun2 = env.taskGraph.startOrDispatchRun({
      taskId: 'st-ambig-2',
      agent: 'Gemini',
      sessionRef: sharedSessionId,
    })

    for (const [run, start, end] of [[ambigRun1.run, 10000, 16000], [ambigRun2.run, 12000, 18000]]) {
      const delivery = env.taskGraph.recordEvent({
        runId: run.id,
        taskId: run.taskId,
        type: 'delivered',
        summary: '不含任务书路径的交付',
        source: 'test',
      })
      assert.equal(delivery.ok, true)
      pinWindow(run, start, end, delivery.eventId)
    }
    const ambiguousMessageTime = iso(14000)
    setMessageTime.run(ambiguousMessageTime, 'msg-hist-ambig')
    const attempts = tower._buildTaskGraphAttemptIndex(env.taskGraph.listAllTaskReceipts())
    const overlappingAttemptIds = [...attempts.byRunId.values()]
      .filter((attempt) =>
        attempt.sessionRef === sharedSessionId &&
        Date.parse(ambiguousMessageTime) > attempt.startTs &&
        Date.parse(ambiguousMessageTime) < attempt.terminalTs,
      )
      .map((attempt) => attempt.runId)
      .sort()
    assert.deepEqual(overlappingAttemptIds, [ambigRun1.run.id, ambigRun2.run.id].sort())

    env.writeManifest('20261216-hist-ambig', {
      task_id: '20261216-hist-ambig',
      dir: env.ws02Path,
      title: '歧义历史回执',
      status: 'done',
      conv_id: 'sidebar.conversation.hist-ambig-1',
      brief_src: ambiguousBrief,
      summary: '存在歧义的旧回执',
      created_at: ambiguousMessageTime,
      updated_at: iso(19000),
    })

    const listed = tower.listRuns({ workspaceId: '02', includeArchived: true })
    // 唯一历史证据应折叠，不产生 ext-gemini-20261216-hist-uniq
    assert.equal(
      listed.runs.some((r) => r.id === 'ext-gemini-20261216-hist-uniq'),
      false,
      '唯一命中 1 条 ct_run 的历史 brief_src 应自动折叠',
    )
    const histTicket = listed.runs.find((r) => r.id === histRun.run.id)
    assert.ok(histTicket)
    const histNode = histTicket.nodes.find((n) => n.runId === histRun.run.id)
    assert.equal(histNode.externalSid, 'sidebar.conversation.hist-uniq-1')
    assert.equal(histNode.jumpLabel, '打开原会话')

    // 歧义历史证据不得盲目吞并，保持独立 ext-gemini-20261216-hist-ambig
    assert.equal(
      listed.runs.some((r) => r.id === 'ext-gemini-20261216-hist-ambig'),
      true,
      '命中多条 ct_run 的歧义历史证据必须保持未合并',
    )
    const a1 = listed.runs.find((r) => r.id === ambigRun1.run.id)?.nodes?.find((n) => n.runId === ambigRun1.run.id)
    const a2 = listed.runs.find((r) => r.id === ambigRun2.run.id)?.nodes?.find((n) => n.runId === ambigRun2.run.id)
    assert.equal(a1?.externalSid, sharedSessionId)
    assert.equal(a2?.externalSid, sharedSessionId)
  } finally {
    env.cleanup()
  }
})

test('场景 7：1 主 + 4 旧 + 1 现真实中文全角标点与共享会话先 2 败后 1 成，5/5 精确回填各自节点且 0 影子票', () => {
  const env = makeFixtureEnv('raya-st-s7-')
  try {
    const tower = env.makeTower()
    const sharedSid = 'sess-real-shape-shared'
    const soloSid1 = 'sess-real-shape-solo-1'
    const soloSid2 = 'sess-real-shape-solo-2'
    for (const [sid, title] of [
      [sharedSid, '共享重试会话'],
      [soloSid1, '独立会话 A'],
      [soloSid2, '独立会话 B'],
    ]) {
      env.store.createSession({
        id: sid,
        workspaceId: '02',
        title,
        agent: 'Gemini',
        state: { phase: 'idle', epoch: 0 },
      })
    }

    const tasks = [
      { id: 'st-r7-1', title: '旧分支 1（共享会话第 1 次失败）', assignee: 'Gemini' },
      { id: 'st-r7-2', title: '旧分支 2（共享会话第 2 次失败）', assignee: 'Gemini' },
      { id: 'st-r7-3', title: '现分支 3（共享会话第 3 次成功）', assignee: 'Gemini' },
      { id: 'st-r7-4', title: '旧分支 4（独立会话 A）', assignee: 'Gemini' },
      { id: 'st-r7-5', title: '旧分支 5（独立会话 B）', assignee: 'Gemini' },
    ]
    env.taskGraph.submitPlan({ workspaceId: '02', tasks })

    const baseMs = Date.parse('2026-12-16T01:00:00.000Z')
    const specs = [
      { taskId: 'st-r7-1', sid: sharedSid, status: 'failed', startOffset: 0, msgOffset: 5000, endOffset: 10000, conv: 'sidebar.conversation.r7-fail-1' },
      { taskId: 'st-r7-2', sid: sharedSid, status: 'failed', startOffset: 20000, msgOffset: 25000, endOffset: 30000, conv: 'sidebar.conversation.r7-fail-2' },
      { taskId: 'st-r7-3', sid: sharedSid, status: 'delivered', startOffset: 40000, msgOffset: 45000, endOffset: 50000, conv: 'sidebar.conversation.r7-ok-3' },
      { taskId: 'st-r7-4', sid: soloSid1, status: 'delivered', startOffset: 60000, msgOffset: 65000, endOffset: 70000, conv: 'sidebar.conversation.r7-ok-4' },
      { taskId: 'st-r7-5', sid: soloSid2, status: 'delivered', startOffset: 80000, msgOffset: 85000, endOffset: 90000, conv: 'sidebar.conversation.r7-ok-5' },
    ]

    let parentRunId = ''
    const runRecords = []
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i]
      const res = env.taskGraph.startOrDispatchRun({
        taskId: sp.taskId,
        agent: 'Gemini',
        sessionRef: sp.sid,
      })
      if (!parentRunId) parentRunId = res.run.id
      tower.registerDispatchGroup({
        taskId: sp.taskId,
        runId: res.run.id,
        workspaceId: '02',
        parentRunId,
        parentTaskId: 'st-r7-1',
        conversationId: 'ag-conv-r7-main',
        issuer: 'Antigravity',
        issuerSource: 'explicit-dispatch',
      })
      const ev = env.taskGraph.recordEvent({
        runId: res.run.id,
        taskId: sp.taskId,
        type: sp.status,
        summary: `节点 ${i + 1} ${sp.status}`,
        source: 'test',
      })

      const startIso = new Date(baseMs + sp.startOffset).toISOString()
      const msgIso = new Date(baseMs + sp.msgOffset).toISOString()
      const endIso = new Date(baseMs + sp.endOffset).toISOString()
      env.store.db.prepare('UPDATE ct_runs SET created_at = ?, last_event_at = ? WHERE id = ?').run(startIso, endIso, res.run.id)
      env.store.db.prepare('UPDATE ct_events SET created_at = ? WHERE event_id = ?').run(endIso, ev.eventId)

      // 真实形态：无 _run_ 的历史任务书路径紧跟中文全角括号（cwd: ...）
      const legacyBrief = path.join(env.rootDir, `raya-gemini-brief-${1797400100000 + i}.md`)
      const msgId = `msg-r7-${i + 1}`
      env.store.addMessage({
        id: msgId,
        sessionId: sp.sid,
        role: 'assistant',
        who: 'Gemini',
        content: `已写入临时任务书 ${legacyBrief}（cwd: ${env.ws02Path}）`,
        steps: [
          {
            op: 'THOUGHT',
            target: 'GeminiDock 任务书派发',
            detail: `已写入临时任务书 ${legacyBrief}（cwd: ${env.ws02Path}）`,
          },
        ],
      })
      env.store.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(msgIso, msgId)

      const resultFile = path.join(env.ws02Path, '.gemini-task', `20261216-r7-${i + 1}`, 'result.md')
      fs.mkdirSync(path.dirname(resultFile), { recursive: true })
      fs.writeFileSync(resultFile, `节点 ${i + 1} 交付完成\nDONE\n`, 'utf8')

      env.writeManifest(`20261216-r7-${i + 1}`, {
        task_id: `20261216-r7-${i + 1}`,
        dir: env.ws02Path,
        title: tasks[i].title,
        status: sp.status === 'failed' ? 'failed' : 'done',
        conv_id: sp.conv,
        brief_src: legacyBrief,
        result_path: resultFile,
        summary: sp.status === 'delivered' ? `第 ${i + 1} 轮真实交付摘要` : undefined,
        error: sp.status === 'failed' ? `第 ${i + 1} 轮真实失败堆栈` : undefined,
        created_at: msgIso,
        updated_at: endIso,
      })

      runRecords.push({ runId: res.run.id, conv: sp.conv, resultFile, status: sp.status })
    }

    const listed = tower.listRuns({ workspaceId: '02', includeArchived: true })
    assert.equal(listed.runs.length, 1, '1 主 + 4 旧 + 1 现应全部收拢为 1 张主小票，0 影子票')
    const main = listed.runs[0]
    assert.equal(main.id.startsWith('ext-'), false)
    const execNodes = main.nodes.filter((n) => n.stepType !== 'origin' && n.stepType !== 'merge')
    assert.equal(execNodes.length, 5)
    for (const rec of runRecords) {
      const node = execNodes.find((n) => n.runId === rec.runId)
      assert.ok(node, `缺少 runId=${rec.runId} 节点`)
      assert.equal(node.externalSid, rec.conv, '共享会话多轮尝试必须按唯一时间区间精确归属到各自节点')
      assert.ok(node.files.includes(rec.resultFile))
    }
  } finally {
    env.cleanup()
  }
})

test('场景 8：同主题不同执行、同槽位不同任务、无关润色/纯文本路径均不得误合单或误认领', () => {
  const env = makeFixtureEnv('raya-st-s8-')
  try {
    const tower = env.makeTower()
    const nowIso = new Date().toISOString()

    // 1) 同主题 + 同日期 + 同工作区的两条无父子/无主会话关联的外部任务，不得按 theme 合成一张多轮票
    env.writeManifest('20261216-theme-a', {
      task_id: '20261216-theme-a',
      dir: env.ws02Path,
      title: 'Raya 4.0 控制塔第一轮梳理',
      status: 'done',
      conv_id: 'sidebar.conversation.shared-slot-99',
      summary: '同主题独立任务 A',
      created_at: nowIso,
      updated_at: nowIso,
    })
    env.writeManifest('20261216-theme-b', {
      task_id: '20261216-theme-b',
      dir: env.ws02Path,
      title: 'Raya 4.0 控制塔第二轮梳理',
      status: 'done',
      conv_id: 'sidebar.conversation.shared-slot-99',
      summary: '同主题同槽位独立任务 B',
      created_at: nowIso,
      updated_at: nowIso,
    })

    // 2) 无关润色实例：ct_run 会话中仅在普通 msg.content 或非派发 THOUGHT 中提到路径，不得认领
    const polishSid = 'sess-polish-only'
    env.store.createSession({
      id: polishSid,
      workspaceId: '02',
      title: '普通润色会话',
      agent: 'Gemini',
      state: { phase: 'idle', epoch: 0 },
    })
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'st-polish-tg', title: '普通对话润色任务', assignee: 'Gemini' }],
    })
    const polishRun = env.taskGraph.startOrDispatchRun({
      taskId: 'st-polish-tg',
      agent: 'Gemini',
      sessionRef: polishSid,
    })
    const mentionedBrief = path.join(env.rootDir, 'raya-gemini-brief-1797400200001.md')
    env.store.addMessage({
      id: 'msg-polish-prose',
      sessionId: polishSid,
      role: 'assistant',
      who: 'Gemini',
      content: `我顺手参考了 ${mentionedBrief}（仅普通正文提及）`,
      steps: [
        {
          op: 'THOUGHT',
          target: 'general_reasoning',
          detail: `参考路径 ${mentionedBrief} 进行文案润色`,
        },
      ],
    })
    env.taskGraph.recordEvent({
      runId: polishRun.run.id,
      taskId: 'st-polish-tg',
      type: 'delivered',
      summary: '润色完成',
      source: 'test',
    })
    env.writeManifest('20261216-unclaimed-polish', {
      task_id: '20261216-unclaimed-polish',
      dir: env.ws02Path,
      title: '独立外部任务',
      status: 'done',
      conv_id: 'sidebar.conversation.unclaimed-polish-1',
      brief_src: mentionedBrief,
      summary: '不应被普通正文或非派发 THOUGHT 误认领',
      created_at: nowIso,
      updated_at: nowIso,
    })

    const listed = tower.listRuns({ workspaceId: '02', includeArchived: true })
    assert.equal(listed.runs.some((r) => r.id.startsWith('ext-group-')), false, '禁止按 theme 或 conv_id 合成多条业务工单')
    assert.ok(listed.runs.some((r) => r.id === 'ext-gemini-20261216-theme-a'))
    assert.ok(listed.runs.some((r) => r.id === 'ext-gemini-20261216-theme-b'))
    assert.ok(listed.runs.some((r) => r.id === 'ext-gemini-20261216-unclaimed-polish'))
  } finally {
    env.cleanup()
  }
})

test('场景 9：错工作区结构化历史证据隔离 + 迟到回执在唯一区间内仍可准确认领', () => {
  const env = makeFixtureEnv('raya-st-s9-')
  try {
    const tower = env.makeTower()
    const sid02 = 'sess-ws02-late'
    env.store.createSession({
      id: sid02,
      workspaceId: '02',
      title: '02 迟到回执会话',
      agent: 'Gemini',
      state: { phase: 'idle', epoch: 0 },
    })
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'st-late-02', title: '02 唯一区间任务', assignee: 'Gemini' }],
    })
    const run02 = env.taskGraph.startOrDispatchRun({
      taskId: 'st-late-02',
      agent: 'Gemini',
      sessionRef: sid02,
    })
    const brief02 = path.join(env.rootDir, 'raya-gemini-brief-1797400300001.md')
    env.store.addMessage({
      id: 'msg-late-02',
      sessionId: sid02,
      role: 'assistant',
      who: 'Gemini',
      content: '已派发',
      steps: [{ op: 'THOUGHT', target: 'GeminiDock', detail: `已写入临时任务书 ${brief02}（cwd: ${env.ws02Path}）` }],
    })
    env.taskGraph.recordEvent({
      runId: run02.run.id,
      taskId: 'st-late-02',
      type: 'delivered',
      summary: '先完成事件',
      source: 'test',
    })

    // 迟到回执：先于或晚于交付写盘，但路径命中 02 工作区唯一区间
    env.writeManifest('20261216-late-02', {
      task_id: '20261216-late-02',
      dir: env.ws02Path,
      title: '02 迟到回执',
      status: 'done',
      conv_id: 'sidebar.conversation.late-02-ok',
      brief_src: brief02,
      summary: '迟到原生摘要',
      created_at: new Date(Date.now() + 5000).toISOString(),
      updated_at: new Date(Date.now() + 6000).toISOString(),
    })

    // 错工作区（04）却引用了 02 的历史 brief02：必须拒绝跨工作区认领
    env.writeManifest('20261216-wrong-ws04', {
      task_id: '20261216-wrong-ws04',
      dir: env.ws04Path,
      title: '04 错工作区回执',
      status: 'done',
      conv_id: 'sidebar.conversation.wrong-ws04',
      brief_src: brief02,
      summary: '落在 04 工作区的回执不得并入 02',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })

    const ws02 = tower.listRuns({ workspaceId: '02', includeArchived: true })
    const ws04 = tower.listRuns({ workspaceId: '04', includeArchived: true })
    assert.equal(ws02.runs.length, 1)
    assert.equal(ws02.runs[0].nodes.find((n) => n.runId === run02.run.id)?.externalSid, 'sidebar.conversation.late-02-ok')
    assert.equal(ws04.runs.length, 1)
    assert.equal(ws04.runs[0].id, 'ext-gemini-20261216-wrong-ws04')
  } finally {
    env.cleanup()
  }
})

test('场景 10：未认领同会话聚合组（ext-group-*）归档后刷新/重启不复活且不翻转基数，restore 后完整恢复', () => {
  const env = makeFixtureEnv('raya-st-s10-')
  try {
    const tower1 = env.makeTower()
    const nowIso = new Date().toISOString()

    // 两条未认领但带同一已验证主会话 conversation_id 的外部任务 -> 聚合为 1 张 ext-group-*
    env.writeManifest('20261216-grp-1', {
      task_id: '20261216-grp-1',
      dir: env.ws02Path,
      title: '同会话外部轮次 1',
      status: 'done',
      conversation_id: 'ag-conv-unclaimed-10',
      conv_id: 'sidebar.conversation.grp-1',
      created_at: nowIso,
      updated_at: nowIso,
    })
    env.writeManifest('20261216-grp-2', {
      task_id: '20261216-grp-2',
      dir: env.ws02Path,
      title: '同会话外部轮次 2',
      status: 'done',
      conversation_id: 'ag-conv-unclaimed-10',
      conv_id: 'sidebar.conversation.grp-2',
      created_at: nowIso,
      updated_at: nowIso,
    })

    const initial = tower1.listRuns({ workspaceId: '02', includeArchived: false })
    assert.equal(initial.runs.length, 1)
    const groupId = initial.runs[0].id
    assert.ok(groupId.startsWith('ext-group-02-'))

    const tearRes = tower1.tearRun(groupId)
    assert.equal(tearRes.ok, true)
    assert.deepEqual(JSON.parse(fs.readFileSync(env.stateFilePath, 'utf8')).nativeGroups[groupId].nativeTaskIds, [
      '20261216-grp-1', '20261216-grp-2',
    ])

    // 重启后不复活
    const tower2 = env.makeTower()
    const afterTear = tower2.listRuns({ workspaceId: '02', includeArchived: false })
    assert.equal(afterTear.runs.length, 0, '已归档聚合组刷新/重启后不得复活或裂变')

    // 若同组后续只剩 1 条未归档文件（模拟部分清理），仍命中 archivedgroup 守卫而不复活
    fs.unlinkSync(path.join(env.geminiTasksDir, '20261216-grp-2.json'))
    const afterPartialClean = tower2.listRuns({ workspaceId: '02', includeArchived: false })
    assert.equal(afterPartialClean.runs.length, 0, '已归档聚合组在成员减少时也不得翻转为未归档单票复活')

    const restoreRes = tower2.restoreRun(groupId)
    assert.equal(restoreRes.ok, true)
    const afterRestore = tower2.listRuns({ workspaceId: '02', includeArchived: false })
    assert.equal(afterRestore.runs.length, 1)
    assert.equal(afterRestore.runs[0].id, groupId)
    assert.deepEqual(afterRestore.runs[0].missingNativeTaskIds, ['20261216-grp-2'])
    const restarted = env.makeTower().listRuns({ workspaceId: '02', includeArchived: false })
    assert.equal(restarted.runs[0].id, groupId)
    assert.deepEqual(restarted.runs[0].nativeTaskIds, ['20261216-grp-1', '20261216-grp-2'])
  } finally {
    env.cleanup()
  }
})


test('场景 11：历史归档只接冻结的确切成员；不复活 P0；恢复、重启和资料缺失保持原 ID', () => {
  const env = makeFixtureEnv('raya-st-s11-')
  try {
    const groupId = 'ext-group-02-2026-10-21-raya4-demo'
    const unknownId = 'ext-group-02-2026-10-20-unverified'
    const legacyPath = path.join(env.dataDir, 'observed.json')
    const group = { workspaceId: '02', nativeTaskIds: ['known-a', 'known-b'] }
    fs.writeFileSync(env.stateFilePath, JSON.stringify({ archivedIds: [groupId, unknownId] }))
    fs.writeFileSync(legacyPath, JSON.stringify({ version: 1, groups: { [groupId]: group } }))
    const makeTower = () => env.makeTower({ legacyArchiveMembershipsFilePath: legacyPath })
    const time = '2026-10-21T10:00:00Z'
    const sameTheme = { title: 'Raya 4.0 协同指挥台小票', conv_id: 'sidebar.conversation.same-slot', created_at: time }
    // Production manifests commonly have a PID suffix; the frozen set is task IDs, not filenames.
    const oldFile = env.writeManifest('known-a-713', { ...sameTheme, task_id: 'known-a', dir: env.ws02Path, status: 'failed' })
    fs.utimesSync(oldFile, new Date(time), new Date(time))
    env.writeManifest('new-other', { ...sameTheme, task_id: 'new-other', dir: env.ws02Path, status: 'done' })
    env.writeManifest('known-a-other', { ...sameTheme, task_id: 'known-a', dir: env.ws04Path, status: 'done' })
    // Out of the normal 60-row manifest window must not evict frozen native receipts.
    for (let i = 0; i < 62; i++) {
      const filler = env.writeManifest(`fill-${i}`, { task_id: `fill-${i}`, dir: env.ws04Path, status: 'done' })
      const newerThanArchive = new Date('2026-10-22T10:00:00Z')
      fs.utimesSync(filler, newerThanArchive, newerThanArchive)
    }

    const tower = makeTower()
    const fresh = tower.listRuns({ workspaceId: '02' })
    assert.deepEqual(fresh.runs.map((r) => r.id), ['ext-gemini-new-other'])
    assert.equal(fresh.archivedCount, 2)
    assert.equal(fresh.archivedP0Count, 1)
    const archived = tower.listRuns({ workspaceId: '02', includeArchived: true }).runs.find((r) => r.id === groupId)
    assert.equal(archived.archived, true)
    assert.deepEqual(archived.nativeTaskIds, ['known-a', 'known-b'])
    assert.deepEqual(archived.missingNativeTaskIds, ['known-b'])
    assert.ok(archived.nodes.some((n) => n.id === 'ext-gemini-known-a:gemini'))
    assert.equal(tower.restoreRun(groupId).ok, true)
    fs.unlinkSync(legacyPath)
    fs.unlinkSync(oldFile)
    const restarted = makeTower().listRuns({ workspaceId: '02', includeArchived: true })
    const restored = restarted.runs.find((r) => r.id === groupId)
    assert.equal(restored.archived, false)
    assert.equal(restored.statusLabel, '原始回执暂不可用')
    assert.deepEqual(restored.missingNativeTaskIds, ['known-a', 'known-b'])
    assert.deepEqual(restarted.runs.find((r) => r.id === unknownId).nativeTaskIds, [])
  } finally {
    env.cleanup()
  }
})

test('场景 12：复用槽位、主题和追问文本均不合票；精确且同工作区的续发证据可以原票回挂', () => {
  const env = makeFixtureEnv('raya-st-s12-')
  try {
    const now = new Date().toISOString()
    const same = { title: 'Raya 4.0 小票外部任务', status: 'done', conv_id: 'sidebar.conversation.reused', created_at: now, updated_at: now }
    const raw = (taskId, more) => env.writeManifest(taskId, { ...same, dir: env.ws02Path, task_id: taskId, ...more })
    raw('root-native', {})
    raw('weak-native', { prompt: '【追问】内容高度相似', conversation_id: same.conv_id })
    raw('exact-native', { parent_run_id: 'ext-gemini-root-native', prompt: '【追问】内容高度相似' })
    raw('wrong-ws', { dir: env.ws04Path, parent_run_id: 'ext-gemini-root-native' })
    raw('conflict-native', { parent_run_id: 'ext-gemini-root-native', parent_task_id: 'weak-native' })
    const tower = env.makeTower()
    const snap = tower.listRuns({ workspaceId: '02' })
    assert.deepEqual(snap.runs.map((r) => r.id).sort(), ['conflict-native', 'root-native', 'weak-native'].map((id) => `ext-gemini-${id}`))
    const root = snap.runs.find((r) => r.id === 'ext-gemini-root-native')
    assert.equal(root.nodes.some((n) => n.followup && n.id === 'ext-gemini-exact-native:gemini'), true)
    assert.equal(root.nodes.some((n) => n.stepType === 'merge'), false)
    assert.equal(tower.listRuns({ workspaceId: '04' }).runs[0].id, 'ext-gemini-wrong-ws')
  } finally {
    env.cleanup()
  }
})

test('场景 13：原执行交付为待验收、独立退回是同一 attempt 的独立节点，只有真实验收才能收口', () => {
  const env = makeFixtureEnv('raya-st-s13-')
  try {
    const tower = env.makeTower()
    const get = () => tower.listRuns({ workspaceId: '02' }).runs
    const graph = env.taskGraph
    graph.submitPlan({
      workspaceId: '02',
      tasks: [
        { id: 'review-main', title: '同票第一轮施工', assignee: 'Codex' },
        { id: 'review-branch', title: '同票补充施工', assignee: 'DSH' },
      ],
      dependencies: [{ taskId: 'review-branch', dependsOnTaskId: 'review-main' }],
    })
    const first = graph.startOrDispatchRun({ taskId: 'review-main', agent: 'Codex', sessionRef: 'session-main' }).run
    const event = (id, run, type, fields = {}) => graph.recordEvent({
      eventId: id, runId: run.id, taskId: run.taskId, type, ...fields,
    })
    event('delivery-first', first, 'delivered', { summary: '交付了改动' })
    event('fake-agent-review', first, 'decision', { source: 'agent', decision: 'dot 独立验收不通过' })
    let ticket = get().find((r) => r.id === first.id)
    assert.equal(ticket.nodes.find((n) => n.id === 'ctev:delivery-first').reviewStatus, 'pending')
    assert.equal(ticket.nodes.find((n) => n.id === 'ctev:fake-agent-review').reviewStatus, undefined)
    assert.equal(ticket.nodes.some((n) => n.stepType === 'merge'), false)

    const originalQA = 'dot 独立验收不通过（施工原版）：核查失败，禁止发布。'
    event('original-qa', first, 'decision', { source: 'dot-qa', summary: originalQA, decision: originalQA })
    fs.writeFileSync(path.join(env.ws02Path,'native-evidence.md'),'evidence')
    env.writeManifest('native-older-proof', {
      task_id: 'native-older-proof', dir: env.ws02Path, status: 'done', ct_run_id: first.id,
      summary: '这条执行结果较长且不能覆盖独立审核的任何一个字段。'.repeat(6),
      result_path: path.join(env.ws02Path, 'native-evidence.md'),
    })
    ticket = get().find((r) => r.id === first.id)
    const assertOriginal = (r) => {
      const decision = r.nodes.find((n) => n.id === 'ctev:original-qa')
      assert.equal(decision.reviewStatus, 'changes_requested')
      assert.equal(decision.stepType, 'review')
      assert.equal(decision.runId, first.id)
      assert.equal(decision.reviewer, 'Dot')
      assert.equal(decision.summary, originalQA)
      assert.deepEqual(decision.files, [])
      assert.ok(r.nodes.find((n) => n.id === 'ctev:delivery-first').files.includes(path.join(env.ws02Path, 'native-evidence.md')))
    }
    assertOriginal(ticket)
    assert.equal(ticket.accepted, false)
    assert.equal(ticket.nodes.some((n) => n.stepType === 'merge'), false)

    event('real-accept-first', first, 'accepted', { source: 'human', summary: '首项实际验收' })
    ticket = get().find((r) => r.id === first.id)
    assertOriginal(ticket)
    assert.equal(ticket.nodes.some((n) => n.stepType === 'merge'), false, '未开始的必需分支也阻止主票提前收口')

    const second = graph.startOrDispatchRun({ taskId: 'review-branch', agent: 'DSH', sessionRef: 'session-branch' }).run
    tower.registerDispatchGroup({ taskId: first.taskId, runId: first.id, workspaceId: '02', issuer: 'Owner', parentRunId: first.id })
    tower.registerDispatchGroup({ taskId: second.taskId, runId: second.id, workspaceId: '02', issuer: 'Owner', parentRunId: first.id })
    event('delivery-second', second, 'delivered', { summary: '已交付补充结果' })
    ticket = get().find((r) => r.id === first.id)
    assertOriginal(ticket)
    assert.equal(ticket.nodes.find((n) => n.id === 'ctev:delivery-second').reviewStatus, 'pending')
    assert.equal(ticket.nodes.some((n) => n.stepType === 'merge'), false)
    assert.equal(ticket.accepted, false)

    event('real-accept-second', second, 'accepted', { source: 'human', summary: '补充结果通过验收' })
    ticket = get().find((r) => r.id === first.id)
    assertOriginal(ticket)
    assert.equal(ticket.nodes.find((n) => n.id === 'ctev:real-accept-second').reviewStatus, 'accepted')
    assert.equal(ticket.accepted, true)
    assert.equal(ticket.nodes.filter((n) => n.stepType === 'merge').length, 1)
    assert.equal(ticket.nodes.find((n) => n.stepType === 'merge').reviewStatus, 'accepted')
  } finally {
    env.cleanup()
  }
})
