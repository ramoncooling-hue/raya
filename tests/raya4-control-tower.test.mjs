import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { RayaStore } from '../src/store.mjs'
import { ControlTower } from '../src/control-tower.mjs'
import { TaskGraph } from '../src/task-graph.mjs'
import { jumpToNativeAgent } from '../src/native-jumper.mjs'
import { createRayaServer } from '../src/server.mjs'
import { createInitialSessionState } from '../src/state-machine.mjs'

function makeTmpDir(prefix = 'raya4-ct-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockRegistry(docsRoot) {
  const ws02 = path.join(docsRoot, '02-raya-control-tower')
  const ws03 = path.join(docsRoot, '03-知识库系统')
  fs.mkdirSync(ws02, { recursive: true })
  fs.mkdirSync(ws03, { recursive: true })
  const list = [
    { id: '02', name: '02-raya-control-tower', desc: '超级Agent系统', path: ws02, mounted: true, openLoopCount: 1 },
    { id: '03', name: '03-知识库系统', desc: '知识库系统', path: ws03, mounted: true, openLoopCount: 0 },
  ]
  return {
    docsRoot,
    listWorkspaces: () => list,
    getWorkspaceContext: (id) => list.find((w) => w.id === String(id)) || null,
  }
}

test('ControlTower: 多源聚合、P0/P1/P2 优先级、时间升序 nodes、去重与 wiki-ingest-precheck 过滤', () => {
  const tmp = makeTmpDir()
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const registry = makeMockRegistry(docsRoot)
    const ws02Path = registry.listWorkspaces()[0].path
    const ws03Path = registry.listWorkspaces()[1].path

    // 创建主会话与子会话
    store.createSession({
      id: 'sess-root-02',
      workspaceId: '02',
      agent: 'Antigravity',
      title: '总控主会话',
      state: createInitialSessionState(),
      externalSid: 'ag-root-sid-1',
    })
    store.createSession({
      id: 'sess-child-codex',
      workspaceId: '02',
      agent: 'Codex',
      title: 'Codex 子会话',
      state: createInitialSessionState(),
      externalSid: 'codex-sid-99',
    })

    // Source A - Run 1: P0 报错
    store.createOrchRun({
      id: 'run-err-1',
      workspaceId: '02',
      rootSessionId: 'sess-root-02',
      title: '构建 Wave 1 控制塔失败用例',
      status: 'active',
    })
    store.createOrchTask({
      id: 'task-err-1',
      runId: 'run-err-1',
      title: '生成路由集成',
      spec: '实现路由并覆盖 20261214-dup001',
      status: 'failed',
      resultSummary: '端口绑定冲突 EADDRINUSE',
    })
    store.createOrchDispatch({
      id: 'dsp-err-1',
      runId: 'run-err-1',
      taskId: 'task-err-1',
      fromSessionId: 'sess-root-02',
      toAgent: 'Codex',
      toSessionId: 'sess-child-codex',
      workspaceId: '02',
      status: 'failed',
    })

    // Source A - Run 2: P0 待审批
    store.createSession({
      id: 'sess-root-03',
      workspaceId: '03',
      agent: 'DSH',
      title: '知识库总管',
      state: createInitialSessionState(),
    })
    store.createOrchRun({
      id: 'run-appr-1',
      workspaceId: '03',
      rootSessionId: 'sess-root-03',
      title: '高风险写库审批任务',
      status: 'active',
    })
    store.createOrchTask({
      id: 'task-appr-1',
      runId: 'run-appr-1',
      title: '等待人工拍板',
      spec: '批量更新索引',
      status: 'running',
    })
    store.createApproval({
      sessionId: 'sess-root-03',
      workspaceId: '03',
      agent: 'DSH',
      kind: 'decision_gate',
      title: '批准写入生产索引',
      detail: '需人工确认后继续',
    })

    // Source A - Run 3: P1 已完成待验收
    store.createOrchRun({
      id: 'run-done-1',
      workspaceId: '02',
      rootSessionId: 'sess-root-02',
      title: '完成后端设计稿',
      status: 'done',
    })
    store.createOrchTask({
      id: 'task-done-1',
      runId: 'run-done-1',
      title: '输出架构文档',
      spec: '写完控制塔设计',
      status: 'done',
      resultSummary: '已完成架构设计与接口契约',
      resultFiles: ['docs/control-tower.md'],
    })

    // Source A - Run 4: wiki-ingest-precheck 静默定时任务（应过滤）
    store.createOrchRun({
      id: 'run-cron-1',
      workspaceId: '02',
      rootSessionId: 'sess-root-02',
      title: 'wiki-ingest-precheck 定时巡检',
      status: 'done',
    })

    // Source B - 外部 Gemini 任务 1：running (P2)
    const briefFile = path.join(tmp, 'brief-running.md')
    fs.writeFileSync(briefFile, '# 调研多 Agent 控制塔架构\n详细内容...', 'utf8')
    fs.writeFileSync(
      path.join(geminiDir, '20261214-run001.json'),
      JSON.stringify({
        task_id: '20261214-run001',
        dir: path.join(ws02Path, '02-work', 'raya'),
        status: 'running',
        brief_copy: briefFile,
        conv_id: 'sidebar.conversation.abc123',
        created_at: '2026-12-14T08:00:00.000Z',
        updated_at: '2026-12-14T08:05:00.000Z',
      }),
      'utf8',
    )

    // Source B - 外部 Gemini 任务 2：done (P1) + result_path
    const resultFile = path.join(tmp, 'result-done.md')
    fs.writeFileSync(resultFile, '# 执行结果\n已完成 3 项前端调研交付\nDONE\n', 'utf8')
    fs.writeFileSync(
      path.join(geminiDir, '20261214-done001.json'),
      JSON.stringify({
        task_id: '20261214-done001',
        mount_dir: ws03Path,
        status: 'done',
        conv_title: '外部调研交付任务',
        result_path: resultFile,
        conv_id: 'sidebar.conversation.done789',
        created_at: '2026-12-14T09:00:00.000Z',
        finished_at: '2026-12-14T09:10:00.000Z',
      }),
      'utf8',
    )

    // Source B - 外部 Gemini 任务 3：与 Source A 去重（20261214-dup001 已在 task-err-1.spec 中出现）
    fs.writeFileSync(
      path.join(geminiDir, '20261214-dup001.json'),
      JSON.stringify({
        task_id: '20261214-dup001',
        dir: ws02Path,
        status: 'running',
        conv_title: '重复任务不应再出现',
      }),
      'utf8',
    )

    // Source B - 外部 Gemini 任务 4：wiki-ingest-precheck 噪声
    fs.writeFileSync(
      path.join(geminiDir, '20261214-cron002.json'),
      JSON.stringify({
        task_id: '20261214-cron002',
        dir: ws02Path,
        status: 'done',
        conv_title: 'wiki-ingest-precheck 自动扫描',
      }),
      'utf8',
    )

    const ct = new ControlTower({
      store,
      registry,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
    })

    const res = ct.listRuns()
    assert.equal(res.quietCronCount, 2, '两条 wiki-ingest-precheck 均应被过滤并计入 quietCronCount')
    assert.equal(res.runs.some((r) => r.id === 'run-cron-1'), false)
    assert.equal(res.runs.some((r) => r.id === 'ext-gemini-20261214-cron002'), false)
    assert.equal(res.runs.some((r) => r.id === 'ext-gemini-20261214-dup001'), false, '已被 Source A 覆盖的 task_id 应去重')

    assert.equal(res.queues.p0.length, 2, '应有 2 条 P0（1 报错 + 1 待审批）')
    assert.equal(res.queues.p1.length, 2, '应有 2 条 P1（Source A done + Source B done）')
    assert.equal(res.queues.p2.length, 1, '应有 1 条 P2（Source B running）')

    const errRun = res.runs.find((r) => r.id === 'run-err-1')
    assert.equal(errRun.priority, 'P0')
    assert.equal(errRun.tone, 'err')
    assert.equal(errRun.statusLabel, '1 报错')
    const codexNode = errRun.nodes.find((n) => n.agent === 'Codex')
    assert.equal(codexNode.externalSid, 'codex-sid-99')
    assert.equal(codexNode.status, 'failed')

    const apprRun = res.runs.find((r) => r.id === 'run-appr-1')
    assert.equal(apprRun.priority, 'P0')
    assert.equal(apprRun.tone, 'warn')
    assert.equal(apprRun.statusLabel, '1 待审批')

    const extRunning = res.runs.find((r) => r.id === 'ext-gemini-20261214-run001')
    assert.ok(extRunning)
    assert.equal(extRunning.workspaceId, '02')
    assert.equal(extRunning.title, '调研多 Agent 控制塔架构')
    assert.equal(extRunning.priority, 'P2')
    assert.equal(extRunning.tone, 'run')
    assert.equal(extRunning.nodes.length, 2)
    assert.equal(extRunning.nodes[0].stepType, 'origin')
    assert.equal(extRunning.nodes[1].externalSid, 'sidebar.conversation.abc123')
    assert.ok(Date.parse(extRunning.nodes[0].time) <= Date.parse(extRunning.nodes[1].time), 'nodes 必须严格按时间升序')

    const extDone = res.runs.find((r) => r.id === 'ext-gemini-20261214-done001')
    assert.ok(extDone)
    assert.equal(extDone.workspaceId, '03')
    assert.equal(extDone.priority, 'P1')
    assert.deepEqual(extDone.nodes[1].files, [resultFile])
    assert.ok(extDone.nodes[1].summary.includes('已完成 3 项前端调研交付'))

    // 工作区过滤验证
    const ws03Only = ct.listRuns({ workspaceId: '03' })
    assert.ok(ws03Only.runs.every((r) => r.workspaceId === '03'))
    assert.equal(ws03Only.runs.length, 2)

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower: tearRun 与 restoreRun 持久化并在重启后保持生效', () => {
  const tmp = makeTmpDir()
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'state', 'control-tower-archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const registry = makeMockRegistry(docsRoot)

    store.createSession({
      id: 'sess-root',
      workspaceId: '02',
      agent: 'Antigravity',
      title: '主会话',
      state: createInitialSessionState(),
    })
    store.createOrchRun({
      id: 'run-tear-test',
      workspaceId: '02',
      rootSessionId: 'sess-root',
      title: '待撕单验收任务',
      status: 'done',
    })
    store.createOrchTask({
      id: 'task-tear-1',
      runId: 'run-tear-test',
      title: '产出交付物',
      spec: 'spec',
      status: 'done',
      resultSummary: 'ok',
    })

    const ct1 = new ControlTower({ store, registry, geminiTasksDir: geminiDir, stateFilePath: stateFile })
    assert.equal(ct1.listRuns().runs.length, 1)

    const tearRes = ct1.tearRun('run-tear-test')
    assert.equal(tearRes.ok, true)
    assert.equal(tearRes.archived, true)
    assert.equal(tearRes.archivedCount, 1)
    assert.equal(fs.existsSync(stateFile), true, '归档状态应持久化到磁盘')

    // 模拟重启：重新实例化 ControlTower
    const ct2 = new ControlTower({ store, registry, geminiTasksDir: geminiDir, stateFilePath: stateFile })
    const afterTear = ct2.listRuns()
    assert.equal(afterTear.runs.length, 0, '重启后默认队列不应再出现已撕单任务')
    assert.equal(afterTear.archivedCount, 1)

    const withArchived = ct2.listRuns({ includeArchived: true })
    assert.equal(withArchived.runs.length, 1)
    assert.equal(withArchived.runs[0].archived, true)

    const restoreRes = ct2.restoreRun('run-tear-test')
    assert.equal(restoreRes.ok, true)
    assert.equal(restoreRes.archived, false)
    assert.equal(restoreRes.archivedCount, 0)

    const ct3 = new ControlTower({ store, registry, geminiTasksDir: geminiDir, stateFilePath: stateFile })
    assert.equal(ct3.listRuns().runs.length, 1, '恢复归档后重启应重新显示')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower: getOverview() 返回准确态势指标且不含时间线 nodes 细节', () => {
  const tmp = makeTmpDir()
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const registry = makeMockRegistry(docsRoot)

    store.createSession({
      id: 'sess-ov',
      workspaceId: '02',
      agent: 'Antigravity',
      title: '总控',
      state: createInitialSessionState(),
    })
    store.createOrchRun({
      id: 'run-ov-1',
      workspaceId: '02',
      rootSessionId: 'sess-ov',
      title: '今日交付任务',
      status: 'done',
    })
    store.createOrchTask({
      id: 'task-ov-1',
      runId: 'run-ov-1',
      title: '交付报告',
      spec: 'spec',
      status: 'done',
      resultSummary: '已交付',
      resultFiles: ['deliverable-a.md', 'deliverable-b.md'],
    })

    const ct = new ControlTower({ store, registry, geminiTasksDir: geminiDir, stateFilePath: stateFile })
    const ov = ct.getOverview()

    assert.equal(ov.pulse.activeRuns, 1)
    assert.equal(ov.pulse.p0Count, 0)
    assert.equal(ov.pulse.p1Count, 1)
    assert.equal(ov.pulse.deliveredFilesToday, 2)

    assert.ok(Array.isArray(ov.agentLoads) && ov.agentLoads.length >= 5)
    for (const load of ov.agentLoads) {
      assert.equal(typeof load.agent, 'string')
      assert.equal(typeof load.running, 'number')
      assert.equal(typeof load.doneToday, 'number')
      assert.ok(load.loadPct >= 0 && load.loadPct <= 100)
    }

    const ws02 = ov.workspaces.find((w) => w.id === '02')
    assert.ok(ws02)
    assert.equal(ws02.activeCount, 1)
    assert.equal(ws02.p1Count, 1)
    assert.equal(ws02.deliveredFilesToday, 2)
    assert.equal(ws02.progressPct, 100)

    assert.equal(ov.recentActivity.length, 1)
    assert.equal('nodes' in ov.recentActivity[0], false, 'Overview 不应携带时间线 nodes 细节')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('native-jumper: 覆盖 5 大原生 Agent 策略与命令注入安全防护', async () => {
  const calls = []
  const mockExec = async (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === 'open' && args[1] === 'Codex') {
      throw new Error('Codex app not installed')
    }
    return { stdout: '', stderr: '' }
  }

  // 1. Gemini
  const rGemini = await jumpToNativeAgent(
    { agent: 'Gemini', externalSid: 'sidebar.conversation.test1' },
    { execFn: mockExec },
  )
  assert.equal(rGemini.ok, true)
  assert.equal(rGemini.agent, 'Gemini')
  assert.equal(calls[0].cmd, 'open')
  assert.deepEqual(calls[0].args, ['-a', 'Gemini'])

  // 2. DSH（含命令注入与引号字符测试）
  const rDsh = await jumpToNativeAgent(
    {
      agent: 'DSH',
      workspacePath: "/tmp/ws'; rm -rf /; #",
      externalSid: 'sid" && whoami',
    },
    { execFn: mockExec },
  )
  assert.equal(rDsh.ok, true)
  assert.equal(rDsh.agent, 'DSH')
  const dshCall = calls.find((c) => c.cmd === 'osascript')
  assert.ok(dshCall)
  assert.equal(dshCall.args[0], '-e')
  assert.ok(dshCall.args[1].includes("'/tmp/ws'\\\\''"), '单引号必须经过 POSIX 安全转义')
  assert.ok(dshCall.args[1].includes('\\"'), 'AppleScript 双引号必须经过转义')

  // 3. Antigravity
  const rAg = await jumpToNativeAgent(
    { agent: 'Antigravity', workspacePath: '/tmp/ws02', externalSid: 'ag-sid-88' },
    { execFn: mockExec },
  )
  assert.equal(rAg.ok, true)
  assert.equal(rAg.agent, 'Antigravity')
  assert.equal(rAg.copiedSid, 'ag-sid-88')

  // 4. Codex（带 externalSid -> Terminal resume）
  const rCodexSid = await jumpToNativeAgent(
    { agent: 'Codex', workspacePath: '/tmp/ws02', externalSid: 'codex-123' },
    { execFn: mockExec },
  )
  assert.equal(rCodexSid.ok, true)
  assert.equal(rCodexSid.method, 'terminal-osascript')
  assert.ok(rCodexSid.commandPreview.includes('codex resume'))

  // 4b. Codex（无 externalSid -> 自动回退 ChatGPT）
  const rCodexFallback = await jumpToNativeAgent({ agent: 'Codex' }, { execFn: mockExec })
  assert.equal(rCodexFallback.ok, true)
  assert.equal(rCodexFallback.target, 'ChatGPT')

  // 5. WorkBuddy
  const rWb = await jumpToNativeAgent({ agent: 'WorkBuddy' }, { execFn: mockExec })
  assert.equal(rWb.ok, true)
  assert.equal(rWb.agent, 'WorkBuddy')
  assert.equal(rWb.commandPreview, 'open -a WorkBuddy')

  // 6. 不支持的 Agent 优雅返回 ok: false
  const rBad = await jumpToNativeAgent({ agent: 'UnknownAgent' }, { execFn: mockExec })
  assert.equal(rBad.ok, false)
  assert.equal(rBad.error, 'unsupported_agent')
})

test('HTTP 集成测试: /api/v6/control-tower/* 与 /api/v6/jump 全链路验收', async () => {
  const tmp = makeTmpDir()
  const dataDir = path.join(tmp, 'data')
  const docsRoot = path.join(tmp, 'docs')
  const geminiDir = path.join(tmp, 'gemini-tasks')
  const stateFile = path.join(tmp, 'archived.json')
  fs.mkdirSync(path.join(docsRoot, '02-raya-control-tower'), { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })

  // 放一条外部 Gemini 任务用于接口验证
  fs.writeFileSync(
    path.join(geminiDir, '20261214-http01.json'),
    JSON.stringify({
      task_id: '20261214-http01',
      dir: path.join(docsRoot, '02-raya-control-tower'),
      status: 'done',
      brief_copy: '# HTTP 联调测试任务',
      conv_id: 'sidebar.conversation.http01',
      created_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    }),
    'utf8',
  )

  const jumpCalls = []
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
    jumpExecFn: async (cmd, args) => {
      jumpCalls.push({ cmd, args })
      return { stdout: '', stderr: '' }
    },
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 既有 /api/v6/health 零回归
    const healthRes = await fetch(`${base}/api/v6/health`)
    assert.equal(healthRes.status, 200)
    const healthJson = await healthRes.json()
    assert.equal(healthJson.ok, true)

    // 1. GET /api/v6/control-tower/overview
    const ovRes = await fetch(`${base}/api/v6/control-tower/overview`)
    assert.equal(ovRes.status, 200)
    const ovJson = await ovRes.json()
    assert.equal(ovJson.ok, true)
    assert.equal(ovJson.pulse.activeRuns, 1)
    assert.equal(ovJson.pulse.p1Count, 1)

    // 2. GET /api/v6/control-tower/runs
    const runsRes = await fetch(`${base}/api/v6/control-tower/runs`)
    assert.equal(runsRes.status, 200)
    const runsJson = await runsRes.json()
    assert.equal(runsJson.ok, true)
    assert.equal(runsJson.runs.length, 1)
    const runId = runsJson.runs[0].id
    assert.equal(runId, 'ext-gemini-20261214-http01')

    // 3. POST /api/v6/control-tower/runs/:id/tear
    const tearRes = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(runId)}/tear`, {
      method: 'POST',
    })
    assert.equal(tearRes.status, 200)
    const tearJson = await tearRes.json()
    assert.equal(tearJson.ok, true)
    assert.equal(tearJson.archived, true)

    const afterTearRes = await fetch(`${base}/api/v6/control-tower/runs`)
    const afterTearJson = await afterTearRes.json()
    assert.equal(afterTearJson.runs.length, 0)
    assert.equal(afterTearJson.archivedCount, 1)

    const withArchRes = await fetch(`${base}/api/v6/control-tower/runs?includeArchived=1`)
    const withArchJson = await withArchRes.json()
    assert.equal(withArchJson.runs.length, 1)
    assert.equal(withArchJson.runs[0].archived, true)

    // 4. POST /api/v6/control-tower/runs/:id/restore
    const restoreRes = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(runId)}/restore`, {
      method: 'POST',
    })
    assert.equal(restoreRes.status, 200)
    const restoreJson = await restoreRes.json()
    assert.equal(restoreJson.ok, true)
    assert.equal(restoreJson.archived, false)

    const afterRestoreRes = await fetch(`${base}/api/v6/control-tower/runs`)
    const afterRestoreJson = await afterRestoreRes.json()
    assert.equal(afterRestoreJson.runs.length, 1)

    // 5. POST /api/v6/jump
    const jumpRes = await fetch(`${base}/api/v6/jump`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'DSH',
        workspaceId: '02',
        externalSid: 'dsh-http-sid',
      }),
    })
    assert.equal(jumpRes.status, 200)
    const jumpJson = await jumpRes.json()
    assert.equal(jumpJson.ok, true)
    assert.equal(jumpJson.agent, 'DSH')
    assert.equal(jumpCalls.length, 1)
    assert.equal(jumpCalls[0].cmd, 'osascript')
    assert.ok(jumpCalls[0].args[1].includes('02-raya-control-tower'))
    assert.ok(jumpCalls[0].args[1].includes('dsh --resume'))
  } finally {
    await app.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower: 同源主题聚合长小票与就近原则（runs 按 updatedAt 降序、queues 保持 P0/P1/P2 分组）', () => {
  const tmp = makeTmpDir()
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const registry = makeMockRegistry(docsRoot)
    const ws02Path = registry.listWorkspaces()[0].path

    // 1. 同工作区 + 同日 + 命中同一主题桶 (raya4-dev) 的 2 条 Source B 任务 -> 应聚合为 1 张长小票
    fs.writeFileSync(
      path.join(geminiDir, '20261214-r4a.json'),
      JSON.stringify({
        task_id: '20261214-r4a',
        dir: path.join(ws02Path, '02-work', 'raya'),
        status: 'done',
        conv_title: 'Raya 4.0 控制塔后端联调',
        created_at: '2026-12-14T08:00:00.000Z',
        updated_at: '2026-12-14T08:15:00.000Z',
        finished_at: '2026-12-14T08:15:00.000Z',
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(geminiDir, '20261214-r4b.json'),
      JSON.stringify({
        task_id: '20261214-r4b',
        dir: path.join(ws02Path, '02-work', 'raya'),
        status: 'done',
        conv_title: 'Raya 4.1.1 控制塔前端总览修复',
        created_at: '2026-12-14T09:00:00.000Z',
        updated_at: '2026-12-14T09:30:00.000Z',
        finished_at: '2026-12-14T09:30:00.000Z',
      }),
      'utf8',
    )

    // 2. 另一条较早的 P0 报错任务（Source B failed）与一条更新的 P2 进行中任务（无主题命中，保持单票）
    fs.writeFileSync(
      path.join(geminiDir, '20261214-oldp0.json'),
      JSON.stringify({
        task_id: '20261214-oldp0',
        dir: ws02Path,
        status: 'failed',
        conv_title: '旧的独立报错任务',
        error: 'mock timeout',
        created_at: '2026-12-14T07:00:00.000Z',
        updated_at: '2026-12-14T07:10:00.000Z',
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(geminiDir, '20261214-newp2.json'),
      JSON.stringify({
        task_id: '20261214-newp2',
        dir: ws02Path,
        status: 'running',
        conv_title: '最新的独立执行任务',
        created_at: '2026-12-14T11:00:00.000Z',
        updated_at: '2026-12-14T11:20:00.000Z',
      }),
      'utf8',
    )

    const ct = new ControlTower({ store, registry, geminiTasksDir: geminiDir, stateFilePath: stateFile })
    const res = ct.listRuns({ workspaceId: '02' })

    // 应为 3 张票：1 张聚合长小票 + 1 张 oldp0 + 1 张 newp2
    assert.equal(res.runs.length, 3)

    const grouped = res.runs.find((r) => r.id.startsWith('ext-group-'))
    assert.ok(grouped, '同日同主题的 2 条 Source B 任务应合并为 1 张长小票')
    assert.equal(grouped.nodes.length, 4, '聚合长小票应包含 origin + 2 条任务节点 + merge 共 4 个节点')

    // 就近原则：runs 严格按 updatedAt 降序（最新的 P2 排在第 0 位，聚合长票第 1 位，最旧的 P0 排在第 2 位）
    assert.equal(res.runs[0].id, 'ext-gemini-20261214-newp2')
    assert.equal(res.runs[1].id, grouped.id)
    assert.equal(res.runs[2].id, 'ext-gemini-20261214-oldp0')

    // HUD 队列仍保持 P0 / P1 / P2 分组
    assert.equal(res.queues.p0.length, 1)
    assert.equal(res.queues.p0[0].id, 'ext-gemini-20261214-oldp0')
    assert.equal(res.queues.p1.length, 1)
    assert.equal(res.queues.p1[0].id, grouped.id)
    assert.equal(res.queues.p2.length, 1)
    assert.equal(res.queues.p2[0].id, 'ext-gemini-20261214-newp2')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower: 历史已恢复报错不标红，末尾未恢复报错仍保持 P0/err', () => {
  const tmp = makeTmpDir()
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const registry = makeMockRegistry(docsRoot)
    const ws02Path = registry.listWorkspaces()[0].path
    const ws03Path = registry.listWorkspaces()[1].path

    // 场景 A（工作区 02）：早期 Gemini 报错 + 后续同主题 Gemini 成功与进行中 -> 不应标红也不应为 P0
    fs.writeFileSync(
      path.join(geminiDir, '20261214-rec1.json'),
      JSON.stringify({
        task_id: '20261214-rec1',
        dir: path.join(ws02Path, '02-work', 'raya'),
        status: 'failed',
        conv_title: 'Raya 4.1 控制塔早期构建报错',
        error: 'early timeout',
        created_at: '2026-12-14T08:00:00.000Z',
        updated_at: '2026-12-14T08:05:00.000Z',
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(geminiDir, '20261214-rec2.json'),
      JSON.stringify({
        task_id: '20261214-rec2',
        dir: path.join(ws02Path, '02-work', 'raya'),
        status: 'done',
        conv_title: 'Raya 4.1 控制塔修复通过',
        created_at: '2026-12-14T09:00:00.000Z',
        updated_at: '2026-12-14T09:15:00.000Z',
        finished_at: '2026-12-14T09:15:00.000Z',
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(geminiDir, '20261214-rec3.json'),
      JSON.stringify({
        task_id: '20261214-rec3',
        dir: path.join(ws02Path, '02-work', 'raya'),
        status: 'running',
        conv_title: 'Raya 4.1.5 控制塔实机验证中',
        created_at: '2026-12-14T10:00:00.000Z',
        updated_at: '2026-12-14T10:05:00.000Z',
      }),
      'utf8',
    )

    // 场景 B（工作区 03）：早期成功 + 末尾报错未恢复 -> 仍必须保持 tone === 'err' 且 priority === 'P0'
    fs.writeFileSync(
      path.join(geminiDir, '20261214-unrec1.json'),
      JSON.stringify({
        task_id: '20261214-unrec1',
        dir: ws03Path,
        status: 'done',
        conv_title: 'LLMWiki 知识图谱巡检第 1 轮',
        created_at: '2026-12-14T08:00:00.000Z',
        updated_at: '2026-12-14T08:10:00.000Z',
        finished_at: '2026-12-14T08:10:00.000Z',
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(geminiDir, '20261214-unrec2.json'),
      JSON.stringify({
        task_id: '20261214-unrec2',
        dir: ws03Path,
        status: 'failed',
        conv_title: 'LLMWiki 知识图谱巡检第 2 轮失败',
        error: 'write lock failed',
        created_at: '2026-12-14T09:00:00.000Z',
        updated_at: '2026-12-14T09:10:00.000Z',
      }),
      'utf8',
    )

    const ct = new ControlTower({ store, registry, geminiTasksDir: geminiDir, stateFilePath: stateFile })

    const ws02Runs = ct.listRuns({ workspaceId: '02' }).runs
    assert.equal(ws02Runs.length, 1)
    assert.notEqual(ws02Runs[0].tone, 'err', '已被后续节点恢复的历史报错不应标红')
    assert.notEqual(ws02Runs[0].priority, 'P0', '已被恢复的历史报错不应置顶为 P0')
    assert.equal(ws02Runs[0].tone, 'run')
    assert.equal(ws02Runs[0].priority, 'P2')
    assert.equal(ws02Runs[0].statusLabel, '1 进行中')

    const ws03Runs = ct.listRuns({ workspaceId: '03' }).runs
    assert.equal(ws03Runs.length, 1)
    assert.equal(ws03Runs[0].tone, 'err', '末尾未恢复报错仍应标红')
    assert.equal(ws03Runs[0].priority, 'P0', '末尾未恢复报错仍应为 P0')
    assert.equal(ws03Runs[0].statusLabel, '1 报错')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

})

test('ControlTower: 已自愈报错节点携带恢复元数据且 DSH QA 签收节点自动合并进对应聚合长小票', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raya-ct-rec-qa-'))
  try {
    const ws02Path = path.join(tmpDir, '02-raya-control-tower')
    const tasksDir = path.join(tmpDir, 'tasks')
    const stateFile = path.join(tmpDir, 'archived.json')
    const qaNodesFile = path.join(tmpDir, 'control-tower-qa-nodes.jsonl')
    fs.mkdirSync(ws02Path, { recursive: true })
    fs.mkdirSync(tasksDir, { recursive: true })

    // 1. 同工作区 + 同日 + 同主题 (raya4-dev)：第 1 轮失败，第 2 轮完成恢复
    fs.writeFileSync(
      path.join(tasksDir, '20261214-qa-r1.json'),
      JSON.stringify({
        task_id: '20261214-qa-r1',
        dir: ws02Path,
        status: 'failed',
        conv_title: 'Raya 4.1.6 第一轮瞬时超时',
        error: 'transient timeout',
        created_at: '2026-12-14T08:00:00.000Z',
        updated_at: '2026-12-14T08:05:00.000Z',
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(tasksDir, '20261214-qa-r2.json'),
      JSON.stringify({
        task_id: '20261214-qa-r2',
        dir: ws02Path,
        status: 'done',
        conv_title: 'Raya 4.1.6 第二轮完成交付',
        summary: '已完成 Raya 4.1.6 代码修复',
        created_at: '2026-12-14T08:10:00.000Z',
        updated_at: '2026-12-14T08:20:00.000Z',
      }),
      'utf8',
    )

    // 2. 独立未恢复报错任务
    fs.writeFileSync(
      path.join(tasksDir, '20261214-unrec-only.json'),
      JSON.stringify({
        task_id: '20261214-unrec-only',
        dir: ws02Path,
        status: 'failed',
        conv_title: '独立任务持续报错',
        error: 'fatal crash',
        created_at: '2026-12-14T09:00:00.000Z',
        updated_at: '2026-12-14T09:05:00.000Z',
      }),
      'utf8',
    )

    // 3. DSH QA 签收 JSONL（匹配 workspace 02 + 2026-12-14 + raya4-dev）
    const qaRecord = {
      id: 'dsh-qa-test-1',
      workspaceId: '02',
      themeKey: 'raya4-dev',
      dateKey: '2026-12-14',
      time: '2026-12-14T08:25:00.000Z',
      agent: 'DSH',
      status: 'done',
      title: 'DSH 独立 QA 签收',
      summary: '验收结论：PASS · 0 裸 hex · 单测全通过',
      files: ['02-work/raya/.qa-last-report.md'],
      externalSid: 'dsh-ext-001',
    }
    fs.writeFileSync(qaNodesFile, JSON.stringify(qaRecord) + '\n', 'utf8')

    const ct = new ControlTower({
      store: { listRuns: () => [] },
      registry: {
        listWorkspaces: () => [{ id: '02', name: '02-raya-control-tower', path: ws02Path }],
      },
      geminiTasksDir: tasksDir,
      stateFilePath: stateFile,
      qaNodesFilePath: qaNodesFile,
    })

    const snap = ct.listRuns({ workspaceId: '02' })
    const grouped = snap.runs.find((r) => r.id.startsWith('ext-group-02-') && r.id.endsWith('-raya4-dev'))
    assert.ok(grouped, 'expected grouped raya4-dev receipt')

    const failedNode = grouped.nodes.find((n) => n.status === 'failed')
    assert.ok(failedNode, 'expected historical failed node')
    assert.strictEqual(failedNode.recovered, true)
    assert.strictEqual(failedNode.recoveredBy, 'Gemini')
    assert.strictEqual(failedNode.recoveredAt, '2026-12-14T08:20:00.000Z')
    assert.strictEqual(failedNode.recoveryNote, '已由后续节点自动恢复')
    assert.strictEqual(grouped.priority, 'P1')

    const qaNode = grouped.nodes.find((n) => n.id === 'dsh-qa-test-1')
    assert.ok(qaNode, 'expected DSH QA node merged into grouped receipt')
    assert.strictEqual(qaNode.agent, 'DSH')
    assert.strictEqual(qaNode.status, 'done')
    assert.strictEqual(qaNode.title, 'DSH 独立 QA 签收')
    assert.deepStrictEqual(qaNode.files, ['02-work/raya/.qa-last-report.md'])
    assert.strictEqual(qaNode.externalSid, 'dsh-ext-001')

    const unrecRun = snap.runs.find((r) => r.id === 'ext-gemini-20261214-unrec-only')
    assert.ok(unrecRun, 'expected standalone unrecovered failed run')
    const unrecNode = unrecRun.nodes.find((n) => n.status === 'failed')
    assert.ok(unrecNode)
    assert.strictEqual(unrecNode.recovered, false)
    assert.strictEqual(unrecRun.priority, 'P0')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('ControlTower: 1 次 Gemini 下发裂成 TaskGraph + Source B 两张小票 -> 90s 同源跨源确定性归并 1 张并并入 externalSid/resultPath/错误详情', () => {
  const tmp = makeTmpDir('raya-ct-cross-source-')
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })
    fs.mkdirSync(path.join(docsRoot, '08-automation-kit'), { recursive: true })

    const store = new RayaStore(dataDir)
    const taskGraph = new TaskGraph({ db: store.db })
    const registry = {
      docsRoot,
      listWorkspaces: () => [
        { id: '02', name: '02-raya-control-tower', path: path.join(docsRoot, '02-raya-control-tower') },
        { id: '09', name: '08-automation-kit', path: path.join(docsRoot, '08-automation-kit') },
      ],
    }
    const ws09Path = path.join(docsRoot, '08-automation-kit')

    // 1. 模拟 POST /api/v6/control-tower/dispatch 为 Gemini 建出的 TaskGraph run（主小票，来源 A）
    const baseTs = Date.now()
    const tDispatch = new Date(baseTs - 60 * 1000).toISOString()
    const tResult = new Date(baseTs - 20 * 1000).toISOString()
    const taskId = 'ct-09-dispatch-gemini-1'
    taskGraph.submitPlan({
      workspaceId: '09',
      tasks: [
        {
          id: taskId,
          title: '伦理与企业责任',
          goal: 'input 更新了第二次、第三次、第四次、第五次的课件。任务要求：针对第四次和第五次写一页 Word 预习作业，并做剪贴画讲解视频。',
          assignee: 'Gemini',
        },
      ],
    })
    const dispatched = taskGraph.startOrDispatchRun({
      taskId,
      agent: 'Gemini',
      sessionRef: 'sess-09-internal-ref',
    })
    taskGraph.recordEvent({
      runId: dispatched.run.id,
      taskId,
      type: 'failed',
      summary: 'GeminiDock 退出码 13：未找到已挂载 $HOME/Documents/08-automation-kit 的空闲可复用会话',
      source: 'control-tower-lifecycle',
    })

    // 2. 同一次下发底层 gemini-app-run 落盘的 Source B 任务 JSON（同一时间窗 90s 内、同工作区 09）
    fs.writeFileSync(
      path.join(geminiDir, '20261215-gem-dupe.json'),
      JSON.stringify({
        task_id: '20261215-gem-dupe',
        dir: ws09Path,
        status: 'failed',
        title: '伦理与企业责任',
        prompt: 'input 更新了第二次、第三次、第四次、第五次的课件。',
        conv_id: 'sidebar.conversation.gem_dupe_01',
        result_path: path.join(ws09Path, '.gemini-task', '20261215-gem-dupe', 'result.md'),
        error:
          '未找到已挂载 $HOME/Documents/08-automation-kit 的空闲可复用会话（跳过忙碌/不匹配 4 个）。请先执行 gemini-app-run prepare-pool --dir $HOME/Documents/08-automation-kit',
        created_at: tDispatch,
        updated_at: tResult,
        finished_at: tResult,
      }),
      'utf8',
    )

    const ct = new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
    })

    const res = ct.listRuns({ workspaceId: '09' })

    // 只保留 1 张小票，且是 TaskGraph 那张（Source B 的 ext-gemini-* 不再独立出现）
    assert.equal(res.runs.length, 1, '1 次下发只能展示 1 张小票')
    const receipt = res.runs[0]
    assert.equal(receipt.id, dispatched.run.id, '主小票应保留 TaskGraph run 的 id')
    assert.equal(
      res.runs.some((r) => r.id.startsWith('ext-gemini-')),
      false,
      'Source B 的 ext-gemini-* 应被归并且不再单独成票',
    )

    // origin 节点不重复，Gemini 执行分支只有 1 条
    const originNodes = receipt.nodes.filter((n) => n.stepType === 'origin')
    assert.equal(originNodes.length, 1)
    const geminiNodes = receipt.nodes.filter(
      (n) => n.stepType !== 'origin' && n.agent === 'Gemini',
    )
    assert.equal(geminiNodes.length, 1, '不得因归并多裂出一条 Gemini 分支节点')
    const gemNode = geminiNodes[0]

    // Source B 的 externalSid / resultPath(files) / 错误详情并入该张小票
    assert.equal(gemNode.externalSid, 'sidebar.conversation.gem_dupe_01')
    assert.equal(gemNode.jumpLabel, '打开原会话')
    assert.ok(
      gemNode.files.includes(path.join(ws09Path, '.gemini-task', '20261215-gem-dupe', 'result.md')),
      'Source B 的 result_path 应并入节点 files',
    )
    assert.ok(
      String(gemNode.errorReason || '').includes('空闲可复用会话'),
      '错误详情应合并保留',
    )
    assert.equal(receipt.priority, 'P0')
    assert.equal(receipt.tone, 'err')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower: 指挥官收口铁律 — 多分支跨 Agent 小票全部完工后末尾节点必归属 Antigravity 且 stepType 为 merge', () => {
  const tmp = makeTmpDir('raya-ct-commander-close-')
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const taskGraph = new TaskGraph({ db: store.db })
    const registry = makeMockRegistry(docsRoot)

    // 1. 提交一个 2 分支跨 Agent DAG：Gemini 开发 -> DSH 独立 QA 验收
    taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [
        {
          id: 'ct-cmd-dev',
          title: 'Gemini 实现指挥官收口逻辑',
          goal: '在 control-tower.mjs 中落地多分支收口节点',
          assignee: 'Gemini',
        },
        {
          id: 'ct-cmd-qa',
          title: 'DSH 独立 QA 回归验收',
          goal: '验证多分支小票收口节点归属 Antigravity',
          assignee: 'DSH',
          dependsOn: ['ct-cmd-dev'],
        },
      ],
    })

    // 2. Gemini 分支先完工，DSH 分支仍在执行中 -> 此时不应提前生成指挥官收口节点
    const devRun = taskGraph.startOrDispatchRun({ taskId: 'ct-cmd-dev', agent: 'Gemini', sessionRef: 'sess-gem-1' })
    taskGraph.recordEvent({
      runId: devRun.run.id,
      taskId: 'ct-cmd-dev',
      type: 'delivered',
      summary: '已完成 control-tower.mjs 改动',
      artifacts: ['02-work/raya/src/control-tower.mjs'],
      source: 'test',
    })

    const qaRun = taskGraph.startOrDispatchRun({ taskId: 'ct-cmd-qa', agent: 'DSH', sessionRef: 'sess-dsh-1' })
    taskGraph.recordEvent({
      runId: qaRun.run.id,
      taskId: 'ct-cmd-qa',
      type: 'started',
      summary: 'DSH 正在执行回归测试',
      source: 'test',
    })

    const ct = new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
    })

    const midRes = ct.listRuns({ workspaceId: '02' })
    assert.equal(midRes.runs.length, 1)
    const midLastNode = midRes.runs[0].nodes[midRes.runs[0].nodes.length - 1]
    assert.notEqual(midLastNode.stepType, 'merge', '仍有子分支运行中时不得提前追加指挥官收口节点')

    // 3. DSH 分支完工进入终态 -> 末尾必须自动追加归属 Antigravity 的 merge 收口节点
    taskGraph.recordEvent({
      runId: qaRun.run.id,
      taskId: 'ct-cmd-qa',
      type: 'delivered',
      summary: '回归测试全部通过',
      artifacts: ['02-work/raya/tests/raya4-control-tower.test.mjs'],
      source: 'test',
    })

    const finalRes = ct.listRuns({ workspaceId: '02' })
    assert.equal(finalRes.runs.length, 1)
    const receipt = finalRes.runs[0]
    assert.equal(receipt.nodes[0].stepType, 'origin')
    assert.equal(receipt.nodes[0].agent, 'Antigravity')

    const lastNode = receipt.nodes[receipt.nodes.length - 1]
    assert.equal(lastNode.stepType, 'merge', '最后一个节点 stepType 必为 merge')
    assert.equal(lastNode.agent, 'Antigravity', '最后一个节点 agent 必归属发起人 Antigravity')
    assert.equal(lastNode.id, `${receipt.id}:commander-close`)
    assert.equal(lastNode.status, 'done')
    assert.equal(lastNode.title, '指挥官收口 · 全景合拢交付')
    assert.ok(lastNode.summary.includes('全部汇回发起人闭环'))
    assert.ok(lastNode.files.includes('02-work/raya/src/control-tower.mjs'))
    assert.ok(lastNode.files.includes('02-work/raya/tests/raya4-control-tower.test.mjs'))

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

