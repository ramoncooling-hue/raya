// Raya 3.0 · Step 3 后端端到端验收：4 个核心闭环（智能分流 / 免费优先 / 真实 HTTP 互派 / 落盘可读）
// 零外部依赖；不触碰 public/index.html；HTTP 服务绑定随机临时端口 0（绝不用 8790）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { resolveWorkBuddyAcpRoute } from '../src/adapter-runtime.mjs'
import { resolveAcpModelOption } from '../src/acp-client.mjs'
import { createRayaServer } from '../src/server.mjs'

// ─────────────────────────────────────────────────────────────
// 场景 1：resolveWorkBuddyAcpRoute 智能分流
// WorkBuddy 未指定模型 / 免费优先档 → 自动分流到 DSH 0 端口模型池；
// 显式 custom-local:* → 保持原生 codebuddy 并透传环境变量。
// ─────────────────────────────────────────────────────────────
const WB = { id: 'WorkBuddy', binary: '/opt/codebuddy/bin/codebuddy', args: ['--acp'] }
const DSH = { id: 'DSH', binary: '/opt/dsh/bin/dsh', args: ['--profile', 'acp'] }
const PROBED = [{ id: 'Antigravity', binary: null }, DSH]

test('场景 1.1: WorkBuddy 未指定模型 → 自动分流到 DSH 免费池 workbuddy/hy4flash-free', () => {
  const route = resolveWorkBuddyAcpRoute({ agentInfo: WB, probedList: PROBED, model: null })
  assert.equal(route.routedToDsh, true)
  assert.equal(route.model, 'workbuddy/hy4flash-free')
  assert.equal(route.command, DSH.binary)
  assert.deepEqual(route.args, ['--profile', 'acp'])
  assert.deepEqual(route.extraEnv, {})
})

test('场景 1.2: 选 hy4flash-free / hy4flash → 分流 DSH 并补齐 workbuddy/ 前缀', () => {
  const free = resolveWorkBuddyAcpRoute({ agentInfo: WB, probedList: PROBED, model: 'hy4flash-free' })
  assert.equal(free.routedToDsh, true)
  assert.equal(free.model, 'workbuddy/hy4flash-free')
  assert.equal(free.command, DSH.binary)

  const lowTier = resolveWorkBuddyAcpRoute({ agentInfo: WB, probedList: PROBED, model: 'hy4flash' })
  assert.equal(lowTier.routedToDsh, true)
  assert.equal(lowTier.model, 'workbuddy/hy4flash')
  assert.equal(lowTier.command, DSH.binary)

  // 已带 provider 前缀时不重复拼接
  const prefixed = resolveWorkBuddyAcpRoute({ agentInfo: WB, probedList: PROBED, model: 'workbuddy/hy4flash' })
  assert.equal(prefixed.routedToDsh, true)
  assert.equal(prefixed.model, 'workbuddy/hy4flash')
})

test('场景 1.3: 选 custom-local:deepseek-v4.1-flash → 保持原生 WorkBuddy 并透传模型环境变量', () => {
  const model = 'custom-local:deepseek-v4.1-flash'
  const route = resolveWorkBuddyAcpRoute({ agentInfo: WB, probedList: PROBED, model })
  assert.equal(route.routedToDsh, false)
  assert.equal(route.command, WB.binary)
  assert.deepEqual(route.args, ['--acp'])
  assert.equal(route.model, model)
  assert.equal(route.extraEnv.CODEBUDDY_MODEL, model)
  assert.equal(route.extraEnv.WORKBUDDY_ACP_MODEL, model)
})

test('场景 1.4: DSH 未探活时不误分流，回退原生 WorkBuddy（护栏）', () => {
  const route = resolveWorkBuddyAcpRoute({
    agentInfo: WB,
    probedList: [{ id: 'DSH', binary: null }],
    model: 'hy4flash-free',
  })
  assert.equal(route.routedToDsh, false)
  assert.equal(route.command, WB.binary)
  assert.equal(route.extraEnv.CODEBUDDY_MODEL, 'hy4flash-free')
})

// ─────────────────────────────────────────────────────────────
// 场景 2：resolveAcpModelOption 默认免费优先
// ─────────────────────────────────────────────────────────────
const CURRENT_PAID = '["ppdeep","deepseek-v4.1-flash-1017"]'

function modelConfig(current, groups) {
  return [
    { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default' }] },
    {
      id: 'model',
      category: 'model',
      currentValue: current,
      options: groups.map(([name, values]) => ({
        group: name,
        name,
        options: values.map((v) => ({ value: v, name: v })),
      })),
    },
  ]
}

// 刻意把付费 DeepSeek 放在选项首位，验证优先级由 preferredOrder 决定而非列表顺序
const CONFIG_PAID_DEFAULT = modelConfig(CURRENT_PAID, [
  ['ppdeep', [CURRENT_PAID, '["ppdeep","deepseek-v4.1-flash"]']],
  ['workbuddy-global', ['["workbuddy-global","hy4flash"]', '["workbuddy-global","hy4flash-free"]']],
  ['workbuddy', [
    '["workbuddy","deepseek-v4.1-flash"]',
    '["workbuddy","hy4flash"]',
    '["workbuddy","hy4flash-free"]',
  ]],
])

test('场景 2.1: 未指定模型时，锁定 DSH 默认首选 workbuddy/deepseek-v4.1-flash', () => {
  const plan = resolveAcpModelOption(CONFIG_PAID_DEFAULT, null)
  assert.equal(plan.configId, 'model')
  assert.equal(plan.value, '["workbuddy","deepseek-v4.1-flash"]')
  assert.equal(plan.current, CURRENT_PAID)
  assert.equal(plan.changed, true)
})

test('场景 2.2: 已锁定免费档时幂等，不再重复切换（changed=false）', () => {
  const plan = resolveAcpModelOption(modelConfig('["workbuddy","hy4flash-free"]', [
    ['workbuddy', ['["workbuddy","hy4flash"]', '["workbuddy","hy4flash-free"]']],
  ]), null)
  assert.equal(plan.value, '["workbuddy","hy4flash-free"]')
  assert.equal(plan.changed, false)
})

test('场景 2.2b: DeepSeek 首选不可用时，回退备选免费池 workbuddy/hy4flash-free', () => {
  const plan = resolveAcpModelOption(modelConfig(CURRENT_PAID, [
    ['workbuddy', ['["workbuddy","hy4flash"]', '["workbuddy","hy4flash-free"]']],
  ]), null)
  assert.equal(plan.value, '["workbuddy","hy4flash-free"]')
  assert.equal(plan.changed, true)
})

test('场景 2.3: 指定 workbuddy/hy4flash 时精准匹配元组 ["workbuddy","hy4flash"]', () => {
  const plan = resolveAcpModelOption(CONFIG_PAID_DEFAULT, 'workbuddy/hy4flash')
  assert.equal(plan.value, '["workbuddy","hy4flash"]')
  assert.equal(plan.current, CURRENT_PAID)
  assert.equal(plan.changed, true)
})

test('场景 2.4: 无免费档可选时保持当前值，绝不误切（降级安全）', () => {
  const plan = resolveAcpModelOption(modelConfig(CURRENT_PAID, [
    ['ppdeep', [CURRENT_PAID]],
  ]), null)
  assert.equal(plan.value, CURRENT_PAID)
  assert.equal(plan.changed, false)
  assert.equal(resolveAcpModelOption([], null), null)
})

// ─────────────────────────────────────────────────────────────
// 场景 3：真实本地 HTTP 服务端到端闭环（随机临时端口 0）
// ─────────────────────────────────────────────────────────────
function setupWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-e2e-step3-'))
  const docsRoot = path.join(dir, 'docs')
  const wsDir = path.join(docsRoot, '02-raya-control-tower')
  mkdirSync(path.join(wsDir, '03-deliverables'), { recursive: true })
  mkdirSync(path.join(wsDir, '02-work'), { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# E2E 工作区\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n| 日期 | 事项 |\n| :--- | :--- |\n', 'utf8')
  return { dir, docsRoot, wsDir }
}

async function boot(t) {
  const { dir, docsRoot, wsDir } = setupWorkspace()
  const app = createRayaServer({
    port: 0, // 随机临时端口：绝不占用生产 8790
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    apiToken: 'tok-e2e-step3-closure-123456',
    docsRoot,
    activeMatterRoot: wsDir,
    enableWatcher: false,
    autoImportOnStart: false,
    disableBrainLocalCli: true,
    disableOrchAutoWake: true,
  })
  // 验收只覆盖「HTTP 契约 + 状态机 + 落盘」，不拉起真实子 Agent 进程（保证确定性与 <5s）
  app.orchEngine.dispatchChild = null
  const { host, port } = await app.listen()
  assert.notEqual(port, 8790, '测试禁止绑定生产端口 8790')
  assert.ok(port > 0)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { base: `http://${host}:${port}`, port, wsDir, app }
}

const getJson = async (url, init) => {
  const res = await fetch(url, init)
  return { status: res.status, body: await res.json() }
}

const postJson = (url, body) =>
  getJson(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

test('场景 3: 真实 HTTP 闭环（模型清单 → 创建会话 → 派单 → 完工回执 → runs/inbox → 落盘读取）', async (t) => {
  const { base, wsDir } = await boot(t)

  await t.test('3.1 GET /api/v6/agents/models 返回 DSH 首选 DeepSeek 与 WorkBuddy 免费默认档', async () => {
    const { status, body } = await getJson(`${base}/api/v6/agents/models`)
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    const dsh = body.seats.find((s) => s.id === 'DSH')
    const wb = body.seats.find((s) => s.id === 'WorkBuddy')
    assert.ok(dsh && wb)
    assert.equal(dsh.defaultModel, 'workbuddy/deepseek-v4.1-flash')
    assert.equal(dsh.defaultProvider, 'workbuddy')
    assert.ok(dsh.models.includes('workbuddy/deepseek-v4.1-flash'))
    assert.ok(dsh.models.includes('workbuddy/hy4flash-free'))
    assert.ok(dsh.models.includes('workbuddy/hy4flash'))
    assert.equal(wb.defaultModel, 'hy4flash-free')
    assert.ok(wb.models.includes('hy4flash-free'))
    assert.ok(wb.models.includes('hy4flash'))
    assert.match(wb.poolHint, /hy4flash-free/)
  })

  await t.test('3.2 派单给 DSH（toModel=workbuddy/hy4flash-free）→ 完工回执 → runs/inbox 收到 worker_done 唤醒', async () => {
    // ① 同一项目下创建主会话
    const created = await postJson(`${base}/api/v6/sessions`, {
      workspaceId: '02',
      agent: 'DSH',
      title: '#S E2E 主会话',
      accessMode: 'read',
    })
    assert.equal(created.status, 200)
    const mainSessionId = created.body.session.id
    assert.ok(mainSessionId)

    // ② 派单给 DSH，显式带免费池模型
    const dispatched = await postJson(`${base}/api/v6/orch/dispatch`, {
      workspaceId: '02',
      fromSessionId: mainSessionId,
      toAgent: 'DSH',
      toModel: 'workbuddy/hy4flash-free',
      title: 'E2E 跨 Agent 闭环',
      spec: '验证派单 → 完工回执 → inbox 唤醒全链路',
      writeScope: 'read-only',
    })
    assert.equal(dispatched.status, 200)
    assert.equal(dispatched.body.ok, true)
    const { run, task, dispatch } = dispatched.body
    assert.equal(dispatch.toModel, 'workbuddy/hy4flash-free')
    assert.equal(dispatch.toAgent, 'DSH')
    assert.equal(dispatch.status, 'running')
    assert.equal(task.status, 'dispatched')
    assert.ok(dispatched.body.preamble.includes(dispatch.id))

    // ③ 派单后 runs 可读，且派单仍在执行中
    const before = await getJson(`${base}/api/v6/orch/runs?workspaceId=02`)
    assert.equal(before.status, 200)
    const runBefore = before.body.runs.find((r) => r.id === run.id)
    assert.ok(runBefore)
    assert.equal(runBefore.status, 'active')
    assert.equal(runBefore.rootSessionId, mainSessionId)
    assert.equal(runBefore.dispatches.length, 1)
    assert.equal(runBefore.dispatches[0].toModel, 'workbuddy/hy4flash-free')

    // ④ 完工回执
    const done = await postJson(`${base}/api/v6/orch/done`, {
      taskId: task.id,
      dispatchId: dispatch.id,
      summary: 'E2E 闭环验收通过',
      files: '03-deliverables/e2e-closure.md',
    })
    assert.equal(done.status, 200)
    assert.equal(done.body.ok, true)
    assert.equal(done.body.dispatch.status, 'done')
    assert.equal(done.body.task.status, 'completed')
    assert.equal(done.body.blocked, false)
    assert.deepEqual(done.body.task.resultFiles, ['03-deliverables/e2e-closure.md'])

    // ⑤ runs 收敛为 completed，dispatch 终态
    const after = await getJson(`${base}/api/v6/orch/runs?workspaceId=02`)
    const runAfter = after.body.runs.find((r) => r.id === run.id)
    assert.equal(runAfter.status, 'completed')
    assert.equal(runAfter.tasks[0].status, 'completed')
    assert.equal(runAfter.tasks[0].resultSummary, 'E2E 闭环验收通过')
    assert.equal(runAfter.dispatches[0].status, 'done')

    // ⑥ 派单消息投递给目标 Agent 队列（无子会话时 toSessionId = agent:DSH）
    const agentInbox = await getJson(`${base}/api/v6/orch/inbox?sessionId=${encodeURIComponent('agent:DSH')}`)
    assert.equal(agentInbox.status, 200)
    const dispatchMsg = agentInbox.body.messages.find((m) => m.kind === 'dispatch')
    assert.ok(dispatchMsg, '目标 Agent 队列缺少 dispatch 消息')
    assert.equal(dispatchMsg.dispatchId, dispatch.id)
    assert.equal(dispatchMsg.payload.toModel, 'workbuddy/hy4flash-free')

    // ⑦ 主会话 inbox 收到 worker_done 唤醒回执
    const inbox = await getJson(`${base}/api/v6/orch/inbox?sessionId=${encodeURIComponent(mainSessionId)}`)
    assert.equal(inbox.status, 200)
    const kinds = inbox.body.messages.map((m) => m.kind)
    assert.ok(kinds.includes('worker_done'), `inbox 缺少 worker_done，实收：${kinds.join(',')}`)
    const wake = inbox.body.messages.find((m) => m.kind === 'worker_done')
    assert.equal(wake.dispatchId, dispatch.id)
    assert.equal(wake.taskId, task.id)
    assert.equal(wake.toSessionId, mainSessionId)
    assert.equal(wake.payload.status, 'done')
    assert.equal(wake.payload.toAgent, 'DSH')
    assert.equal(wake.payload.summary, 'E2E 闭环验收通过')
    assert.deepEqual(wake.payload.files, ['03-deliverables/e2e-closure.md'])

    // 未读筛选同样能命中该唤醒消息
    const unread = await getJson(
      `${base}/api/v6/orch/inbox?sessionId=${encodeURIComponent(mainSessionId)}&unreadOnly=1`,
    )
    assert.ok(unread.body.messages.some((m) => m.kind === 'worker_done'))
  })

  await t.test('3.3 新建落盘文件可经 /files 与 /file-preview 正确读出', async () => {
    const relPath = '03-deliverables/e2e-closure.md'
    const content = `# E2E 闭环交付物\n\n- 落盘时间：${new Date().toISOString()}\n- 结论：Step 3 四闭环全部通过\n`
    writeFileSync(path.join(wsDir, relPath), content, 'utf8')
    writeFileSync(path.join(wsDir, '02-work', 'e2e-中间稿.md'), '# 中间稿\n', 'utf8')

    const files = await getJson(`${base}/api/v6/workspaces/02/files`)
    assert.equal(files.status, 200)
    assert.equal(files.body.ok, true)
    const delivDir = files.body.tree.find((n) => n.name === '03-deliverables')
    assert.ok(delivDir && Array.isArray(delivDir.children))
    assert.ok(delivDir.children.some((c) => c.name === 'e2e-closure.md'))
    assert.ok(files.body.folders.includes('03-deliverables'))
    assert.ok(files.body.deliverables.some((d) => d.name === 'e2e-closure.md' && d.path === relPath))
    const workDir = files.body.tree.find((n) => n.name === '02-work')
    assert.ok(workDir.children.some((c) => c.name === 'e2e-中间稿.md'))

    const preview = await getJson(
      `${base}/api/v6/workspaces/02/file-preview?path=${encodeURIComponent(relPath)}`,
    )
    assert.equal(preview.status, 200)
    assert.equal(preview.body.ok, true)
    assert.equal(preview.body.path, relPath)
    assert.equal(preview.body.name, 'e2e-closure.md')
    assert.equal(preview.body.binary, false)
    assert.equal(preview.body.truncated, false)
    assert.equal(preview.body.preview, content)
    assert.equal(preview.body.size, Buffer.byteLength(content))

    // 中文路径同样可读 + 逃逸护栏仍生效
    const cn = await getJson(
      `${base}/api/v6/workspaces/02/file-preview?path=${encodeURIComponent('02-work/e2e-中间稿.md')}`,
    )
    assert.equal(cn.status, 200)
    assert.equal(cn.body.preview, '# 中间稿\n')

    const escape = await getJson(
      `${base}/api/v6/workspaces/02/file-preview?path=${encodeURIComponent('../BRIEF.md')}`,
    )
    assert.equal(escape.status, 403)
    assert.equal(escape.body.code, 'path_escape')
  })
})
