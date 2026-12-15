// 统一通道网关（ChannelGateway · Step 4 三层粘性续接升级版）
// 职责：
// 1. 解析一句话派单语法（`#04 @workbuddy 调研竞品`、`/write`、`/new`）与默认续旧路由
// 2. 幂等去重（依托 RayaStore.claimChannelEvent，防止飞书 3s 超时重试导致重复派单/审批）
// 3. 三层粘性续接（L1 高置信度原地续聊 -> L2 同工作区交接 -> L3 歧义弹飞书一键归位确认卡，严禁盲目新建零散对话）
// 4. 统一事件广播（受理回执 / 审批卡 / 归位确认卡 / 异常告警 / 3行主管汇报验收卡）

export function parseDispatchCommand(rawText, { defaultWorkspaceId = '02', defaultAgent = 'DSH', resolveAgent } = {}) {
  let text = String(rawText || '').trim()
  if (!text) return { ok: false, error: '指令内容不能为空' }

  let workspaceId = defaultWorkspaceId
  let agent = defaultAgent
  let accessMode = 'read'
  let forceNew = false
  let hasExplicitWorkspace = false
  let hasExplicitAgent = false

  // 解析工作区标签：#02 ~ #99
  const wsMatch = /(?:^|\s)#(0[2-9]|[1-9]\d)\b/.exec(text)
  if (wsMatch) {
    workspaceId = wsMatch[1]
    hasExplicitWorkspace = true
    text = text.replace(wsMatch[0], ' ').trim()
  }

  // 解析 Agent 点将：@Antigravity / @反重力 / @Gemini / @WorkBuddy / @Codex / @DSH ...
  const agentMatch = /(?:^|\s)@([^\s]+)/.exec(text)
  if (agentMatch) {
    const token = agentMatch[1]
    const resolved = typeof resolveAgent === 'function' ? resolveAgent(token) : null
    agent = resolved ? resolved.id : token
    hasExplicitAgent = true
    text = text.replace(agentMatch[0], ' ').trim()
  }

  // 可选写权限标记：/write 或 [write]
  if (/(?:^|\s)(?:\/write|\[write\])(?:\s|$)/i.test(text)) {
    accessMode = 'write'
    text = text.replace(/(?:^|\s)(?:\/write|\[write\])(?:\s|$)/gi, ' ').trim()
  }

  // 可选显式新建会话标记：/new
  if (/(?:^|\s)\/new(?:\s|$)/i.test(text)) {
    forceNew = true
    text = text.replace(/(?:^|\s)\/new(?:\s|$)/gi, ' ').trim()
  }

  if (!text) return { ok: false, error: '解析工作区/Agent 标签后指令内容为空' }
  return {
    ok: true,
    workspaceId,
    agent,
    accessMode,
    forceNew,
    hasExplicitWorkspace,
    hasExplicitAgent,
    prompt: text,
  }
}

export class ChannelGateway {
  constructor({ store, runtime, rayaBrain = null, pipelineRunner = null, dispatchNewSession, sendToSession, decideApproval }) {
    this.store = store
    this.runtime = runtime
    this.rayaBrain = rayaBrain
    this.pipelineRunner = pipelineRunner
    this.dispatchNewSession = dispatchNewSession
    this.sendToSession = sendToSession
    this.decideApproval = decideApproval
    this.channels = new Map()
    this.messageToSession = new Map()
  }

  registerChannel(name, adapter) {
    this.channels.set(name, adapter)
  }

  unregisterChannel(name) {
    this.channels.delete(name)
  }

  bindMessageSession(externalMessageId, sessionId) {
    if (!externalMessageId || !sessionId) return
    this.messageToSession.set(String(externalMessageId), String(sessionId))
    if (this.messageToSession.size > 500) {
      const firstKey = this.messageToSession.keys().next().value
      this.messageToSession.delete(firstKey)
    }
  }

  // 入口 1：来自飞书 / 移动端的文本消息（三层粘性续接：默认续旧、歧义确认、严禁盲目新建）
  async handleIncomingMessage({
    channel = 'feishu',
    eventId,
    messageId,
    replyToMessageId = null,
    userId = '',
    chatId = '',
    text,
    defaultWorkspaceId = '02',
    defaultAgent = 'DSH',
  }) {
    if (eventId && !this.store.claimChannelEvent(eventId, channel)) {
      return { ok: true, duplicate: true }
    }

    const clean = String(text || '').trim()
    if (!clean) return { ok: false, error: '空消息' }

    // 0. 引用回复某条卡片 -> 原地 Steer / Resume
    if (replyToMessageId && this.messageToSession.has(String(replyToMessageId))) {
      const sessionId = this.messageToSession.get(String(replyToMessageId))
      const sess = this.store.getSession(sessionId)
      if (sess) {
        const isBusy = sess.state.phase === 'running' || sess.state.phase === 'starting'
        const res = await this.sendToSession(sessionId, {
          text: clean,
          mode: isBusy ? 'steer' : 'queue',
          sourceChannel: channel,
        })
        if (messageId) this.bindMessageSession(messageId, sessionId)
        return { ok: true, action: isBusy ? 'steer' : 'resume', sessionId, result: res }
      }
    }

    const parsed = parseDispatchCommand(clean, {
      defaultWorkspaceId,
      defaultAgent,
      resolveAgent: (tok) => this.runtime.agentRegistry.resolveAgent(tok),
    })
    if (!parsed.ok) return parsed

    // 快车道：显式指定了 #工作区 且 @Agent
    if (parsed.hasExplicitWorkspace && parsed.hasExplicitAgent) {
      // 未显式带 /new 时，优先续接同工作区同 Agent 的最近会话（防止碎片化新建）
      if (!parsed.forceNew) {
        const existing = this.store
          .listSessionsSummary(parsed.workspaceId)
          .find((s) => s.agent.toLowerCase() === parsed.agent.toLowerCase())
        if (existing) {
          const isBusy = existing.state.phase === 'running' || existing.state.phase === 'starting'
          const res = await this.sendToSession(existing.id, {
            text: parsed.prompt,
            mode: isBusy ? 'steer' : 'queue',
            sourceChannel: channel,
          })
          if (messageId) this.bindMessageSession(messageId, existing.id)
          return {
            ok: true,
            action: isBusy ? 'steer' : 'resume',
            sticky: true,
            sessionId: existing.id,
            session: this.store.getSession(existing.id),
            parsed,
            result: res,
          }
        }
      }

      const created = await this.dispatchNewSession({
        workspaceId: parsed.workspaceId,
        agent: parsed.agent,
        accessMode: parsed.accessMode,
        prompt: parsed.prompt,
        title: `#${parsed.workspaceId} ${parsed.prompt.slice(0, 32)}`,
        sourceChannel: channel,
      })
      if (!created.ok) return created
      if (messageId && created.session) this.bindMessageSession(messageId, created.session.id)
      return { ok: true, action: 'dispatched', session: created.session, parsed }
    }

    // 显式 /new 直接新建
    if (parsed.forceNew) {
      const created = await this.dispatchNewSession({
        workspaceId: parsed.workspaceId,
        agent: parsed.agent,
        accessMode: parsed.accessMode,
        prompt: parsed.prompt,
        title: `#${parsed.workspaceId} ${parsed.prompt.slice(0, 32)}`,
        sourceChannel: channel,
      })
      if (!created.ok) return created
      if (messageId && created.session) this.bindMessageSession(messageId, created.session.id)
      return { ok: true, action: 'dispatched', session: created.session, parsed }
    }

    // 三层粘性续接（口语化自然语言，不盲目新建零散会话）
    const plan = this.rayaBrain
      ? await this.rayaBrain.resolveMobileCommand(clean).catch(() => null)
      : null

    // L1: 高置信度原地续聊已有会话
    if (plan && plan.action === 'resume_existing' && plan.confidence >= 0.75 && plan.targetSessionId) {
      const target = this.store.getSession(plan.targetSessionId)
      if (target) {
        const isBusy = target.state.phase === 'running' || target.state.phase === 'starting'
        const res = await this.sendToSession(target.id, {
          text: clean,
          mode: isBusy ? 'steer' : 'queue',
          sourceChannel: channel,
        })
        if (messageId) this.bindMessageSession(messageId, target.id)
        return {
          ok: true,
          action: isBusy ? 'steer' : 'resume',
          sticky: true,
          layer: 'L1',
          sessionId: target.id,
          session: this.store.getSession(target.id),
          plan,
          result: res,
        }
      }
    }

    // L2: 高置信度命中目标工作区且需交接给指定 Agent
    if (plan && plan.action === 'handoff_in_workspace' && plan.confidence >= 0.75 && plan.workspaceId) {
      const targetAgent = plan.agent || parsed.agent
      const existing = this.store
        .listSessionsSummary(plan.workspaceId)
        .find((s) => s.agent.toLowerCase() === targetAgent.toLowerCase())
      if (existing) {
        const isBusy = existing.state.phase === 'running' || existing.state.phase === 'starting'
        const res = await this.sendToSession(existing.id, {
          text: clean,
          mode: isBusy ? 'steer' : 'queue',
          sourceChannel: channel,
        })
        if (messageId) this.bindMessageSession(messageId, existing.id)
        return { ok: true, action: isBusy ? 'steer' : 'resume', sticky: true, layer: 'L2', sessionId: existing.id, result: res }
      }
      const created = await this.dispatchNewSession({
        workspaceId: plan.workspaceId,
        agent: targetAgent,
        accessMode: parsed.accessMode,
        prompt: clean,
        title: `#${plan.workspaceId} ${clean.slice(0, 32)}`,
        sourceChannel: channel,
      })
      if (!created.ok) return created
      if (messageId && created.session) this.bindMessageSession(messageId, created.session.id)
      return { ok: true, action: 'handoff', layer: 'L2', session: created.session, plan }
    }

    // L3: 歧义待确认 -> 存入 pending_dispatches 并弹出飞书一键归位确认卡，绝不盲目新建
    const candidates = (plan && Array.isArray(plan.candidates) && plan.candidates.length > 0
      ? plan.candidates
      : this.store.listSessionsSummary().slice(0, 2).map((s) => ({
          sessionId: s.id,
          workspaceId: s.workspaceId,
          agent: s.agent,
          title: s.title,
        }))
    ).slice(0, 2)

    const pendingDispatch = this.store.createPendingDispatch({
      channel,
      userId,
      chatId,
      rawText: clean,
      plan: {
        ...(plan || {}),
        workspaceId: (plan && plan.workspaceId) || parsed.workspaceId,
        agent: (plan && plan.agent) || parsed.agent,
        candidates,
      },
    })

    await this.notify('dispatch_confirm', {
      pendingDispatchId: pendingDispatch.id,
      rawText: clean,
      workspaceId: pendingDispatch.plan.workspaceId,
      agent: pendingDispatch.plan.agent,
      reason: (plan && plan.reason) || '未能唯一锁定历史会话，请确认归位方式',
      candidates,
    })

    return {
      ok: true,
      action: 'awaiting_confirm',
      layer: 'L3',
      pendingDispatch,
      candidates,
    }
  }

  // 入口 2：来自飞书交互卡片或移动轻页的按钮回调（审批 / 归位确认 / 一键接力下一棒 / 黄灯流水线拍板）
  async handleCardAction({
    channel = 'feishu',
    eventId,
    action,
    approvalId,
    pendingDispatchId,
    pipelineId,
    option,
    note = '',
    actor = '',
    sessionId,
    workspaceId,
    agent,
    targetAgent,
    reason = '',
  }) {
    if (eventId && !this.store.claimChannelEvent(eventId, channel)) {
      return { ok: true, duplicate: true }
    }

    // 0. 黄灯流水线拍板恢复（Step 3 自动流转熔断/阻塞拍板）
    if (action === 'pipeline_decide') {
      if (!this.pipelineRunner || typeof this.pipelineRunner.decidePipeline !== 'function') {
        return { ok: false, error: 'pipelineRunner 未启用' }
      }
      return this.pipelineRunner.decidePipeline(pipelineId, {
        option,
        note: note || reason || `飞书卡片拍板 (${option})`,
        actor: actor || (channel === 'feishu' ? 'Owner (Feishu)' : 'Owner'),
      })
    }

    // 1. 原有审批批准 / 驳回
    if (action === 'approve' || action === 'reject') {
      return this.decideApproval(approvalId, {
        decision: action,
        reason: reason || (action === 'approve' ? '移动端卡片批准' : ''),
      })
    }

    // 2. L3 归位确认：续接某个候选历史会话
    if (action === 'confirm_resume') {
      const pd = this.store.getPendingDispatch(pendingDispatchId)
      if (!pd || pd.status !== 'pending') return { ok: false, error: '待确认派单不存在或已处理' }
      const target = this.store.getSession(sessionId)
      if (!target) return { ok: false, error: '目标历史会话不存在' }
      const isBusy = target.state.phase === 'running' || target.state.phase === 'starting'
      const res = await this.sendToSession(target.id, {
        text: pd.rawText,
        mode: isBusy ? 'steer' : 'queue',
        sourceChannel: channel,
      })
      this.store.resolvePendingDispatch(pd.id, { status: 'resumed', resolvedSessionId: target.id })
      return { ok: true, action: 'confirmed_resume', sessionId: target.id, result: res }
    }

    // 3. L3 归位确认：在指定工作区显式新建独立会话
    if (action === 'confirm_new') {
      const pd = this.store.getPendingDispatch(pendingDispatchId)
      if (!pd || pd.status !== 'pending') return { ok: false, error: '待确认派单不存在或已处理' }
      const wsId = workspaceId || pd.plan?.workspaceId || '02'
      const targetAg = agent || pd.plan?.agent || 'DSH'
      const created = await this.dispatchNewSession({
        workspaceId: wsId,
        agent: targetAg,
        accessMode: 'read',
        prompt: pd.rawText,
        title: `#${wsId} ${pd.rawText.slice(0, 32)}`,
        sourceChannel: channel,
      })
      if (!created.ok) return created
      this.store.resolvePendingDispatch(pd.id, { status: 'created_new', resolvedSessionId: created.session.id })
      return { ok: true, action: 'confirmed_new', session: created.session }
    }

    // 4. 3 行主管汇报卡底部「一键递交 Gemini / WorkBuddy 开发」接力按钮
    if (action === 'relay_next') {
      const src = sessionId ? this.store.getSession(sessionId) : null
      const wsId = workspaceId || (src && src.workspaceId) || '02'
      const nextAg = targetAgent || agent || 'Gemini'
      const lastAgentMsg = src && src.messages ? [...src.messages].reverse().find((m) => m.role === 'agent') : null
      const prompt = lastAgentMsg
        ? `基于上一棒（${src.agent}）的结论继续开发落地：\n${lastAgentMsg.content.slice(0, 1200)}`
        : `承接工作区 #${wsId} 上一阶段任务继续推进`
      const created = await this.dispatchNewSession({
        workspaceId: wsId,
        agent: nextAg,
        accessMode: 'write',
        prompt,
        title: `#${wsId} 接力开发 (${nextAg})`,
        sourceChannel: channel,
      })
      return created.ok ? { ok: true, action: 'relayed', session: created.session } : created
    }

    return { ok: false, error: `未知卡片动作: ${action}` }
  }

  // 出口：向所有注册的外部通道推送结构化卡片
  async notify(kind, payload) {
    const results = []
    for (const [name, ch] of this.channels.entries()) {
      if (typeof ch.notify !== 'function') continue
      try {
        const r = await ch.notify(kind, payload)
        if (r && r.messageId && payload.sessionId) {
          this.bindMessageSession(r.messageId, payload.sessionId)
        }
        results.push({ channel: name, ok: true, result: r })
      } catch (err) {
        results.push({ channel: name, ok: false, error: String((err && err.message) || err) })
      }
    }
    return results
  }
}
