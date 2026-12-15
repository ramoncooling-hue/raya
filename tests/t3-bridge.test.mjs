import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { RayaStore } from '../src/store.mjs'
import { createInitialSessionState } from '../src/state-machine.mjs'
import { AgentRegistry } from '../src/agent-registry.mjs'
import {
  T3Bridge,
  T3_SEAT_MAP,
  assertLocalOrigin,
  assertSupervisedRuntimeMode,
  resolveSeatMapping,
} from '../src/t3-bridge.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeTempDir(prefix = 'raya-t3-test-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await sleep(intervalMs)
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

// 轻量可编程 Mock WebSocket（模拟 T3 Code Effect RPC v2 协议帧）
function createMockWebSocketClass(onSocket) {
  return class MockWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.listeners = new Map()
      this.sent = []
      queueMicrotask(() => {
        this.readyState = 1
        this.emit('open', {})
        if (typeof onSocket === 'function') onSocket(this)
      })
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }

    emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev)
    }

    send(raw) {
      const frame = JSON.parse(raw)
      this.sent.push(frame)
      if (typeof this.onClientFrame === 'function') {
        this.onClientFrame(frame)
      }
    }

    pushServerFrame(frame) {
      this.emit('message', { data: JSON.stringify(frame) })
    }

    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', { code })
    }
  }
}

test('T3Store migration: safely adds engine, t3_thread_id, last_event_seq to legacy DB & persists T3 meta', () => {
  const dir = makeTempDir()
  try {
    // 1. 先构造不含 T3 新列的存量旧库
    const legacyDb = new DatabaseSync(path.join(dir, 'raya.sqlite'))
    legacyDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        title TEXT NOT NULL,
        state_json TEXT NOT NULL,
        live_step TEXT NOT NULL DEFAULT '空闲',
        external_sid TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
    const now = new Date().toISOString()
    legacyDb
      .prepare(
        `INSERT INTO sessions (id, workspace_id, agent, title, state_json, live_step, external_sid, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('sess-legacy', '02', 'Codex', 'Legacy Session', JSON.stringify(createInitialSessionState()), '空闲', null, now, now)
    legacyDb.close()

    // 2. RayaStore 启动自动安全迁移
    const store = new RayaStore(dir)
    const legacy = store.getSession('sess-legacy')
    assert.equal(legacy.engine, 'native')
    assert.equal(legacy.t3ThreadId, null)
    assert.equal(legacy.lastEventSeq, 0)

    // 3. updateSessionT3Meta 持久化并同步体现在 getSession 与 listSessionsSummary
    const updated = store.updateSessionT3Meta('sess-legacy', {
      engine: 't3',
      t3ThreadId: 'mcp:thread-001',
      lastEventSeq: 77,
    })
    assert.equal(updated.engine, 't3')
    assert.equal(updated.t3ThreadId, 'mcp:thread-001')
    assert.equal(updated.lastEventSeq, 77)

    const summary = store.listSessionsSummary('02').find((s) => s.id === 'sess-legacy')
    assert.equal(summary.engine, 't3')
    assert.equal(summary.t3ThreadId, 'mcp:thread-001')
    assert.equal(summary.lastEventSeq, 77)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T3Bridge guards: blocks T3 Connect remote origins, rejects full-access runtimeMode & maps 4 seats only', async () => {
  // 1. 严禁 T3 Connect / 非回环地址
  assert.equal(assertLocalOrigin('http://127.0.0.1:3773'), 'http://127.0.0.1:3773')
  assert.throws(() => assertLocalOrigin('https://connect.t3.gg'), /non-local T3 origin/i)
  assert.throws(() => new T3Bridge({ origin: 'https://192.168.1.99:3773' }), /non-local T3 origin/i)

  // 2. 严禁 full-access / danger-full-access
  assert.equal(assertSupervisedRuntimeMode('approval-required'), 'approval-required')
  assert.equal(assertSupervisedRuntimeMode('auto-accept-edits'), 'auto-accept-edits')
  assert.throws(() => assertSupervisedRuntimeMode('full-access'), /Forbidden T3 runtimeMode/i)
  assert.throws(() => assertSupervisedRuntimeMode('danger-full-access'), /Forbidden T3 runtimeMode/i)

  // 3. 席位映射校验（WorkBuddy 与 ExternalBridge 保留原生）
  assert.deepEqual(T3_SEAT_MAP.Antigravity, { provider: 'antigravity', model: 'gemini-4-hydrogen' })
  assert.deepEqual(T3_SEAT_MAP.Gemini, { provider: 'raya-gemini-acp', model: 'default' })
  assert.deepEqual(T3_SEAT_MAP.Codex, { provider: 'codex', model: 'gpt-5.4' })
  assert.deepEqual(T3_SEAT_MAP.DSH, { provider: 'raya-dsh-acp', model: '["deepseek-account","deepseek-v4-pro"]' })
  assert.equal(resolveSeatMapping('WorkBuddy'), null)
  assert.equal(resolveSeatMapping('ExternalBridge'), null)

  // 4. launchThread 直接拒绝 full-access
  const bridge = new T3Bridge({ enableCliFallback: false })
  await assert.rejects(
    () => bridge.launchThread({ cwd: process.cwd(), agentId: 'Codex', text: 'hi', runtimeMode: 'full-access' }),
    /Forbidden T3 runtimeMode/i,
  )
  await assert.rejects(
    () => bridge.launchThread({ cwd: process.cwd(), agentId: 'WorkBuddy', text: 'hi', runtimeMode: 'approval-required' }),
    /not mapped to T3/i,
  )
  bridge.close()
})

test('T3Bridge Effect RPC WS handshake + Chunk streaming + supervised approval + Checkpoint revert + status API', async () => {
  const dataDir = makeTempDir('raya-t3-srv-')
  const docsRoot = makeTempDir('raya-t3-docs-')
  const wsDir = path.join(docsRoot, '02-raya-control-tower')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 02-raya-control-tower\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WORKORDERS\n', 'utf8')

  const observed = {
    ticketHeaders: null,
    wsUrl: null,
    launchedPayload: null,
    approvalResponse: null,
    rollbackCommand: null,
  }
  let subReqId = null
  let mockSocket = null

  const MockWS = createMockWebSocketClass((sock) => {
    mockSocket = sock
    observed.wsUrl = sock.url
    sock.onClientFrame = (frame) => {
      if (frame._tag !== 'Request') return
      const { id, tag, payload } = frame
      if (tag === 'orchestration.subscribeShell') {
        sock.pushServerFrame({
          _tag: 'Chunk',
          requestId: id,
          values: [{ kind: 'snapshot', snapshot: { projects: [{ id: 'proj-02', workspaceRoot: wsDir, title: '02-raya-control-tower' }] } }],
        })
      } else if (tag === 'orchestration.launchThread') {
        observed.launchedPayload = payload
        sock.pushServerFrame({
          _tag: 'Exit',
          requestId: id,
          exit: { _tag: 'Success', value: { threadId: 'mcp:t3-live-42', runId: 'run-1' } },
        })
      } else if (tag === 'orchestration.subscribeThread') {
        subReqId = id
        queueMicrotask(() => {
          sock.pushServerFrame({
            _tag: 'Chunk',
            requestId: id,
            values: [
              { kind: 'snapshot', snapshotSequence: 10, projection: { runs: [{ id: 'run-1', status: 'running' }], messages: [] } },
              {
                kind: 'event',
                sequence: 11,
                event: { type: 'turn-item.updated', item: { type: 'reasoning', text: '正在检查项目结构' } },
              },
              {
                kind: 'event',
                sequence: 12,
                event: {
                  type: 'runtime-request.updated',
                  runtimeRequest: {
                    requestId: 'req-approve-1',
                    kind: 'command',
                    title: '执行 npm test 验证改动',
                    status: 'pending',
                  },
                },
              },
            ],
          })
        })
      } else if (tag === 'orchestration.dispatchCommand' && payload?.type === 'runtime-request.respond') {
        observed.approvalResponse = payload
        sock.pushServerFrame({
          _tag: 'Exit',
          requestId: id,
          exit: { _tag: 'Success', value: { ok: true } },
        })
        // 审批通过后推送助手输出与回合完成事件
        if (subReqId) {
          queueMicrotask(() => {
            sock.pushServerFrame({
              _tag: 'Chunk',
              requestId: subReqId,
              values: [
                {
                  kind: 'event',
                  sequence: 13,
                  event: { type: 'turn-item.updated', item: { type: 'assistant_message', text: 'T3_BRIDGE_E2E_OK' } },
                },
                {
                  kind: 'event',
                  sequence: 14,
                  event: { type: 'run.updated', run: { id: 'run-1', status: 'completed' } },
                },
              ],
            })
          })
        }
      } else if (tag === 'orchestration.dispatchCommand' && payload?.type === 'checkpoint.rollback') {
        observed.rollbackCommand = payload
        sock.pushServerFrame({
          _tag: 'Exit',
          requestId: id,
          exit: { _tag: 'Success', value: { reverted: true, checkpointId: payload.checkpointId } },
        })
      }
    }
  })

  const mockFetch = async (url, init = {}) => {
    const u = String(url)
    if (u === 'http://127.0.0.1:3773') {
      return { status: 200, ok: true, headers: new Headers({ 'x-t3-version': '0.1.15' }) }
    }
    if (u === 'http://127.0.0.1:3773/api/auth/websocket-ticket/rpc') {
      observed.ticketHeaders = init.headers
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ ticket: 'ws-ticket+abc/123' }),
      }
    }
    throw new Error(`Unexpected fetch URL: ${u}`)
  }

  const t3Bridge = new T3Bridge({
    origin: 'http://127.0.0.1:3773',
    fetchImpl: mockFetch,
    WebSocketImpl: MockWS,
    issueBearer: async () => 'short-lived-bearer-token',
    enableCliFallback: false,
  })

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    activeMatterRoot: wsDir,
    t3Bridge,
    enableWatcher: false,
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1. /api/v6/engine/t3/status
    const statusRes = await fetch(`${base}/api/v6/engine/t3/status`)
    assert.equal(statusRes.status, 200)
    const statusBody = await statusRes.json()
    assert.equal(statusBody.ok, true)
    assert.equal(statusBody.online, true)
    assert.equal(statusBody.origin, 'http://127.0.0.1:3773')
    assert.equal(statusBody.serverVersion, '0.1.15')
    assert.deepEqual(statusBody.mappedSeats, ['Antigravity', 'Gemini', 'Codex', 'DSH'])
    assert.deepEqual(statusBody.nativeOnlySeats, ['WorkBuddy', 'ExternalBridge'])

    // 2. 启动 T3 会话（Codex 席位），验证 WS 握手、Effect RPC 请求、受控模式、轨迹流与审批闭环
    const createRes = await fetch(`${base}/api/v6/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        agent: 'Codex',
        engine: 't3',
        title: 'T3 E2E Bridge Test',
        prompt: '检查项目并跑测试',
      }),
    })
    assert.equal(createRes.status, 200)
    const { session: created } = await createRes.json()

    // 等待 T3 受控审批进入 Raya 审批表
    const pendingApproval = await waitFor(() => {
      const list = app.store.listPendingApprovals('02')
      return list.find((a) => a.session_id === created.id) || null
    })
    assert.ok(pendingApproval.title.includes('T3 受控审批'))
    assert.equal(observed.ticketHeaders.authorization, 'Bearer short-lived-bearer-token')
    assert.equal(
      observed.wsUrl,
      'ws://127.0.0.1:3773/ws?orchestrationProtocol=2&wsTicket=ws-ticket%2Babc%2F123',
    )
    assert.equal(observed.launchedPayload.runtimeMode, 'approval-required')
    assert.deepEqual(observed.launchedPayload.modelSelection, {
      instanceId: 'codex',
      provider: 'codex',
      model: 'gpt-5.4',
    })

    // 批准审批，验证回传 T3 runtime-request.respond 并完成回合
    const decideRes = await fetch(`${base}/api/v6/approvals/${pendingApproval.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', reason: '允许执行测试' }),
    })
    assert.equal(decideRes.status, 200)

    const doneSession = await waitFor(() => {
      const s = app.store.getSession(created.id)
      return s && s.state.phase === 'idle' && s.lastEventSeq >= 14 ? s : null
    })
    assert.equal(doneSession.engine, 't3')
    assert.equal(doneSession.t3ThreadId, 'mcp:t3-live-42')
    assert.equal(doneSession.lastEventSeq, 14)
    assert.equal(observed.approvalResponse.requestId, 'req-approve-1')
    assert.equal(observed.approvalResponse.decision, 'accept')
    const agentMsg = doneSession.messages.find((m) => m.role === 'agent')
    assert.ok(agentMsg.content.includes('T3_BRIDGE_E2E_OK'))

    // 3. 验证 Checkpoint 回退钩子 POST /api/v6/sessions/:id/revert
    const revertRes = await fetch(`${base}/api/v6/sessions/${created.id}/revert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ checkpointId: 'chk-007', scopeId: 'scope-main' }),
    })
    assert.equal(revertRes.status, 200)
    const revertBody = await revertRes.json()
    assert.equal(revertBody.ok, true)
    assert.equal(revertBody.threadId, 'mcp:t3-live-42')
    assert.equal(observed.rollbackCommand.checkpointId, 'chk-007')
    assert.equal(observed.rollbackCommand.scopeId, 'scope-main')
  } finally {
    if (mockSocket) mockSocket.close()
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(docsRoot, { recursive: true, force: true })
  }
})

test('T3Bridge offline fallback: gracefully falls back to Raya native execution when 127.0.0.1:3773 is unreachable', async () => {
  const dataDir = makeTempDir('raya-t3-offline-')
  const docsRoot = makeTempDir('raya-t3-offdocs-')
  const wsDir = path.join(docsRoot, '02-raya-control-tower')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 02-raya-control-tower\n- 状态：测试离线降级\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WORKORDERS\n- [ ] 待验证离线兜底\n', 'utf8')

  // 无外部二进制的干净 AgentRegistry，确保原生路径走本地只读核验兜底（零外部依赖、极速完成）
  const emptyAgentsFile = path.join(dataDir, 'empty-agents.json')
  writeFileSync(
    emptyAgentsFile,
    JSON.stringify([{ id: 'Codex', name: 'Codex', kind: 'codex', find: ['__nonexistent_codex_bin__'], paths: [] }]),
    'utf8',
  )
  const agentRegistry = new AgentRegistry({ bundledConfigPath: emptyAgentsFile, userConfigPath: path.join(dataDir, 'missing.json') })

  const offlineBridge = new T3Bridge({
    origin: 'http://127.0.0.1:3773',
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:3773')
    },
    healthTimeoutMs: 200,
    enableCliFallback: false,
  })

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    activeMatterRoot: wsDir,
    agentRegistry,
    t3Bridge: offlineBridge,
    enableWatcher: false,
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1. 状态接口诚实报告 offline
    const stRes = await fetch(`${base}/api/v6/engine/t3/status`)
    const stBody = await stRes.json()
    assert.equal(stRes.status, 200)
    assert.equal(stBody.online, false)

    // 2. 请求 engine='t3' 的会话不会报错，而是平滑降级原生引擎完成回合
    const createRes = await fetch(`${base}/api/v6/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        agent: 'Codex',
        engine: 't3',
        title: 'Offline Fallback Test',
        prompt: '检查当前工作区状态',
      }),
    })
    assert.equal(createRes.status, 200)
    const { session } = await createRes.json()

    const finished = await waitFor(() => {
      const s = app.store.getSession(session.id)
      return s && s.state.phase === 'idle' ? s : null
    })
    assert.equal(finished.state.phase, 'idle')
    assert.equal(finished.t3ThreadId, null)
    const agentMsg = finished.messages.find((m) => m.role === 'agent')
    assert.ok(agentMsg.content.includes('本地只读核验'))
    assert.ok(agentMsg.steps.some((st) => String(st.target || '').includes('离线降级')))
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(docsRoot, { recursive: true, force: true })
  }
})

test('T3Bridge CLI fallback & native-only seat bypass (WorkBuddy stays native even when T3 is online)', async () => {
  const cliCalls = []
  const cliBridge = new T3Bridge({
    origin: 'http://127.0.0.1:3773',
    fetchImpl: async () => ({ status: 200, ok: true, headers: new Headers() }),
    issueBearer: async () => {
      throw new Error('ws_auth_unavailable')
    },
    execCli: async (args) => {
      cliCalls.push(args)
      if (args[0] === 'thread' && args[1] === 'start') {
        return { stdout: JSON.stringify({ threadId: 'mcp:cli-fb-1', projectId: 'proj-cli' }), stderr: '' }
      }
      if (args[0] === 'thread' && args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true, queued: true }), stderr: '' }
      }
      if (args[0] === 'thread' && args[1] === 'show') {
        return { stdout: JSON.stringify({ threadId: 'mcp:cli-fb-1', runs: [] }), stderr: '' }
      }
      return { stdout: '{}', stderr: '' }
    },
    enableCliFallback: true,
  })

  const launched = await cliBridge.launchThread({
    cwd: process.cwd(),
    agentId: 'Gemini',
    title: 'CLI Fallback',
    text: 'hello',
    runtimeMode: 'approval-required',
  })
  assert.equal(launched.via, 'cli-fallback')
  assert.equal(launched.threadId, 'mcp:cli-fb-1')
  assert.equal(launched.provider, 'raya-gemini-acp')
  assert.equal(launched.model, 'default')

  const sent = await cliBridge.sendMessage({ threadId: 'mcp:cli-fb-1', text: 'follow up', mode: 'queue' })
  assert.equal(sent.via, 'cli-fallback')

  const proj = await cliBridge.getThreadProjection('mcp:cli-fb-1')
  assert.equal(proj.threadId, 'mcp:cli-fb-1')
  assert.equal(cliCalls.length, 3)

  // WorkBuddy 在 T3 在线时仍保持原生路由（绝不触发 T3 launchThread）
  const dataDir = makeTempDir('raya-wb-native-')
  const docsRoot = makeTempDir('raya-wb-docs-')
  const wsDir = path.join(docsRoot, '02-raya-control-tower')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 02\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n', 'utf8')
  const emptyAgentsFile = path.join(dataDir, 'agents.json')
  writeFileSync(
    emptyAgentsFile,
    JSON.stringify([{ id: 'WorkBuddy', name: 'WorkBuddy', kind: 'wb-acp', find: ['__none__'], paths: [] }]),
    'utf8',
  )
  const agentRegistry = new AgentRegistry({ bundledConfigPath: emptyAgentsFile, userConfigPath: path.join(dataDir, 'missing.json') })
  let t3Touched = false
  const onlineBridge = new T3Bridge({
    origin: 'http://127.0.0.1:3773',
    fetchImpl: async () => {
      t3Touched = true
      return { status: 200, ok: true, headers: new Headers() }
    },
    enableCliFallback: false,
  })
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot,
    activeMatterRoot: wsDir,
    agentRegistry,
    wbDesktopProbe: async () => ({ available: false, sidecars: [] }),
    t3Bridge: onlineBridge,
    enableWatcher: false,
  })
  try {
    const { host, port } = await app.listen()
    const res = await fetch(`http://${host}:${port}/api/v6/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: '02', agent: 'WorkBuddy', engine: 't3', prompt: '原生路径测试' }),
    })
    assert.equal(res.status, 200)
    const { session } = await res.json()
    const done = await waitFor(() => {
      const s = app.store.getSession(session.id)
      return s && s.state.phase === 'idle' ? s : null
    })
    assert.equal(done.t3ThreadId, null)
    assert.equal(t3Touched, false)
  } finally {
    cliBridge.close()
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(docsRoot, { recursive: true, force: true })
  }
})

