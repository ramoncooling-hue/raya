import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { AgentRegistry } from '../src/agent-registry.mjs'
import { createRayaServer } from '../src/server.mjs'
import { createInitialSessionState, reduceSessionEvent } from '../src/state-machine.mjs'

function makeTempDir(prefix = 'raya-p4-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('Timeout circuit breaker: kills hanging ACP process group and records cooldown', async () => {
  const dir = makeTempDir()
  const wsDir = path.join(dir, '02-测试事项')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n', 'utf8')

  // 创建一个永远不回包的卡死 ACP 进程
  const hangAcp = path.join(dir, 'hang-acp.mjs')
  writeFileSync(hangAcp, `#!/usr/bin/env node\nsetInterval(() => {}, 10000)\n`, 'utf8')
  chmodSync(hangAcp, 0o755)

  const cfg = path.join(dir, 'agents.json')
  writeFileSync(cfg, JSON.stringify([{ id: 'HangACP', kind: 'acp', find: [], paths: [hangAcp], args: [] }]), 'utf8')

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: dir,
    activeMatterRoot: wsDir,
    enableWatcher: false,
    turnTimeoutMs: 350,
    agentRegistry: new AgentRegistry({ bundledConfigPath: cfg, userConfigPath: cfg }),
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`
    const res = await fetch(`${base}/api/v6/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: '02', agent: 'HangACP', prompt: '测试超时熔断' }),
    })
    const { session } = await res.json()

    let finalSess = null
    for (let i = 0; i < 60; i += 1) {
      finalSess = app.store.getSession(session.id)
      if (finalSess.state.phase === 'error') break
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal(finalSess.state.phase, 'error')
    assert.ok(finalSess.state.errorReason.includes('超时熔断'))
    assert.equal(finalSess.activePid, null)

    // 确认 300s 失败冷却已被记录
    const probe = app.runtime.probeAgents().find((a) => a.id === 'HangACP')
    assert.equal(probe.status, 'cooldown')
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Crash recovery (Startup Reconcile): restarts clean and terminates surviving orphan process group', async () => {
  const dir = makeTempDir()
  const dataDir = path.join(dir, 'data')

  // 1. 模拟崩溃前残留的孤儿进程组
  const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
    detached: true,
    stdio: 'ignore',
  })
  orphan.unref()
  assert.equal(isPidAlive(orphan.pid), true)

  const app1 = createRayaServer({ port: 0, dataDir, enableWatcher: false })
  let st = createInitialSessionState()
  st = reduceSessionEvent(st, { type: 'TURN_STARTED', dispatchId: 'dsp-orphan' }).state
  st = reduceSessionEvent(st, { type: 'TRACE_STEP', substantive: true }).state
  app1.store.createSession({
    id: 'sess-orphan-1',
    workspaceId: '02',
    agent: 'DSH',
    title: '崩溃前任务',
    accessMode: 'write',
    state: st,
  })
  app1.store.setActiveProcess('sess-orphan-1', { pid: orphan.pid, pgid: orphan.pid })
  await app1.close()

  // 2. 重启新实例，自动执行 Startup Reconcile
  const app2 = createRayaServer({ port: 0, dataDir, enableWatcher: false })
  try {
    assert.ok(app2.recoveredSessions.includes('sess-orphan-1'))
    const recovered = app2.store.getSession('sess-orphan-1')
    assert.equal(recovered.state.phase, 'error')
    assert.equal(recovered.state.errorReason, 'daemon_restarted')
    assert.equal(recovered.activePid, null)
    assert.equal(app2.store.getWorkspaceWriteHolder('02'), null)

    // 确认孤儿进程已被 SIGTERM 终止
    for (let i = 0; i < 30; i += 1) {
      if (!isPidAlive(orphan.pid)) break
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.equal(isPidAlive(orphan.pid), false)
  } finally {
    await app2.close()
    try { process.kill(-orphan.pid, 'SIGKILL') } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('End-to-end integration: health -> session -> handoff -> wiki propose-only', async () => {
  const dir = makeTempDir()
  const wsDir = path.join(dir, '02-测试事项')
  const proposalsDir = path.join(dir, '00-LLMWiki', 'LLM wiki', 'proposals')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试事项\n', 'utf8')
  writeFileSync(
    path.join(wsDir, 'WORKORDERS.md'),
    `# WO\n\n| 日期 | Agent | 状态 | 承接任务 | 产出路径 | 遗留待办 |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n`,
    'utf8',
  )

  const emptyCfg = path.join(dir, 'agents.json')
  writeFileSync(
    emptyCfg,
    JSON.stringify([
      { id: 'DSH', kind: 'cli', find: [], paths: [] },
      { id: 'Codex', kind: 'cli', find: [], paths: [] },
    ]),
    'utf8',
  )

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: dir,
    activeMatterRoot: wsDir,
    proposalsDir,
    enableWatcher: false,
    agentRegistry: new AgentRegistry({ bundledConfigPath: emptyCfg, userConfigPath: emptyCfg }),
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    const h = await (await fetch(`${base}/api/v6/health`)).json()
    assert.equal(h.version, '1.1.0')

    // 1. 派单
    const sRes = await fetch(`${base}/api/v6/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: '02', agent: 'DSH', prompt: '盘点当前状态' }),
    })
    const { session } = await sRes.json()
    for (let i = 0; i < 40; i += 1) {
      if (app.store.getSession(session.id).state.phase === 'idle') break
      await new Promise((r) => setTimeout(r, 25))
    }

    // 2. 定向交接给 Codex
    const hoRes = await fetch(`${base}/api/v6/sessions/${session.id}/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetAgent: 'Codex', instruction: '按盘点结论补单测', keepSourceRunning: false }),
    })
    assert.equal(hoRes.status, 200)

    // 3. 写入 Wiki propose-only 提案
    const pRes = await fetch(`${base}/api/v6/wiki/propose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        sessionId: session.id,
        agent: 'DSH',
        title: 'Phase 4 集成验收结论',
        summary: '全链路闭环通过：派单、交接、原子工单、提案落盘无异常。',
        evidence: ['02-work/raya/tests/phase4.test.mjs'],
      }),
    })
    assert.equal(pRes.status, 200)
    const pBody = await pRes.json()
    assert.equal(pBody.policy, 'propose-only')
    assert.ok(existsSync(pBody.path))
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
