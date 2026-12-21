// Raya 3.0 · Step 1 后端最小互派闭环单测（orch_* 表 / 引擎 / CLI+MCP / HTTP 契约）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

import { RayaStore } from '../src/store.mjs'
import { OrchestrationEngine } from '../src/orchestration-engine.mjs'
import { createInitialSessionState } from '../src/state-machine.mjs'
import { createRayaServer } from '../src/server.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ORCH_BIN = path.join(HERE, '..', 'bin', 'raya-orch.mjs')

function makeTempDir(prefix = 'raya-orch-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeEngine({ autoRework = false, runtime = null } = {}) {
  const dir = makeTempDir()
  const store = new RayaStore(path.join(dir, 'data'))
  const events = []
  const wakes = []
  store.createSession({
    id: 'sess-main',
    workspaceId: '02',
    agent: 'DSH',
    title: '#S 主窗口',
    state: createInitialSessionState(),
  })
  const engine = new OrchestrationEngine({
    store,
    runtime,
    autoRework,
    onEvent: (name, payload) => events.push({ name, payload }),
    onWakeSession: (payload) => {
      wakes.push(payload)
      return { ok: true, sessionId: payload.sessionId }
    },
  })
  const cleanup = () => {
    try {
      store.close()
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, store, engine, events, wakes, cleanup }
}

// ── 1. 主派子 → 完工回执 → 自动唤醒主窗口 ──
test('Step 1.1: 主派子落库 4 表，完工回执释放派单并自动唤醒主窗口', async () => {
  const { store, engine, events, wakes, cleanup } = makeEngine()
  try {
    const { run, task, dispatch, preamble } = await engine.dispatchTask({
      workspaceId: '02',
      fromSessionId: 'sess-main',
      toAgent: 'Codex',
      title: '首页卡片重构',
      spec: '重构首页卡片为三栏布局，输出改动清单',
      writeScope: 'read-only',
    })

    // orch_runs / orch_tasks / orch_dispatches / orch_messages 全部落库
    assert.equal(store.getOrchRun(run.id).status, 'active')
    assert.equal(store.getOrchRun(run.id).workspaceId, '02')
    assert.equal(store.getOrchRun(run.id).rootSessionId, 'sess-main')
    assert.equal(task.status, 'dispatched')
    assert.equal(task.depth, 0)
    assert.equal(dispatch.status, 'running')
    assert.equal(dispatch.permission, 'read')
    assert.equal(dispatch.writeScope, 'read-only')
    assert.equal(dispatch.toSessionId, null)

    // preamble 必须携带 3 个 ID 与 done/ask/gate 4 条调用方式
    for (const token of [run.id, task.id, dispatch.id]) assert.ok(preamble.includes(token), `preamble 缺少 ${token}`)
    for (const cmd of ['done', 'ask', 'gate', 'raya_orch_done']) assert.ok(preamble.includes(cmd), `preamble 缺少 ${cmd}`)

    // dispatch 邮箱消息投递到子 Agent 虚拟信箱
    const workerInbox = store.listOrchInbox('agent:Codex')
    assert.equal(workerInbox.length, 1)
    assert.equal(workerInbox[0].kind, 'dispatch')
    assert.equal(workerInbox[0].payload.taskId, task.id)

    const result = await engine.completeDispatch({
      taskId: task.id,
      dispatchId: dispatch.id,
      summary: '已完成三栏卡片重构',
      files: ['public/index.html', 'src/card.mjs'],
    })

    assert.equal(result.task.status, 'completed')
    assert.equal(result.task.resultSummary, '已完成三栏卡片重构')
    assert.deepEqual(result.task.resultFiles, ['public/index.html', 'src/card.mjs'])
    assert.equal(result.dispatch.status, 'done')
    assert.ok(result.dispatch.finishedAt)
    assert.equal(result.run.status, 'completed')

    // 主会话邮箱：worker_done 结构化消息
    const mainInbox = store.listOrchInbox('sess-main')
    const doneMsg = mainInbox.find((m) => m.kind === 'worker_done')
    assert.ok(doneMsg, '缺少 worker_done 邮箱消息')
    assert.equal(doneMsg.payload.runId, run.id)
    assert.equal(doneMsg.payload.taskId, task.id)
    assert.equal(doneMsg.payload.dispatchId, dispatch.id)
    assert.equal(doneMsg.payload.toAgent, 'Codex')
    assert.deepEqual(doneMsg.payload.files, ['public/index.html', 'src/card.mjs'])

    // 自动唤醒主窗口
    assert.equal(wakes.length, 1)
    assert.equal(wakes[0].sessionId, 'sess-main')
    assert.equal(wakes[0].runId, run.id)
    assert.equal(wakes[0].taskId, task.id)
    assert.equal(wakes[0].dispatchId, dispatch.id)

    // 主会话 messages 流只写轻量结构化 traceMeta，不写大块正文
    const mainSession = store.getSession('sess-main')
    const traceMsg = mainSession.messages.find((m) => String(m.traceMeta).startsWith('orch.worker_done'))
    assert.ok(traceMsg, '缺少主会话轻量回执 traceMeta')
    assert.ok(traceMsg.traceMeta.includes(`task=${task.id}`))
    assert.ok(traceMsg.content.length <= 200)

    // 知识图谱桥事件流
    assert.deepEqual(
      events.map((e) => e.name),
      ['orch.dispatched', 'orch.worker_done'],
    )
  } finally {
    cleanup()
  }
})

// ── 2. 回执权威校验（防旧重试覆盖）──
test('Step 1.2: 错误 dispatchId / 已完工重复提交被 STALE_OR_INVALID_DISPATCH 拒绝', async () => {
  const { store, engine, cleanup } = makeEngine()
  try {
    const { task, dispatch } = await engine.dispatchTask({
      workspaceId: '02',
      fromSessionId: 'sess-main',
      toAgent: 'Gemini',
      spec: '输出移动端适配方案',
    })

    // 错误 dispatchId
    await assert.rejects(
      () => engine.completeDispatch({ taskId: task.id, dispatchId: 'dsp-not-exist', summary: '伪造回执' }),
      (err) => err.code === 'STALE_OR_INVALID_DISPATCH' && err.status === 409,
    )
    // taskId 与 dispatchId 不匹配
    const other = await engine.dispatchTask({
      workspaceId: '02',
      fromSessionId: 'sess-main',
      toAgent: 'Antigravity',
      spec: '输出设计稿说明',
    })
    await assert.rejects(
      () => engine.completeDispatch({ taskId: other.task.id, dispatchId: dispatch.id, summary: '串单回执' }),
      (err) => err.code === 'STALE_OR_INVALID_DISPATCH',
    )

    // 被拒后状态机未被污染
    assert.equal(store.getOrchDispatch(dispatch.id).status, 'running')
    assert.equal(store.getOrchTask(task.id).status, 'dispatched')
    assert.equal(store.listOrchInbox('sess-main').filter((m) => m.kind === 'worker_done').length, 0)

    await engine.completeDispatch({ taskId: task.id, dispatchId: dispatch.id, summary: '正式回执' })
    assert.equal(store.getOrchDispatch(dispatch.id).status, 'done')

    // 已完工重复提交（旧重试覆盖）
    await assert.rejects(
      () => engine.completeDispatch({ taskId: task.id, dispatchId: dispatch.id, summary: '旧重试覆盖' }),
      (err) => err.code === 'STALE_OR_INVALID_DISPATCH',
    )
    assert.equal(store.getOrchTask(task.id).resultSummary, '正式回执')
  } finally {
    cleanup()
  }
})

// ── 3. 写租约互斥护栏 ──
test('Step 1.3: 同项目写租约互斥，只读并行放行，首个完工释放后第二个写派单成功', async () => {
  const { store, engine, cleanup } = makeEngine()
  try {
    const writer = await engine.dispatchTask({
      workspaceId: '02',
      fromSessionId: 'sess-main',
      toAgent: 'Gemini',
      spec: '落地首页卡片前端代码',
      writeScope: 'workspace-write',
    })
    assert.equal(writer.dispatch.writeScope, 'workspace-write')
    assert.equal(writer.dispatch.permission, 'approval-required')
    assert.equal(store.findActiveWriteLease('02').id, writer.dispatch.id)

    // 同项目并行只读派单允许放行
    const reader = await engine.dispatchTask({
      runId: writer.run.id,
      workspaceId: '02',
      fromSessionId: 'sess-main',
      toAgent: 'Antigravity',
      spec: '并行评审首页方案',
      writeScope: 'read-only',
    })
    assert.equal(reader.dispatch.status, 'running')

    // 第二个写派单被拦，且不创建脏派单
    await assert.rejects(
      () =>
        engine.dispatchTask({
          workspaceId: '02',
          fromSessionId: 'sess-main',
          toAgent: 'Codex',
          spec: '另一条写任务',
          writeScope: 'workspace-write',
        }),
      (err) =>
        err.code === 'WRITE_LEASE_CONFLICT' &&
        err.status === 409 &&
        err.holderDispatchId === writer.dispatch.id &&
        err.holderAgent === 'Gemini',
    )
    assert.equal(store.listOrchDispatches({ workspaceId: '02' }).filter((d) => d.toAgent === 'Codex').length, 0)
    assert.equal(store.listOrchTasks(writer.run.id).length, 2)

    // path:<subpath> 互为前缀同样冲突
    const scoped = await engine.dispatchTask({
      workspaceId: '03',
      fromSessionId: 'sess-main',
      toAgent: 'Gemini',
      spec: '只改 src 子目录',
      writeScope: 'path:src',
    })
    await assert.rejects(
      () =>
        engine.dispatchTask({
          workspaceId: '03',
          fromSessionId: 'sess-main',
          toAgent: 'Codex',
          spec: '只改 src/api 子目录',
          writeScope: 'path:src/api',
        }),
      (err) => err.code === 'WRITE_LEASE_CONFLICT',
    )
    // 非前缀子路径不冲突
    const docs = await engine.dispatchTask({
      workspaceId: '03',
      fromSessionId: 'sess-main',
      toAgent: 'Codex',
      spec: '只改 docs 子目录',
      writeScope: 'path:docs',
    })
    assert.equal(docs.dispatch.status, 'running')
    assert.ok(scoped.dispatch.id)

    // 第一个写派单完工释放租约
    await engine.completeDispatch({
      taskId: writer.task.id,
      dispatchId: writer.dispatch.id,
      summary: '前端代码已落地',
    })
    assert.equal(store.findActiveWriteLease('02'), null)

    const second = await engine.dispatchTask({
      workspaceId: '02',
      fromSessionId: 'sess-main',
      toAgent: 'WorkBuddy',
      spec: '补写首页卡片交互',
      writeScope: 'workspace-write',
    })
    assert.equal(second.dispatch.status, 'running')
    assert.equal(store.findActiveWriteLease('02').id, second.dispatch.id)
  } finally {
    cleanup()
  }
})

// ── 4. 权限红线 + 3 层嵌套熔断 + 3 轮返工熔断 ──
test('Step 1.4: full-access / 越权 / depth>3 被拒，连续 3 轮失败转 blocked 并投递 escalation', async () => {
  const { store, engine, events, cleanup } = makeEngine()
  try {
    // full-access 永远拒绝
    await assert.rejects(
      () =>
        engine.dispatchTask({
          workspaceId: '02',
          fromSessionId: 'sess-main',
          toAgent: 'Codex',
          spec: '越权写全盘',
          writeScope: 'workspace-write',
          permission: 'full-access',
        }),
      (err) => err.code === 'forbidden_permission' && err.status === 403,
    )
    await assert.rejects(
      () =>
        engine.dispatchTask({
          workspaceId: '02',
          fromSessionId: 'sess-main',
          toAgent: 'Codex',
          spec: '越权写全盘',
          permission: 'danger-full-access',
        }),
      (err) => err.code === 'forbidden_permission',
    )

    // 子权限宽于父权限被拒（父 run 只授予 read）
    const narrowRun = await engine.dispatchTask({
      workspaceId: '04',
      fromSessionId: 'sess-main',
      toAgent: 'Antigravity',
      spec: '只读调研',
      parentPermission: 'read',
    })
    await assert.rejects(
      () =>
        engine.dispatchTask({
          runId: narrowRun.run.id,
          workspaceId: '04',
          fromSessionId: 'sess-main',
          toAgent: 'Gemini',
          spec: '提权写代码',
          writeScope: 'workspace-write',
          permission: 'auto-accept-edits',
        }),
      (err) => err.code === 'permission_escalation_blocked' && err.status === 403,
    )

    // 3 层嵌套深度熔断（depth 0/1/2/3 放行，depth 4 拒绝）
    const l0 = await engine.dispatchTask({
      workspaceId: '05',
      fromSessionId: 'sess-main',
      toAgent: 'DSH',
      spec: 'L0 总任务',
    })
    const l1 = await engine.dispatchTask({
      runId: l0.run.id,
      workspaceId: '05',
      fromSessionId: 'sess-main',
      toAgent: 'Codex',
      spec: 'L1 子任务',
      parentTaskId: l0.task.id,
    })
    const l2 = await engine.dispatchTask({
      runId: l0.run.id,
      workspaceId: '05',
      fromSessionId: 'sess-main',
      toAgent: 'Gemini',
      spec: 'L2 孙任务',
      parentTaskId: l1.task.id,
    })
    const l3 = await engine.dispatchTask({
      runId: l0.run.id,
      workspaceId: '05',
      fromSessionId: 'sess-main',
      toAgent: 'Antigravity',
      spec: 'L3 曾孙任务',
      parentTaskId: l2.task.id,
    })
    assert.deepEqual([l0.task.depth, l1.task.depth, l2.task.depth, l3.task.depth], [0, 1, 2, 3])
    await assert.rejects(
      () =>
        engine.dispatchTask({
          runId: l0.run.id,
          workspaceId: '05',
          fromSessionId: 'sess-main',
          toAgent: 'WorkBuddy',
          spec: 'L4 玄孙任务',
          parentTaskId: l3.task.id,
        }),
      (err) => err.code === 'MAX_NESTING_DEPTH_EXCEEDED' && err.depth === 4 && err.maxDepth === 3,
    )
    assert.equal(store.listOrchTasks(l0.run.id).length, 4)

    // 3 轮返工熔断
    const rework = await engine.dispatchTask({
      workspaceId: '06',
      fromSessionId: 'sess-main',
      toAgent: 'Codex',
      spec: '修复核心接口单测',
    })
    let current = rework
    for (let round = 1; round <= 3; round += 1) {
      const res = await engine.completeDispatch({
        taskId: current.task.id,
        dispatchId: current.dispatch.id,
        summary: `第 ${round} 轮仍然失败`,
        status: 'failed',
      })
      assert.equal(res.task.reworkCount, round)
      if (round < 3) {
        assert.equal(res.task.status, 'failed')
        current = await engine.reworkTask({ taskId: rework.task.id, note: `第 ${round} 轮返工` })
        assert.equal(current.task.status, 'dispatched')
        assert.equal(current.dispatch.status, 'running')
      } else {
        assert.equal(res.task.status, 'blocked')
      }
    }
    const escalation = store.listOrchInbox('sess-main').find((m) => m.kind === 'escalation')
    assert.ok(escalation, '缺少 escalation 邮箱消息')
    assert.equal(escalation.payload.reason, 'rework_exhausted')
    assert.equal(escalation.payload.reworkCount, 3)
    assert.ok(escalation.payload.message.includes('熔断'))
    assert.ok(events.some((e) => e.name === 'orch.escalation'))

    // 熔断后禁止继续返工
    await assert.rejects(() => engine.reworkTask({ taskId: rework.task.id }), (err) => err.code === 'TASK_BLOCKED')
  } finally {
    cleanup()
  }
})

// ── 5. DecisionGate 挂起与放行（复用 approvals）──
test('Step 1.5: DecisionGate 挂起任务 blocked，首次放行恢复并唤醒，二次决议抛 GATE_ALREADY_RESOLVED', async () => {
  const { store, engine, wakes, cleanup } = makeEngine()
  try {
    const { task, dispatch } = await engine.dispatchTask({
      workspaceId: '02',
      fromSessionId: 'sess-main',
      toAgent: 'Gemini',
      spec: '改动 public/index.html 首页视觉',
      writeScope: 'workspace-write',
    })

    const gate = await engine.requestGate({
      taskId: task.id,
      dispatchId: dispatch.id,
      question: '是否允许改动 public/index.html 首页视觉？',
      detail: '该文件属于 Step 2 视觉交付范围',
    })
    assert.equal(gate.approval.kind, 'decision_gate')
    assert.equal(gate.approval.status, 'pending')
    assert.equal(store.getOrchTask(task.id).status, 'blocked')
    assert.equal(store.getOrchDispatch(dispatch.id).status, 'blocked')
    assert.equal(store.listPendingApprovals('02').some((a) => a.id === gate.approval.id), true)

    const question = store.listOrchInbox('sess-main').find((m) => m.kind === 'question')
    assert.ok(question)
    assert.equal(question.payload.approvalId, gate.approval.id)
    assert.equal(question.payload.blocking, true)
    // blocked 状态派单不再持有写租约
    assert.equal(store.findActiveWriteLease('02'), null)

    const approved = await engine.resolveGate({
      approvalId: gate.approval.id,
      decision: 'approve',
      reason: '允许本轮视觉改动',
    })
    assert.equal(approved.task.status, 'running')
    assert.equal(approved.dispatch.status, 'running')
    assert.equal(store.findActiveWriteLease('02').id, dispatch.id)
    const resolvedMsg = store.listOrchInbox('agent:Gemini').find((m) => m.kind === 'gate_resolved')
    assert.ok(resolvedMsg, '子会话未收到 gate_resolved 唤醒')
    assert.equal(resolvedMsg.payload.decision, 'approved')
    assert.ok(wakes.some((w) => w.sessionId === 'sess-main'))

    // 二次决议锁定
    await assert.rejects(
      () => engine.resolveGate({ approvalId: gate.approval.id, decision: 'reject', reason: '改主意了' }),
      (err) => err.code === 'GATE_ALREADY_RESOLVED' && err.status === 409,
    )
    assert.equal(store.getApproval(gate.approval.id).status, 'approve')

    // 驳回分支：任务失败并通知主会话
    const second = await engine.requestGate({
      taskId: task.id,
      dispatchId: dispatch.id,
      question: '是否允许删除旧卡片样式？',
    })
    const rejected = await engine.resolveGate({
      approvalId: second.approval.id,
      decision: 'reject',
      reason: '不允许删除旧样式',
    })
    assert.equal(rejected.task.status, 'failed')
    assert.equal(rejected.dispatch.status, 'failed')
    assert.equal(store.findActiveWriteLease('02'), null)
    assert.ok(store.listOrchInbox('sess-main').some((m) => m.kind === 'gate_resolved' && m.payload.decision === 'rejected'))
  } finally {
    cleanup()
  }
})

// ── 6. 级联停止 + bin/raya-orch.mjs --mcp 协议握手 ──
test('Step 1.6: 父任务取消级联取消子任务并释放写租约；MCP stdio 握手返回 4 个免弹窗工具', async () => {
  const { store, engine, cleanup } = makeEngine()
  let mcp = null
  try {
    const root = await engine.dispatchTask({
      workspaceId: '07',
      fromSessionId: 'sess-main',
      toAgent: 'Gemini',
      spec: '父任务：改造卡片',
      writeScope: 'workspace-write',
    })
    const child = await engine.dispatchTask({
      runId: root.run.id,
      workspaceId: '07',
      fromSessionId: 'sess-main',
      toAgent: 'Codex',
      spec: '子任务：补单测',
      parentTaskId: root.task.id,
    })
    const grandChild = await engine.dispatchTask({
      runId: root.run.id,
      workspaceId: '07',
      fromSessionId: 'sess-main',
      toAgent: 'Antigravity',
      spec: '孙任务：评审',
      parentTaskId: child.task.id,
    })
    assert.equal(store.findActiveWriteLease('07').id, root.dispatch.id)

    const cancelled = await engine.cancelRunOrTask({ taskId: root.task.id })
    assert.deepEqual(
      cancelled.cancelledTasks.map((t) => t.id).sort(),
      [root.task.id, child.task.id, grandChild.task.id].sort(),
    )
    for (const id of [root.dispatch.id, child.dispatch.id, grandChild.dispatch.id]) {
      assert.equal(store.getOrchDispatch(id).status, 'cancelled')
      assert.ok(store.getOrchDispatch(id).finishedAt)
    }
    assert.equal(store.findActiveWriteLease('07'), null)
    assert.equal(cancelled.run.status, 'cancelled')

    // 租约释放后同项目写派单可再次成功
    const again = await engine.dispatchTask({
      workspaceId: '07',
      fromSessionId: 'sess-main',
      toAgent: 'WorkBuddy',
      spec: '重新接手的写任务',
      writeScope: 'workspace-write',
    })
    assert.equal(again.dispatch.status, 'running')

    // MCP 协议握手（子进程真实 stdio JSON-RPC）
    mcp = startMcpProcess({ RAYA_API_URL: 'http://127.0.0.1:1' })
    mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
    const init = await mcp.next()
    assert.equal(init.id, 1)
    assert.ok(init.result.protocolVersion)
    assert.equal(init.result.serverInfo.name, 'raya-orch')
    assert.ok(init.result.capabilities.tools)

    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const list = await mcp.next()
    assert.equal(list.id, 2)
    assert.equal(list.result.tools.length, 4)
    assert.deepEqual(
      list.result.tools.map((t) => t.name).sort(),
      ['raya_orch_ask', 'raya_orch_dispatch', 'raya_orch_done', 'raya_orch_gate'],
    )
    for (const tool of list.result.tools) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      })
      assert.equal(tool.inputSchema.type, 'object')
      assert.ok(tool.description.length > 10)
    }

    // tools/call 在 API 不可达时返回结构化错误而非崩溃
    mcp.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'raya_orch_done', arguments: { taskId: 't', dispatchId: 'd', summary: 's' } },
    })
    const call = await mcp.next()
    assert.equal(call.id, 3)
    assert.equal(call.result.isError, true)
    assert.equal(JSON.parse(call.result.content[0].text).code, 'raya_api_unreachable')

    // 未知方法返回 -32601
    mcp.send({ jsonrpc: '2.0', id: 4, method: 'nope/nope' })
    const unknown = await mcp.next()
    assert.equal(unknown.error.code, -32601)
  } finally {
    if (mcp) await mcp.close()
    cleanup()
  }
})

// ── 7. HTTP API + CLI 端到端契约（Step 2 前端契约）──
test('Step 1.7: HTTP API runs/dispatch/done/gate/inbox/cancel 与 CLI 端到端联通', async () => {
  const dir = makeTempDir()
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    apiToken: 'tok-orch-1234567890',
    enableWatcher: false,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
  })
  // 测试环境不拉起真实子 Agent 回合，纯状态机驱动
  app.orchEngine.dispatchChild = null
  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`
    app.store.createSession({
      id: 'sess-main',
      workspaceId: '02',
      agent: 'DSH',
      title: '#S 主窗口',
      state: createInitialSessionState(),
    })

    const dispatchRes = await fetch(`${base}/api/v6/orch/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        fromSessionId: 'sess-main',
        toAgent: 'Codex',
        title: 'HTTP 派单',
        spec: '通过 HTTP API 派发的任务',
        writeScope: 'read-only',
      }),
    })
    assert.equal(dispatchRes.status, 200)
    const dispatched = await dispatchRes.json()
    assert.equal(dispatched.ok, true)
    assert.ok(dispatched.run.id && dispatched.task.id && dispatched.dispatch.id)
    assert.ok(dispatched.preamble.includes(dispatched.dispatch.id))

    // runs 列表带 tasks/dispatches（单行内联派单条渲染契约）
    const runsBody = await (await fetch(`${base}/api/v6/orch/runs?workspaceId=02`)).json()
    assert.equal(runsBody.ok, true)
    const run = runsBody.runs.find((r) => r.id === dispatched.run.id)
    assert.ok(run)
    assert.equal(run.tasks.length, 1)
    assert.equal(run.dispatches.length, 1)
    assert.equal(run.dispatches[0].status, 'running')

    // 错误回执 → 409 + code
    const staleRes = await fetch(`${base}/api/v6/orch/done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: dispatched.task.id, dispatchId: 'dsp-bogus', summary: '伪造' }),
    })
    assert.equal(staleRes.status, 409)
    const staleBody = await staleRes.json()
    assert.equal(staleBody.ok, false)
    assert.equal(staleBody.code, 'STALE_OR_INVALID_DISPATCH')

    // DecisionGate：挂起 → 放行（经 /orch/gate/:id/resolve）→ 二次决议 409
    const gateRes = await fetch(`${base}/api/v6/orch/gate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        taskId: dispatched.task.id,
        dispatchId: dispatched.dispatch.id,
        question: '是否允许提交首页改动？',
      }),
    })
    assert.equal(gateRes.status, 200)
    const gate = await gateRes.json()
    assert.equal(gate.approval.kind, 'decision_gate')

    const resolveRes = await fetch(`${base}/api/v6/orch/gate/${gate.approval.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved', reason: '同意提交' }),
    })
    assert.equal(resolveRes.status, 200)
    const resolved = await resolveRes.json()
    assert.equal(resolved.task.status, 'running')

    const dupRes = await fetch(`${base}/api/v6/approvals/${gate.approval.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', reason: '重复决议' }),
    })
    assert.equal(dupRes.status, 409)
    assert.equal((await dupRes.json()).code, 'GATE_ALREADY_RESOLVED')

    // 旧审批端点对 decision_gate 联动：再挂一次，走 /api/v6/approvals/:id/decide 放行
    const gate2 = await (
      await fetch(`${base}/api/v6/orch/gate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          taskId: dispatched.task.id,
          dispatchId: dispatched.dispatch.id,
          question: '是否允许删除旧样式？',
        }),
      })
    ).json()
    const legacyRes = await fetch(`${base}/api/v6/approvals/${gate2.approval.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', reason: '同意删除旧样式' }),
    })
    assert.equal(legacyRes.status, 200)
    const legacyBody = await legacyRes.json()
    assert.equal(legacyBody.orch, true)
    assert.equal(legacyBody.task.status, 'running')

    // CLI dispatch → HTTP done（真实子进程 + 纯 JSON 输出）
    const cliDispatch = await execFileAsync(
      process.execPath,
      [
        ORCH_BIN,
        'dispatch',
        '--workspace',
        '02',
        '--from',
        'sess-main',
        '--to',
        'Antigravity',
        '--spec',
        'CLI 派发的评审任务',
        '--write-scope',
        'read-only',
      ],
      { env: { ...process.env, RAYA_API_URL: base, RAYA_API_TOKEN: 'tok-orch-1234567890' }, encoding: 'utf8' },
    )
    const cliBody = JSON.parse(cliDispatch.stdout)
    assert.equal(cliBody.ok, true)
    assert.ok(cliBody.dispatch.id)

    const cliDone = await execFileAsync(
      process.execPath,
      [ORCH_BIN, 'done', '--task', cliBody.task.id, '--dispatch', cliBody.dispatch.id, '--summary', 'CLI 完工'],
      { env: { ...process.env, RAYA_API_URL: base, RAYA_API_TOKEN: 'tok-orch-1234567890' }, encoding: 'utf8' },
    )
    assert.equal(JSON.parse(cliDone.stdout).task.status, 'completed')

    // 邮箱（未读过滤）：2 条 question（含 approvalId）+ CLI 完工的 worker_done
    const inboxBody = await (await fetch(`${base}/api/v6/orch/inbox?sessionId=sess-main&unreadOnly=1`)).json()
    assert.equal(inboxBody.ok, true)
    assert.ok(inboxBody.messages.length >= 3)
    assert.ok(inboxBody.messages.every((m) => m.readAt === null))
    assert.ok(inboxBody.messages.some((m) => m.kind === 'worker_done' && m.payload.taskId === cliBody.task.id))
    assert.ok(inboxBody.messages.some((m) => m.kind === 'question' && m.payload.approvalId === gate.approval.id))
    const readCount = app.store.markOrchMessagesRead(inboxBody.messages.map((m) => m.id))
    assert.equal(readCount, inboxBody.messages.length)
    const unreadAfter = await (await fetch(`${base}/api/v6/orch/inbox?sessionId=sess-main&unreadOnly=1`)).json()
    assert.equal(unreadAfter.messages.length, 0)

    // 级联取消整条 run
    const cancelRes = await fetch(`${base}/api/v6/orch/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: dispatched.run.id }),
    })
    assert.equal(cancelRes.status, 200)
    const cancelled = await cancelRes.json()
    assert.equal(cancelled.run.status, 'cancelled')
    assert.ok(cancelled.cancelledTasks.length >= 1)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

function startMcpProcess(envOverrides = {}) {
  const child = spawn(process.execPath, [ORCH_BIN, '--mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...envOverrides },
  })
  const queue = []
  const waiters = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let idx = buffer.indexOf('\n')
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line) {
        let msg = null
        try {
          msg = JSON.parse(line)
        } catch {
          msg = { parseError: line }
        }
        const waiter = waiters.shift()
        if (waiter) waiter(msg)
        else queue.push(msg)
      }
      idx = buffer.indexOf('\n')
    }
  })
  return {
    send(msg) {
      child.stdin.write(`${JSON.stringify(msg)}\n`)
    },
    next(timeoutMs = 8000) {
      if (queue.length > 0) return Promise.resolve(queue.shift())
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('MCP response timeout')), timeoutMs)
        waiters.push((msg) => {
          clearTimeout(timer)
          resolve(msg)
        })
      })
    },
    async close() {
      try {
        child.stdin.end()
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* ignore */
          }
          resolve()
        }, 2000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}
