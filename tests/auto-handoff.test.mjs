import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { RayaStore } from '../src/store.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import {
  PipelineRunner,
  assertChildPermissionNotWider,
  parseReviewerVerdict,
} from '../src/pipeline-runner.mjs'
import { buildYellowEscalateCard, buildFeishuCard, FeishuWsChannel } from '../src/channels/feishu-ws.mjs'
import { createInitialSessionState } from '../src/state-machine.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeTempDir(prefix = 'raya-handoff-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createWorkspaceFixture(dir) {
  const docsRoot = path.join(dir, 'docs')
  const ws02 = path.join(docsRoot, '02-raya-control-tower')
  mkdirSync(ws02, { recursive: true })
  writeFileSync(path.join(ws02, 'BRIEF.md'), '# 02-raya-control-tower\n', 'utf8')
  writeFileSync(
    path.join(ws02, 'WORKORDERS.md'),
    '# WO\n\n| 日期 | Agent | 状态 | 承接任务 | 产出路径 | 遗留待办 |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n',
    'utf8',
  )
  return { docsRoot, ws02 }
}

test('Step 3 Auto-Handoff: GREEN_CONTINUE runs real goalCmd -> auto-wakes reviewer -> updates WORKORDERS.md -> auto-advances with zero human interruption', async () => {
  const dir = makeTempDir()
  try {
    const { docsRoot, ws02 } = createWorkspaceFixture(dir)
    const store = new RayaStore(path.join(dir, 'data'))
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: ws02 })

    const dispatches = []
    const events = []
    let seq = 0

    const runner = new PipelineRunner({
      store,
      registry,
      broadcast: (name, data) => events.push({ name, data }),
      dispatchTurn: async (req) => {
        seq += 1
        const id = `sess-green-${seq}`
        const session = store.createSession({
          id,
          workspaceId: req.workspaceId,
          agent: req.agent,
          accessMode: req.accessMode,
          title: req.title,
          state: createInitialSessionState(),
        })
        dispatches.push({ id, ...req })
        return { ok: true, session }
      },
    })

    // 创建 2 阶段流水线：Stage 0 (Gemini 执行 + goalCmd + autoReview->Antigravity) -> Stage 1 (Codex 验证)
    const created = await runner.createPipeline({
      workspaceId: '02',
      title: 'Step3 自动流转验证',
      mode: 'semi_auto',
      parentPermission: 'auto-accept-edits',
      stages: [
        {
          agent: 'Gemini',
          accessMode: 'write',
          permission: 'approval-required',
          specPath: '03-deliverables/20261211_spec.md',
          goal: '完成自动流转模块编码',
          goalCmd: 'node -e "console.log(\'goal-check-ok:\' + process.cwd())"',
          autoReview: true,
          reviewerAgent: 'Antigravity',
          maxRetries: 3,
        },
        {
          agent: 'Codex',
          accessMode: 'read',
          permission: 'read',
          goal: '执行最终回归核验',
        },
      ],
    })
    assert.equal(created.ok, true)
    assert.equal(created.pipeline.status, 'running')
    assert.equal(dispatches.length, 1)
    assert.equal(dispatches[0].agent, 'Gemini')
    assert.equal(dispatches[0].role, 'executor')
    assert.equal(dispatches[0].permission, 'approval-required')

    // Stage 0 执行者完成 -> 自动在 workspace cwd 跑真实 goalCmd -> 自动唤醒 Antigravity 验收（零人工复制）
    const reviewingPipe = await runner.onSessionCompleted({
      sessionId: dispatches[0].id,
      summary: '已完成 pipeline-runner 自动回唤逻辑与单测',
      touchedFiles: ['02-work/raya/src/pipeline-runner.mjs'],
    })
    assert.equal(reviewingPipe.status, 'reviewing')
    assert.equal(reviewingPipe.stages[0].status, 'reviewing')
    assert.equal(reviewingPipe.stages[0].verifyResult.passed, true)
    assert.equal(reviewingPipe.stages[0].verifyResult.exitCode, 0)
    assert.ok(reviewingPipe.stages[0].verifyResult.output.includes('goal-check-ok:'))
    assert.equal(dispatches.length, 2)

    const reviewDispatch = dispatches[1]
    assert.equal(reviewDispatch.agent, 'Antigravity')
    assert.equal(reviewDispatch.role, 'reviewer')
    assert.equal(reviewDispatch.accessMode, 'read')
    assert.equal(reviewDispatch.permission, 'read')
    assert.equal(reviewDispatch.handoff.specPath, '03-deliverables/20261211_spec.md')
    assert.equal(reviewDispatch.handoff.executorReply, '已完成 pipeline-runner 自动回唤逻辑与单测')
    assert.deepEqual(reviewDispatch.handoff.touchedFiles, ['02-work/raya/src/pipeline-runner.mjs'])
    assert.equal(reviewDispatch.handoff.verifyResult.passed, true)
    assert.ok(reviewDispatch.prompt.includes('03-deliverables/20261211_spec.md'))
    assert.ok(reviewDispatch.prompt.includes('goal-check-ok:'))

    // Antigravity 返回 GREEN_CONTINUE -> 原子更新 WORKORDERS.md 并自动推进到 Stage 1 (Codex)
    const advancedPipe = await runner.onSessionCompleted({
      sessionId: reviewDispatch.id,
      summary: '```json\n{"verdict":"GREEN_CONTINUE","reason":"goalCmd 全绿且代码符合规格","notes":"允许进入下一棒"}\n```',
      touchedFiles: [],
    })
    assert.equal(advancedPipe.status, 'running')
    assert.equal(advancedPipe.currentStage, 1)
    assert.equal(advancedPipe.stages[0].status, 'done')
    assert.equal(advancedPipe.stages[1].status, 'running')
    assert.equal(dispatches.length, 3)
    assert.equal(dispatches[2].agent, 'Codex')
    assert.equal(dispatches[2].role, 'executor')

    // 验证 WORKORDERS.md 已自动原子写入 GREEN_CONTINUE 记录
    const woText = readFileSync(path.join(ws02, 'WORKORDERS.md'), 'utf8')
    assert.ok(woText.includes('GREEN_CONTINUE'))
    assert.ok(woText.includes('02-work/raya/src/pipeline-runner.mjs'))

    // Stage 1 完成 -> 流水线结束
    const finalPipe = await runner.onSessionCompleted({
      sessionId: dispatches[2].id,
      summary: '回归核验全部通过',
      touchedFiles: [],
    })
    assert.equal(finalPipe.status, 'completed')
    assert.ok(events.some((e) => e.name === 'pipeline.reviewStarted'))

    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 3 Auto-Handoff: RETRY_FIX 3-round circuit breaker -> YELLOW_ESCALATE + SSE + Feishu card + POST /decide & Feishu callback auto-resume', async () => {
  const dir = makeTempDir()
  try {
    const { docsRoot, ws02 } = createWorkspaceFixture(dir)

    // 测试 buildYellowEscalateCard 输出结构（1 句话摘要 + A/B 交互按钮）
    const card = buildYellowEscalateCard({
      pipelineId: 'pipe-demo-1',
      workspaceId: '02',
      title: '自动流转熔断测试',
      summary: '连续 3 轮单元测试失败，疑似接口契约不一致。请尽快查看详细日志并决定是否继续返工。',
      options: [
        { id: 'A', label: 'A · 改用兼容层继续修复', action: 'retry' },
        { id: 'B', label: 'B · 跳过验收推进下一棒', action: 'advance' },
      ],
    })
    assert.equal(card.header.template, 'yellow')
    assert.ok(card.header.title.content.includes('#02'))
    assert.ok(card.elements[0].content.includes('连续 3 轮单元测试失败，疑似接口契约不一致。'))
    assert.equal(card.elements[0].content.includes('请尽快查看详细日志'), false, 'must condense to 1-sentence summary')
    assert.equal(card.elements[1].actions.length, 2)
    assert.equal(card.elements[1].actions[0].value.action, 'pipeline_decide')
    assert.equal(card.elements[1].actions[0].value.option, 'A')
    assert.equal(card.elements[1].actions[1].value.option, 'B')
    assert.deepEqual(buildFeishuCard('yellow_escalate', { pipelineId: 'pipe-demo-1', workspaceId: '02', title: 't', summary: 's' }).header.template, 'yellow')

    // 测试 parseReviewerVerdict 对 JSON 与纯文本标记的解析
    assert.equal(parseReviewerVerdict('VERDICT: RETRY_FIX - 请修复报错').verdict, 'RETRY_FIX')
    assert.equal(parseReviewerVerdict('{"verdict":"YELLOW_ESCALATE","reason":"需要拍板"}').verdict, 'YELLOW_ESCALATE')
    assert.equal(parseReviewerVerdict('毫无标记的模糊输出').verdict, 'YELLOW_ESCALATE')

    // 真实 HTTP Server 端到端测试（含 onYellowEscalate -> SSE + HomeSteward + Mock Feishu + POST /api/v6/pipelines/:id/decide）
    const feishuPushed = []
    const mockFeishu = {
      status: { connected: true, configured: true, reason: 'connected' },
      notify: async (kind, payload) => {
        feishuPushed.push({ kind, payload, card: buildFeishuCard(kind, payload) })
        return { ok: true, messageId: `om_yellow_${feishuPushed.length}` }
      },
      start: async () => ({ connected: true }),
      stop: async () => {},
    }

    const app = createRayaServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(dir, 'data'),
      docsRoot,
      activeMatterRoot: ws02,
      feishuChannel: mockFeishu,
      enableWatcher: false,
      disableBrainLocalCli: true,
    })

    // 拦截 pipelineRunner.dispatchTurn 以实现确定性回合步进，同时保留 server.mjs 完整 SSE / onYellowEscalate / HTTP 路由连线
    const dispatches = []
    let seq = 0
    app.pipelineRunner.dispatchTurn = async (req) => {
      seq += 1
      const id = `sess-breaker-${seq}`
      const session = app.store.createSession({
        id,
        workspaceId: req.workspaceId,
        agent: req.agent,
        accessMode: req.accessMode,
        title: req.title,
        state: createInitialSessionState(),
      })
      dispatches.push({ id, ...req })
      return { ok: true, session }
    }

    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 订阅真实 SSE 流，捕获 pipeline.yellowEscalated 事件
    const sseEvents = []
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${base}/api/v6/events`, { signal: sseAbort.signal })
    const reader = sseRes.body.getReader()
    const decoder = new TextDecoder()
    let sseBuf = ''
    const ssePump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          sseBuf += decoder.decode(value, { stream: true })
          const blocks = sseBuf.split('\n\n')
          sseBuf = blocks.pop() || ''
          for (const block of blocks) {
            const evMatch = /^event:\s*(.+)$/m.exec(block)
            const dataMatch = /^data:\s*(.+)$/m.exec(block)
            if (evMatch && dataMatch) {
              try {
                sseEvents.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) })
              } catch { /* ignore */ }
            }
          }
        }
      } catch { /* aborted on cleanup */ }
    })()

    try {
      // 创建流水线（带必然失败的 goalCmd，maxRetries=3）
      const createRes = await fetch(`${base}/api/v6/pipelines`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: '02',
          title: '3 轮熔断黄灯拍板测试',
          parentPermission: 'auto-accept-edits',
          stages: [
            {
              agent: 'Gemini',
              accessMode: 'write',
              permission: 'approval-required',
              goal: '修复核心接口单测',
              goalCmd: 'node -e "console.error(\'FAIL_ASSERT_42\'); process.exit(1)"',
              autoReview: true,
              reviewerAgent: 'Antigravity',
              maxRetries: 3,
            },
            {
              agent: 'Codex',
              accessMode: 'read',
              permission: 'read',
              goal: '收口回归测试',
            },
          ],
        }),
      })
      assert.equal(createRes.status, 200)
      const createdBody = await createRes.json()
      const pipeId = createdBody.pipeline.id

      // 第 1 轮：执行 -> goalCmd 失败 -> 验收返回 RETRY_FIX -> 自动返工 #1（retryCount=1）
      await app.pipelineRunner.onSessionCompleted({
        sessionId: dispatches[0].id,
        summary: '第 1 轮尝试修复',
        touchedFiles: ['src/a.mjs'],
      })
      assert.equal(dispatches.length, 2)
      assert.equal(dispatches[1].role, 'reviewer')
      assert.equal(dispatches[1].handoff.verifyResult.passed, false)
      assert.equal(dispatches[1].handoff.verifyResult.exitCode, 1)
      assert.ok(dispatches[1].handoff.verifyResult.output.includes('FAIL_ASSERT_42'))

      const afterRetry1 = await app.pipelineRunner.onSessionCompleted({
        sessionId: dispatches[1].id,
        summary: JSON.stringify({ verdict: 'RETRY_FIX', reason: '断言 FAIL_ASSERT_42 未修复', notes: '请检查返回值类型' }),
      })
      assert.equal(afterRetry1.status, 'running')
      assert.equal(afterRetry1.stages[0].retryCount, 1)
      assert.equal(dispatches.length, 3)
      assert.equal(dispatches[2].role, 'executor')
      assert.ok(dispatches[2].prompt.includes('FAIL_ASSERT_42'))
      assert.ok(dispatches[2].prompt.includes('请检查返回值类型'))

      // 第 2 轮：执行 -> 验收返回 RETRY_FIX -> 自动返工 #2（retryCount=2）
      await app.pipelineRunner.onSessionCompleted({
        sessionId: dispatches[2].id,
        summary: '第 2 轮尝试修复',
        touchedFiles: ['src/a.mjs'],
      })
      const afterRetry2 = await app.pipelineRunner.onSessionCompleted({
        sessionId: dispatches[3].id,
        summary: 'RETRY_FIX: 仍然失败，继续排查边界条件',
      })
      assert.equal(afterRetry2.status, 'running')
      assert.equal(afterRetry2.stages[0].retryCount, 2)
      assert.equal(dispatches.length, 5)

      // 第 3 轮：执行 -> 验收返回第 3 次 RETRY_FIX -> 触达 maxRetries(3) 熔断 -> 自动转为 YELLOW_ESCALATE!
      await app.pipelineRunner.onSessionCompleted({
        sessionId: dispatches[4].id,
        summary: '第 3 轮尝试修复',
        touchedFiles: ['src/a.mjs'],
      })
      const escalated = await app.pipelineRunner.onSessionCompleted({
        sessionId: dispatches[5].id,
        summary: JSON.stringify({ verdict: 'RETRY_FIX', reason: '第 3 轮仍未通过测试', notes: '疑似上游架构冲突' }),
      })
      assert.equal(escalated.status, 'awaiting_decision')
      assert.equal(escalated.stages[0].status, 'awaiting_decision')
      assert.equal(escalated.stages[0].retryCount, 3)
      assert.ok(escalated.escalation)
      assert.equal(escalated.escalation.circuitBreakerTripped, true)
      assert.ok(escalated.escalation.decisionPrompt.length > 0)
      assert.ok(Array.isArray(escalated.escalation.options) && escalated.escalation.options.length >= 2)
      assert.ok(escalated.escalation.escalatedAt)
      assert.equal(dispatches.length, 6, 'circuit breaker must stop launching a 4th executor round')

      // 等待微任务让 SSE 刷出
      await new Promise((r) => setTimeout(r, 40))
      assert.ok(
        sseEvents.some((e) => e.event === 'pipeline.yellowEscalated' && e.data.pipelineId === pipeId),
        'must emit SSE pipeline.yellowEscalated event',
      )

      // 验证飞书已推送黄灯拍板卡
      const yellowPush = feishuPushed.find((p) => p.kind === 'yellow_escalate' && p.payload.pipelineId === pipeId)
      assert.ok(yellowPush, 'onYellowEscalate must push yellow_escalate card to Feishu channel')
      assert.equal(yellowPush.card.header.template, 'yellow')

      // 验证 HomeSteward.getOverview() 已收到黄灯待拍板告警
      const overview = await app.homeSteward.getOverview()
      assert.ok(overview.yellowEscalations.some((y) => y.pipelineId === pipeId))

      // 通过 HTTP POST /api/v6/pipelines/:id/decide 选择 A 恢复执行
      const decideRes = await fetch(`${base}/api/v6/pipelines/${pipeId}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ option: 'A', note: '按新方案调整返回字段后重跑' }),
      })
      assert.equal(decideRes.status, 200)
      const decidedBody = await decideRes.json()
      assert.equal(decidedBody.ok, true)
      assert.equal(decidedBody.pipeline.status, 'running')
      assert.equal(decidedBody.pipeline.stages[0].retryCount, 0, 'retryCount resets after human decision')
      assert.equal(dispatches.length, 7)
      assert.ok(dispatches[6].prompt.includes('按新方案调整返回字段后重跑'))

      // 验证 decisions.jsonl 已记录人工拍板
      const recentDecisions = app.store.readRecentDecisions(5)
      assert.ok(recentDecisions.some((d) => d.pipelineId === pipeId && d.decision.includes('A')))

      // 再次触发直接 YELLOW_ESCALATE，验证飞书交互卡片按钮 B 回调自动解锁并推进至 Stage 1
      await app.pipelineRunner.onSessionCompleted({
        sessionId: dispatches[6].id,
        summary: '按 A 方案调整完成',
        touchedFiles: ['src/a.mjs'],
      })
      const directYellow = await app.pipelineRunner.onSessionCompleted({
        sessionId: dispatches[7].id,
        summary: JSON.stringify({
          verdict: 'YELLOW_ESCALATE',
          reason: '需要确认是否跳过旧测试直接进入下一棒',
          decisionPrompt: '是否放行当前修改并推进到 Codex 回归阶段？',
          options: [
            { id: 'A', label: 'A · 继续修复', action: 'retry' },
            { id: 'B', label: 'B · 放行推进下一棒', action: 'advance' },
          ],
        }),
      })
      assert.equal(directYellow.status, 'awaiting_decision')

      // 模拟飞书按钮 B 点击事件（经由 FeishuWsChannel.handleCardActionEvent -> ChannelGateway -> PipelineRunner.decidePipeline）
      const feishuChannel = new FeishuWsChannel({
        gateway: app.gateway,
        config: { configured: true, appId: 'cli_x', appSecret: 'sec_x', allowedOpenId: 'ou_owner_owner' },
      })
      const cardAck = feishuChannel.handleCardActionEvent({
        operator: { open_id: 'ou_owner_owner' },
        header: { event_id: 'ev-yellow-btn-b' },
        action: {
          value: {
            action: 'pipeline_decide',
            pipelineId: pipeId,
            option: 'B',
            note: '飞书一键放行推进 Codex',
          },
        },
      })
      assert.equal(cardAck.toast.type, 'success')
      await new Promise((r) => setTimeout(r, 50))

      const afterFeishuB = app.store.getPipeline(pipeId)
      assert.equal(afterFeishuB.status, 'running')
      assert.equal(afterFeishuB.currentStage, 1)
      assert.equal(dispatches[dispatches.length - 1].agent, 'Codex')
    } finally {
      sseAbort.abort()
      await ssePump.catch(() => {})
      await app.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 3 Permission Invariant: enforces child_permission <= parent_permission and always rejects full-access / danger-full-access', async () => {
  // 1. 直接单元测试 assertChildPermissionNotWider 权限等级：read < approval-required < auto-accept-edits
  assert.equal(assertChildPermissionNotWider('read', 'read').ok, true)
  assert.equal(assertChildPermissionNotWider('approval-required', 'read').ok, true)
  assert.equal(assertChildPermissionNotWider('approval-required', 'approval-required').ok, true)
  assert.equal(assertChildPermissionNotWider('auto-accept-edits', 'read').ok, true)
  assert.equal(assertChildPermissionNotWider('auto-accept-edits', 'approval-required').ok, true)
  assert.equal(assertChildPermissionNotWider('auto-accept-edits', 'auto-accept-edits').ok, true)

  assert.throws(
    () => assertChildPermissionNotWider('read', 'approval-required'),
    (err) => err.code === 'permission_escalation_blocked',
  )
  assert.throws(
    () => assertChildPermissionNotWider('read', 'auto-accept-edits'),
    (err) => err.code === 'permission_escalation_blocked',
  )
  assert.throws(
    () => assertChildPermissionNotWider('approval-required', 'auto-accept-edits'),
    (err) => err.code === 'permission_escalation_blocked',
  )
  assert.throws(
    () => assertChildPermissionNotWider('auto-accept-edits', 'full-access'),
    (err) => err.code === 'forbidden_permission',
  )
  assert.throws(
    () => assertChildPermissionNotWider('auto-accept-edits', 'danger-full-access'),
    (err) => err.code === 'forbidden_permission',
  )
  assert.throws(
    () => assertChildPermissionNotWider('full-access', 'read'),
    (err) => err.code === 'forbidden_permission',
  )
  assert.throws(
    () => assertChildPermissionNotWider('danger-full-access', 'read'),
    (err) => err.code === 'forbidden_permission',
  )

  // 2. PipelineRunner 阶段级硬拦截集成验证
  const dir = makeTempDir()
  try {
    const { docsRoot, ws02 } = createWorkspaceFixture(dir)
    const store = new RayaStore(path.join(dir, 'data'))
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: ws02 })
    const dispatches = []
    let seq = 0

    const runner = new PipelineRunner({
      store,
      registry,
      dispatchTurn: async (req) => {
        seq += 1
        const id = `sess-perm-${seq}`
        const session = store.createSession({
          id,
          workspaceId: req.workspaceId,
          agent: req.agent,
          accessMode: req.accessMode,
          title: req.title,
          state: createInitialSessionState(),
        })
        dispatches.push({ id, ...req })
        return { ok: true, session }
      },
    })

    // 2a. 拒绝越权委派：parent=approval-required, child=auto-accept-edits
    const escalatedCreate = await runner.createPipeline({
      workspaceId: '02',
      title: '越权委派拦截',
      parentPermission: 'approval-required',
      stages: [
        { agent: 'Antigravity', permission: 'read', goal: '规划' },
        { agent: 'Gemini', permission: 'auto-accept-edits', goal: '试图越权写入' },
      ],
    })
    assert.equal(escalatedCreate.ok, false)
    assert.equal(escalatedCreate.status, 403)
    assert.equal(escalatedCreate.code, 'permission_escalation_blocked')
    assert.equal(dispatches.length, 0)

    // 2b. 永远拒绝 full-access / danger-full-access
    const fullAccessCreate = await runner.createPipeline({
      workspaceId: '02',
      title: '裸奔权限拦截',
      stages: [{ agent: 'Gemini', permission: 'full-access', goal: '危险操作' }],
    })
    assert.equal(fullAccessCreate.ok, false)
    assert.equal(fullAccessCreate.status, 403)
    assert.equal(fullAccessCreate.code, 'forbidden_permission')

    const dangerParentCreate = await runner.createPipeline({
      workspaceId: '02',
      title: '父级裸奔拦截',
      parentPermission: 'danger-full-access',
      stages: [{ agent: 'Antigravity', permission: 'read', goal: '规划' }],
    })
    assert.equal(dangerParentCreate.ok, false)
    assert.equal(dangerParentCreate.status, 403)
    assert.equal(dangerParentCreate.code, 'forbidden_permission')

    // 2c. 合法 read 流水线，推进时试图提权为 approval-required 或 danger-full-access -> 必须 403 拦截
    const readPipe = await runner.createPipeline({
      workspaceId: '02',
      title: '只读天花板流水线',
      parentPermission: 'read',
      stages: [
        { agent: 'Antigravity', accessMode: 'read', permission: 'read', goal: '只读调研' },
        { agent: 'Gemini', accessMode: 'read', permission: 'read', goal: '只读复核' },
      ],
    })
    assert.equal(readPipe.ok, true)
    assert.equal(dispatches.length, 1)

    const advEscalated = await runner.advancePipeline(readPipe.pipeline.id, {
      permission: 'approval-required',
    })
    assert.equal(advEscalated.ok, false)
    assert.equal(advEscalated.status, 403)
    assert.equal(advEscalated.code, 'permission_escalation_blocked')
    assert.equal(dispatches.length, 1)

    const advDanger = await runner.advancePipeline(readPipe.pipeline.id, {
      permission: 'danger-full-access',
    })
    assert.equal(advDanger.ok, false)
    assert.equal(advDanger.status, 403)
    assert.equal(advDanger.code, 'forbidden_permission')
    assert.equal(dispatches.length, 1)

    // 合法同级只读推进应放行
    const advOk = await runner.advancePipeline(readPipe.pipeline.id, { permission: 'read' })
    assert.equal(advOk.ok, true)
    assert.equal(dispatches.length, 2)

    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
