import test from 'node:test'
import assert from 'node:assert/strict'
import { runChannelPreflight, resolveGeminiAxHelperPath } from '../src/gemini-preflight.mjs'

function makeRuntime(agents, { onClearCooldown } = {}) {
  return {
    agentRegistry: {
      clearCooldown(id) {
        if (onClearCooldown) onClearCooldown(id)
      },
    },
    probeAgents() {
      return agents
    },
  }
}

const GEMINI_BIN = '/Users/test/.local/bin/gemini-app-run'
const GEMINI_REAL_BIN = '/Users/test/tools/gemini-dock/gemini-app-run'
const GEMINI_HELPER = '/Users/test/tools/gemini-dock/gemini-ax-helper'

function baseGeminiAgents(overrides = {}) {
  return [
    {
      id: 'DSH',
      kind: 'acp',
      binary: '/usr/local/bin/dsh',
      cooldown: null,
    },
    {
      id: 'Gemini',
      kind: 'gemini',
      binary: GEMINI_BIN,
      cooldown: null,
      ...overrides,
    },
    {
      id: 'Codex',
      kind: 'codex',
      binary: '/usr/local/bin/codex',
      cooldown: null,
    },
  ]
}

test('Gemini 主窗口就绪时放行，且仅执行一次只读 composer-ready 探针', async () => {
  const calls = []
  const runtime = makeRuntime(baseGeminiAgents())
  const res = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: (p) => (p === GEMINI_BIN ? GEMINI_REAL_BIN : p),
    existsSyncFn: (p) => p === GEMINI_HELPER,
    execFileFn: async (file, args, opts) => {
      calls.push({ file, args, opts })
      return { err: null, stdout: JSON.stringify({ ok: true, gemini_running: true, ready: true }), stderr: '' }
    },
    sleepFn: async () => {
      throw new Error('should not sleep when ready')
    },
  })

  assert.equal(res.ok, true)
  assert.equal(res.state, 'ready')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].file, GEMINI_HELPER)
  assert.deepEqual(calls[0].args, ['composer-ready'])
  assert.ok(calls[0].opts.timeout > 0 && calls[0].opts.timeout <= 5000)
  assert.ok(calls[0].opts.maxBuffer > 0 && calls[0].opts.maxBuffer <= 64 * 1024)
})

test('Gemini 命中 code 11 + gemini_running:true 且二次探针仍无主窗口时返回 409', async () => {
  const calls = []
  const sleeps = []
  const runtime = makeRuntime(baseGeminiAgents())
  const res = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: (p) => (p === GEMINI_BIN ? GEMINI_REAL_BIN : p),
    existsSyncFn: (p) => p === GEMINI_HELPER,
    retryDelayMs: 250,
    sleepFn: async (ms) => {
      sleeps.push(ms)
    },
    execFileFn: async (file, args) => {
      calls.push({ file, args })
      const err = Object.assign(new Error('exit 11'), { code: 11 })
      return {
        err,
        stdout: JSON.stringify({ ok: false, code: 11, gemini_running: true, error: 'window not found' }),
        stderr: '',
      }
    },
  })

  assert.equal(res.ok, false)
  assert.equal(res.status, 409)
  assert.equal(res.code, 'GEMINI_WINDOW_NOT_READY')
  assert.match(res.error, /未派发/)
  assert.match(res.error, /主窗口/)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args, ['composer-ready'])
  assert.deepEqual(calls[1].args, ['composer-ready'])
  assert.deepEqual(sleeps, [250])
})

test('Gemini 首次命中 code 11 + gemini_running:true 但二次只读探针恢复就绪时放行', async () => {
  let attempt = 0
  const sleeps = []
  const runtime = makeRuntime(baseGeminiAgents())
  const res = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: (p) => (p === GEMINI_BIN ? GEMINI_REAL_BIN : p),
    existsSyncFn: (p) => p === GEMINI_HELPER,
    retryDelayMs: 200,
    sleepFn: async (ms) => {
      sleeps.push(ms)
    },
    execFileFn: async () => {
      attempt += 1
      if (attempt === 1) {
        return {
          err: Object.assign(new Error('exit 11'), { code: 11 }),
          stdout: JSON.stringify({ code: 11, gemini_running: true, error: '未找到 Gemini 主窗口' }),
          stderr: '',
        }
      }
      return {
        err: null,
        stdout: JSON.stringify({ ok: true, gemini_running: true, ready: true }),
        stderr: '',
      }
    },
  })

  assert.equal(res.ok, true)
  assert.equal(res.recovered, true)
  assert.equal(res.state, 'ready')
  assert.equal(attempt, 2)
  assert.deepEqual(sleeps, [200])
})

test('Gemini 输入框忙碌不得误判为无窗口（JSON 标记与文本提示均放行）', async () => {
  const runtime = makeRuntime(baseGeminiAgents())

  const resJsonBusy = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: () => GEMINI_REAL_BIN,
    existsSyncFn: () => true,
    execFileFn: async () => ({
      err: Object.assign(new Error('exit 12'), { code: 12 }),
      stdout: JSON.stringify({ ok: false, gemini_running: true, busy: true, state: 'busy' }),
      stderr: '',
    }),
    sleepFn: async () => {
      throw new Error('busy should not trigger window-missing retry')
    },
  })
  assert.equal(resJsonBusy.ok, true)
  assert.equal(resJsonBusy.state, 'busy')

  const resTextBusy = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: () => GEMINI_REAL_BIN,
    existsSyncFn: () => true,
    execFileFn: async () => ({
      err: Object.assign(new Error('exit 14'), { code: 14 }),
      stdout: '',
      stderr: 'composer busy: 输入框忙碌，正在生成中',
    }),
    sleepFn: async () => {
      throw new Error('busy should not trigger window-missing retry')
    },
  })
  assert.equal(resTextBusy.ok, true)
  assert.equal(resTextBusy.state, 'busy')

  const resAxAreaNotReady = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: () => GEMINI_REAL_BIN,
    existsSyncFn: () => true,
    execFileFn: async () => ({
      err: Object.assign(new Error('exit 11'), { code: 11 }),
      stdout: JSON.stringify({
        ok: false,
        code: 11,
        gemini_running: true,
        composer_ready: false,
        error: '主窗口输入框(AXTextArea)尚未就绪',
      }),
      stderr: '',
    }),
    sleepFn: async () => {
      throw new Error('composer not ready should be classified as busy without retry')
    },
  })
  assert.equal(resAxAreaNotReady.ok, true)
  assert.equal(resAxAreaNotReady.state, 'busy')
})

test('确认辅助功能权限不足（exit 10 / TCC）时返回明确中文 409，且 exit 18 不误判', async () => {
  let calls = 0
  const runtime = makeRuntime(baseGeminiAgents())
  const res = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: () => GEMINI_REAL_BIN,
    existsSyncFn: () => true,
    execFileFn: async () => {
      calls += 1
      return {
        err: Object.assign(new Error('exit 10'), { code: 10 }),
        stdout: JSON.stringify({ ok: false, code: 10 }),
        stderr: '',
      }
    },
    sleepFn: async () => {
      throw new Error('permission denied should not retry')
    },
  })

  assert.equal(res.ok, false)
  assert.equal(res.status, 409)
  assert.equal(res.code, 'GEMINI_ACCESSIBILITY_DENIED')
  assert.match(res.error, /辅助功能/)
  assert.match(res.error, /未派发/)
  assert.equal(calls, 1)

  const resExit18 = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: () => GEMINI_REAL_BIN,
    existsSyncFn: () => true,
    execFileFn: async () => ({
      err: Object.assign(new Error('exit 18'), { code: 18 }),
      stdout: JSON.stringify({ ok: false, code: 18 }),
      stderr: '',
    }),
    sleepFn: async () => {
      throw new Error('exit 18 should not retry')
    },
  })
  assert.equal(resExit18.ok, true)
  assert.notEqual(resExit18.code, 'GEMINI_ACCESSIBILITY_DENIED')
})

test('Gemini 冷启动（gemini_running:false）保持原路径放行', async () => {
  let calls = 0
  const runtime = makeRuntime(baseGeminiAgents())
  const res = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: () => GEMINI_REAL_BIN,
    existsSyncFn: () => true,
    execFileFn: async () => {
      calls += 1
      return {
        err: Object.assign(new Error('exit 11'), { code: 11 }),
        stdout: JSON.stringify({ code: 11, gemini_running: false, reason: 'not running' }),
        stderr: '',
      }
    },
    sleepFn: async () => {
      throw new Error('cold start should not retry')
    },
  })

  assert.equal(res.ok, true)
  assert.equal(res.state, 'cold_start')
  assert.equal(calls, 1)
})

test('无同目录 gemini-ax-helper 或真实 binary 非 gemini-app-run 时保持原路径放行', async () => {
  let execCalled = false
  const runtimeMissingHelper = makeRuntime(baseGeminiAgents())
  const resNoHelper = await runChannelPreflight({
    runtime: runtimeMissingHelper,
    agent: 'Gemini',
    realpathSyncFn: () => GEMINI_REAL_BIN,
    existsSyncFn: () => false,
    execFileFn: async () => {
      execCalled = true
      return { err: null, stdout: '', stderr: '' }
    },
  })
  assert.equal(resNoHelper.ok, true)
  assert.equal(resNoHelper.skipped, true)
  assert.equal(execCalled, false)

  const runtimeAgy = makeRuntime(baseGeminiAgents({ binary: '/usr/local/bin/agy' }))
  const resolved = resolveGeminiAxHelperPath(runtimeAgy.probeAgents(), {
    realpathSyncFn: (p) => p,
    existsSyncFn: () => true,
  })
  assert.equal(resolved, null)

  const resAgy = await runChannelPreflight({
    runtime: runtimeAgy,
    agent: 'Gemini',
    realpathSyncFn: (p) => p,
    existsSyncFn: () => true,
    execFileFn: async () => {
      execCalled = true
      return { err: null, stdout: '', stderr: '' }
    },
  })
  assert.equal(resAgy.ok, true)
  assert.equal(resAgy.skipped, true)
  assert.equal(execCalled, false)
})

test('DSH / Gemini 处于 cooldown.active 时直接返回 409 并说明剩余秒数，且不重置 cooldown', async () => {
  let clearCalled = false
  const dshCooldown = { active: true, remainingSec: 142, reason: 'ACP timeout' }
  const geminiCooldown = { active: true, remainingSec: 58, reason: 'exit 14' }
  const runtime = makeRuntime(
    [
      { id: 'DSH', kind: 'acp', binary: '/usr/local/bin/dsh', cooldown: dshCooldown },
      { id: 'Gemini', kind: 'gemini', binary: GEMINI_BIN, cooldown: geminiCooldown },
    ],
    {
      onClearCooldown() {
        clearCalled = true
      },
    },
  )

  let execCalled = false
  const resDsh = await runChannelPreflight({
    runtime,
    agent: 'DSH',
    execFileFn: async () => {
      execCalled = true
      return { err: null, stdout: '', stderr: '' }
    },
  })
  assert.equal(resDsh.ok, false)
  assert.equal(resDsh.status, 409)
  assert.equal(resDsh.code, 'AGENT_COOLDOWN_ACTIVE')
  assert.equal(resDsh.remainingSec, 142)
  assert.match(resDsh.error, /142/)
  assert.match(resDsh.error, /未派发/)
  assert.doesNotMatch(resDsh.error, /ACP timeout/)
  assert.equal(dshCooldown.active, true)
  assert.equal(dshCooldown.remainingSec, 142)

  const resGemini = await runChannelPreflight({
    runtime,
    agent: 'Gemini',
    realpathSyncFn: () => GEMINI_REAL_BIN,
    existsSyncFn: () => true,
    execFileFn: async () => {
      execCalled = true
      return { err: null, stdout: '', stderr: '' }
    },
  })
  assert.equal(resGemini.ok, false)
  assert.equal(resGemini.status, 409)
  assert.equal(resGemini.code, 'AGENT_COOLDOWN_ACTIVE')
  assert.equal(resGemini.remainingSec, 58)
  assert.match(resGemini.error, /58/)
  assert.match(resGemini.error, /未派发/)
  assert.doesNotMatch(resGemini.error, /exit 14/)
  assert.equal(geminiCooldown.active, true)
  assert.equal(geminiCooldown.remainingSec, 58)
  assert.equal(execCalled, false)
  assert.equal(clearCalled, false)
})

test('不误拦其他通道（Codex / Antigravity / WorkBuddy）', async () => {
  let execCalled = false
  const runtime = makeRuntime([
    { id: 'DSH', kind: 'acp', binary: '/usr/local/bin/dsh', cooldown: { active: true, remainingSec: 99, reason: 'err' } },
    { id: 'Gemini', kind: 'gemini', binary: GEMINI_BIN, cooldown: { active: true, remainingSec: 99, reason: 'err' } },
    { id: 'Codex', kind: 'codex', binary: '/usr/local/bin/codex', cooldown: { active: true, remainingSec: 99, reason: 'err' } },
    { id: 'Antigravity', kind: 'agy', binary: '/usr/local/bin/agy', cooldown: null },
    { id: 'WorkBuddy', kind: 'wb-acp', binary: '/usr/local/bin/wb', cooldown: null },
  ])

  for (const agent of ['Codex', 'Antigravity', 'WorkBuddy']) {
    const res = await runChannelPreflight({
      runtime,
      agent,
      realpathSyncFn: () => GEMINI_REAL_BIN,
      existsSyncFn: () => true,
      execFileFn: async () => {
        execCalled = true
        return { err: null, stdout: '', stderr: '' }
      },
    })
    assert.equal(res.ok, true, `${agent} should not be blocked`)
    assert.equal(res.skipped, true)
  }
  assert.equal(execCalled, false)
})
