import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { WorkspaceWatcher } from '../src/workspace-watcher.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import { writeWikiProposal } from '../src/wiki-proposer.mjs'
import { AgentRegistry } from '../src/agent-registry.mjs'
import { createRayaServer } from '../src/server.mjs'
import { createInitialSessionState, reduceSessionEvent } from '../src/state-machine.mjs'

function makeTempDir(prefix = 'raya-p3-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('WorkspaceWatcher detects newly created deliverable in 02-work/ with debounce', async () => {
  const dir = makeTempDir()
  const wsDir = path.join(dir, '02-测试事项')
  mkdirSync(path.join(wsDir, '02-work'), { recursive: true })
  const reg = new WorkspaceRegistry({ docsRoot: dir, activeMatterRoot: wsDir })

  const events = []
  const watcher = new WorkspaceWatcher({
    registry: reg,
    debounceMs: 60,
    onChange: (ev) => events.push(ev),
  })
  const count = watcher.start()
  assert.ok(count >= 1)

  try {
    await new Promise((r) => setTimeout(r, 80))
    writeFileSync(path.join(wsDir, '02-work', 'report.md'), '# hello\n', 'utf8')
    for (let i = 0; i < 60; i += 1) {
      if (events.length > 0) break
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.ok(events.length >= 1)
    assert.equal(events[0].workspaceId, '02')
    assert.equal(events[0].subdir, '02-work')
  } finally {
    watcher.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Wiki proposer enforces propose-only (writes proposals/, blocks direct wiki/ writes)', () => {
  const dir = makeTempDir()
  try {
    // 禁止直接写 wiki/
    const blocked = writeWikiProposal({
      proposalsDir: path.join(dir, '00-LLMWiki', 'LLM wiki', 'wiki'),
      title: '越界直写测试',
      summary: '不应该被允许',
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'propose_only_violation')

    // 正常写 proposals/
    const ok = writeWikiProposal({
      proposalsDir: path.join(dir, '00-LLMWiki', 'LLM wiki', 'proposals'),
      workspaceId: '02',
      sessionId: 'sess-1',
      agent: 'DSH',
      title: 'Raya 架构结论',
      summary: '核心采用单进程 SQLite WAL 与飞书出站长连接。',
      evidence: ['02-work/raya/src/server.mjs'],
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.policy, 'propose-only')
    assert.ok(existsSync(ok.path))
    const text = readFileSync(ok.path, 'utf8')
    assert.ok(text.includes('status: proposed'))
    assert.ok(text.includes('write_back_policy: propose-only'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Scheduler --precheck skips with zero token consumption when empty, and dispatches when pending exists', async () => {
  const dir = makeTempDir()
  const wsDir = path.join(dir, '02-测试事项')
  const rawDir = path.join(dir, '00-LLMWiki', 'LLM wiki', 'raw', '提炼md')
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(rawDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n', 'utf8')

  const emptyCfg = path.join(dir, 'agents.json')
  writeFileSync(emptyCfg, JSON.stringify([{ id: 'DSH', kind: 'cli', find: [], paths: [] }]), 'utf8')

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: dir,
    activeMatterRoot: wsDir,
    enableWatcher: false,
    agentRegistry: new AgentRegistry({ bundledConfigPath: emptyCfg, userConfigPath: emptyCfg }),
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1. 空队列触发 -> skipped_precheck（零消耗跳过）
    const r1 = await fetch(`${base}/api/v6/schedules/wiki-ingest-precheck/run`, { method: 'POST' })
    assert.equal(r1.status, 200)
    const b1 = await r1.json()
    assert.equal(b1.status, 'skipped_precheck')
    assert.equal(b1.job.skipped, 1)
    assert.equal(b1.job.runs, 0)

    // 2. 放入 1 篇 pending 文档 -> 触发真实派单
    writeFileSync(path.join(rawDir, 'note-new.md'), '---\nstatus: pending\n---\n# 新笔记\n', 'utf8')
    const r2 = await fetch(`${base}/api/v6/schedules/wiki-ingest-precheck/run`, { method: 'POST' })
    assert.equal(r2.status, 200)
    const b2 = await r2.json()
    assert.equal(b2.status, 'dispatched')
    assert.equal(b2.job.runs, 1)
    assert.ok(b2.sessionId)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Targeted Handoff enforces write lease conflict (409) and transfers lease cleanly when keepSourceRunning=false', async () => {
  const dir = makeTempDir()
  const wsDir = path.join(dir, '02-测试事项')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试\n', 'utf8')
  writeFileSync(
    path.join(wsDir, 'WORKORDERS.md'),
    `# WO\n\n| 日期 | Agent | 状态 | 承接任务 | 产出路径 | 遗留待办 |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n`,
    'utf8',
  )

  const emptyCfg = path.join(dir, 'agents.json')
  writeFileSync(
    emptyCfg,
    JSON.stringify([
      { id: 'WorkBuddy', kind: 'cli', find: [], paths: [] },
      { id: 'Claude Code', kind: 'cli', find: [], paths: [] },
    ]),
    'utf8',
  )

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: dir,
    activeMatterRoot: wsDir,
    enableWatcher: false,
    agentRegistry: new AgentRegistry({ bundledConfigPath: emptyCfg, userConfigPath: emptyCfg }),
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 创建一个正在运行且持有写租约的源会话
    let st = createInitialSessionState()
    st = reduceSessionEvent(st, { type: 'TURN_STARTED', dispatchId: 'dsp-ho-1' }).state
    app.store.createSession({
      id: 'sess-src-write',
      workspaceId: '02',
      agent: 'WorkBuddy',
      title: '初稿调研',
      accessMode: 'write',
      state: st,
    })
    app.store.addMessage({ sessionId: 'sess-src-write', role: 'agent', who: 'WorkBuddy', content: '已完成竞品初稿整理' })

    // 1. 保活源写会话同时申请目标写租约 -> 409 workspace_write_locked
    const conflict = await fetch(`${base}/api/v6/sessions/sess-src-write/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetAgent: 'Claude Code',
        accessMode: 'write',
        keepSourceRunning: true,
        instruction: '请精修初稿',
      }),
    })
    assert.equal(conflict.status, 409)
    assert.equal((await conflict.json()).code, 'workspace_write_locked')

    // 2. keepSourceRunning=false -> 释放源会话写租约，原子写 WORKORDERS.md，并拉起目标会话
    const okRes = await fetch(`${base}/api/v6/sessions/sess-src-write/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetAgent: 'Claude Code',
        accessMode: 'write',
        keepSourceRunning: false,
        instruction: '请精修初稿',
      }),
    })
    assert.equal(okRes.status, 200)
    const okBody = await okRes.json()
    assert.equal(okBody.ok, true)
    assert.equal(okBody.workorder.ok, true)
    assert.equal(app.store.getSession('sess-src-write').state.phase, 'idle')

    const wo = readFileSync(path.join(wsDir, 'WORKORDERS.md'), 'utf8')
    assert.ok(wo.includes('WorkBuddy→Claude Code'))
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
