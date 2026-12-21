// Raya 3.0 · 最后一公里闭环单测：GeminiDock 原生席位 + orch 子会话真派发 + worker_done 真唤醒
// 零外部依赖；全部使用本地 mock 脚本/注入 runtime，绝不调用真实 LLM 或真实 CLI 环境。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, chmodSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { buildGeminiDockArgs, AdapterRuntime } from '../src/adapter-runtime.mjs'
import { AgentRegistry } from '../src/agent-registry.mjs'
import { RayaStore } from '../src/store.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import { createInitialSessionState, reduceSessionEvent } from '../src/state-machine.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeTempDir(prefix = 'raya-final-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

const waitFor = async (predicate, { timeoutMs = 3000, intervalMs = 10 } = {}) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

// ─────────────────────────────────────────────────────────────
// 1. buildGeminiDockArgs 纯函数
// ─────────────────────────────────────────────────────────────
test('final-mile 1.1: buildGeminiDockArgs 新派发参数（--dir/--brief/--timeout 10，无 --conv-id）', () => {
  assert.deepEqual(
    buildGeminiDockArgs({ cwd: '/tmp/proj', briefPath: '/tmp/brief.md' }),
    ['--dir', '/tmp/proj', '--brief', '/tmp/brief.md', '--timeout', '10'],
  )
})

test('final-mile 1.2: buildGeminiDockArgs 带 resumeSid 时追加 --conv-id 支持追问续聊', () => {
  assert.deepEqual(
    buildGeminiDockArgs({ cwd: '/tmp/proj', briefPath: '/tmp/brief.md', resumeSid: 'conv-abc-123' }),
    ['--dir', '/tmp/proj', '--brief', '/tmp/brief.md', '--timeout', '10', '--conv-id', 'conv-abc-123'],
  )
})

test('final-mile 1.3: buildGeminiDockArgs 自定义 timeoutMin 生效', () => {
  assert.deepEqual(
    buildGeminiDockArgs({ cwd: '/tmp/proj', briefPath: '/tmp/brief.md', timeoutMin: 3 }),
    ['--dir', '/tmp/proj', '--brief', '/tmp/brief.md', '--timeout', '3'],
  )
})

// ─────────────────────────────────────────────────────────────
// 2. AdapterRuntime.runTurn 走 #runGeminiDockTurn 分支（本地 mock gemini-app-run）
// ─────────────────────────────────────────────────────────────
function makeMockGeminiDock(dir) {
  const bin = path.join(dir, 'gemini-app-run')
  const logPath = path.join(dir, 'invoke.jsonl')
  const script = [
    '#!/usr/bin/env node',
    'const fs = require("fs")',
    'const a = process.argv.slice(2)',
    `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(a) + '\\n')`,
    'const i = (x) => a.indexOf(x)',
    'const briefPath = a[i("--brief") + 1]',
    'const dir = a[i("--dir") + 1]',
    'const brief = fs.readFileSync(briefPath, "utf8")',
    'if (brief.includes("BOOM")) { console.error("simulated failure"); process.exit(7) }',
    'const resultPath = require("path").join(dir, "result.md")',
    'fs.writeFileSync(resultPath, "状态: ok\\n已完成本地模拟任务。\\nDONE\\n")',
    'console.log("conv=mock-conv-7788")',
    'console.log(resultPath)',
  ].join('\n')
  writeFileSync(bin, script, { mode: 0o755 })
  chmodSync(bin, 0o755)
  return { bin, logPath }
}

test('final-mile 2.1: gemini-app-run 分支写入临时 brief、读 result.md 正文并回填 externalSid，运行后 brief 被清理', async () => {
  const dir = makeTempDir('raya-gd-ok-')
  try {
    const { bin, logPath } = makeMockGeminiDock(dir)
    // 用用户级配置把 Gemini 的二进制锁定到 mock，避免依赖真实 ~/.local/bin
    const userCfg = path.join(dir, 'agents.json')
    writeFileSync(userCfg, JSON.stringify([{ id: 'Gemini', find: ['gemini-app-run'] }]), 'utf8')
    const origEnv = process.env.GEMINI_BIN
    process.env.GEMINI_BIN = bin
    let registry
    try {
      registry = new AgentRegistry({ userConfigPath: userCfg, cooldownMs: 1 })
      const probed = registry.probeAll().find((a) => a.id === 'Gemini')
      assert.equal(probed.binary, bin)

      const runtime = new AdapterRuntime({ registry, turnTimeoutMs: 5000 })
      const steps = []
      let done = null
      let error = null
      await runtime.runTurn({
        session: { id: 's-gd', agent: 'Gemini', accessMode: 'read', externalSid: null },
        workspace: { path: dir },
        prompt: '请完成本地模拟任务',
        onSpawn: () => {},
        onStep: (s) => steps.push(s),
        onDone: (r) => { done = r },
        onError: (r) => { error = r },
      })
      // 子进程 stdout/stderr 事件可能晚于 runTurn 返回（spawn 不 await），短暂等待回调落定
      if (!done && !error) {
        await waitFor(() => Boolean(done || error), { timeoutMs: 1000 })
      }

      assert.equal(error, null, `不应失败：${error}`)
      assert.ok(done, `onDone 必须被调用；steps=${JSON.stringify(steps)}`)
      assert.match(done.summary, /已完成本地模拟任务/)
      assert.equal(done.externalSid, 'mock-conv-7788')
      assert.ok(steps.some((s) => String(s.target).includes('GeminiDock')), '必须打上 GeminiDock 分支步骤标记')

      const args = JSON.parse(readFileSync(logPath, 'utf8').trim())
      assert.deepEqual(args.slice(0, 6), ['--dir', dir, '--brief', args[3], '--timeout', '10'])
      const briefPath = args[3]
      assert.match(path.basename(briefPath), /^raya-gemini-brief-\d+\.md$/)
      assert.equal(existsSync(briefPath), false, '临时任务书运行结束后必须被清理')
      assert.equal(readFileSync(path.join(dir, 'result.md'), 'utf8').includes('已完成本地模拟任务'), true)
    } finally {
      if (origEnv === undefined) delete process.env.GEMINI_BIN
      else process.env.GEMINI_BIN = origEnv
      registry?.cooldowns.clear()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('final-mile 2.2: gemini-app-run 分支同工作区存在 externalSid 时追加 --conv-id，失败经 failWithCooldown 返回', async () => {
  const dir = makeTempDir('raya-gd-resume-')
  try {
    const { bin, logPath } = makeMockGeminiDock(dir)
    const userCfg = path.join(dir, 'agents.json')
    writeFileSync(userCfg, JSON.stringify([{ id: 'Gemini', find: ['gemini-app-run'] }]), 'utf8')
    const origEnv = process.env.GEMINI_BIN
    process.env.GEMINI_BIN = bin
    let registry
    try {
      registry = new AgentRegistry({ userConfigPath: userCfg, cooldownMs: 1 })
      const runtime = new AdapterRuntime({ registry, turnTimeoutMs: 5000 })
      let done = null
      let error = null
      await runtime.runTurn({
        session: {
          id: 's-gd-2',
          agent: 'Gemini',
          accessMode: 'read',
          sourceCwd: dir,
          externalSid: 'existing-conv-42',
        },
        workspace: { path: dir },
        prompt: '继续上次任务',
        onSpawn: () => {},
        onStep: () => {},
        onDone: (r) => { done = r },
        onError: (r) => { error = r },
      })
      if (!done && !error) await waitFor(() => Boolean(done || error), { timeoutMs: 1000 })
      assert.equal(error, null)
      assert.ok(done, `onDone 必须被调用；error=${error}`)
      const args = JSON.parse(readFileSync(logPath, 'utf8').trim())
      assert.deepEqual(args.slice(6), ['--conv-id', 'existing-conv-42'])

      // 失败分支：brief 含 BOOM 时 mock 非零退出 → failWithCooldown
      let failReason = null
      await runtime.runTurn({
        session: { id: 's-gd-3', agent: 'Gemini', accessMode: 'read', externalSid: null },
        workspace: { path: dir },
        prompt: 'BOOM',
        onSpawn: () => {},
        onStep: () => {},
        onDone: () => {},
        onError: (r) => { failReason = r },
      })
      assert.ok(failReason && /gemini-app-run|退出码|失败/.test(String(failReason)), `失败原因异常：${failReason}`)
      const calls=readFileSync(logPath,'utf8').trim().split('\n').map(line=>JSON.parse(line))
      assert.equal(calls.length,2)
      for(const args of calls){
        assert.equal(args[2],'--brief')
        assert.equal(existsSync(args[3]),false,'仅核查本次成功和失败两条临时任务书，不能清理其他会话')
      }
    } finally {
      if (origEnv === undefined) delete process.env.GEMINI_BIN
      else process.env.GEMINI_BIN = origEnv
      registry?.cooldowns.clear()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────
// 3. server.mjs orchEngine：dispatchChild 真建子会话 + worker_done 真唤醒主会话
// ─────────────────────────────────────────────────────────────
function setupServer(t, { disableOrchAutoWake = false } = {}) {
  const dir = makeTempDir('raya-orch-final-')
  const wsDir = path.join(dir, '02-raya-control-tower')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 最终闭环\n', 'utf8')

  const starts = []
  const doneIds = []
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: path.join(dir, 'docs'),
    activeMatterRoot: wsDir,
    apiToken: 'tok-final-mile-123456',
    enableWatcher: false,
    autoImportOnStart: false,
    disableBrainLocalCli: true,
    disableOrchAutoWake,
  })
  // 用 mock runtime 顶替真实 AdapterRuntime.runTurn（不调任何外部 LLM/CLI）
  app.runtime.runTurn = (opts) => {
    starts.push({ ...opts })
    setImmediate(() => {
      opts.onDone({
        summary: `mock 完成：${opts.mode}`,
        externalSid: `sid-${opts.mode}`,
        steps: [],
        touchedFiles: [],
        readonlyViolation: [],
        durationMs: 1,
      })
      doneIds.push(opts.session.id)
    })
  }
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, dir, wsDir, starts, doneIds }
}

test('final-mile 3.1: dispatchChild 真建子会话（sourceCwd=ws.path）+ 写任务消息 + startTurn 带 toModel 启动', async (t) => {
  const { app, wsDir, starts, doneIds } = setupServer(t)
  const { host, port } = await app.listen()
  const base = `http://${host}:${port}`
  const main = app.store.createSession({
    id: 's-main-final',
    workspaceId: '02',
    agent: 'DSH',
    title: '# 主会话',
    state: createInitialSessionState(),
  })

  const res = await fetch(`${base}/api/v6/orch/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaceId: '02',
      fromSessionId: main.id,
      toAgent: 'Gemini',
      toModel: 'custom-local:gemini-dock',
      title: '真派发验收',
      spec: '请完成真派发验收',
      writeScope: 'read-only',
    }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  const childId = body.dispatch.toSessionId
  assert.ok(childId, 'dispatch.to_session_id 必须写回真实子会话')

  const child = app.store.getSession(childId)
  assert.ok(child, '子会话必须落盘')
  assert.equal(child.agent, 'Gemini')
  assert.equal(child.sourceCwd, wsDir, 'sourceCwd 必须等于 ws.path')
  assert.equal(child.workspaceId, '02')

  const childMessages = child.messages || []
  assert.ok(
    childMessages.some((m) => m.role === 'system' && String(m.content).includes(body.dispatch.id)),
    '子会话必须写入带 preamble 的任务消息',
  )

  assert.ok(await waitFor(() => doneIds.includes(childId)), 'startTurn 必须被真调用且回合完成落盘')
  const childStart = starts.find((s) => s.session.id === childId)
  assert.equal(childStart.mode, 'orch-dispatch')
  assert.equal(childStart.model, 'custom-local:gemini-dock')
  assert.ok(childStart.prompt.includes(body.dispatch.id))
})

test('final-mile 3.2: 主会话空闲时 worker_done 触发 onWakeSession 真 startTurn；忙时与 disableOrchAutoWake 时不打断', async (t) => {
  const { app, wsDir, starts, doneIds } = setupServer(t)
  const { host, port } = await app.listen()
  const base = `http://${host}:${port}`
  app.store.createSession({
    id: 's-main-wake',
    workspaceId: '02',
    agent: 'DSH',
    title: '# 主会话唤醒验收',
    state: createInitialSessionState(),
  })
  // 禁用派发阶段真拉起：本用例只验证 worker_done -> onWakeSession -> startTurn
  app.orchEngine.dispatchChild = null

  const res = await fetch(`${base}/api/v6/orch/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaceId: '02',
      fromSessionId: 's-main-wake',
      toAgent: 'Gemini',
      title: '完工唤醒验收',
      spec: '完成后自动唤醒主会话',
      writeScope: 'read-only',
    }),
  })
  const { task, dispatch } = await res.json()
  const before = starts.length

  const done = await fetch(`${base}/api/v6/orch/done`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      taskId: task.id,
      dispatchId: dispatch.id,
      summary: '子任务已完成，请验收',
      files: '03-deliverables/final.md',
    }),
  })
  assert.equal(done.status, 200)
  assert.ok((await done.json()).ok)

  assert.ok(await waitFor(() => starts.length > before), 'worker_done 必须触发主会话 startTurn')
  const wakeStart = starts.slice(before).find((s) => s.session.id === 's-main-wake')
  assert.ok(wakeStart, '唤醒目标必须是主会话')
  assert.equal(wakeStart.mode, 'orch-wake')
  assert.ok(wakeStart.prompt.includes('Gemini'))
  assert.ok(wakeStart.prompt.includes('子任务已完成，请验收'))
  // 等唤醒回合的 mock onDone 落盘并让事件驱动排空完成，避免测试收尾后访问已关闭的数据库
  assert.ok(await waitFor(() => doneIds.includes('s-main-wake')), '唤醒回合必须完成落盘')
  await new Promise((resolve) => setImmediate(resolve))

  // 主会话正在跑回合时，worker_done 只更新 inbox/liveStep，不打断
  const mainSess = app.store.getSession('s-main-wake')
  const running = reduceSessionEvent(mainSess.state, { type: 'TURN_STARTED', dispatchId: 'busy-1' }).state
  app.store.updateSessionState('s-main-wake', running, { liveStep: '忙' })
  const busyDispatch = await app.orchEngine.dispatchTask({
    workspaceId: '02',
    fromSessionId: 's-main-wake',
    toAgent: 'Codex',
    spec: '忙时派单',
  })
  const startsWhileBusy = starts.length
  await app.orchEngine.completeDispatch({
    taskId: busyDispatch.task.id,
    dispatchId: busyDispatch.dispatch.id,
    summary: '忙时完工',
  })
  assert.equal(starts.length, startsWhileBusy, '主会话 RUNNING 时不得自动 startTurn')
  await app.store.updateSessionState('s-main-wake', createInitialSessionState(), { liveStep: '空闲' })
})

test('final-mile 3.3: disableOrchAutoWake=true 时 worker_done 不自动 startTurn', async (t) => {
  const { app, starts } = setupServer(t, { disableOrchAutoWake: true })
  const { host, port } = await app.listen()
  const base = `http://${host}:${port}`
  app.store.createSession({
    id: 's-main-nowake',
    workspaceId: '02',
    agent: 'DSH',
    title: '# 禁用自动唤醒',
    state: createInitialSessionState(),
  })
  // 禁用派发阶段的子 Agent 真拉起，单纯验证唤醒开关
  app.orchEngine.dispatchChild = null

  const dispatched = await (
    await fetch(`${base}/api/v6/orch/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        fromSessionId: 's-main-nowake',
        toAgent: 'Gemini',
        spec: '禁用自动唤醒验收',
      }),
    })
  ).json()
  const startsBefore = starts.length
  await app.orchEngine.completeDispatch({
    taskId: dispatched.task.id,
    dispatchId: dispatched.dispatch.id,
    summary: '完工但不唤醒',
  })
  assert.equal(starts.length, startsBefore, 'disableOrchAutoWake=true 时不得自动 startTurn')
})
