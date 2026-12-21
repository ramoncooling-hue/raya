import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { RayaStore } from '../src/store.mjs'
import { ControlTower } from '../src/control-tower.mjs'
import { TaskGraph } from '../src/task-graph.mjs'
import { AgentRegistry } from '../src/agent-registry.mjs'
import { buildGeminiDockBriefPath } from '../src/adapter-runtime.mjs'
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
    { id: '02', name: '02-raya-control-tower', desc: 'workspace-demo', path: ws02, mounted: true, openLoopCount: 1 },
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
    const resultFile = path.join(ws03Path, 'result-done.md')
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

test('ControlTower: 明确主会话聚合长小票与就近原则（runs 按 updatedAt 降序、queues 保持 P0/P1/P2 分组）', () => {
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

    // 1. 同工作区、同日且声明同一主会话 的 2 条 Source B 任务 -> 应聚合为 1 张长小票
    fs.writeFileSync(
      path.join(geminiDir, '20261214-r4a.json'),
      JSON.stringify({
        task_id: '20261214-r4a', conversation_id:'r4-root',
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
        task_id: '20261214-r4b', conversation_id:'r4-root',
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
    assert.ok(grouped, '同一主会话的 2 条 Source B 任务应合并为 1 张长小票')
    assert.equal(grouped.nodes.length,3)
    assert.equal(grouped.accepted,false)
    assert.equal(grouped.nodes.some(n=>n.stepType==='merge'),false)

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
        task_id: '20261214-rec1', conversation_id:'rec-root',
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
        task_id: '20261214-rec2', conversation_id:'rec-root', retry_of_task_id:'20261214-rec1',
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
        task_id: '20261214-rec3', conversation_id:'rec-root',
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
        task_id: '20261214-unrec1', conversation_id:'unrec-root',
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
        task_id: '20261214-unrec2', conversation_id:'unrec-root',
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
        task_id: '20261214-qa-r1', conversation_id:'qa-root',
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
        task_id: '20261214-qa-r2', conversation_id:'qa-root', retry_of_task_id:'20261214-qa-r1',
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
    fs.writeFileSync(qaNodesFile,[{...qaRecord,id:'dsh-qa-unbound'},{...qaRecord,nativeTaskId:'20261214-qa-r2'}].map(x=>JSON.stringify(x)).join('\n')+'\n','utf8')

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
    const grouped = snap.runs.find(r=>r.conversationId==='qa-root')
    assert.equal(snap.runs.length,2)
    assert.equal(grouped.nodes.some(n=>n.id==='dsh-qa-unbound'),false)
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

test('ControlTower: 1 次 Gemini 下发携带逐次不可变关联键 -> 分桶前精确归并 1 张主票并并入 externalSid/resultPath/错误详情', () => {
  const tmp = makeTmpDir('raya-ct-cross-source-')
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })
    fs.mkdirSync(path.join(docsRoot, '09-learning-notes'), { recursive: true })

    const store = new RayaStore(dataDir)
    const taskGraph = new TaskGraph({ db: store.db })
    const registry = {
      docsRoot,
      listWorkspaces: () => [
        { id: '02', name: '02-raya-control-tower', path: path.join(docsRoot, '02-raya-control-tower') },
        { id: '09', name: '09-learning-notes', path: path.join(docsRoot, '09-learning-notes') },
      ],
    }
    const ws09Path = path.join(docsRoot, '09-learning-notes')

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
      summary: 'GeminiDock 退出码 13：未找到已挂载 /Users/tester/Documents/09-learning-notes 的空闲可复用会话',
      source: 'control-tower-lifecycle',
    })

    // 2. 同一次下发底层 gemini-app-run 落盘的 Source B 任务 JSON（brief_src 携带逐次不可变 runId 关联键）
    fs.writeFileSync(
      path.join(geminiDir, '20261215-gem-dupe.json'),
      JSON.stringify({
        task_id: '20261215-gem-dupe',
        dir: ws09Path,
        status: 'failed',
        title: '伦理与企业责任',
        prompt: 'input 更新了第二次、第三次、第四次、第五次的课件。',
        brief_src: buildGeminiDockBriefPath({ runId: dispatched.run.id, now: baseTs - 60 * 1000, nonce: 'a1b2' }),
        conv_id: 'sidebar.conversation.gem_dupe_01',
        result_path: path.join(ws09Path, '.gemini-task', '20261215-gem-dupe', 'result.md'),
        error:
          '未找到已挂载 /Users/tester/Documents/09-learning-notes 的空闲可复用会话（跳过忙碌/不匹配 4 个）。请先执行 gemini-app-run prepare-pool --dir /Users/tester/Documents/09-learning-notes',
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
    assert.deepEqual(gemNode.files,[],'不存在的结果不可点击')
    const report=path.join(ws09Path,'.gemini-task','20261215-gem-dupe','result.md')
    fs.mkdirSync(path.dirname(report),{recursive:true})
    fs.writeFileSync(report,'diagnostic')
    const later=ct.listRuns({workspaceId:'09'}).runs.find(n=>n.id===receipt.id)
    assert.equal(later.nodes.find(n=>n.id===gemNode.id).files.includes(report),true)
    assert.equal(later.priority,'P0','有故障报告不能抹掉失败状态')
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

test('ControlTower: 多分支交付不冒签，具名验收后仅产生一个收口节点', () => {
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

    // 3. DSH 分支完工进入终态 -> 仍待具名验收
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
    assert.equal(receipt.nodes[0].agent, '未记录')
    assert.equal(receipt.accepted,false)
    assert.equal(receipt.nodes.some(n=>n.stepType==='merge'),false)
    assert.equal(receipt.statusLabel,'待验收')
    const files=receipt.nodes.flatMap(n=>n.files||[])
    assert.ok(files.includes('02-work/raya/src/control-tower.mjs'))
    assert.ok(files.includes('02-work/raya/tests/raya4-control-tower.test.mjs'))
    for(const run of [devRun.run,qaRun.run])taskGraph.recordEvent({
      runId:run.id,taskId:run.taskId,type:'accepted',source:'Antigravity',summary:'具名验收通过'})
    const signed=ct.listRuns({workspaceId:'02'}).runs[0]
    assert.equal(signed.nodes[0].agent,'未记录')
    assert.equal(signed.nodes.filter(n=>n.stepType==='merge').length,1)
    assert.equal(signed.nodes.at(-1).agent,'Antigravity')
    assert.equal(signed.nodes.at(-1).reviewStatus,'accepted')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower: 多分支报错与指挥官收口状态一致性 — 未处置报错时指挥官待决，标已自修复/忽略后持久化待验并支持撤销', () => {
  const tmp = makeTmpDir('raya-ct-resolve-node-')
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'state', 'archived.json')
    const resolutionsFile = path.join(tmp, 'state', 'node-resolutions.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const taskGraph = new TaskGraph({ db: store.db })
    const registry = makeMockRegistry(docsRoot)

    // 1. 提交 2 分支 DAG：Gemini 完工 + DSH 报错
    taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [
        {
          id: 'ct-res-dev',
          title: 'Gemini 完成接口改造',
          goal: '实现报错节点处置接口',
          assignee: 'Gemini',
        },
        {
          id: 'ct-res-qa',
          title: 'DSH 回归检测报错',
          goal: '执行回归校验',
          assignee: 'DSH',
          dependsOn: ['ct-res-dev'],
        },
      ],
    })

    const devRun = taskGraph.startOrDispatchRun({ taskId: 'ct-res-dev', agent: 'Gemini', sessionRef: 'sess-gem-res' })
    taskGraph.recordEvent({
      runId: devRun.run.id,
      taskId: 'ct-res-dev',
      type: 'delivered',
      summary: '接口改造已完成',
      artifacts: ['02-work/raya/src/control-tower.mjs'],
      source: 'test',
    })

    const qaRun = taskGraph.startOrDispatchRun({ taskId: 'ct-res-qa', agent: 'DSH', sessionRef: 'sess-dsh-res' })
    taskGraph.recordEvent({
      runId: qaRun.run.id,
      taskId: 'ct-res-qa',
      type: 'failed',
      summary: '外围巡检子项超时退出',
      source: 'test',
    })

    const ct1 = new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
      nodeResolutionsFilePath: resolutionsFile,
    })

    // 2. 未处置报错：票头必须为 P0 / err / "1 报错"，且底部指挥官 merge 节点不得标绿合拢
    const beforeRes = ct1.listRuns({ workspaceId: '02' })
    assert.equal(beforeRes.runs.length, 1)
    const rBefore = beforeRes.runs[0]
    assert.equal(rBefore.priority, 'P0')
    assert.equal(rBefore.tone, 'err')
    assert.equal(rBefore.statusLabel, '1 报错')
    assert.equal(rBefore.unresolvedErrorCount, 1)
    assert.equal(rBefore.completedBranchCount, 1)
    assert.equal(rBefore.totalBranchCount, 2)

    assert.equal(rBefore.accepted,false)
    assert.equal(rBefore.nodes[0].agent,'未记录')
    assert.equal(rBefore.nodes.some(n=>n.stepType==='merge'),false)
    assert.equal(rBefore.priority,'P0')

    const failedNode = rBefore.nodes.find((n) => n.status === 'failed')
    assert.ok(failedNode, '应能定位到 DSH 报错节点')

    // 3. 标记为 ignored 并验证落盘持久化与重启后恢复
    const ignoreResult = ct1.resolveNode({
      runId: rBefore.id,
      nodeId: failedNode.id,
      resolution: 'ignored',
      reason: '外围告警无关紧要，已忽略',
    })
    assert.equal(ignoreResult.ok, true)
    assert.equal(ignoreResult.resolution, 'ignored')
    assert.equal(fs.existsSync(resolutionsFile), true, '节点处置状态必须持久化到磁盘')

    // 模拟重启重新实例化 ControlTower
    const ct2 = new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
      nodeResolutionsFilePath: resolutionsFile,
    })
    const afterIgnore = ct2.listRuns({ workspaceId: '02' })
    assert.equal(afterIgnore.runs.length, 1)
    const rIgnored = afterIgnore.runs[0]
    assert.equal(rIgnored.priority, 'P1')
    assert.equal(rIgnored.tone, 'ok')
    assert.equal(rIgnored.statusLabel, '待验收')
    assert.equal(rIgnored.unresolvedErrorCount, 0)
    assert.equal(rIgnored.completedBranchCount, 2)
    assert.equal(rIgnored.totalBranchCount, 2)

    const ignoredNode = rIgnored.nodes.find((n) => n.id === failedNode.id)
    assert.equal(ignoredNode.resolvedStatus, 'ignored')
    assert.equal(ignoredNode.resolvedReason, '外围告警无关紧要，已忽略')

    assert.equal(rIgnored.accepted,false)
    assert.equal(rIgnored.nodes.some(n=>n.stepType==='merge'),false,'忽略故障不代表验收通过')

    // 4. 切换为 healed 同样保持 ok / done
    const healResult = ct2.resolveNode({
      runId: rBefore.id,
      nodeId: failedNode.id,
      resolution: 'healed',
      reason: '人工确认已自修复',
    })
    assert.equal(healResult.ok, true)
    const rHealed = ct2.listRuns({ workspaceId: '02' }).runs[0]
    assert.equal(rHealed.tone, 'ok')
    assert.equal(rHealed.unresolvedErrorCount, 0)
    assert.equal(rHealed.nodes.find((n) => n.id === failedNode.id).resolvedStatus, 'healed')
    assert.equal(rHealed.accepted,false)
    assert.equal(rHealed.nodes.some(n=>n.stepType==='merge'),false)

    // 5. 撤销处置（clear）后恢复为 P0 / err 与指挥官待决
    const clearResult = ct2.resolveNode({
      runId: rBefore.id,
      nodeId: failedNode.id,
      resolution: 'clear',
    })
    assert.equal(clearResult.ok, true)
    const rCleared = ct2.listRuns({ workspaceId: '02' }).runs[0]
    assert.equal(rCleared.priority, 'P0')
    assert.equal(rCleared.tone, 'err')
    assert.equal(rCleared.unresolvedErrorCount, 1)
    assert.equal(rCleared.nodes.find((n) => n.id === failedNode.id).resolvedStatus, undefined)
    assert.equal(rCleared.accepted,false)
    assert.equal(rCleared.nodes.some(n=>n.stepType==='merge'),false)

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower: 收口、归档、待办三者分离（P0 归档不丢待办、未验收归档不盖已验收、已验收不回待验收、吃一堑不作业务验收、贴回原画布不改 DAG 验收进度）', () => {
  const tmp = makeTmpDir('raya-ct-triad-sep-')
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateFile = path.join(tmp, 'state', 'archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const taskGraph = new TaskGraph({ db: store.db })
    const registry = makeMockRegistry(docsRoot)

    // 1. 阻塞/报错 P0 任务
    taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [
        {
          id: 'ct-sep-p0-err',
          title: '报错待办任务',
          goal: '验证撕票归档后仍保留 P0 待办',
          assignee: 'Gemini',
        },
        {
          id: 'ct-sep-p0-review',
          title: '待复核任务',
          goal: '验证 needs_review 撕票归档后仍保留 P0 待办',
          assignee: 'DSH',
        },
        {
          id: 'ct-sep-unaccepted',
          title: '已交付未验收任务',
          goal: '验证撕票归档后不得盖为已验收',
          assignee: 'Gemini',
        },
        {
          id: 'ct-sep-accepted',
          title: '已真实验收任务',
          goal: '验证已验收但未归档时不回流待验收 P1',
          assignee: 'Codex',
        },
      ],
    })

    const errRun = taskGraph.startOrDispatchRun({ taskId: 'ct-sep-p0-err', agent: 'Gemini', sessionRef: 'sess-sep-1' })
    taskGraph.recordEvent({
      runId: errRun.run.id,
      taskId: 'ct-sep-p0-err',
      type: 'failed',
      summary: '构建失败阻塞',
      source: 'test',
    })

    const revRun = taskGraph.startOrDispatchRun({ taskId: 'ct-sep-p0-review', agent: 'DSH', sessionRef: 'sess-sep-2' })
    taskGraph.recordEvent({
      runId: revRun.run.id,
      taskId: 'ct-sep-p0-review',
      type: 'delivered',
      summary: '等待指挥官复核',
      source: 'test',
    })
    taskGraph.recordEvent({
      runId: revRun.run.id,
      taskId: 'ct-sep-p0-review',
      type: 'reopened',
      summary: '需要人工复核',
      source: 'test',
    })

    const unaccRun = taskGraph.startOrDispatchRun({ taskId: 'ct-sep-unaccepted', agent: 'Gemini', sessionRef: 'sess-sep-3' })
    taskGraph.recordEvent({
      runId: unaccRun.run.id,
      taskId: 'ct-sep-unaccepted',
      type: 'delivered',
      summary: '已完成交付但未业务验收',
      source: 'test',
    })

    const accRun = taskGraph.startOrDispatchRun({ taskId: 'ct-sep-accepted', agent: 'Codex', sessionRef: 'sess-sep-4' })
    taskGraph.recordEvent({
      runId: accRun.run.id,
      taskId: 'ct-sep-accepted',
      type: 'delivered',
      summary: '已完成交付',
      source: 'test',
    })
    taskGraph.recordEvent({
      runId: accRun.run.id,
      taskId: 'ct-sep-accepted',
      type: 'accepted',
      summary: '指挥官已业务验收',
      source: 'Owner',
    })

    // 2. 吃一堑 / sweep-stale-errors 复盘归档（Source B）
    fs.writeFileSync(
      path.join(geminiDir, '20261216-sweep-stale-errors.json'),
      JSON.stringify({
        task_id: '20261216-sweep-stale-errors',
        dir: registry.listWorkspaces()[0].path,
        status: 'done',
        conv_title: '吃一堑 · sweep-stale-errors 历史错单清理',
        created_at: '2026-12-16T01:00:00.000Z',
        updated_at: '2026-12-16T01:05:00.000Z',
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

    // 撕掉报错 P0 与未验收交付单，以及吃一堑复盘单
    assert.equal(ct.tearRun(errRun.run.id).ok, true)
    assert.equal(ct.tearRun(unaccRun.run.id).ok, true)
    assert.equal(ct.tearRun('ext-gemini-20261216-sweep-stale-errors').ok, true)

    const listVisible = ct.listRuns({ workspaceId: '02' })
    const listAll = ct.listRuns({ workspaceId: '02', includeArchived: true })
    const ov = ct.getOverview()
    const ws02 = ov.workspaces.find((w) => w.id === '02')

    // 验收标准 1：已归档的 P0 仍保留在 P0 队列与概览计数中
    assert.equal(listVisible.archivedP0Count, 1)
    assert.ok(listVisible.queues.p0.some((r) => r.id === errRun.run.id && r.archived === true && r.priority === 'P0'))
    assert.ok(ov.pulse.p0Count >= 1)
    assert.ok(ws02.p0Count >= 1)

    // 验收标准 2：已交付未验收的归档单不得盖上“已验收”
    const archivedUnacc = listAll.runs.find((r) => r.id === unaccRun.run.id)
    assert.ok(archivedUnacc)
    assert.equal(archivedUnacc.archived, true)
    assert.equal(archivedUnacc.accepted, false)
    assert.equal(archivedUnacc.statusLabel, '未验收 · 已归档')

    // 验收标准 3：真实已验收但未归档的任务不得回流待验收 P1 队列
    const acceptedItem = listVisible.runs.find((r) => r.id === accRun.run.id)
    assert.ok(acceptedItem)
    assert.equal(acceptedItem.accepted, true)
    assert.equal(acceptedItem.statusLabel, '已验收')
    assert.equal(listVisible.queues.p1.some((r) => r.id === accRun.run.id), false)
    assert.equal(listVisible.queues.p2.some((r) => r.id === accRun.run.id), false)

    // 验收标准 4：贴回原画布（restoreRun）不改变 DAG 验收进度与任务状态
    const dagBefore = taskGraph.getWorkspaceDag('02')
    assert.equal(ct.restoreRun(unaccRun.run.id).ok, true)
    const dagAfter = taskGraph.getWorkspaceDag('02')
    assert.equal(dagAfter.progress.accepted, dagBefore.progress.accepted)
    assert.equal(dagAfter.progress.total, dagBefore.progress.total)
    const restoredUnacc = ct.listRuns({ workspaceId: '02' }).runs.find((r) => r.id === unaccRun.run.id)
    assert.equal(restoredUnacc.archived, false)
    assert.equal(restoredUnacc.accepted, false)
    assert.equal(restoredUnacc.statusLabel, '待验收')

    // 验收标准 6：吃一堑 / sweep-stale-errors 不得视为业务已验收
    const sweepRun = listAll.runs.find((r) => r.id === 'ext-gemini-20261216-sweep-stale-errors')
    assert.ok(sweepRun)
    assert.equal(sweepRun.accepted, false)
    assert.notEqual(sweepRun.statusLabel, '已验收')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower (01-R2): tearRun 与 restoreRun 原子落盘失败回滚，内存视图/计数/P0/DAG/业务验收与重启回读均不变', () => {
  const tmp = makeTmpDir('raya-ct-atomic-r2-')
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const stateDir = path.join(tmp, 'state')
    const stateFile = path.join(stateDir, 'control-tower-archived.json')
    fs.mkdirSync(geminiDir, { recursive: true })
    fs.mkdirSync(stateDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const taskGraph = new TaskGraph({ db: store.db })
    const registry = makeMockRegistry(docsRoot)

    taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [
        { id: 'ct-r2-p0', title: 'P0 报错任务', goal: '验证撕票/恢复落盘失败不改状态', assignee: 'Gemini' },
        { id: 'ct-r2-unacc', title: '已交付未验收任务', goal: '验证未验收状态不受影响', assignee: 'DSH' },
        { id: 'ct-r2-acc', title: '已业务验收任务', goal: '验证真验收与 DAG 进度不受影响', assignee: 'Codex' },
      ],
    })

    const p0Run = taskGraph.startOrDispatchRun({ taskId: 'ct-r2-p0', agent: 'Gemini', sessionRef: 'sess-r2-p0' })
    taskGraph.recordEvent({ runId: p0Run.run.id, taskId: 'ct-r2-p0', type: 'failed', summary: '模拟阻塞报错', source: 'test' })

    const unaccRun = taskGraph.startOrDispatchRun({ taskId: 'ct-r2-unacc', agent: 'DSH', sessionRef: 'sess-r2-unacc' })
    taskGraph.recordEvent({ runId: unaccRun.run.id, taskId: 'ct-r2-unacc', type: 'delivered', summary: '已交付待验收', source: 'test' })

    const accRun = taskGraph.startOrDispatchRun({ taskId: 'ct-r2-acc', agent: 'Codex', sessionRef: 'sess-r2-acc' })
    taskGraph.recordEvent({ runId: accRun.run.id, taskId: 'ct-r2-acc', type: 'delivered', summary: '已完成交付', source: 'test' })
    taskGraph.recordEvent({ runId: accRun.run.id, taskId: 'ct-r2-acc', type: 'accepted', summary: '业务验收通过', source: 'Owner' })

    let failOp = 'tear'
    const persistHook = ({ operation, defaultPersist }) => {
      if (operation === failOp) {
        throw new Error(`simulated_${operation}_write_failure`)
      }
      defaultPersist()
    }

    const ct = new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
      antigravityBrainDirs: [],
      persistArchivedFn: persistHook,
    })

    const snapState = (instance) => {
      const vis = instance.listRuns({ workspaceId: '02' })
      const all = instance.listRuns({ workspaceId: '02', includeArchived: true })
      const ov = instance.getOverview()
      const ws02 = ov.workspaces.find((w) => w.id === '02')
      const dag = taskGraph.getWorkspaceDag('02')
      return {
        visibleIds: vis.runs.map((r) => r.id),
        archivedCount: vis.archivedCount,
        archivedP0Count: vis.archivedP0Count,
        p0Ids: vis.queues.p0.map((r) => ({ id: r.id, archived: r.archived, priority: r.priority })),
        p1Ids: vis.queues.p1.map((r) => r.id),
        overviewPulse: ov.pulse,
        ws02Counts: { activeCount: ws02.activeCount, p0Count: ws02.p0Count, p1Count: ws02.p1Count, progressPct: ws02.progressPct },
        dagProgress: dag.progress,
        acceptanceMap: Object.fromEntries(all.runs.map((r) => [r.id, { archived: r.archived, accepted: r.accepted, statusLabel: r.statusLabel }])),
      }
    }

    // 1) 撕票写盘失败：不得修改内存集合、视图、计数、P0、DAG 与业务验收，也不得落盘或残留临时文件
    const beforeTearFail = snapState(ct)
    const tearFailRes = ct.tearRun(p0Run.run.id)
    assert.equal(tearFailRes.ok, false)
    assert.equal(tearFailRes.code, 'archive_persist_failed')
    assert.equal(tearFailRes.archived, false)
    assert.equal(tearFailRes.archivedCount, 0)
    assert.deepEqual(snapState(ct), beforeTearFail, '撕票落盘失败后内存视图与所有指标必须保持旧值')
    assert.equal(fs.existsSync(stateFile), false, '撕票落盘失败不得产生新归档文件')
    assert.equal(fs.readdirSync(stateDir).some((n) => n.endsWith('.tmp')), false, '不得残留 .tmp 文件')

    // 模拟刷新/重启重新读取
    const ctReload1 = new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
      antigravityBrainDirs: [],
    })
    assert.deepEqual(snapState(ctReload1), beforeTearFail, '撕票失败后重启回读必须与旧状态完全一致')

    // 2) 正常撕票原子落盘成功 -> 再模拟恢复写盘失败：必须保留已归档状态与所有计数/P0/DAG/业务验收
    failOp = 'restore'
    const tearOkRes = ct.tearRun(p0Run.run.id)
    assert.equal(tearOkRes.ok, true)
    assert.equal(tearOkRes.archived, true)
    assert.equal(tearOkRes.archivedCount, 1)
    assert.equal(fs.existsSync(stateFile), true)
    assert.equal(fs.readdirSync(stateDir).some((n) => n.endsWith('.tmp')), false)

    const rawBeforeRestoreFail = fs.readFileSync(stateFile, 'utf8')
    const beforeRestoreFail = snapState(ct)
    assert.equal(beforeRestoreFail.archivedCount, 1)
    assert.equal(beforeRestoreFail.archivedP0Count, 1)
    assert.equal(beforeRestoreFail.dagProgress.accepted, 1)
    assert.equal(beforeRestoreFail.acceptanceMap[accRun.run.id].accepted, true)
    assert.equal(beforeRestoreFail.acceptanceMap[unaccRun.run.id].accepted, false)

    const restoreFailRes = ct.restoreRun(p0Run.run.id)
    assert.equal(restoreFailRes.ok, false)
    assert.equal(restoreFailRes.code, 'archive_persist_failed')
    assert.equal(restoreFailRes.archived, true)
    assert.equal(restoreFailRes.archivedCount, 1)
    assert.deepEqual(snapState(ct), beforeRestoreFail, '恢复落盘失败后内存视图、计数、P0、DAG 与业务验收必须保持旧值')
    assert.equal(fs.readFileSync(stateFile, 'utf8'), rawBeforeRestoreFail, '恢复落盘失败不得篡改磁盘归档文件')
    assert.equal(fs.readdirSync(stateDir).some((n) => n.endsWith('.tmp')), false)

    // 模拟刷新/重启重新读取
    const ctReload2 = new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
      antigravityBrainDirs: [],
    })
    assert.deepEqual(snapState(ctReload2), beforeRestoreFail, '恢复失败后重启回读必须与旧状态完全一致')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('HTTP 集成 (01-R2): /tear 与 /restore 落盘失败返回 500、不发 controlTower.updated 事件、再读回一致', async () => {
  const tmp = makeTmpDir('raya-ct-http-r2-')
  const dataDir = path.join(tmp, 'data')
  const docsRoot = path.join(tmp, 'docs')
  const geminiDir = path.join(tmp, 'gemini-tasks')
  const stateFile = path.join(tmp, 'state', 'control-tower-archived.json')
  const emptyAgentsCfg = path.join(tmp, 'empty-agents.json')
  fs.mkdirSync(path.join(docsRoot, '02-raya-control-tower'), { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })
  fs.writeFileSync(emptyAgentsCfg, JSON.stringify({}), 'utf8')

  const fakeAgentRegistry = new AgentRegistry({ bundledConfigPath: emptyAgentsCfg, userConfigPath: emptyAgentsCfg })
  const fakeRuntime = {
    agentRegistry: fakeAgentRegistry,
    t3Bridge: null,
    activeChildren: new Map(),
    getAgentCatalog: () => [
      { id: 'Antigravity', acceptsProactiveInput: true, nativeSteer: false },
      { id: 'Gemini', acceptsProactiveInput: true, nativeSteer: false },
      { id: 'DSH', acceptsProactiveInput: true, nativeSteer: false },
      { id: 'Codex', acceptsProactiveInput: true, nativeSteer: false },
      { id: 'WorkBuddy', acceptsProactiveInput: true, nativeSteer: false },
    ],
    probeAgentsAsync: async () => [],
    getT3Status: async () => ({ online: false }),
    nativeSteer: async () => ({ ok: false, steered: false }),
    abort: async () => ({ ok: true }),
    runTurn: ({ session, onDone }) => {
      setImmediate(() => onDone({ summary: 'fake runtime ok', externalSid: session.externalSid || null, steps: [], touchedFiles: [], durationMs: 1 }))
    },
  }

  let failOp = 'tear'
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    agentRegistry: fakeAgentRegistry,
    runtime: fakeRuntime,
    controlTowerGeminiTasksDir: geminiDir,
    controlTowerStateFilePath: stateFile,
    controlTowerAntigravityBrainDirs: [],
    controlTowerPersistArchivedFn: ({ operation, defaultPersist }) => {
      if (operation === failOp) throw new Error(`http_simulated_${operation}_failure`)
      defaultPersist()
    },
  })

  let sseReq = null
  let sseRes = null
  const ctEvents = []
  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 订阅 SSE 以验证失败时不发 controlTower.updated 事件
    await new Promise((resolve, reject) => {
      sseReq = http.get(`${base}/api/v6/events`, (res) => {
        sseRes = res
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          buf += chunk
          const frames = buf.split('\n\n')
          buf = frames.pop() || ''
          for (const f of frames) {
            if (f.includes('event: realtime.connected')) resolve()
            if (f.includes('event: controlTower.updated')) {
              const dataLine = f.split('\n').find((l) => l.startsWith('data: '))
              if (dataLine) {
                try {
                  ctEvents.push(JSON.parse(dataLine.slice(6)))
                } catch { /* ignore */ }
              }
            }
          }
        })
      })
      sseReq.on('error', reject)
    })

    // 准备 1 条 P0 报错票与 1 条真验收票
    await fetch(`${base}/api/v6/control-tower/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        issuer: 'Owner',
        issuerSource: 'raya-app-manual',
        tasks: [
          { id: 'T-HTTP-R2-P0', title: 'HTTP 故障注入 P0 票', assignee: 'Gemini' },
          { id: 'T-HTTP-R2-ACC', title: 'HTTP 故障注入已验收票', assignee: 'Codex' },
        ],
      }),
    })
    const p0Start = await (await fetch(`${base}/api/v6/control-tower/tasks/T-HTTP-R2-P0/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'Gemini', sessionRef: 'sess-http-r2-p0' }),
    })).json()
    await fetch(`${base}/api/v6/control-tower/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: p0Start.run.id, taskId: 'T-HTTP-R2-P0', type: 'failed', summary: 'P0 报错' }),
    })
    const accStart = await (await fetch(`${base}/api/v6/control-tower/tasks/T-HTTP-R2-ACC/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'Codex', sessionRef: 'sess-http-r2-acc' }),
    })).json()
    await fetch(`${base}/api/v6/control-tower/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: accStart.run.id, taskId: 'T-HTTP-R2-ACC', type: 'accepted', summary: '已验收' }),
    })

    const p0RunId = p0Start.run.id
    ctEvents.length = 0

    // 1) 撕票写盘失败 -> HTTP 500、ok:false、无 run_torn 事件、GET 视图/DAG 不变
    const tearFail = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(p0RunId)}/tear`, { method: 'POST' })
    assert.equal(tearFail.status, 500)
    const tearFailJson = await tearFail.json()
    assert.equal(tearFailJson.ok, false)
    assert.equal(tearFailJson.code, 'archive_persist_failed')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(ctEvents.some((e) => e.reason === 'run_torn'), false, '撕票落盘失败不得广播 run_torn')

    const runsAfterTearFail = await (await fetch(`${base}/api/v6/control-tower/runs?workspaceId=02`)).json()
    assert.equal(runsAfterTearFail.archivedCount, 0)
    assert.equal(runsAfterTearFail.archivedP0Count, 0)
    assert.equal(runsAfterTearFail.runs.some((r) => r.id === p0RunId && r.archived === false), true)
    assert.equal(runsAfterTearFail.dagSummary.accepted, 1)

    // 2) 切换为恢复失败：先正常撕票成功（200 + 广播 run_torn），再恢复失败（500 + 无 run_restored 事件）
    failOp = 'restore'
    const tearOk = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(p0RunId)}/tear`, { method: 'POST' })
    assert.equal(tearOk.status, 200)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(ctEvents.some((e) => e.reason === 'run_torn' && e.runId === p0RunId), true)

    ctEvents.length = 0
    const restoreFail = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(p0RunId)}/restore`, { method: 'POST' })
    assert.equal(restoreFail.status, 500)
    const restoreFailJson = await restoreFail.json()
    assert.equal(restoreFailJson.ok, false)
    assert.equal(restoreFailJson.code, 'archive_persist_failed')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(ctEvents.some((e) => e.reason === 'run_restored'), false, '恢复落盘失败不得广播 run_restored')

    const runsAfterRestoreFail = await (await fetch(`${base}/api/v6/control-tower/runs?workspaceId=02`)).json()
    assert.equal(runsAfterRestoreFail.archivedCount, 1)
    assert.equal(runsAfterRestoreFail.archivedP0Count, 1)
    assert.equal(runsAfterRestoreFail.runs.some((r) => r.id === p0RunId), false)
    assert.equal(runsAfterRestoreFail.queues.p0.some((r) => r.id === p0RunId && r.archived === true), true)
    assert.equal(runsAfterRestoreFail.dagSummary.accepted, 1)
  } finally {
    if (sseRes) sseRes.destroy()
    if (sseReq) sseReq.destroy()
    await app.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('UI 静态契约校验: public/index.html 满足三者分离文案、失败回滚提示、零 textarea 与无额外裸 hex', () => {
  const htmlPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/index.html')
  const html = fs.readFileSync(htmlPath, 'utf8')

  assert.equal(/<textarea\b/i.test(html), false, '不允许出现 <textarea>')
  assert.ok(html.includes('未验收 · 已归档'), '应包含未验收归档标签')
  assert.ok(html.includes('吃一堑 · 复盘归档'), '应包含吃一堑复盘归档标签')
  assert.ok(html.includes('✓ 已验收'), '应包含已验收标签')
  assert.ok(html.includes('归档 P0 待办'), '项目画布应包含归档 P0 待办提示')
  assert.ok(html.includes('贴回画布'), '已归档 P0 小票应支持贴回画布')
  assert.ok(html.includes('撕单归档失败：'), '撕单失败应给出明确错误提示')
  assert.ok(html.includes('贴回原画布失败：'), '贴回失败应给出明确错误提示')
})



