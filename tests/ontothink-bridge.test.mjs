// 知识图谱桥（KnowledgeBridge）知识衔接层与上下文包自动构建单测
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { OntoThinkBridge } from '../src/ontothink-bridge.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import { createInitialSessionState } from '../src/state-machine.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-ontothink-'))
  const dataDir = path.join(dir, 'data')
  const docsRoot = path.join(dir, 'docs')
  const wsDir = path.join(docsRoot, '02-raya-control-tower')
  const wikiRoot = path.join(dir, 'wiki')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(path.join(wikiRoot, 'concepts'), { recursive: true })
  mkdirSync(path.join(wikiRoot, 'notes'), { recursive: true })

  writeFileSync(
    path.join(wsDir, 'BRIEF.md'),
    [
      '# 02-raya-control-tower Brief',
      '',
      'Raya 3.0 作为统一的多 Agent 编排底座，负责把 DSH、Codex、WorkBuddy 与知识图谱桥（KnowledgeBridge）知识衔接层打通。',
      '核心目标：append-only 知识事件落盘、断点续传确认、以及跨 Agent 上下文包自动构建。',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    path.join(wsDir, 'WORKORDERS.md'),
    [
      '# WORKORDERS',
      '',
      '## Open Loops',
      '- [ ] 完成 OntoThink 事件增量拉取与断点续传',
      '- [ ] 验证上下文包 maxChars 上限与路径防穿越',
      '- [x] 已完成基础目录初始化',
      '',
      '| 日期 | Agent | 状态 | 任务 | 产出 | 待办 |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |',
      '| 2026-12-13 | Codex | DONE | 落地 ontothink-bridge.mjs | src/ontothink-bridge.mjs | 补单测 |',
      '| 2026-12-12 | DSH | DONE | 设计跨 Agent 互派协议 | src/orchestration-engine.mjs | 联调 |',
      '| 2026-12-11 | Gemini | DONE | 构建三栏前端只读接口 | src/server.mjs | 验收 |',
      '| 2026-12-10 | WorkBuddy | DONE | 旧工单（第4条不应出现在最近3条） | old.md | 无 |',
    ].join('\n'),
    'utf8',
  )

  // 4 篇 mock Wiki 文档（测试最多只取 3 篇且单篇截断 <= 400 字）
  writeFileSync(
    path.join(wikiRoot, 'concepts', 'ontothink-architecture.md'),
    `# OntoThink 知识衔接架构\n\n知识图谱桥（KnowledgeBridge）采用 append-only JSONL 记录高价值协同事件。${'知识上下文细节。'.repeat(80)}`,
    'utf8',
  )
  writeFileSync(
    path.join(wikiRoot, 'concepts', 'raya-context-pack.md'),
    '# Raya 上下文包规范\n\n上下文包需要聚合 BRIEF.md、WORKORDERS.md、最近完工摘要与 Wiki 摘录，为 OntoThink 与子 Agent 提供高信噪比首轮 prompt。',
    'utf8',
  )
  writeFileSync(
    path.join(wikiRoot, 'notes', 'multi-agent-memory.md'),
    '# 多 Agent 记忆同步\n\n跨 Agent 记忆依赖 OntoThink 游标消费与 ack 断点续传机制。',
    'utf8',
  )
  writeFileSync(
    path.join(wikiRoot, 'notes', 'extra-ontothink-4th.md'),
    '# OntoThink 补充笔记\n\n这是第 4 篇含 OntoThink 关键词的笔记，用于验证最多返回 3 篇。',
    'utf8',
  )

  // 外部敏感文件 + 指向它的逃逸符号链接
  const secretFile = path.join(dir, 'outside-secret.md')
  writeFileSync(secretFile, '# TOP SECRET OntoThink\n\nLEAK_TOKEN_DO_NOT_READ_99999', 'utf8')
  symlinkSync(secretFile, path.join(wikiRoot, 'escape-ontothink.md'))

  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { dir, dataDir, docsRoot, wsDir, wikiRoot, cleanup }
}

// ── 1. 事件落盘、过滤非白名单、幂等去重与 sinceSeq / unackedOnly 增量拉取 ──
test('OntoThinkBridge: 事件落盘、去重与 sinceSeq / workspaceId / unackedOnly 增量拉取', () => {
  const { dataDir, cleanup } = makeFixture()
  try {
    const bridge = new OntoThinkBridge({ dataDir })

    // 非白名单事件不落盘
    const ignored = bridge.recordOrchEvent('orch.dispatched', {
      workspaceId: '02',
      runId: 'run-1',
      taskId: 'task-1',
      dispatchId: 'dsp-1',
    })
    assert.equal(ignored, null)
    assert.equal(existsSync(path.join(dataDir, 'ontothink-events.jsonl')), false)

    // 3 类高价值事件落盘
    const ev1 = bridge.recordOrchEvent('orch.worker_done', {
      workspaceId: '02',
      runId: 'run-1',
      taskId: 'task-1',
      dispatchId: 'dsp-1',
      agent: 'Codex',
      summary: '完成 ontothink-bridge 核心实现',
      files: ['src/ontothink-bridge.mjs', 'src/ontothink-bridge.mjs'],
    })
    assert.ok(ev1 && ev1.id.startsWith('ot-'))
    assert.equal(ev1.seq, 1)
    assert.equal(ev1.acked, false)
    assert.deepEqual(ev1.files, ['src/ontothink-bridge.mjs'])

    // 幂等去重：相同业务事件重复写入返回原记录，不递增 seq、不重复追加 JSONL
    const ev1Dup = bridge.recordOrchEvent('orch.worker_done', {
      workspaceId: '02',
      runId: 'run-1',
      taskId: 'task-1',
      dispatchId: 'dsp-1',
      agent: 'Codex',
      summary: '完成 ontothink-bridge 核心实现',
      files: ['src/ontothink-bridge.mjs'],
    })
    assert.equal(ev1Dup.id, ev1.id)
    assert.equal(ev1Dup.seq, 1)

    const ev2 = bridge.recordOrchEvent('orch.gate_resolved', {
      workspaceId: '02',
      runId: 'run-1',
      taskId: 'task-1',
      dispatchId: 'dsp-1',
      decision: 'approved',
      reason: '同意上线衔接层',
    })
    assert.equal(ev2.seq, 2)
    assert.match(ev2.summary, /approved/)

    const ev3 = bridge.recordOrchEvent('approval.decided', {
      workspaceId: '06',
      approvalId: 'ap-9',
      agent: 'DSH',
      title: '知识桥知识提案审批',
      decision: 'approve',
      reason: '通过入库',
    })
    assert.equal(ev3.seq, 3)

    // 验证 JSONL 文件只有 3 行
    const lines = readFileSync(path.join(dataDir, 'ontothink-events.jsonl'), 'utf8')
      .trim()
      .split('\n')
    assert.equal(lines.length, 3)

    // 按 workspaceId / sinceSeq / limit 增量拉取
    assert.equal(bridge.listEvents({ workspaceId: '02' }).length, 2)
    assert.deepEqual(
      bridge.listEvents({ sinceSeq: 1 }).map((e) => e.seq),
      [2, 3],
    )
    assert.deepEqual(
      bridge.listEvents({ sinceSeq: 1, limit: 1 }).map((e) => e.seq),
      [2],
    )

    // ack 后配合 unackedOnly 过滤
    bridge.ackEvents([ev1.id])
    const unacked02 = bridge.listEvents({ workspaceId: '02', unackedOnly: true })
    assert.deepEqual(
      unacked02.map((e) => e.id),
      [ev2.id],
    )
    assert.equal(unacked02[0].acked, false)
  } finally {
    cleanup()
  }
})

// ── 2. ackEvents 持久化：重建实例后仍记住已确认状态（支持断点续传） ──
test('OntoThinkBridge: ackEvents 持久化至 ontothink-acks.json，重建实例后保持断点续传', () => {
  const { dataDir, cleanup } = makeFixture()
  try {
    const b1 = new OntoThinkBridge({ dataDir })
    const e1 = b1.recordOrchEvent('orch.worker_done', {
      workspaceId: '02',
      taskId: 't-1',
      dispatchId: 'd-1',
      agent: 'Codex',
      summary: '任务 1 完工',
    })
    const e2 = b1.recordOrchEvent('orch.worker_done', {
      workspaceId: '02',
      taskId: 't-2',
      dispatchId: 'd-2',
      agent: 'DSH',
      summary: '任务 2 完工',
    })

    const ackRes = b1.ackEvents([e1.id])
    assert.equal(ackRes.ok, true)
    assert.equal(ackRes.newlyAcked, 1)
    assert.equal(ackRes.totalAcked, 1)
    assert.equal(existsSync(path.join(dataDir, 'ontothink-acks.json')), true)

    // 模拟进程重启：新建实例从磁盘恢复事件与 acks 游标
    const b2 = new OntoThinkBridge({ dataDir })
    const all = b2.listEvents({ workspaceId: '02' })
    assert.equal(all.length, 2)
    assert.equal(all.find((e) => e.id === e1.id).acked, true)
    assert.equal(all.find((e) => e.id === e2.id).acked, false)

    const unacked = b2.listEvents({ workspaceId: '02', unackedOnly: true })
    assert.deepEqual(
      unacked.map((e) => e.id),
      [e2.id],
    )

    // 重启后再写入新事件，seq 单调延续为 3
    const e3 = b2.recordOrchEvent('orch.worker_done', {
      workspaceId: '02',
      taskId: 't-3',
      dispatchId: 'd-3',
      agent: 'Gemini',
      summary: '任务 3 完工',
    })
    assert.equal(e3.seq, 3)
  } finally {
    cleanup()
  }
})

// ── 3. buildContextPack 聚合 BRIEF / WORKORDERS / 最近 3 条完工摘要 / mock Wiki 摘录 ──
test('OntoThinkBridge: buildContextPack 正确聚合 BRIEF、WORKORDERS、最近完工摘要与最多 3 篇 Wiki 摘录', () => {
  const { dataDir, docsRoot, wsDir, wikiRoot, cleanup } = makeFixture()
  try {
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: wsDir })
    const bridge = new OntoThinkBridge({ dataDir, registry, wikiRoot })

    // 写入 4 条完工事件，应只取最近 3 条
    for (let i = 1; i <= 4; i += 1) {
      bridge.recordOrchEvent('orch.worker_done', {
        workspaceId: '02',
        runId: 'run-pack',
        taskId: `task-${i}`,
        dispatchId: `dsp-${i}`,
        agent: 'Codex',
        summary: `完工摘要第 ${i} 条`,
        files: [`src/file-${i}.mjs`],
      })
    }

    const pack = bridge.buildContextPack({
      workspaceId: '02',
      query: 'OntoThink 上下文包',
      maxChars: 3600,
    })

    assert.equal(pack.ok, true)
    assert.equal(pack.workspaceId, '02')
    assert.equal(pack.charCount, pack.markdown.length)
    assert.ok(pack.charCount <= 3600)

    // 聚合内容检查
    assert.match(pack.markdown, /02-raya-control-tower Brief/)
    assert.match(pack.markdown, /Open Loops/)
    assert.match(pack.markdown, /完成 OntoThink 事件增量拉取与断点续传/)
    assert.match(pack.markdown, /落地 ontothink-bridge\.mjs/)
    assert.doesNotMatch(pack.markdown, /旧工单（第4条不应出现在最近3条）/)

    // 最近 3 条完工摘要（2, 3, 4），不含第 1 条
    assert.match(pack.markdown, /完工摘要第 4 条/)
    assert.match(pack.markdown, /完工摘要第 3 条/)
    assert.match(pack.markdown, /完工摘要第 2 条/)
    assert.doesNotMatch(pack.markdown, /完工摘要第 1 条/)

    // Wiki 最多 3 篇，且单篇摘录 <= 400 字
    const wikiSources = pack.sources.filter((s) => s.kind === 'wiki')
    assert.ok(wikiSources.length >= 1 && wikiSources.length <= 3)
    const wikiSection = pack.markdown.split('## 相关知识摘录（Wiki）')[1] || ''
    const excerptBlocks = wikiSection.split(/\n### /).slice(1)
    assert.ok(excerptBlocks.length <= 3)
    for (const block of excerptBlocks) {
      const body = block.split('\n').slice(1).join('\n').trim()
      assert.ok(body.length <= 400, `单篇 Wiki 摘录超过 400 字：${body.length}`)
    }
  } finally {
    cleanup()
  }
})

// ── 4. buildContextPack 严格遵守 maxChars 上限与符号链接逃逸防护 ──
test('OntoThinkBridge: buildContextPack 严格遵守 maxChars 上限并阻断符号链接路径穿越', () => {
  const { dataDir, docsRoot, wsDir, wikiRoot, cleanup } = makeFixture()
  try {
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: wsDir })
    const bridge = new OntoThinkBridge({ dataDir, registry, wikiRoot })

    // 专门用指向逃逸文件里独有关键词的 query 检索，验证符号链接被 realpath 拦截
    const secPack = bridge.buildContextPack({
      workspaceId: '02',
      query: 'LEAK_TOKEN_DO_NOT_READ_99999 OntoThink',
      maxChars: 3600,
    })
    assert.doesNotMatch(secPack.markdown, /LEAK_TOKEN_DO_NOT_READ_99999/)
    assert.ok(!secPack.sources.some((s) => String(s.path || '').includes('escape-ontothink')))

    // 严格遵守较小的 maxChars 上限
    const tightPack = bridge.buildContextPack({
      workspaceId: '02',
      query: 'OntoThink',
      maxChars: 220,
    })
    assert.equal(tightPack.ok, true)
    assert.equal(tightPack.charCount, tightPack.markdown.length)
    assert.ok(tightPack.charCount <= 220, `charCount ${tightPack.charCount} 超过上限 220`)
  } finally {
    cleanup()
  }
})

// ── 5. HTTP E2E：createRayaServer({ port: 0 }) 实测 3 条 /api/v6/ontothink/* 与 orch.done 自动入库 ──
test('HTTP E2E: /api/v6/orch/done 自动入库 + /api/v6/ontothink/events、ack、context-pack 全链路', async () => {
  const { dataDir, docsRoot, wsDir, wikiRoot, cleanup } = makeFixture()
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    activeMatterRoot: wsDir,
    wikiRoot,
    apiToken: 'tok-ontothink-e2e-123456',
    enableWatcher: false,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
  })
  app.orchEngine.dispatchChild = null

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    app.store.createSession({
      id: 'sess-main-ot',
      workspaceId: '02',
      agent: 'DSH',
      title: '#S 主窗口',
      state: createInitialSessionState(),
    })

    // 1) 通过 HTTP 派单并回执完工，自动触发 orch.worker_done 写入 OntoThinkBridge
    const dispRes = await fetch(`${base}/api/v6/orch/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        fromSessionId: 'sess-main-ot',
        toAgent: 'Codex',
        title: '知识桥衔接层开发',
        spec: '实现 OntoThinkBridge 与 HTTP 接口',
        writeScope: 'read-only',
      }),
    })
    assert.equal(dispRes.status, 200)
    const dispatched = await dispRes.json()

    const doneRes = await fetch(`${base}/api/v6/orch/done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        taskId: dispatched.task.id,
        dispatchId: dispatched.dispatch.id,
        summary: '已完成知识桥知识衔接层开发',
        files: ['src/ontothink-bridge.mjs', 'src/server.mjs'],
      }),
    })
    assert.equal(doneRes.status, 200)

    // 2) GET /api/v6/ontothink/events 拉取未确认事件
    const evRes = await fetch(`${base}/api/v6/ontothink/events?workspaceId=02&sinceSeq=0&unackedOnly=1`)
    assert.equal(evRes.status, 200)
    const evBody = await evRes.json()
    assert.equal(evBody.ok, true)
    assert.equal(evBody.events.length, 1)
    const ev = evBody.events[0]
    assert.equal(ev.type, 'orch.worker_done')
    assert.equal(ev.workspaceId, '02')
    assert.equal(ev.taskId, dispatched.task.id)
    assert.equal(ev.dispatchId, dispatched.dispatch.id)
    assert.equal(ev.agent, 'Codex')
    assert.equal(ev.summary, '已完成知识桥知识衔接层开发')
    assert.deepEqual(ev.files, ['src/ontothink-bridge.mjs', 'src/server.mjs'])
    assert.equal(ev.acked, false)

    // 3) POST /api/v6/ontothink/events/ack（含参数校验）
    const badAck = await fetch(`${base}/api/v6/ontothink/events/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: 'not-an-array' }),
    })
    assert.equal(badAck.status, 400)

    const ackRes = await fetch(`${base}/api/v6/ontothink/events/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [ev.id] }),
    })
    assert.equal(ackRes.status, 200)
    const ackBody = await ackRes.json()
    assert.equal(ackBody.ok, true)
    assert.equal(ackBody.newlyAcked, 1)

    // 确认后 unackedOnly=1 返回空
    const afterAck = await (await fetch(`${base}/api/v6/ontothink/events?workspaceId=02&unackedOnly=1`)).json()
    assert.equal(afterAck.events.length, 0)

    // 4) POST /api/v6/ontothink/context-pack（含参数校验与上下文拼装）
    const badPack = await fetch(`${base}/api/v6/ontothink/context-pack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(badPack.status, 400)

    const packRes = await fetch(`${base}/api/v6/ontothink/context-pack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        query: 'OntoThink 知识衔接',
        maxChars: 1800,
      }),
    })
    assert.equal(packRes.status, 200)
    const pack = await packRes.json()
    assert.equal(pack.ok, true)
    assert.equal(pack.workspaceId, '02')
    assert.ok(pack.charCount <= 1800)
    assert.match(pack.markdown, /已完成知识桥知识衔接层开发/)
    assert.match(pack.markdown, /02-raya-control-tower Brief/)
    assert.ok(pack.sources.some((s) => s.kind === 'wiki'))
    assert.ok(pack.sources.some((s) => s.kind === 'ontothink_events'))
  } finally {
    await app.close()
    cleanup()
  }
})

// ── 6. HTTP E2E：DecisionGate 决议自动触发 orch.gate_resolved 入库并支持 sinceSeq 增量拉取 ──
test('HTTP E2E: /api/v6/orch/gate/:id/resolve 自动触发 orch.gate_resolved 入库并支持 sinceSeq 增量拉取', async () => {
  const { dataDir, docsRoot, wsDir, wikiRoot, cleanup } = makeFixture()
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    activeMatterRoot: wsDir,
    wikiRoot,
    apiToken: 'tok-ontothink-gate-123456',
    enableWatcher: false,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
  })
  app.orchEngine.dispatchChild = null

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    app.store.createSession({
      id: 'sess-gate-ot',
      workspaceId: '02',
      agent: 'DSH',
      title: '#S 门禁主窗口',
      state: createInitialSessionState(),
    })

    const dispatched = await (
      await fetch(`${base}/api/v6/orch/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: '02',
          fromSessionId: 'sess-gate-ot',
          toAgent: 'Gemini',
          spec: '评估门禁同步',
          writeScope: 'read-only',
        }),
      })
    ).json()

    const gate = await (
      await fetch(`${base}/api/v6/orch/gate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          taskId: dispatched.task.id,
          dispatchId: dispatched.dispatch.id,
          question: '是否允许同步门禁决议到知识桥？',
        }),
      })
    ).json()

    const resolvedRes = await fetch(`${base}/api/v6/orch/gate/${gate.approval.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved', reason: '允许同步至知识桥事件流' }),
    })
    assert.equal(resolvedRes.status, 200)

    const ev1 = await (await fetch(`${base}/api/v6/ontothink/events?workspaceId=02`)).json()
    assert.equal(ev1.events.length, 1)
    assert.equal(ev1.events[0].type, 'orch.gate_resolved')
    assert.equal(ev1.events[0].seq, 1)
    assert.match(ev1.events[0].summary, /允许同步至知识桥事件流/)

    // 接着完工，测试 sinceSeq=1 增量拉取只返回第 2 条
    await fetch(`${base}/api/v6/orch/done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        taskId: dispatched.task.id,
        dispatchId: dispatched.dispatch.id,
        summary: '门禁任务已完工',
      }),
    })

    const delta = await (await fetch(`${base}/api/v6/ontothink/events?workspaceId=02&sinceSeq=1`)).json()
    assert.equal(delta.events.length, 1)
    assert.equal(delta.events[0].type, 'orch.worker_done')
    assert.equal(delta.events[0].seq, 2)
  } finally {
    await app.close()
    cleanup()
  }
})
