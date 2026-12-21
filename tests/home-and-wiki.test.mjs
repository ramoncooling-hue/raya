import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { createRayaServer } from '../src/server.mjs'

function makeTempDir(prefix = 'raya-home-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('Home Steward & Wiki Graph & Static Assets: full UI integration contract', async () => {
  const dir = makeTempDir()
  const wsDir = path.join(dir, '02-测试事项')
  const wikiDir = path.join(dir, '00-LLMWiki', 'LLM wiki', 'wiki')
  const proposalsDir = path.join(dir, '00-LLMWiki', 'LLM wiki', 'proposals')
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(wikiDir, { recursive: true })
  mkdirSync(proposalsDir, { recursive: true })

  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n', 'utf8')

  // 造 2 篇真实 Wiki + 1 篇提案 + [[双链]]
  writeFileSync(path.join(wikiDir, 'Raya总览.md'), '# Raya 总览\n核心架构见 [[ACP协议]]。\n', 'utf8')
  writeFileSync(path.join(wikiDir, 'ACP协议.md'), '# ACP 协议\n支持 L1 真挂起权限拦截。\n', 'utf8')
  writeFileSync(path.join(proposalsDir, '20261210_新提案.md'), '# 飞书长连接方案\n参考 [[Raya总览]]。\n', 'utf8')

  // 造外部任务桥定点邮箱待办 JSON + 本地日历缓存 JSON
  const externalBridgeInbox = path.join(dir, 'externalBridge-inbox.json')
  writeFileSync(
    externalBridgeInbox,
    JSON.stringify([
      { id: 'hr-1', owner: 'Owner', title: '确认 Customer Alpha 报价终稿', workspaceId: '05', dueText: '明天 18:00', goal: '完成签批' },
      { id: 'hr-2', owner: 'OtherPerson', title: '他人事项应被过滤', dueText: '周五' },
    ]),
    'utf8',
  )
  const calCache = path.join(dir, 'calendar-cache.json')
  writeFileSync(
    calCache,
    JSON.stringify([
      { id: 'ev-1', day: 'thu', startHour: 10, duration: 1, timeText: '10:00 - 11:00', title: '产品周会', loc: '会议室 A' },
    ]),
    'utf8',
  )

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: dir,
    activeMatterRoot: wsDir,
    wikiBaseDir: path.join(dir, '00-LLMWiki', 'LLM wiki'),
    externalBridgeInboxPath: externalBridgeInbox,
    calendarCachePath: calCache,
    enableWatcher: false,
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1. 静态立绘资源可访问（200 image/webp）
    const assetRes = await fetch(`${base}/assets/raya-portrait.webp`)
    assert.equal(assetRes.status, 200)
    assert.equal(assetRes.headers.get('content-type'), 'image/webp')

    // 2. 外部桥同步桥只收 Owner 亲办事项（过滤 OtherPerson）
    const syncRes = await fetch(`${base}/api/v6/home/sync`, { method: 'POST' })
    assert.equal(syncRes.status, 200)
    const syncBody = await syncRes.json()
    assert.equal(syncBody.sync.synced, 1)
    assert.equal(syncBody.overview.todos.length, 1)
    assert.equal(syncBody.overview.todos[0].id, 'hr-1')

    // 3. 勾选待办完成（PATCH /api/v6/home/todos/:id）
    const patchRes = await fetch(`${base}/api/v6/home/todos/hr-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ done: true }),
    })
    assert.equal(patchRes.status, 200)
    assert.equal((await patchRes.json()).todo.done, true)

    // 4. 首页双闭环对话：闭环 A（个人直办）vs 闭环 B（项目拆解草稿）
    const loopA = await (
      await fetch(`${base}/api/v6/home/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '帮我看一下今天日程和待办进展' }),
      })
    ).json()
    assert.equal(loopA.loop, 'personal')
    assert.ok(loopA.reply.includes('Owner'))

    const loopB = await (
      await fetch(`${base}/api/v6/home/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '#05 @Codex 帮我核对 Customer Alpha 方案架构' }),
      })
    ).json()
    assert.equal(loopB.loop, 'project_draft')
    assert.equal(loopB.draft.workspaceId, '05')
    assert.equal(loopB.draft.agent, 'Codex')

    // 5. 日历原地重排持久化（apply-plan 后再拉 getCalendar 保持新时间）
    const applyRes = await fetch(`${base}/api/v6/home/calendar/apply-plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        changes: [{ eventId: 'ev-1', day: 'fri', startHour: 14, duration: 1.5, timeText: '14:00 - 15:30', note: '避开周四冲突' }],
      }),
    })
    assert.equal(applyRes.status, 200)
    const calBody = await (await fetch(`${base}/api/v6/home/calendar`)).json()
    assert.equal(calBody.events[0].day, 'fri')
    assert.equal(calBody.events[0].rescheduled, true)

    // 6. 已阅持久化（read-ack）
    const ackRes = await fetch(`${base}/api/v6/home/read-ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: '02' }),
    })
    assert.equal(ackRes.status, 200)

    // 7. Wiki 真实星图扫描（2 current + 1 pending + 2 edges）
    const graphBody = await (await fetch(`${base}/api/v6/wiki/graph`)).json()
    assert.equal(graphBody.ok, true)
    assert.equal(graphBody.stats.current, 2)
    assert.equal(graphBody.stats.pending, 1)
    assert.equal(graphBody.stats.edges, 2)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
