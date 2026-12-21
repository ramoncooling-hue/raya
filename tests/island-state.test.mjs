import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  buildIslandState,
  readLocalCodexQuota,
  formatShortName,
  formatCardTitle,
  distillLiveAction,
  distillConclusion,
  distillDecisionHint,
} from '../src/island-state.mjs'
import { createRayaServer } from '../src/server.mjs'

test('formatShortName strips bracket tags and short namespace prefixes and truncates to <= 9 chars', () => {
  assert.equal(formatShortName('【02 Raya】顶部灵动岛挂件 MVP 开发与真机验证'), '顶部灵动岛挂件…')
  assert.equal(formatShortName('【03 Project Alpha】方案整理'), '方案整理')
  assert.equal(formatShortName('[02] 接口联调回归'), '接口联调回归')
  assert.equal(formatShortName('【02】【紧急】修复登录态'), '修复登录态')
  assert.equal(formatShortName('复盘｜战略管理复盘'), '战略管理复盘')
  assert.equal(formatShortName('Raya · 灵动岛精修'), '灵动岛精修')
  assert.equal(formatShortName('【02 Raya】'), '【02 Raya】')
  assert.ok([...formatShortName('【02 Raya】顶部灵动岛挂件 MVP 开发与真机验证')].length <= 9)

  const state = buildIslandState({
    runs: [
      {
        id: 'run-prefix',
        title: '【03 Project Alpha】方案整理',
        status: 'running',
        createdAt: '2026-12-21T11:50:00.000Z',
        updatedAt: '2026-12-21T11:55:00.000Z',
      },
    ],
    now: new Date('2026-12-21T12:00:00.000Z'),
  })
  assert.equal(state.items[0].shortName, '方案整理')
})

test('buildIslandState classifies decision/running/ready buckets, synthesizes unmatched approvals, and flags failed runs as blocked', () => {
  const now = new Date('2026-12-21T12:00:00.000Z')
  const workspaces = [
    { id: 'ws-alpha', name: 'Alpha 项目', path: '/tmp/ws-alpha' },
    { id: 'ws-beta', name: 'Beta 项目', path: '/tmp/ws-beta' },
  ]
  const runs = [
    {
      id: 'run-failed',
      workspaceId: 'ws-alpha',
      title: '支付模块回归失败',
      status: 'failed',
      unresolvedErrorCount: 1,
      summary: '单测 2 项失败',
      createdAt: '2026-12-21T11:40:00.000Z',
      updatedAt: '2026-12-21T11:55:00.000Z',
      nodes: [{ agent: 'DSH', status: 'failed', summary: '断言不通过' }],
    },
    {
      id: 'run-running',
      workspaceId: 'ws-alpha',
      title: '构建灵动岛前端',
      status: 'running',
      chiefAgent: 'Gemini',
      createdAt: '2026-12-21T11:50:00.000Z',
      updatedAt: '2026-12-21T11:58:00.000Z',
      receiptFlow: { required: { passed: 2, total: 4 } },
      nodes: [{ agent: 'Gemini', status: 'running', summary: '编写 UI 组件' }],
    },
    {
      id: 'run-ready',
      workspaceId: 'ws-beta',
      title: '周报汇总交付',
      status: 'delivered',
      statusLabel: '待验收',
      chiefAgent: 'Codex',
      createdAt: '2026-12-21T11:20:00.000Z',
      updatedAt: '2026-12-21T11:59:00.000Z',
      nodes: [{ agent: 'Codex', status: 'done', artifactPath: '/tmp/ws-beta/report.md', summary: '已输出周报' }],
    },
  ]
  const pendingApprovals = [
    {
      id: 'ap-orphan-1',
      workspaceId: 'ws-beta',
      agent: 'Claude',
      kind: 'command',
      title: '执行数据库迁移脚本',
      detail: '需要你确认是否执行 migrate.sql',
      status: 'pending',
      createdAt: '2026-12-21T11:57:00.000Z',
    },
  ]

  const state = buildIslandState({
    runs,
    pendingApprovals,
    workspaces,
    overview: { agentLoads: [] },
    now,
  })

  assert.equal(state.counts.decision, 2)
  assert.equal(state.counts.running, 1)
  assert.equal(state.counts.ready, 1)
  assert.equal(state.counts.totalActive, 4)

  // Blocked failed run must come first in decision bucket
  assert.equal(state.items[0].id, 'run-failed')
  assert.equal(state.items[0].bucket, 'decision')
  assert.equal(state.items[0].isBlocked, true)

  // Unmatched pending approval must be synthesized as ap:<id> in decision bucket
  const orphan = state.items.find((i) => i.id === 'ap:ap-orphan-1')
  assert.ok(orphan, 'expected unmatched pending approval item')
  assert.equal(orphan.bucket, 'decision')
  assert.equal(orphan.isBlocked, false)
  assert.equal(orphan.pendingApproval?.id, 'ap-orphan-1')

  // Running item with real required ratio
  const runningItem = state.items.find((i) => i.id === 'run-running')
  assert.equal(runningItem.bucket, 'running')
  assert.equal(runningItem.percent, 50)
  assert.equal(runningItem.progressLabel, '2/4 项通过')

  // Ready item with extracted artifact path
  const readyItem = state.items.find((i) => i.id === 'run-ready')
  assert.equal(readyItem.bucket, 'ready')
  assert.equal(readyItem.canConfirmAcceptance, true)
  assert.equal(readyItem.artifactPath, '/tmp/ws-beta/report.md')
})

test('buildIslandState excludes archived and superseded runs and drops ready count to 0 after acceptance/archive', () => {
  const now = new Date('2026-12-21T12:00:00.000Z')
  const readyRun = {
    id: 'run-deliver-1',
    workspaceId: 'ws-1',
    title: '交付文档验收',
    status: 'delivered',
    archived: false,
    accepted: false,
    createdAt: '2026-12-21T11:00:00.000Z',
    updatedAt: '2026-12-21T11:30:00.000Z',
  }
  const supersededRun = {
    id: 'run-old',
    workspaceId: 'ws-1',
    title: '旧版本任务',
    status: 'delivered',
    archived: false,
    supersededByRunId: 'run-deliver-1',
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:30:00.000Z',
  }
  const alreadyArchivedRun = {
    id: 'run-archived',
    workspaceId: 'ws-1',
    title: '历史归档任务',
    status: 'delivered',
    archived: true,
    createdAt: '2026-12-21T09:00:00.000Z',
    updatedAt: '2026-12-21T09:30:00.000Z',
  }

  const before = buildIslandState({
    runs: [readyRun, supersededRun, alreadyArchivedRun],
    now,
  })
  assert.equal(before.counts.ready, 1)
  assert.equal(before.counts.totalActive, 1)
  assert.equal(before.items[0].id, 'run-deliver-1')

  // Simulate owner acceptance + archive
  const after = buildIslandState({
    runs: [{ ...readyRun, accepted: true, archived: true }, supersededRun, alreadyArchivedRun],
    now,
  })
  assert.equal(after.counts.ready, 0)
  assert.equal(after.counts.totalActive, 0)
  assert.deepEqual(after.items, [])
})

test('buildIslandState never fabricates quota percentages in channels or percent without real denominator', () => {
  const state = buildIslandState({
    runs: [
      {
        id: 'run-no-ratio',
        title: '无分母长任务',
        status: 'running',
        createdAt: '2026-12-21T11:50:00.000Z',
        updatedAt: '2026-12-21T11:55:00.000Z',
      },
      {
        id: 'run-branch-ratio',
        title: '多分支并行任务',
        status: 'running',
        completedBranchCount: 2,
        totalBranchCount: 3,
        createdAt: '2026-12-21T11:50:00.000Z',
        updatedAt: '2026-12-21T11:56:00.000Z',
      },
    ],
    overview: {
      agentLoads: [
        { agent: 'Gemini', running: 2, doneToday: 5, quotaPercent: 80, remainingQuota: 20 },
        { agent: 'Codex', running: 0, doneToday: 3, state: 'ready' },
      ],
    },
    now: new Date('2026-12-21T12:00:00.000Z'),
  })

  const noRatio = state.items.find((i) => i.id === 'run-no-ratio')
  const withRatio = state.items.find((i) => i.id === 'run-branch-ratio')
  assert.equal(noRatio.percent, null)
  assert.equal(withRatio.percent, 67)

  assert.equal(state.channels.length, 2)
  for (const ch of state.channels) {
    assert.deepEqual(Object.keys(ch).sort(), ['agent', 'doneToday', 'running', 'state'])
    for (const key of Object.keys(ch)) {
      assert.doesNotMatch(key, /quota|pct|percent|ratio|limit|remaining/i)
    }
  }
  assert.equal(state.channels[0].state, 'busy')
  assert.equal(state.channels[1].state, 'ready')
})

test('GET /island and GET /api/v6/control-tower/island-state serve production UI and real state on isolated server', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'raya-island-state-test-'))
  const docsRoot = path.join(tmp, 'docs')
  const dataDir = path.join(tmp, 'data')
  const tasksDir = path.join(tmp, 'tasks')
  fs.mkdirSync(path.join(docsRoot, '02-Agent'), { recursive: true })
  fs.mkdirSync(tasksDir, { recursive: true })

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    docsRoot,
    dataDir,
    apiToken: randomUUID(),
    enableWatcher: false,
    disableWatchers: true,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
    controlTowerStateFilePath: path.join(tmp, 'archived.json'),
    controlTowerGeminiTasksDir: tasksDir,
    controlTowerAntigravityBrainDirs: [],
    freshWindowConfigDir: path.join(tmp, 'never'),
  })

  try {
    const { port } = await app.listen()
    const origin = `http://127.0.0.1:${port}`

    // 1. GET /island returns production HTML with 5000ms ticker lock, exact approve/reject decisions, and without redundant button
    const htmlRes = await fetch(`${origin}/island`)
    assert.equal(htmlRes.status, 200)
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/i)
    const html = await htmlRes.text()
    assert.ok(html.includes('5000'), 'expected 5000ms ticker interval in public/island.html')
    assert.ok(!html.includes('进 Raya 总台'), 'must not contain redundant 进 Raya 总台 button')
    assert.match(html, /decision:\s*['"]approve['"]/, 'expected approve decision value in island.html')
    assert.match(html, /decision:\s*['"]reject['"]/, 'expected reject decision value in island.html')
    assert.doesNotMatch(html, /decision:\s*['"]approved['"]/, 'must not send legacy approved decision')
    assert.doesNotMatch(html, /decision:\s*['"]rejected['"]/, 'must not send legacy rejected decision')
    assert.ok(html.includes('/tear'), 'expected /tear endpoint in public/island.html')
    assert.ok(html.includes('externalSid'), 'expected externalSid field for /api/v6/jump in public/island.html')
    assert.ok(html.includes('renderAgentIcon'), 'expected Agent icon renderer in public/island.html')
    assert.ok(html.includes('group-header'), 'expected status group headers in public/island.html')
    assert.ok(html.includes('formatMMSS'), 'expected MM:SS live timer formatter in public/island.html')
    assert.ok(!html.includes('pinBtn'), 'pinBtn must be removed from public/island.html')
    assert.ok(html.includes('footer-agent-chip'), 'expected 5 mini official logo chips in footer')
    assert.ok(html.includes('fiveHourRemainingPct') && html.includes('5h '), 'expected Codex 5h quota rendering in footer')
    assert.ok(html.includes('/assets/icons/dsh.png'), 'expected official dsh icon in public/island.html')
    assert.ok(html.includes('/assets/icons/codex.png'), 'expected official codex icon in public/island.html')
    assert.ok(html.includes('/assets/icons/gemini.png'), 'expected official gemini icon in public/island.html')
    assert.ok(html.includes('/assets/icons/antigravity.png'), 'expected official antigravity icon in public/island.html')
    assert.doesNotMatch(html, /https?:\/\//i, 'island.html must not contain external http(s) URLs')

    // 2. Baseline island-state returns valid empty counts
    const baseRes = await fetch(`${origin}/api/v6/control-tower/island-state`)
    assert.equal(baseRes.status, 200)
    const baseJson = await baseRes.json()
    assert.equal(baseJson.ok, true)
    assert.equal(typeof baseJson.serverTime, 'string')
    assert.deepEqual(baseJson.counts, { decision: 0, running: 0, ready: 0, totalActive: 0 })
    assert.ok(Array.isArray(baseJson.items))
    assert.ok(Array.isArray(baseJson.channels))

    // 3. Seed an active running task via taskGraph and verify counts.running increments
    app.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'task-island-smoke', title: '灵动岛集成冒烟', assignee: 'Gemini' }],
    })
    app.taskGraph.startOrDispatchRun({
      runId: 'run-island-smoke',
      taskId: 'task-island-smoke',
      sessionRef: 'synthetic-island-smoke',
      agent: 'Gemini',
    })
    app.taskGraph.recordEvent({
      eventId: 'evt-island-start',
      runId: 'run-island-smoke',
      taskId: 'task-island-smoke',
      type: 'started',
      source: 'control-tower',
    })

    const activeRes = await fetch(`${origin}/api/v6/control-tower/island-state`)
    assert.equal(activeRes.status, 200)
    const activeJson = await activeRes.json()
    assert.equal(activeJson.ok, true)
    assert.equal(activeJson.counts.running, 1)
    assert.equal(activeJson.counts.totalActive, 1)
    assert.equal(activeJson.items[0].id, 'run-island-smoke')
    assert.equal(activeJson.items[0].bucket, 'running')
  } finally {
    await app.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('strict approval binding never cross-attaches unrelated workspace approvals and ignores stale/unmounted orphan approvals', () => {
  const now = new Date('2026-12-21T12:00:00.000Z')
  const workspaces = [{ id: '02', name: '02 Raya', path: '/tmp/02' }]
  const runs = [
    {
      id: 'run-new-delivered',
      workspaceId: '02',
      title: '【02 Raya】今日已完成交付',
      status: 'delivered',
      externalSid: 'sid-today',
      createdAt: '2026-12-21T10:00:00.000Z',
      updatedAt: '2026-12-21T11:30:00.000Z',
    },
  ]
  const pendingApprovals = [
    {
      id: 'ap-old-dead-session',
      workspaceId: '02',
      sessionId: 'sid-dead-1218',
      agent: 'Codex',
      title: '三天前已死会话的旧审批',
      status: 'pending',
      createdAt: '2026-12-18T08:00:00.000Z',
    },
    {
      id: 'ap-unmounted-ws',
      workspaceId: '07',
      sessionId: 'sid-ws07',
      agent: 'Claude',
      title: '已下线工作区孤立审批',
      status: 'pending',
      createdAt: '2026-12-21T11:00:00.000Z',
    },
  ]

  const state = buildIslandState({ runs, pendingApprovals, workspaces, now, maxAgeHours: 24 })
  assert.equal(state.counts.decision, 0)
  assert.equal(state.counts.ready, 1)
  assert.equal(state.counts.totalActive, 1)
  assert.equal(state.items[0].id, 'run-new-delivered')
  assert.equal(state.items[0].bucket, 'ready')
  assert.equal(state.items[0].pendingApproval, null)
})

test('24h freshness window filters stale non-running runs and unmounted workspaces while always keeping running runs', () => {
  const now = new Date('2026-12-21T12:00:00.000Z')
  const workspaces = [{ id: '02', name: '02 Raya', path: '/tmp/02' }]
  const runs = [
    {
      id: 'run-stale-ready',
      workspaceId: '02',
      title: '12-17 历史演练票',
      status: 'delivered',
      createdAt: '2026-12-17T08:00:00.000Z',
      updatedAt: '2026-12-17T09:00:00.000Z',
    },
    {
      id: 'run-stale-decision',
      workspaceId: '02',
      title: '12-18 历史失败票',
      status: 'failed',
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T09:00:00.000Z',
    },
    {
      id: 'run-long-running',
      workspaceId: '02',
      title: '长跑中的后台任务',
      status: 'running',
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T09:00:00.000Z',
    },
    {
      id: 'run-unmounted-ready',
      workspaceId: '07',
      title: '已下线工作区交付',
      status: 'delivered',
      createdAt: '2026-12-21T11:00:00.000Z',
      updatedAt: '2026-12-21T11:30:00.000Z',
    },
  ]

  const state = buildIslandState({ runs, workspaces, now, maxAgeHours: 24 })
  assert.equal(state.counts.decision, 0)
  assert.equal(state.counts.ready, 0)
  assert.equal(state.counts.running, 1)
  assert.equal(state.counts.totalActive, 1)
  assert.equal(state.items[0].id, 'run-long-running')
})

test('buildIslandState distinguishes technical_complete runs from unclosed delivered runs for acceptance and tear actions', () => {
  const now = new Date('2026-12-21T12:00:00.000Z')
  const runs = [
    {
      id: 'run-tech-complete-phase',
      workspaceId: '02',
      title: '技术收口完成票',
      status: 'delivered',
      accepted: false,
      receiptFlow: { headerPhase: 'technical_complete' },
      createdAt: '2026-12-21T11:00:00.000Z',
      updatedAt: '2026-12-21T11:45:00.000Z',
    },
    {
      id: 'run-tech-complete-label',
      workspaceId: '02',
      title: '技术通过待查阅票',
      status: 'delivered',
      statusLabel: '技术通过 · 待查阅',
      accepted: false,
      createdAt: '2026-12-21T11:00:00.000Z',
      updatedAt: '2026-12-21T11:40:00.000Z',
    },
    {
      id: 'run-unclosed-delivered',
      workspaceId: '02',
      title: '未收口新交付票',
      status: 'delivered',
      statusLabel: '待验收',
      accepted: false,
      createdAt: '2026-12-21T11:00:00.000Z',
      updatedAt: '2026-12-21T11:35:00.000Z',
    },
  ]

  const state = buildIslandState({ runs, now })
  assert.equal(state.counts.ready, 3)

  const byPhase = state.items.find((i) => i.id === 'run-tech-complete-phase')
  assert.equal(byPhase.isTechnicalComplete, true)
  assert.equal(byPhase.canConfirmAcceptance, false)
  assert.equal(byPhase.canTear, true)

  const byLabel = state.items.find((i) => i.id === 'run-tech-complete-label')
  assert.equal(byLabel.isTechnicalComplete, true)
  assert.equal(byLabel.canConfirmAcceptance, false)
  assert.equal(byLabel.canTear, true)

  const unclosed = state.items.find((i) => i.id === 'run-unclosed-delivered')
  assert.equal(unclosed.isTechnicalComplete, false)
  assert.equal(unclosed.canConfirmAcceptance, true)
  assert.equal(unclosed.canTear, true)
})

test('distillLiveAction maps build, test/verify, UI styling, and code edits accurately', () => {
  assert.equal(
    distillLiveAction({ run: { title: '重新编译 RayaCompanion.app 原生挂件' }, nodes: [{ agent: 'Gemini', status: 'running', summary: 'swift build 编译中' }], activeAgent: 'Gemini' }),
    '正在编译原生应用'
  )
  assert.equal(
    distillLiveAction({ run: { title: '灵动岛回归验收' }, nodes: [{ agent: 'DSH', status: 'running', summary: '执行单测' }], activeAgent: 'DSH' }),
    '正在运行测试验收'
  )
  assert.equal(
    distillLiveAction({ run: { title: '顶部灵动岛展开卡片视觉样式精修' }, nodes: [{ agent: 'Gemini', status: 'running', summary: '调整 CSS 卡片样式' }], activeAgent: 'Gemini' }),
    '正在调整界面样式'
  )
  assert.equal(
    distillLiveAction({ run: { title: '修改状态聚合逻辑' }, nodes: [{ agent: 'Gemini', status: 'running', summary: '修改代码并重构收敛器' }], activeAgent: 'Gemini' }),
    '正在修改代码文件'
  )
  assert.equal(
    distillLiveAction({ run: { status: 'queued', title: '新派发任务' }, nodes: [] }),
    '正在派发接单'
  )
})

test('distillConclusion strips markdown headings, local paths, backticks, sha256, and ticket ids within 22 chars', () => {
  const rawSummary = '### 执行结果：**已完成** `/Users/example/Documents/workspace-demo/02-work/raya/public/island.html` (ctrun-20261221-abc) sha256:9f86d081884c7d659a2feaa0c55ad015 #R-0092 一键撕票闭环修复，20/20 测试通过'
  const out = distillConclusion({ run: { summary: rawSummary }, nodes: [] })
  assert.ok(out.length > 0 && out.length <= 22, `expected <= 22 chars, got ${out.length}: ${out}`)
  assert.doesNotMatch(out, /#|\*\*|`/) 
  assert.doesNotMatch(out, /\/Users\/|02-work\/|sha256|ctrun-|#R-/i)
  assert.ok(out.includes('20/20'), `expected pass ratio preserved, got: ${out}`)

  assert.equal(distillConclusion({ run: { summary: '### `/Users/example/foo.md` sha256:abcdef123456' }, nodes: [] }), '已完成，可查阅并归档')
  assert.equal(formatCardTitle('【02 Raya】顶部灵动岛展开卡片极简重塑'), '顶部灵动岛展开卡片极简重塑')
})

test('buildIslandState switches activeAgent to DSH when Gemini finishes and hands off to running DSH node', () => {
  const now = new Date('2026-12-21T12:10:00.000Z')
  const state = buildIslandState({
    workspaces: [{ id: '02', name: 'workspace-demo', path: '/tmp/02' }],
    runs: [
      {
        id: 'run-relay',
        workspaceId: '02',
        title: '【02 Raya】灵动岛验收接力',
        status: 'running',
        chiefAgent: 'Gemini',
        createdAt: '2026-12-21T12:00:00.000Z',
        updatedAt: '2026-12-21T12:09:00.000Z',
        nodes: [
          { agent: 'Gemini', status: 'done', summary: '已完成代码修改', startedAt: '2026-12-21T12:00:00.000Z' },
          { agent: 'DSH', status: 'running', summary: '运行回归单测', startedAt: '2026-12-21T12:07:00.000Z' },
        ],
      },
    ],
    now,
  })

  assert.equal(state.items.length, 1)
  const item = state.items[0]
  assert.equal(item.originAgent, 'Gemini')
  assert.equal(item.activeAgent, 'DSH')
  assert.equal(item.workspaceShort, '02 Raya')
  assert.equal(item.cardTitle, '灵动岛验收接力')
  assert.equal(item.stageText, '正在运行测试验收')
  assert.equal(item.activeElapsedSec, 180)
  assert.equal(distillDecisionHint({ kind: 'readonly_review', detail: '共修改 3 个文件' }, {}, false), '等待复核变更（3 个文件）')
  assert.equal(distillDecisionHint(null, {}, true), '执行受阻，需排查处理')
})

test('buildIslandState keeps local-receipt-v2 internal handoff in running until technical_complete', () => {
  const now = new Date('2026-12-21T13:20:00.000Z')
  const baseRun = {
    id: 'run-local-v2-handoff',
    workspaceId: '02',
    title: '【02 Raya】内部流转分桶验证',
    status: 'delivered',
    chiefAgent: 'Codex',
    createdAt: '2026-12-21T13:00:00.000Z',
    updatedAt: '2026-12-21T13:15:00.000Z',
    receiptFlow: {
      entryMode: 'local-receipt-v2',
      headerPhase: 'delivered_pending_review',
    },
    nodes: [
      { agent: 'Codex', stepType: 'origin', status: 'done', summary: '派单' },
      { agent: 'Gemini', status: 'delivered', summary: '开发已交付' },
    ],
  }

  // 1. Gemini delivered, waiting for DSH internal review -> must stay in running, not ready
  const pendingDsh = buildIslandState({ runs: [baseRun], now })
  assert.equal(pendingDsh.counts.running, 1)
  assert.equal(pendingDsh.counts.ready, 0)
  assert.equal(pendingDsh.items[0].bucket, 'running')
  assert.equal(pendingDsh.items[0].stageText, '开发已交付，等待 DSH 验收')

  // 2. DSH returned review report, waiting for chief closeout -> still running with DSH stageText
  const pendingChief = buildIslandState({
    runs: [
      {
        ...baseRun,
        nodes: [
          ...baseRun.nodes,
          { agent: 'DSH', status: 'delivered', summary: '验收报告已回传' },
        ],
      },
    ],
    now,
  })
  assert.equal(pendingChief.counts.running, 1)
  assert.equal(pendingChief.counts.ready, 0)
  assert.equal(pendingChief.items[0].bucket, 'running')
  assert.equal(pendingChief.items[0].stageText, '验收已回传，等待总师收口')

  // 3. Once headerPhase becomes technical_complete -> enters ready
  const techDone = buildIslandState({
    runs: [
      {
        ...baseRun,
        receiptFlow: {
          entryMode: 'local-receipt-v2',
          headerPhase: 'technical_complete',
        },
      },
    ],
    now,
  })
  assert.equal(techDone.counts.running, 0)
  assert.equal(techDone.counts.ready, 1)
  assert.equal(techDone.items[0].bucket, 'ready')
  assert.equal(techDone.items[0].isTechnicalComplete, true)
})

test('buildIslandState shows active DSH while running, then returns activeAgent and jumpAgent to issuer on ready', () => {
  const now = new Date('2026-12-21T13:45:00.000Z')
  const baseRun = {
    id: 'run-issuer-return',
    workspaceId: '02',
    title: '【02 Raya】灵动岛图标与跳转回归',
    issuer: 'Antigravity',
    chiefAgent: 'Antigravity',
    status: 'running',
    createdAt: '2026-12-21T13:20:00.000Z',
    updatedAt: '2026-12-21T13:40:00.000Z',
    receiptFlow: {
      entryMode: 'local-receipt-v2',
      headerPhase: 'review_in_progress',
    },
    nodes: [
      { agent: 'Antigravity', stepType: 'origin', status: 'done', summary: '派单' },
      { agent: 'Gemini', status: 'done', summary: '开发已交付' },
      { agent: 'DSH', status: 'running', summary: '执行回归验证' },
    ],
  }

  // 1. Running: activeAgent shows current executor DSH, while jumpAgent targets issuer Antigravity
  const runningState = buildIslandState({ runs: [baseRun], now })
  assert.equal(runningState.items[0].bucket, 'running')
  assert.equal(runningState.items[0].activeAgent, 'DSH')
  assert.equal(runningState.items[0].issuerAgent, 'Antigravity')
  assert.equal(runningState.items[0].jumpAgent, 'Antigravity')

  // 2. Ready (technical_complete): activeAgent & jumpAgent regress to issuer Antigravity (never DSH)
  const readyState = buildIslandState({
    runs: [
      {
        ...baseRun,
        status: 'delivered',
        summary: '我按照你列出的验收项，完成了底层回归测试',
        receiptFlow: {
          entryMode: 'local-receipt-v2',
          headerPhase: 'technical_complete',
          technicalCloseout: {
            summary: '我按照你列出的验收项，品牌图标与总控直跳已验收通过',
          },
        },
        nodes: [
          { agent: 'Antigravity', stepType: 'origin', status: 'done', summary: '派单' },
          { agent: 'Gemini', status: 'done', summary: '开发已交付' },
          { agent: 'DSH', status: 'delivered', summary: '全量单测通过' },
        ],
      },
    ],
    now,
  })
  assert.equal(readyState.items[0].bucket, 'ready')
  assert.equal(readyState.items[0].activeAgent, 'Antigravity')
  assert.equal(readyState.items[0].issuerAgent, 'Antigravity')
  assert.equal(readyState.items[0].jumpAgent, 'Antigravity')
  assert.equal(readyState.items[0].stageText, '品牌图标与总控直跳已验收通过')

  // 3. distillConclusion prefers technicalCloseout.summary over run.summary and strips preamble
  assert.equal(
    distillConclusion({
      run: {
        summary: '旧版执行日志摘要',
        receiptFlow: {
          technicalCloseout: { summary: '我按照你列出的验收项，全部图标已替换为官方资源' },
        },
      },
      nodes: [{ agent: 'DSH', status: 'delivered', summary: '节点摘要' }],
    }),
    '全部图标已替换为官方资源'
  )
})

test('readLocalCodexQuota parses real rate_limits from newest jsonl and safely returns null on empty or missing dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'raya-codex-quota-test-'))
  try {
    const emptyDir = path.join(tmp, 'empty')
    fs.mkdirSync(emptyDir, { recursive: true })
    assert.equal(readLocalCodexQuota({ sessionsDir: emptyDir }), null)
    assert.equal(readLocalCodexQuota({ sessionsDir: path.join(tmp, 'non-existent') }), null)

    const sessionDayDir = path.join(tmp, 'sessions', '2026', '12', '21')
    fs.mkdirSync(sessionDayDir, { recursive: true })
    const jsonlPath = path.join(sessionDayDir, 'rollout-20261221-test.jsonl')
    const lines = [
      JSON.stringify({ timestamp: '2026-12-21T14:00:00.000Z', type: 'session_meta', payload: { id: 's1' } }),
      JSON.stringify({
        timestamp: '2026-12-21T14:20:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { used_percent: 17, resets_at: 1797868800 },
            secondary: { used_percent: 51, resets_at: 1798473600 },
          },
        },
      }),
      JSON.stringify({ timestamp: '2026-12-21T14:21:00.000Z', type: 'event_msg', payload: { type: 'agent_message' } }),
    ]
    fs.writeFileSync(jsonlPath, `${lines.join('\n')}\n`, 'utf8')

    const quota = readLocalCodexQuota({ sessionsDir: path.join(tmp, 'sessions') })
    assert.ok(quota, 'expected parsed Codex quota')
    assert.equal(quota.agent, 'Codex')
    assert.equal(quota.source, 'local-codex-session')
    assert.equal(quota.fiveHourRemainingPct, 83)
    assert.equal(quota.weeklyRemainingPct, 49)
    assert.equal(quota.fiveHourUsedPct, 17)
    assert.equal(quota.weeklyUsedPct, 51)
    assert.equal(quota.fiveHourResetsAt, new Date(1797868800 * 1000).toISOString())
    assert.equal(quota.weeklyResetsAt, new Date(1798473600 * 1000).toISOString())
    assert.equal(quota.sampledAt, '2026-12-21T14:20:00.000Z')

    const state = buildIslandState({ runs: [], codexQuota: quota })
    assert.deepEqual(state.quotas, { codex: quota })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
