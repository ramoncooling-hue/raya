import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createRayaServer, composeChildHandoffPrompt } from '../src/server.mjs'
import { createInitialSessionState, reduceSessionEvent } from '../src/state-machine.mjs'

function setupFixture(baseDir) {
  const docsRoot = path.join(baseDir, 'docs')
  const ws02 = path.join(docsRoot, '02-raya-control-tower')
  mkdirSync(ws02, { recursive: true })

  writeFileSync(
    path.join(ws02, 'BRIEF.md'),
    '# 02-raya-control-tower\n\n## 目标\n打造 Raya 3.0 跨 Agent 无缝衔接底座与知识图谱桥知识桥接。\n',
    'utf8',
  )
  const today = new Date().toISOString().slice(0, 10)
  writeFileSync(
    path.join(ws02, 'WORKORDERS.md'),
    [
      '# WORKORDERS',
      '',
      '## Open Loops',
      '- [ ] 打通子会话首轮上下文自动注入',
      '',
      '| 日期 | Agent | 状态 | 承接任务 | 产出路径 | 遗留待办 |',
      '| --- | --- | --- | --- | --- | --- |',
      `| ${today} | Codex | DONE | 完成 OntoThinkBridge | src/ontothink-bridge.mjs | 无 |`,
    ].join('\n'),
    'utf8',
  )

  const wikiRoot = path.join(baseDir, 'wiki')
  mkdirSync(path.join(wikiRoot, 'arch'), { recursive: true })
  writeFileSync(
    path.join(wikiRoot, 'arch', 'handoff-design.md'),
    '# 跨 Agent 无缝衔接设计\n\n派单时必须将父会话近期对话与 OntoThink 上下文包一并注入子会话首轮提示词。\n',
    'utf8',
  )
  writeFileSync(
    path.join(wikiRoot, 'large-page.md'),
    `# 超大页面测试\n\n${'A'.repeat(40 * 1024)}\n`,
    'utf8',
  )

  const calendarCachePath = path.join(baseDir, 'calendar-cache.json')
  writeFileSync(
    calendarCachePath,
    JSON.stringify({
      events: [
        { id: 'cal-today-1', title: 'Raya 3.0 架构评审', day: today, startHour: 10, duration: 1 },
        { id: 'cal-other-1', title: '下周复盘', day: '2099-01-01', startHour: 14, duration: 1 },
      ],
    }),
    'utf8',
  )

  return { docsRoot, wikiRoot, calendarCachePath, today }
}

test('1. composeChildHandoffPrompt 纯函数正确融合 preamble、父会话最近 4 条（单条 <=300 字）与 OntoThink 上下文包', () => {
  const longText = '超长对话内容'.repeat(80) // > 300 chars
  const msgs = [
    { role: 'user', who: 'Owner', content: '第1条很早的消息（应被裁掉）' },
    { role: 'agent', who: 'DSH', content: '第2条很早的消息（应被裁掉）' },
    { role: 'user', who: 'Owner', content: '第3条消息：请重构首页指标' },
    { role: 'agent', who: 'DSH', content: '第4条消息：收到，准备派给 Codex' },
    { role: 'user', who: 'Owner', content: longText },
    { role: 'agent', who: 'DSH', content: '第6条消息：已确认需求细节' },
  ]
  const out = composeChildHandoffPrompt({
    preamble: '[Raya 跨 Agent 派单] Codex · 补齐首页统计',
    recentParentMessages: msgs,
    contextPack: { markdown: '# 上下文包（02）\n\n## BRIEF 核心\nRaya 3.0 架构' },
    spec: '补齐首页统计 stats 字段',
  })

  assert.match(out, /\[Raya 跨 Agent 派单\] Codex/)
  assert.match(out, /上游对话摘要/)
  assert.doesNotMatch(out, /第1条很早的消息/)
  assert.doesNotMatch(out, /第2条很早的消息/)
  assert.match(out, /第3条消息：请重构首页指标/)
  assert.match(out, /第6条消息：已确认需求细节/)
  assert.match(out, /项目与知识上下文（OntoThink）/)
  assert.match(out, /Raya 3\.0 架构/)

  // 单条消息截断至 300 字以内
  const longLine = out.split('\n').find((l) => l.includes('超长对话内容')) || ''
  assert.ok(longLine.length <= 320, `期望截断后 <= 320，实际 ${longLine.length}`)
})

test('2. dispatchChild 自动注入 OntoThink 上下文包与父会话最近 4 条有效对话', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-handoff-inject-'))
  const { docsRoot, wikiRoot, calendarCachePath } = setupFixture(dir)
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot,
    wikiRoot,
    calendarCachePath,
    apiToken: 'tok-handoff-1234567890',
    enableWatcher: false,
    autoImportOnStart: false,
    disableOrchAutoWake: true,
    disableBrainLocalCli: true,
  })
  // 拦截子回合真正执行，捕获传入 prompt，避免测试拉起真实本地 CLI
  const capturedTurns = []
  app.runtime.runTurn = ({ session, prompt }) => {
    capturedTurns.push({ sessionId: session.id, agent: session.agent, prompt })
  }

  const { port } = await app.listen()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  app.store.createSession({
    id: 'sess-parent-handoff',
    workspaceId: '02',
    agent: 'DSH',
    title: '主会话',
    state: createInitialSessionState(),
  })
  app.store.addMessage({ sessionId: 'sess-parent-handoff', role: 'user', who: 'Owner', content: '历史消息-0（应被裁掉）' })
  app.store.addMessage({ sessionId: 'sess-parent-handoff', role: 'user', who: 'Owner', content: '上游需求：无缝衔接子 Agent 对话' })
  app.store.addMessage({ sessionId: 'sess-parent-handoff', role: 'agent', who: 'DSH', content: '明白，我将把 BRIEF 与最近对话注入 Codex' })
  app.store.addMessage({ sessionId: 'sess-parent-handoff', role: 'user', who: 'Owner', content: '注意单条消息最多 300 字' })
  app.store.addMessage({ sessionId: 'sess-parent-handoff', role: 'agent', who: 'DSH', content: '好的，马上派单执行' })

  const res = await fetch(`${baseUrl}/api/v6/orch/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaceId: '02',
      fromSessionId: 'sess-parent-handoff',
      toAgent: 'Codex',
      title: '无缝衔接设计实现',
      spec: '实现跨 Agent 无缝衔接提示词注入',
      writeScope: 'read-only',
    }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  const childSessionId = body.dispatch.toSessionId
  assert.ok(childSessionId)

  // 等待 setImmediate 触发 startTurn
  await new Promise((r) => setTimeout(r, 30))

  const childSess = app.store.getSession(childSessionId)
  const sysMsg = childSess.messages.find((m) => m.who === 'Orch Dispatcher')
  assert.ok(sysMsg, '子会话应包含 Orch Dispatcher 初始上下文消息')
  assert.match(sysMsg.content, /上游对话摘要/)
  assert.doesNotMatch(sysMsg.content, /历史消息-0/)
  assert.match(sysMsg.content, /上游需求：无缝衔接子 Agent 对话/)
  assert.match(sysMsg.content, /打通子会话首轮上下文自动注入/)
  assert.match(sysMsg.content, /跨 Agent 无缝衔接设计/)

  assert.equal(capturedTurns.length, 1)
  assert.equal(capturedTurns[0].sessionId, childSessionId)
  assert.equal(capturedTurns[0].prompt, sysMsg.content)
})

test('3. GET /api/v6/home/overview 返回真实执行指标 stats', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-home-stats-'))
  const { docsRoot, wikiRoot, calendarCachePath } = setupFixture(dir)
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot,
    wikiRoot,
    calendarCachePath,
    apiToken: 'tok-stats-1234567890',
    enableWatcher: false,
    autoImportOnStart: false,
    disableOrchAutoWake: true,
    disableBrainLocalCli: true,
  })
  const { port } = await app.listen()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 种下 1 个运行中会话 + 1 个今日空闲会话 + 1 个待审批单
  const runningState = reduceSessionEvent(createInitialSessionState(), { type: 'TURN_STARTED', dispatchId: 'd-run' }).state
  app.store.createSession({
    id: 'sess-run-1',
    workspaceId: '02',
    agent: 'Codex',
    title: '运行中任务',
    state: runningState,
  })
  app.store.createSession({
    id: 'sess-idle-1',
    workspaceId: '02',
    agent: 'DSH',
    title: '今日已完成任务',
    state: createInitialSessionState(),
  })
  app.store.createApproval({
    sessionId: 'sess-run-1',
    workspaceId: '02',
    agent: 'Codex',
    kind: 'approval',
    title: '待拍板审批',
    detail: '确认指标统计',
  })

  const res = await fetch(`${baseUrl}/api/v6/home/overview`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.ok(body.stats && typeof body.stats === 'object')
  assert.equal(body.stats.runningCount, 1)
  assert.ok(body.stats.todayCompletedCount >= 2, `期望今日完成 >= 2（含今日会话+今日工单），实际 ${body.stats.todayCompletedCount}`)
  assert.equal(body.stats.pendingApprovalsCount, 1)
  assert.equal(body.stats.todayEventsCount, 1)
  assert.ok(body.stats.activeWorkspacesCount >= 1)
  assert.equal(body.stats.totalSessionsCount, 2)
})

test('4. 流转节点提醒：SSE 广播 orch.notice 且 GET /api/v6/orch/notices 聚合近期提醒', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-orch-notices-'))
  const { docsRoot, wikiRoot, calendarCachePath } = setupFixture(dir)
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot,
    wikiRoot,
    calendarCachePath,
    apiToken: 'tok-notice-1234567890',
    enableWatcher: false,
    autoImportOnStart: false,
    disableOrchAutoWake: true,
    disableBrainLocalCli: true,
  })
  const { port } = await app.listen()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 建立 SSE 连接捕获实时 orch.notice
  const sseAbort = new AbortController()
  const sseRes = await fetch(`${baseUrl}/api/v6/events`, { signal: sseAbort.signal })
  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  let sseBuffer = ''
  const sseNotices = []
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        sseBuffer += decoder.decode(value, { stream: true })
        const frames = sseBuffer.split('\n\n')
        sseBuffer = frames.pop() || ''
        for (const frame of frames) {
          if (frame.includes('event: orch.notice')) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data:'))
            if (dataLine) sseNotices.push(JSON.parse(dataLine.slice(5).trim()))
          }
        }
      }
    } catch { /* aborted on cleanup */ }
  })()
  t.after(async () => {
    sseAbort.abort()
    await pump
  })

  // 准备 run / task / dispatch 并触发 gate -> resolve -> done
  app.store.createSession({ id: 'sess-n-main', workspaceId: '02', agent: 'DSH', title: '主', state: createInitialSessionState() })
  app.store.createSession({ id: 'sess-n-sub', workspaceId: '02', agent: 'Codex', title: '子', state: createInitialSessionState() })
  const run = app.store.createOrchRun({ workspaceId: '02', rootSessionId: 'sess-n-main', title: 'Notice Run' })
  const task = app.store.createOrchTask({ runId: run.id, workspaceId: '02', title: '提醒验证', spec: 'spec', status: 'running' })
  const dispatch = app.store.createOrchDispatch({
    runId: run.id,
    taskId: task.id,
    workspaceId: '02',
    fromSessionId: 'sess-n-main',
    toSessionId: 'sess-n-sub',
    toAgent: 'Codex',
    status: 'running',
  })

  const gate = await (
    await fetch(`${baseUrl}/api/v6/orch/gate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: task.id, dispatchId: dispatch.id, question: '确认发布？' }),
    })
  ).json()
  assert.equal(gate.ok, true)

  const resolved = await (
    await fetch(`${baseUrl}/api/v6/orch/gate/${encodeURIComponent(gate.approval.id)}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', reason: '通过校验，允许继续' }),
    })
  ).json()
  assert.equal(resolved.ok, true)

  const done = await (
    await fetch(`${baseUrl}/api/v6/orch/done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: task.id, dispatchId: dispatch.id, summary: '提醒链路验证完工' }),
    })
  ).json()
  assert.equal(done.ok, true)

  await new Promise((r) => setTimeout(r, 60))
  const kinds = sseNotices.map((n) => n.kind)
  assert.ok(kinds.includes('approval.created'), `SSE 缺少 approval.created notice: ${JSON.stringify(kinds)}`)
  assert.ok(kinds.includes('orch.gate_resolved'), `SSE 缺少 orch.gate_resolved notice: ${JSON.stringify(kinds)}`)
  assert.ok(kinds.includes('orch.worker_done'), `SSE 缺少 orch.worker_done notice: ${JSON.stringify(kinds)}`)

  const noticesRes = await fetch(`${baseUrl}/api/v6/orch/notices?workspaceId=02&limit=20`)
  assert.equal(noticesRes.status, 200)
  const noticesBody = await noticesRes.json()
  assert.equal(noticesBody.ok, true)
  assert.ok(noticesBody.notices.length >= 3)
  assert.ok(noticesBody.notices.some((n) => n.kind === 'orch.worker_done' && n.summary.includes('提醒链路验证完工')))
})

test('5. POST /api/v6/orch/dispatch 写派单默认 auto-accept-edits 且严守 full-access 与 child<=parent 红线', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-orch-perm-'))
  const { docsRoot, wikiRoot, calendarCachePath } = setupFixture(dir)
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot,
    wikiRoot,
    calendarCachePath,
    apiToken: 'tok-perm-1234567890',
    enableWatcher: false,
    autoImportOnStart: false,
    disableOrchAutoWake: true,
    disableBrainLocalCli: true,
  })
  app.runtime.runTurn = () => {}

  const { port } = await app.listen()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  app.store.createSession({ id: 'sess-p-main', workspaceId: '02', agent: 'DSH', title: '主', state: createInitialSessionState() })

  // 1) 写派单未显式传 permission -> 默认 auto-accept-edits
  const okRes = await fetch(`${baseUrl}/api/v6/orch/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaceId: '02',
      fromSessionId: 'sess-p-main',
      toAgent: 'Codex',
      spec: '实现功能代码',
      writeScope: 'workspace-write',
    }),
  })
  assert.equal(okRes.status, 200)
  const okBody = await okRes.json()
  assert.equal(okBody.dispatch.permission, 'auto-accept-edits')

  // 2) 显式传 full-access -> 403 forbidden_permission
  const fullRes = await fetch(`${baseUrl}/api/v6/orch/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaceId: '03',
      fromSessionId: 'sess-p-main',
      toAgent: 'Codex',
      spec: '越权请求',
      writeScope: 'workspace-write',
      permission: 'full-access',
    }),
  })
  assert.equal(fullRes.status, 403)
  assert.equal((await fullRes.json()).code, 'forbidden_permission')

  // 3) parentPermission 仅为 approval-required，子派单默认 auto-accept-edits 超出父权限 -> 403 permission_escalation_blocked
  const escRes = await fetch(`${baseUrl}/api/v6/orch/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaceId: '04',
      fromSessionId: 'sess-p-main',
      toAgent: 'Codex',
      spec: '越权子派单',
      writeScope: 'workspace-write',
      parentPermission: 'approval-required',
    }),
  })
  assert.equal(escRes.status, 403)
  assert.equal((await escRes.json()).code, 'permission_escalation_blocked')
})

test('6. GET /api/v6/wiki/page 只读全文接口防路径穿越、防符号链接逃逸且限 32KB', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-wiki-page-'))
  const { docsRoot, wikiRoot, calendarCachePath } = setupFixture(dir)

  // 在 wikiRoot 外部放敏感文件并在 wikiRoot 内建立符号链接
  const secretFile = path.join(dir, 'secret-outside.md')
  writeFileSync(secretFile, '# Secret\nNEVER_LEAK_OUTSIDE\n', 'utf8')
  symlinkSync(secretFile, path.join(wikiRoot, 'escape-link.md'))

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot,
    wikiRoot,
    calendarCachePath,
    apiToken: 'tok-wiki-1234567890',
    enableWatcher: false,
    autoImportOnStart: false,
    disableOrchAutoWake: true,
    disableBrainLocalCli: true,
  })
  const { port } = await app.listen()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1) 合法页面读取
  const okRes = await fetch(`${baseUrl}/api/v6/wiki/page?path=${encodeURIComponent('arch/handoff-design.md')}`)
  assert.equal(okRes.status, 200)
  const okBody = await okRes.json()
  assert.equal(okBody.ok, true)
  assert.equal(okBody.title, '跨 Agent 无缝衔接设计')
  assert.equal(okBody.truncated, false)
  assert.match(okBody.content, /OntoThink 上下文包/)

  // 2) 超大页面截断至 32KB
  const largeRes = await fetch(`${baseUrl}/api/v6/wiki/page?path=large-page.md`)
  assert.equal(largeRes.status, 200)
  const largeBody = await largeRes.json()
  assert.equal(largeBody.ok, true)
  assert.equal(largeBody.truncated, true)
  assert.ok(Buffer.byteLength(largeBody.content, 'utf8') <= 32 * 1024)

  // 3) 路径穿越、绝对路径与符号链接逃逸一律 403
  for (const badPath of ['../secret-outside.md', '/etc/hosts', 'escape-link.md']) {
    const res = await fetch(`${baseUrl}/api/v6/wiki/page?path=${encodeURIComponent(badPath)}`)
    assert.equal(res.status, 403, `期望 ${badPath} 返回 403，实际 ${res.status}`)
    const b = await res.json()
    assert.equal(b.code, 'path_escape')
  }
})
