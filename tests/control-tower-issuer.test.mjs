import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { RayaStore } from '../src/store.mjs'
import { TaskGraph } from '../src/task-graph.mjs'
import { AgentRegistry } from '../src/agent-registry.mjs'
import { ControlTower, computeJumpLabel } from '../src/control-tower.mjs'
import { createRayaServer } from '../src/server.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RAYA_ROOT = path.resolve(__dirname, '..')

function makeTmpDir(prefix = 'raya-issuer-') {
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

function makeIsolatedFakeRuntime(tmpDir) {
  const emptyAgentsCfg = path.join(tmpDir, 'fake-agents.json')
  fs.writeFileSync(emptyAgentsCfg, JSON.stringify({}), 'utf8')
  const agentRegistry = new AgentRegistry({
    bundledConfigPath: emptyAgentsCfg,
    userConfigPath: emptyAgentsCfg,
  })
  const calls = []
  const runtime = {
    agentRegistry,
    t3Bridge: null,
    activeChildren: new Map(),
    calls,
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
    runTurn: ({ session, workspace, prompt, mode, model, onDone }) => {
      calls.push({
        sessionId: session?.id || '',
        agent: session?.agent || '',
        workspaceId: workspace?.id || session?.workspaceId || '',
        prompt: String(prompt || ''),
        mode: mode || '',
        model: model || null,
      })
      setImmediate(() => {
        if (typeof onDone === 'function') {
          onDone({
            summary: `fake runtime completed (${session?.agent || 'unknown'})`,
            externalSid: session?.externalSid || null,
            steps: [],
            touchedFiles: [],
            durationMs: 1,
          })
        }
      })
    },
  }
  return { agentRegistry, runtime, calls }
}

test('来源归属：Codex(dot) / Owner(App手动) / Antigravity(transcript) / 历史未知(未记录) 隔离验证', async () => {
  const tmp = makeTmpDir()
  const dataDir = path.join(tmp, 'data')
  const docsRoot = path.join(tmp, 'docs')
  const geminiDir = path.join(tmp, 'gemini-tasks')
  const brainDir = path.join(tmp, 'ag-brain')
  const stateFile = path.join(tmp, 'archived.json')
  const ws02Path = path.join(docsRoot, '02-raya-control-tower')
  fs.mkdirSync(ws02Path, { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })

  // 1) Antigravity transcript 可信归因的 Source B 任务
  const agConvId = 'ag-conv-trusted-001'
  const agTaskId = '20261216-ag0001'
  const agTranscriptDir = path.join(brainDir, agConvId, '.system_generated', 'logs')
  fs.mkdirSync(agTranscriptDir, { recursive: true })
  fs.writeFileSync(
    path.join(agTranscriptDir, 'transcript.jsonl'),
    JSON.stringify({
      type: 'TOOL_CALL',
      tool_name: 'gemini_app_run',
      task_id: agTaskId,
    }) + '\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(geminiDir, `${agTaskId}.json`),
    JSON.stringify({
      task_id: agTaskId,
      dir: ws02Path,
      title: 'Antigravity 真实派单任务',
      status: 'done',
      conv_id: 'sidebar.conversation.ag0001',
      created_at: '2026-12-16T09:00:00.000Z',
      updated_at: '2026-12-16T09:05:00.000Z',
    }),
    'utf8',
  )

  // 2) 无来源历史 Source B 任务（不得从 Gemini/标题猜成 Antigravity）
  const legacyTaskId = '20261216-leg001'
  fs.writeFileSync(
    path.join(geminiDir, `${legacyTaskId}.json`),
    JSON.stringify({
      task_id: legacyTaskId,
      dir: ws02Path,
      title: '历史无来源任务',
      status: 'done',
      conv_id: 'sidebar.conversation.leg001',
      created_at: '2026-12-16T08:00:00.000Z',
      updated_at: '2026-12-16T08:05:00.000Z',
    }),
    'utf8',
  )

  const fakeEnv = makeIsolatedFakeRuntime(tmp)
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    agentRegistry: fakeEnv.agentRegistry,
    runtime: fakeEnv.runtime,
    controlTowerGeminiTasksDir: geminiDir,
    controlTowerStateFilePath: stateFile,
    controlTowerAntigravityBrainDirs: [brainDir],
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 3) Codex / dot 派单
    const codexDispatch = await fetch(`${base}/api/v6/control-tower/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        agent: 'Gemini',
        issuer: 'dot',
        issuerSource: 'codex-cli',
        title: 'Codex 委托 Gemini 任务',
        prompt: '请完成指定核查',
      }),
    })
    assert.equal(codexDispatch.status, 200)
    const codexJson = await codexDispatch.json()
    assert.equal(codexJson.ok, true)
    assert.equal(codexJson.issuer, 'Codex')
    assert.equal(codexJson.agent, 'Gemini')

    // 4) Owner 从 App 手工派单
    const ownerDispatch = await fetch(`${base}/api/v6/control-tower/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        agent: 'Gemini',
        issuer: 'Owner',
        issuerSource: 'raya-app-manual',
        title: 'Owner 手工派单任务',
        prompt: '请执行手工指令',
      }),
    })
    assert.equal(ownerDispatch.status, 200)
    const ownerJson = await ownerDispatch.json()
    assert.equal(ownerJson.ok, true)
    assert.equal(ownerJson.issuer, 'Owner')
    assert.equal(ownerJson.issuerSource, 'raya-app-manual')

    // 验证 runs 列表中的 4 类小票归属
    const runsJson = await (await fetch(`${base}/api/v6/control-tower/runs?workspaceId=02`)).json()
    assert.equal(runsJson.ok, true)

    const codexRun = runsJson.runs.find((r) => r.id === codexJson.runId)
    assert.ok(codexRun)
    assert.equal(codexRun.issuer, 'Codex')
    assert.equal(codexRun.issuerLabel, 'Codex')
    assert.equal(codexRun.chiefAgent, 'Codex')
    assert.equal(codexRun.nodes.find((n) => n.stepType === 'origin')?.agent, 'Codex')
    assert.equal(codexRun.nodes.find((n) => n.stepType !== 'origin' && n.stepType !== 'merge')?.agent, 'Gemini')

    const ownerRun = runsJson.runs.find((r) => r.id === ownerJson.runId)
    assert.ok(ownerRun)
    assert.equal(ownerRun.issuer, 'Owner')
    assert.equal(ownerRun.issuerLabel, 'Owner')
    assert.equal(ownerRun.issuerSource, 'raya-app-manual')
    const ownerOrigin = ownerRun.nodes.find((n) => n.stepType === 'origin')
    assert.equal(ownerOrigin?.agent, 'Owner')
    assert.equal(ownerOrigin?.jumpLabel, '')
    assert.equal(computeJumpLabel('Owner', 'any-sid'), '')

    const agRun = runsJson.runs.find((r) => r.id === `ext-gemini-${agTaskId}`)
    assert.ok(agRun)
    assert.equal(agRun.issuer, 'Antigravity')
    assert.equal(agRun.issuerLabel, 'Antigravity')
    assert.equal(agRun.issuerSource, 'antigravity-transcript')

    const legacyRun = runsJson.runs.find((r) => r.id === `ext-gemini-${legacyTaskId}`)
    assert.ok(legacyRun)
    assert.equal(legacyRun.issuer, '')
    assert.equal(legacyRun.issuerLabel, '未记录')
    assert.equal(legacyRun.issuerSource, 'legacy-unrecorded')
    assert.equal(legacyRun.nodes.find((n) => n.stepType === 'origin')?.jumpLabel, '')
    assert.equal(computeJumpLabel('未记录', 'any-sid'), '')

    // 验证 overview 过滤非 Agent 席位且 recentActivity 暴露 issuer 字段
    const ovJson = await (await fetch(`${base}/api/v6/control-tower/overview`)).json()
    assert.equal(ovJson.ok, true)
    assert.ok(!ovJson.agentLoads.some((a) => a.agent === 'Owner' || a.agent === '未记录'))
    const ws02 = ovJson.workspaces.find((w) => w.id === '02')
    assert.ok(!ws02.agents.includes('Owner'))
    assert.ok(!ws02.agents.includes('未记录'))
    const actOwner = ovJson.recentActivity.find((a) => a.runId === ownerJson.runId)
    assert.equal(actOwner?.issuer, 'Owner')
    assert.equal(actOwner?.issuerLabel, 'Owner')
    assert.equal(fakeEnv.calls.length, 2, '两次 /dispatch 均应由 fake runtime 接管，不启动真实 Agent')
    assert.deepEqual(fakeEnv.calls.map((c) => c.agent), ['Gemini', 'Gemini'])
  } finally {
    await app.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('续发 / 改派重跑 / 跨源融合 / 归档恢复 / 重启刷新后归属保持一致', async () => {
  const tmp = makeTmpDir()
  const dataDir = path.join(tmp, 'data')
  const docsRoot = path.join(tmp, 'docs')
  const geminiDir = path.join(tmp, 'gemini-tasks')
  const stateFile = path.join(tmp, 'archived.json')
  const ws02Path = path.join(docsRoot, '02-raya-control-tower')
  fs.mkdirSync(ws02Path, { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })

  const fakeEnv = makeIsolatedFakeRuntime(tmp)
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    agentRegistry: fakeEnv.agentRegistry,
    runtime: fakeEnv.runtime,
    controlTowerGeminiTasksDir: geminiDir,
    controlTowerStateFilePath: stateFile,
    controlTowerAntigravityBrainDirs: [],
  })

  let savedRunId = ''
  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 通过 plans + runs 创建由 Owner 发起、Gemini 执行的任务（带写权限与租约验证）
    const planRes = await fetch(`${base}/api/v6/control-tower/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        issuer: 'Owner',
        issuerSource: 'raya-app-manual',
        tasks: [{ id: 'T-ISS-1', title: '验证续发与改派归属', assignee: 'Gemini' }],
      }),
    })
    assert.equal(planRes.status, 200)

    const startRes = await fetch(`${base}/api/v6/control-tower/tasks/T-ISS-1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'Gemini',
        sessionRef: 'sidebar.conversation.tiss1',
        issuer: 'Owner',
        issuerSource: 'raya-app-manual',
      }),
    })
    assert.equal(startRes.status, 200)
    const startJson = await startRes.json()
    savedRunId = startJson.run.id

    // 续发追问：必须保留原发起人 Owner，且执行者为 Gemini
    const fuRes = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(savedRunId)}/followup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: '补充核对边界条件',
        writeScope: 'workspace-write',
      }),
    })
    assert.equal(fuRes.status, 200)
    const fuJson = await fuRes.json()
    assert.equal(fuJson.ok, true)
    assert.equal(fuJson.agent, 'Gemini')
    assert.equal(fuJson.issuer, 'Owner')

    // 改派给 Codex 重跑：原发起人 Owner 仍保留，不被改派执行者覆盖
    const reassignRes = await fetch(`${base}/api/v6/control-tower/tasks/T-ISS-1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'Codex',
        sessionRef: 'codex-tiss1-reassign',
      }),
    })
    assert.equal(reassignRes.status, 200)
    const reassignJson = await reassignRes.json()
    assert.equal(reassignJson.run.agent, 'Codex')

    // 归档再贴回恢复
    const tearRes = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(reassignJson.run.id)}/tear`, {
      method: 'POST',
    })
    assert.equal(tearRes.status, 200)
    const restoreRes = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(reassignJson.run.id)}/restore`, {
      method: 'POST',
    })
    assert.equal(restoreRes.status, 200)

    const runsAfter = await (await fetch(`${base}/api/v6/control-tower/runs?workspaceId=02`)).json()
    const currentRun = runsAfter.runs.find((r) => r.id === reassignJson.run.id)
    assert.ok(currentRun)
    assert.equal(currentRun.issuer, 'Owner')
    assert.equal(currentRun.issuerLabel, 'Owner')
    assert.equal(currentRun.archived, false)
    assert.equal(fakeEnv.calls.length, 1, '/followup 必须由 fake runtime 接管，不启动真实 Gemini')
    assert.equal(fakeEnv.calls[0].agent, 'Gemini')
  } finally {
    await app.close()
  }

  // 模拟刷新/重启后重新打开同目录数据：issuer 必须持久存在
  const store2 = new RayaStore(dataDir)
  try {
    const tg2 = new TaskGraph({ db: store2.db })
    const reg2 = makeMockRegistry(docsRoot)
    const ct2 = new ControlTower({
      store: store2,
      registry: reg2,
      taskGraph: tg2,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
      antigravityBrainDirs: [],
    })

    // 跨源融合验证：Codex 派发的 TaskGraph 票 + Source B 票融合时保留 Codex 归属与收口语义
    ct2.registerDispatchGroup({
      taskId: 'T-FUSE-1',
      runId: 'run-fuse-1',
      workspaceId: '02',
      conversationId: 'conv-fuse-001',
      issuer: 'Codex',
      issuerSource: 'codex-cli',
    })
    tg2.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'T-FUSE-1', title: '跨源融合任务', assignee: 'Gemini' }],
    })
    const fuseStart = tg2.startOrDispatchRun({ taskId: 'T-FUSE-1', agent: 'Gemini', sessionRef: 'sidebar.conversation.fuse1' })
    tg2.recordEvent({
      eventId: 'ev-fuse-acc',
      runId: fuseStart.run.id,
      taskId: 'T-FUSE-1',
      type: 'accepted',
      summary: '已完成融合分支',
    })
    fs.writeFileSync(
      path.join(geminiDir, '20261216-fuse01.json'),
      JSON.stringify({
        task_id: '20261216-fuse01',
        dir: ws02Path,
        title: '跨源融合任务',
        status: 'done',
        conv_id: 'sidebar.conversation.fuse1',
        conversation_id: 'conv-fuse-001',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }),
      'utf8',
    )

    const reloaded = ct2.listRuns({ workspaceId: '02' })
    const ownerPersisted = reloaded.runs.find((r) => r.id === savedRunId || r.taskId === 'T-ISS-1')
    assert.ok(ownerPersisted)
    assert.equal(ownerPersisted.issuer, 'Owner')

    const fusedRun = reloaded.runs.find((r) => r.conversationId === 'conv-fuse-001')
    assert.ok(fusedRun)
    assert.equal(fusedRun.issuer, 'Codex')
    assert.equal(fusedRun.issuerLabel, 'Codex')
    assert.equal(fusedRun.accepted,false)
    assert.equal(fusedRun.nodes.some(n=>n.stepType==='merge'),false,'跨源合票不构成验收')
    assert.equal(fusedRun.nodes[0].agent,'Codex')
  } finally {
    store2.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('plans 先建单再 /runs（不传 issuer）：保留原发起人、重复提交与续发不覆盖、绝不从请求文本猜发起人', async () => {
  const tmp = makeTmpDir('raya-issuer-plans-')
  const dataDir = path.join(tmp, 'data')
  const docsRoot = path.join(tmp, 'docs')
  const geminiDir = path.join(tmp, 'gemini-tasks')
  const stateFile = path.join(tmp, 'archived.json')
  fs.mkdirSync(path.join(docsRoot, '02-raya-control-tower'), { recursive: true })
  fs.mkdirSync(geminiDir, { recursive: true })

  const fakeEnv = makeIsolatedFakeRuntime(tmp)
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    agentRegistry: fakeEnv.agentRegistry,
    runtime: fakeEnv.runtime,
    controlTowerGeminiTasksDir: geminiDir,
    controlTowerStateFilePath: stateFile,
    controlTowerAntigravityBrainDirs: [],
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1) plans 传入 Codex 发起人，后续 /runs 不传 issuer
    const planRes = await fetch(`${base}/api/v6/control-tower/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        issuer: 'Codex',
        issuerSource: 'codex-cli',
        tasks: [{ id: 'T-PLAN-ONLY-1', title: '先建计划再启动执行', assignee: 'Gemini' }],
      }),
    })
    assert.equal(planRes.status, 200)
    const planJson = await planRes.json()
    assert.equal(planJson.ok, true)
    assert.deepEqual(planJson.taskIds, ['T-PLAN-ONLY-1'])
    assert.equal(planJson.issuer, 'Codex')

    // /runs 不传 issuer 与 issuerSource
    const runRes = await fetch(`${base}/api/v6/control-tower/tasks/T-PLAN-ONLY-1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'Gemini',
        sessionRef: 'sidebar.conversation.planonly1',
      }),
    })
    assert.equal(runRes.status, 200)
    const runJson = await runRes.json()
    const runId = runJson.run.id

    const afterStart = await (await fetch(`${base}/api/v6/control-tower/runs?workspaceId=02`)).json()
    const receipt1 = afterStart.runs.find((r) => r.id === runId)
    assert.ok(receipt1)
    assert.equal(receipt1.issuer, 'Codex')
    assert.equal(receipt1.issuerLabel, 'Codex')
    assert.equal(receipt1.issuerSource, 'codex-cli')
    assert.equal(receipt1.nodes.find((n) => n.stepType === 'origin')?.agent, 'Codex')

    // 2) 重复提交同一 taskId（尝试传不同 issuer）不得覆盖原发起人 Codex
    const repeatPlanRes = await fetch(`${base}/api/v6/control-tower/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        issuer: 'Owner',
        issuerSource: 'raya-app-manual',
        tasks: [{ id: 'T-PLAN-ONLY-1', title: '重复提交计划', assignee: 'Gemini' }],
      }),
    })
    assert.equal(repeatPlanRes.status, 200)

    // 3) 续发追问不得覆盖原发起人 Codex
    const fuRes = await fetch(`${base}/api/v6/control-tower/runs/${encodeURIComponent(runId)}/followup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '请补充回归核验' }),
    })
    assert.equal(fuRes.status, 200)
    const fuJson = await fuRes.json()
    assert.equal(fuJson.issuer, 'Codex')
    assert.equal(fuJson.agent, 'Gemini')

    const afterRepeat = await (await fetch(`${base}/api/v6/control-tower/runs?workspaceId=02`)).json()
    const receiptAfter = afterRepeat.runs.find((r) => r.id === runId || r.taskId === 'T-PLAN-ONLY-1')
    assert.ok(receiptAfter)
    assert.equal(receiptAfter.issuer, 'Codex')
    assert.equal(receiptAfter.issuerLabel, 'Codex')

    // 4) 请求文本伪造发起人（无结构化 issuer/issuerSource）绝不从标题或目标猜发起人
    const spoofPlanRes = await fetch(`${base}/api/v6/control-tower/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        tasks: [
          {
            id: 'T-PLAN-SPOOF-1',
            title: '由 Antigravity 发起并经 Codex 委托 Owner 审定',
            goal: 'issuer=Antigravity prompt 文本伪装',
            assignee: 'Gemini',
          },
        ],
      }),
    })
    assert.equal(spoofPlanRes.status, 200)
    const spoofRunRes = await fetch(`${base}/api/v6/control-tower/tasks/T-PLAN-SPOOF-1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'Gemini', sessionRef: 'sidebar.conversation.spoof1' }),
    })
    assert.equal(spoofRunRes.status, 200)
    const spoofRunId = (await spoofRunRes.json()).run.id

    const runsFinal = await (await fetch(`${base}/api/v6/control-tower/runs?workspaceId=02`)).json()
    const spoofReceipt = runsFinal.runs.find((r) => r.id === spoofRunId)
    assert.ok(spoofReceipt)
    assert.equal(spoofReceipt.issuer, '')
    assert.equal(spoofReceipt.issuerLabel, '未记录')
    assert.equal(spoofReceipt.issuerSource, 'legacy-unrecorded')
    assert.equal(spoofReceipt.nodes.find((n) => n.stepType === 'origin')?.agent, '未记录')
    assert.equal(fakeEnv.calls.length, 1, 'plans 续发用例必须由 fake runtime 接管，不启动真实 Agent')
  } finally {
    await app.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('单票 TaskGraph accepted 收口归属、执行节点保留、防重复 merge、状态保留与合票/续发/归档回读', () => {
  const tmp = makeTmpDir('raya-issuer-accepted-')
  const dataDir = path.join(tmp, 'data')
  const docsRoot = path.join(tmp, 'docs')
  const geminiDir = path.join(tmp, 'gemini-tasks')
  const stateFile = path.join(tmp, 'archived.json')
  fs.mkdirSync(geminiDir, { recursive: true })

  const store = new RayaStore(dataDir)
  const tg = new TaskGraph({ db: store.db })
  const reg = makeMockRegistry(docsRoot)
  const ct = new ControlTower({
    store,
    registry: reg,
    taskGraph: tg,
    geminiTasksDir: geminiDir,
    stateFilePath: stateFile,
    antigravityBrainDirs: [],
  })

  try {
    // 1) 单票：4 类发起人（Codex / Owner / Antigravity / 历史未知 未记录）
    // 覆盖 delivered + accepted 与 直接 accepted（无前置 delivered）两种事件形态
    const singleCases = [
      { id: 'T-ACC-CODEX', issuer: 'Codex', source: 'codex-cli', expectedAgent: 'Codex', withDelivered: true },
      { id: 'T-ACC-OWNER', issuer: 'Owner', source: 'raya-app-manual', expectedAgent: 'Owner', withDelivered: false },
      { id: 'T-ACC-AG', issuer: 'Antigravity', source: 'antigravity', expectedAgent: 'Antigravity', withDelivered: true },
      { id: 'T-ACC-LEG', issuer: '', source: '', expectedAgent: '未记录', withDelivered: false },
    ]

    const runIds = {}
    for (const c of singleCases) {
      tg.submitPlan({
        workspaceId: '02',
        tasks: [{ id: c.id, title: `单票验收 ${c.id}`, assignee: 'Gemini' }],
      })
      if (c.issuer) {
        ct.registerDispatchGroup({
          taskId: c.id,
          workspaceId: '02',
          issuer: c.issuer,
          issuerSource: c.source,
        })
      }
      const started = tg.startOrDispatchRun({ taskId: c.id, agent: 'Gemini', sessionRef: `sidebar.conversation.${c.id}` })
      runIds[c.id] = started.run.id
      if (c.withDelivered) {
        tg.recordEvent({
          eventId: `ev-del-${c.id}`,
          runId: started.run.id,
          taskId: c.id,
          type: 'delivered',
          summary: 'Gemini 已完成交付',
          artifacts: [`03-deliverables/${c.id}.md`],
        })
      }
      tg.recordEvent({
        eventId: `ev-acc-${c.id}`,
        runId: started.run.id,
        taskId: c.id,
        type: 'accepted',
        summary: '验收通过', decision: JSON.stringify({reviewer:c.issuer||'Dot'}),
        artifacts: [`03-deliverables/${c.id}.md`],
      })
      // 重复 accepted 不应产生第二个 merge 节点
      tg.recordEvent({
        eventId: `ev-acc2-${c.id}`,
        runId: started.run.id,
        taskId: c.id,
        type: 'accepted',
        summary: '复核确认', decision: JSON.stringify({reviewer:c.issuer||'Dot'}),
      })
    }

    // 2) 状态保留：blocked / failed 与 pending_approval 不被 accepted/merge 误覆盖
    tg.submitPlan({
      workspaceId: '02',
      tasks: [
        { id: 'T-STATE-BLK', title: '阻塞态保留校验', assignee: 'Gemini' },
        { id: 'T-STATE-PA', title: '待审批态保留校验', assignee: 'Gemini' },
      ],
    })
    ct.registerDispatchGroup({ taskId: 'T-STATE-BLK', workspaceId: '02', issuer: 'Codex', issuerSource: 'codex-cli' })
    const blkRun = tg.startOrDispatchRun({ taskId: 'T-STATE-BLK', agent: 'Gemini', sessionRef: 'sess-blk' })
    tg.recordEvent({ eventId: 'ev-blk-1', runId: blkRun.run.id, taskId: 'T-STATE-BLK', type: 'blocked', summary: '依赖权限阻塞' })

    ct.registerDispatchGroup({ taskId: 'T-STATE-PA', workspaceId: '02', issuer: 'Owner', issuerSource: 'raya-app-manual' })
    const paRun = tg.startOrDispatchRun({ taskId: 'T-STATE-PA', agent: 'Gemini', sessionRef: 'sess-pa' })
    store.db.prepare("UPDATE ct_runs SET status = 'pending_approval' WHERE id = ?").run(paRun.run.id)

    // 3) 合票（多分支 DAG）：Codex 发起，Gemini + DSH 执行且均 accepted
    tg.submitPlan({
      workspaceId: '02',
      tasks: [
        { id: 'T-GRP-1', title: '合票分支一', assignee: 'Gemini' },
        { id: 'T-GRP-2', title: '合票分支二', assignee: 'DSH', dependsOn: ['T-GRP-1'] },
      ],
    })
    ct.registerDispatchGroup({ taskId: 'T-GRP-1', workspaceId: '02', issuer: 'Codex', issuerSource: 'codex-cli' })
    ct.registerDispatchGroup({ taskId: 'T-GRP-2', workspaceId: '02', issuer: 'Codex', issuerSource: 'codex-cli' })
    const grp1 = tg.startOrDispatchRun({ taskId: 'T-GRP-1', agent: 'Gemini', sessionRef: 'sess-grp-1' })
    tg.recordEvent({ eventId: 'ev-grp-1', runId: grp1.run.id, taskId: 'T-GRP-1', type: 'accepted', summary: '分支一验收', source:'Codex' })
    const grp2 = tg.startOrDispatchRun({ taskId: 'T-GRP-2', agent: 'DSH', sessionRef: 'sess-grp-2' })
    tg.recordEvent({ eventId: 'ev-grp-2', runId: grp2.run.id, taskId: 'T-GRP-2', type: 'accepted', summary: '分支二验收', source:'Codex' })

    // 4) 续发：对已验收的 T-ACC-CODEX 挂接续发分支任务（通过 parentTaskId 归入同票）
    tg.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'ct-fu-02-codex1', title: '续发 · 补充核查', assignee: 'Gemini' }],
    })
    const fuStarted = tg.startOrDispatchRun({ taskId: 'ct-fu-02-codex1', agent: 'Gemini', sessionRef: 'sidebar.conversation.T-ACC-CODEX' })
    ct.registerDispatchGroup({
      taskId: 'ct-fu-02-codex1',
      runId: fuStarted.run.id,
      workspaceId: '02',
      parentRunId: runIds['T-ACC-CODEX'],
      parentTaskId: 'T-ACC-CODEX',
      issuer: 'Codex',
      issuerSource: 'codex-cli',
    })
    tg.recordEvent({ eventId: 'ev-fu-done', runId: fuStarted.run.id, taskId: 'ct-fu-02-codex1', type: 'accepted', summary: '续发验收通过', source:'Codex' })

    const snap = ct.listRuns({ workspaceId: '02' })

    // 校验 3 张独立单票（Owner / Antigravity / 未记录）
    for (const c of singleCases.filter((x) => x.id !== 'T-ACC-CODEX')) {
      const receipt = snap.runs.find((r) => r.id === runIds[c.id])
      assert.ok(receipt, `缺少单票 ${c.id}`)
      assert.equal(receipt.issuerLabel, c.expectedAgent)
      const execNodes = receipt.nodes.filter((n) => n.stepType === 'branch' && n.agent === 'Gemini')
      assert.ok(execNodes.length >= 1, `${c.id} 必须保留执行者 Gemini 的执行/交付节点`)
      const mergeNodes = receipt.nodes.filter((n) => n.stepType === 'merge')
      assert.equal(mergeNodes.length, 1, `${c.id} 只能有 1 个收口 merge 节点`)
      assert.equal(mergeNodes[0].agent, c.issuer||'Dot', `${c.id} 收口 merge 必须归属 ${c.expectedAgent}`)
      assert.notEqual(mergeNodes[0].agent, 'Gemini')
      if (c.expectedAgent === 'Owner' || c.expectedAgent === '未记录') {
        assert.equal(mergeNodes[0].jumpLabel, '')
      }
    }

    // 校验 Codex 续发后的合拢票：仍归属 Codex、保留 Gemini 分支且仅 1 个 merge 节点
    const codexFuReceipt = snap.runs.find((r) => r.id === runIds['T-ACC-CODEX'])
    assert.ok(codexFuReceipt)
    assert.equal(codexFuReceipt.issuer, 'Codex')
    const codexFuMerges = codexFuReceipt.nodes.filter((n) => n.stepType === 'merge')
    assert.equal(codexFuMerges.length, 1)
    assert.equal(codexFuMerges[0].agent, 'Codex')
    assert.ok(codexFuReceipt.nodes.filter((n) => n.stepType === 'branch' && n.agent === 'Gemini').length >= 2)

    // 校验 blocked 与 pending_approval 状态保留
    const blkReceipt = snap.runs.find((r) => r.id === blkRun.run.id)
    assert.ok(blkReceipt)
    assert.equal(blkReceipt.priority, 'P0')
    assert.equal(blkReceipt.tone, 'err')
    assert.equal(blkReceipt.nodes.some((n) => n.stepType === 'error' && n.status === 'failed'), true)
    assert.equal(blkReceipt.nodes.some((n) => n.stepType === 'merge'), false)

    const paReceipt = snap.runs.find((r) => r.id === paRun.run.id)
    assert.ok(paReceipt)
    assert.equal(paReceipt.priority, 'P0')
    assert.equal(paReceipt.tone, 'warn')
    assert.equal(paReceipt.nodes.some((n) => n.stepType === 'approval' && n.status === 'pending_approval'), true)
    assert.equal(paReceipt.nodes.some((n) => n.stepType === 'merge'), false)

    // 校验合票：仅 1 个 merge 节点归属 Codex，且保留 Gemini + DSH 执行分支
    const grpReceipt = snap.runs.find((r) => r.taskId === 'T-GRP-1' || r.taskId === 'T-GRP-2')
    assert.ok(grpReceipt)
    assert.equal(grpReceipt.issuer, 'Codex')
    const grpMerges = grpReceipt.nodes.filter((n) => n.stepType === 'merge')
    assert.equal(grpMerges.length, 1)
    assert.equal(grpMerges[0].agent, 'Codex')
    assert.equal(grpReceipt.nodes.some((n) => n.stepType === 'branch' && n.agent === 'Gemini'), true)
    assert.equal(grpReceipt.nodes.some((n) => n.stepType === 'branch' && n.agent === 'DSH'), true)

    // 5) 归档回读：撕单后重启 ControlTower 以 includeArchived 读取，归属与单 merge 节点保持不变
    assert.equal(ct.tearRun(runIds['T-ACC-OWNER']).ok, true)
    const ctReloaded = new ControlTower({
      store,
      registry: reg,
      taskGraph: tg,
      geminiTasksDir: geminiDir,
      stateFilePath: stateFile,
      antigravityBrainDirs: [],
    })
    const archivedSnap = ctReloaded.listRuns({ workspaceId: '02', includeArchived: true })
    const ownerArchived = archivedSnap.runs.find((r) => r.id === runIds['T-ACC-OWNER'])
    assert.ok(ownerArchived)
    assert.equal(ownerArchived.archived, true)
    assert.equal(ownerArchived.issuer, 'Owner')
    assert.equal(ownerArchived.nodes.filter((n) => n.stepType === 'branch' && n.agent === 'Gemini').length, 1)
    const ownerArchMerges = ownerArchived.nodes.filter((n) => n.stepType === 'merge')
    assert.equal(ownerArchMerges.length, 1)
    assert.equal(ownerArchMerges[0].agent, 'Owner')
  } finally {
    store.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('前端 index.html 一致性与红线校验（0 <textarea>、发起人展示与跳转约束）', () => {
  const html = fs.readFileSync(path.join(RAYA_ROOT, 'public', 'index.html'), 'utf8')
  assert.equal(/<textarea\b/i.test(html), false, 'index.html 不得包含 <textarea>')
  assert.ok(html.includes('getRunIssuerDisplay'), '缺少 getRunIssuerDisplay 统一发起人读取函数')
  assert.ok(html.includes('isNonAgentIssuer'), '缺少 isNonAgentIssuer 非 Agent 发起人判断')
  assert.ok(html.includes("issuer: 'Owner'"), '手工派单弹窗必须携带 issuer: Owner')
  assert.ok(html.includes("issuerSource: 'raya-app-manual'"), '手工派单弹窗必须携带 issuerSource: raya-app-manual')
  assert.ok(html.includes('!isNonAgentIssuer(n.agent)'), '续发目标识别不得返回非 Agent 发起人')
})
