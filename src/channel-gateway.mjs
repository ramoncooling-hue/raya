// 统一通道网关（ChannelGateway · Step 4 三层粘性续接 + Continuity 持久化绑定升级版）
// 职责：
// 1. 解析一句话派单语法（`#04 @workbuddy 调研竞品`、`/write`、`/new`）与默认续旧路由
// 2. 幂等去重（依托 RayaStore.claimChannelEvent，防止飞书 3s 超时重试导致重复派单/审批）
// 3. 持久化消息连续性绑定（依托 Continuity，精确匹配通道/用户/聊天/有效会话与工作区，严禁滑到最新会话或模型）
// 4. 三层粘性续接（L1 高置信度原地续聊 -> L2 同工作区交接 -> L3 歧义弹飞书一键归位确认卡，同区同 Agent 多会话一律走 L3）
// 5. 统一事件广播（受理回执 / 审批卡 / 归位确认卡 / 异常告警 / 3行主管汇报验收卡）

import { Continuity } from './continuity.mjs'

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
  constructor({
    store,
    runtime,
    rayaBrain = null,
    pipelineRunner = null,
    continuity = null,
    dispatchNewSession,
    sendToSession,
    decideApproval,
  }) {
    this.store = store
    this.runtime = runtime
    this.rayaBrain = rayaBrain
    this.pipelineRunner = pipelineRunner
    this.dispatchNewSession = dispatchNewSession
    this.sendToSession = sendToSession
    this.decideApproval = decideApproval
    this.channels = new Map()
    this.continuity = continuity || new Continuity(store.db)
  }

  registerChannel(name, adapter) {
    this.channels.set(name, adapter)
  }

  unregisterChannel(name) {
    this.channels.delete(name)
  }

  createWorkspaceCheckCache() {
    let mountedIds = null
    if (typeof this.runtime?.registry?.listWorkspaces === 'function') {
      const list = this.runtime.registry.listWorkspaces() || []
      mountedIds = new Set(
        list
          .filter((w) => w && w.mounted !== false && String(w.id || '').trim())
          .map((w) => String(w.id).trim())
      )
    }
    return { mountedIds, results: new Map() }
  }

  isValidWorkspace(workspaceId, wsCache = null) {
    const wsId = String(workspaceId || '').trim()
    if (!wsId) return false
    if (wsCache && wsCache.results.has(wsId)) {
      return wsCache.results.get(wsId)
    }
    let valid = true
    if (wsCache && wsCache.mountedIds !== null) {
      valid = wsCache.mountedIds.has(wsId)
    } else if (typeof this.runtime?.registry?.listWorkspaces === 'function') {
      const list = this.runtime.registry.listWorkspaces() || []
      valid = list.some((w) => w && String(w.id || '') === wsId && w.mounted !== false)
    } else if (typeof this.store?.getWorkspace === 'function') {
      valid = Boolean(this.store.getWorkspace(wsId))
    } else if (typeof this.store?.hasWorkspace === 'function') {
      valid = Boolean(this.store.hasWorkspace(wsId))
    } else if (typeof this.runtime?.getWorkspace === 'function') {
      valid = Boolean(this.runtime.getWorkspace(wsId))
    } else if (typeof this.runtime?.workspaceRegistry?.getWorkspace === 'function') {
      valid = Boolean(this.runtime.workspaceRegistry.getWorkspace(wsId))
    }
    if (wsCache) wsCache.results.set(wsId, valid)
    return valid
  }

  isValidSession(sess, expectedWorkspaceId = null, wsCache = null) {
    if (!sess || !sess.id) return false
    if (sess.deleted || sess.archived || sess.hidden || sess.userMarkedNoise) return false
    const phase = sess.state?.phase
    if (phase === 'deleted' || phase === 'archived') return false
    const wsId = String(sess.workspaceId || '').trim()
    if (!wsId) return false
    if (expectedWorkspaceId !== null && wsId !== String(expectedWorkspaceId).trim()) {
      return false
    }
    return this.isValidWorkspace(wsId, wsCache)
  }

  findMatchingSessions(workspaceId, agent) {
    const wsId = String(workspaceId || '').trim()
    const targetAgent = String(agent || '').trim().toLowerCase()
    if (!wsId || !targetAgent) return []
    const wsCache = this.createWorkspaceCheckCache()
    if (!this.isValidWorkspace(wsId, wsCache)) return []
    const list = this.store.listSessionsSummary(wsId) || []
    return list.filter(
      (s) =>
        this.isValidSession(s, wsId, wsCache) &&
        String(s.agent || '').trim().toLowerCase() === targetAgent
    )
  }

  toCandidate(sess) {
    return {
      sessionId: sess.id,
      workspaceId: sess.workspaceId,
      agent: sess.agent,
      title: sess.title,
    }
  }

  bindMessageSession({
    channel,
    userId,
    chatId,
    messageId,
    sessionId,
    workspaceId,
    matterId,
    version,
  } = {}) {
    const ch = String(channel || '').trim()
    const uid = String(userId || '').trim()
    const cid = String(chatId || '').trim()
    const mid = String(messageId || '').trim()
    const sid = String(sessionId || '').trim()
    const wsId = String(workspaceId || '').trim()
    if (!ch || !uid || !cid || !mid || !sid || !wsId) {
      return { ok: false, code: 'missing_binding_fields' }
    }
    const payload = {
      channel: ch,
      userId: uid,
      chatId: cid,
      messageId: mid,
      sessionId: sid,
      workspaceId: wsId,
    }
    if (matterId !== undefined && matterId !== null && matterId !== '') {
      payload.matterId = matterId
    }
    if (version !== undefined && version !== null && version !== '') {
      payload.version = version
    }
    return this.continuity.bind(payload)
  }

  async createL3Confirmation({
    channel,
    userId,
    chatId,
    messageId = '',
    rawText,
    workspaceId,
    agent,
    reason,
    candidates,
    plan = null,
    code = null,
  }) {
    const normCandidates = (Array.isArray(candidates) ? candidates : []).slice(0, 2)
    const pendingDispatch = this.store.createPendingDispatch({
      channel,
      userId,
      chatId,
      rawText,
      plan: {
        ...(plan || {}),
        workspaceId,
        agent,
        candidates: normCandidates,
        ...(messageId ? { sourceMessageId: String(messageId) } : {}),
        ...(code ? { reasonCode: code } : {}),
      },
    })

    await this.notify('dispatch_confirm', {
      pendingDispatchId: pendingDispatch.id,
      rawText,
      workspaceId: pendingDispatch.plan.workspaceId,
      agent: pendingDispatch.plan.agent,
      userId,
      chatId,
      reason: reason || '未能唯一锁定历史会话，请确认归位方式',
      candidates: normCandidates,
    })

    const out = {
      ok: true,
      action: 'awaiting_confirm',
      layer: 'L3',
      pendingDispatch,
      candidates: normCandidates,
    }
    if (code) out.code = code
    if (reason) out.reason = reason
    return out
  }

  // 入口 1：来自飞书 / 移动端的文本消息（严格引用绑定 + 三层粘性续接：默认续旧、歧义确认、严禁盲目新建）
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

    // 0. 引用回复某条消息/卡片 -> 必须精确匹配通道/用户/聊天及仍有效的 session/workspace，否则停下要求确认，绝不滑到最新会话或模型
    if (replyToMessageId) {
      const resolved = this.continuity.resolve({
        channel: String(channel || ''),
        userId: String(userId || ''),
        chatId: String(chatId || ''),
        messageId: String(replyToMessageId),
      })

      let failCode = null
      let sess = null
      if (!resolved || resolved.ok !== true) {
        failCode = (resolved && resolved.code) || 'continuity_resolve_failed'
      } else if (resolved.channel && String(resolved.channel) !== String(channel)) {
        failCode = 'channel_mismatch'
      } else if (resolved.userId && String(resolved.userId) !== String(userId)) {
        failCode = 'user_mismatch'
      } else if (resolved.chatId && String(resolved.chatId) !== String(chatId)) {
        failCode = 'chat_mismatch'
      } else if (!resolved.sessionId || !resolved.workspaceId) {
        failCode = 'incomplete_binding'
      } else {
        sess = this.store.getSession(resolved.sessionId)
        if (!sess || sess.deleted || sess.archived || sess.hidden || sess.userMarkedNoise || sess.state?.phase === 'deleted' || sess.state?.phase === 'archived') {
          failCode = 'session_invalid'
        } else if (
          String(sess.workspaceId || '') !== String(resolved.workspaceId) ||
          !this.isValidWorkspace(resolved.workspaceId)
        ) {
          failCode = 'workspace_invalid'
        }
      }

      if (failCode) {
        return this.createL3Confirmation({
          channel,
          userId,
          chatId,
          messageId,
          rawText: clean,
          workspaceId: defaultWorkspaceId,
          agent: defaultAgent,
          reason: `引用消息未能精确匹配当前通道/用户/聊天或对应会话/工作区已失效（${failCode}），请确认归位方式`,
          candidates: [],
          code: failCode,
        })
      }

      const isBusy = sess.state?.phase === 'running' || sess.state?.phase === 'starting'
      const res = await this.sendToSession(sess.id, {
        text: clean,
        mode: isBusy ? 'steer' : 'queue',
        sourceChannel: channel,
      })
      if (!res || res.ok === false) {
        return res || { ok: false, error: '发送消息到会话失败' }
      }
      const hasBoundVersion =
        resolved.matterId !== undefined &&
        resolved.matterId !== null &&
        resolved.matterId !== '' &&
        resolved.version !== undefined &&
        resolved.version !== null &&
        resolved.version !== ''
      if (messageId) {
        this.bindMessageSession({
          channel,
          userId,
          chatId,
          messageId,
          sessionId: sess.id,
          workspaceId: sess.workspaceId,
          ...(hasBoundVersion
            ? { matterId: resolved.matterId, version: resolved.version }
            : {}),
        })
      }
      const baseSession = this.store.getSession(sess.id) || sess
      const returnSession = hasBoundVersion
        ? { ...baseSession, matterId: resolved.matterId, version: resolved.version }
        : baseSession
      return {
        ok: true,
        action: isBusy ? 'steer' : 'resume',
        sessionId: sess.id,
        session: returnSession,
        result: res,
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
      // 未显式带 /new 时，同区同 Agent 唯一会话走原续接路径；多个可用会话一律走 L3 确认，绝不选最近
      if (!parsed.forceNew) {
        const matches = this.findMatchingSessions(parsed.workspaceId, parsed.agent)
        if (matches.length > 1) {
          return this.createL3Confirmation({
            channel,
            userId,
            chatId,
            messageId,
            rawText: parsed.prompt,
            workspaceId: parsed.workspaceId,
            agent: parsed.agent,
            reason: `工作区 #${parsed.workspaceId} 下 @${parsed.agent} 存在多个可用会话，请确认归位方式`,
            candidates: matches.slice(0, 2).map((s) => this.toCandidate(s)),
            code: 'ambiguous_sessions',
          })
        }
        if (matches.length === 1) {
          const existing = matches[0]
          const isBusy = existing.state?.phase === 'running' || existing.state?.phase === 'starting'
          const res = await this.sendToSession(existing.id, {
            text: parsed.prompt,
            mode: isBusy ? 'steer' : 'queue',
            sourceChannel: channel,
          })
          if (!res || res.ok === false) {
            return res || { ok: false, error: '发送消息到会话失败' }
          }
          if (messageId) {
            this.bindMessageSession({
              channel,
              userId,
              chatId,
              messageId,
              sessionId: existing.id,
              workspaceId: existing.workspaceId,
              matterId: existing.matterId,
              version: existing.version,
            })
          }
          return {
            ok: true,
            action: isBusy ? 'steer' : 'resume',
            sticky: true,
            sessionId: existing.id,
            session: this.store.getSession(existing.id) || existing,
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
      if (!created || !created.ok) return created || { ok: false, error: '派单失败' }
      if (messageId && created.session) {
        this.bindMessageSession({
          channel,
          userId,
          chatId,
          messageId,
          sessionId: created.session.id,
          workspaceId: created.session.workspaceId || parsed.workspaceId,
          matterId: created.session.matterId,
          version: created.session.version,
        })
      }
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
      if (!created || !created.ok) return created || { ok: false, error: '派单失败' }
      if (messageId && created.session) {
        this.bindMessageSession({
          channel,
          userId,
          chatId,
          messageId,
          sessionId: created.session.id,
          workspaceId: created.session.workspaceId || parsed.workspaceId,
          matterId: created.session.matterId,
          version: created.session.version,
        })
      }
      return { ok: true, action: 'dispatched', session: created.session, parsed }
    }

    // 显式 #区 或 @Agent 范围约束（无引用时模型建议不得越界）
    const explicitWs = parsed.hasExplicitWorkspace ? String(parsed.workspaceId).trim() : null
    const explicitAgent = parsed.hasExplicitAgent ? String(parsed.agent).trim() : null
    const matchesExplicitScope = (s) => {
      if (!s) return false
      if (explicitWs !== null && String(s.workspaceId || '').trim() !== explicitWs) return false
      if (explicitAgent !== null && String(s.agent || '').trim().toLowerCase() !== explicitAgent.toLowerCase()) return false
      return true
    }

    // 三层粘性续接（口语化自然语言，不盲目新建零散会话）
    const plan = this.rayaBrain
      ? await this.rayaBrain.resolveMobileCommand(clean).catch(() => null)
      : null

    // L1: 高置信度原地续聊已有会话（若显式限定 #区/@Agent 则禁止越界；同区同 Agent 存在多个可用会话一律走 L3 确认）
    if (plan && plan.action === 'resume_existing' && plan.confidence >= 0.75 && plan.targetSessionId) {
      const target = this.store.getSession(plan.targetSessionId)
      if (this.isValidSession(target) && matchesExplicitScope(target)) {
        const matches = this.findMatchingSessions(target.workspaceId, target.agent)
        if (matches.length > 1) {
          const ordered = [target, ...matches.filter((s) => s.id !== target.id)]
            .slice(0, 2)
            .map((s) => this.toCandidate(s))
          return this.createL3Confirmation({
            channel,
            userId,
            chatId,
            messageId,
            rawText: clean,
            workspaceId: target.workspaceId,
            agent: target.agent,
            reason: (plan && plan.reason) || `工作区 #${target.workspaceId} 下 @${target.agent} 存在多个可用会话，请确认归位方式`,
            candidates: ordered,
            plan,
            code: 'ambiguous_sessions',
          })
        }
        const isBusy = target.state?.phase === 'running' || target.state?.phase === 'starting'
        const res = await this.sendToSession(target.id, {
          text: clean,
          mode: isBusy ? 'steer' : 'queue',
          sourceChannel: channel,
        })
        if (!res || res.ok === false) {
          return res || { ok: false, error: '发送消息到会话失败' }
        }
        if (messageId) {
          this.bindMessageSession({
            channel,
            userId,
            chatId,
            messageId,
            sessionId: target.id,
            workspaceId: target.workspaceId,
            matterId: target.matterId,
            version: target.version,
          })
        }
        return {
          ok: true,
          action: isBusy ? 'steer' : 'resume',
          sticky: true,
          layer: 'L1',
          sessionId: target.id,
          session: this.store.getSession(target.id) || target,
          plan,
          result: res,
        }
      }
    }

    // L2: 高置信度命中目标工作区且需交接给指定 Agent（若显式限定 #区/@Agent 则禁止越界；多会话一律走 L3 确认）
    const l2WsOk = explicitWs === null || String(plan?.workspaceId || '').trim() === explicitWs
    const l2TargetAgent = explicitAgent || plan?.agent || parsed.agent
    const l2AgentOk = explicitAgent === null || String(plan?.agent || parsed.agent || '').trim().toLowerCase() === explicitAgent.toLowerCase()
    if (plan && plan.action === 'handoff_in_workspace' && plan.confidence >= 0.75 && plan.workspaceId && l2WsOk && l2AgentOk) {
      const targetAgent = l2TargetAgent
      const matches = this.findMatchingSessions(plan.workspaceId, targetAgent)
      if (matches.length > 1) {
        return this.createL3Confirmation({
          channel,
          userId,
          chatId,
          messageId,
          rawText: clean,
          workspaceId: plan.workspaceId,
          agent: targetAgent,
          reason: (plan && plan.reason) || `工作区 #${plan.workspaceId} 下 @${targetAgent} 存在多个可用会话，请确认归位方式`,
          candidates: matches.slice(0, 2).map((s) => this.toCandidate(s)),
          plan,
          code: 'ambiguous_sessions',
        })
      }
      if (matches.length === 1) {
        const existing = matches[0]
        const isBusy = existing.state?.phase === 'running' || existing.state?.phase === 'starting'
        const res = await this.sendToSession(existing.id, {
          text: clean,
          mode: isBusy ? 'steer' : 'queue',
          sourceChannel: channel,
        })
        if (!res || res.ok === false) {
          return res || { ok: false, error: '发送消息到会话失败' }
        }
        if (messageId) {
          this.bindMessageSession({
            channel,
            userId,
            chatId,
            messageId,
            sessionId: existing.id,
            workspaceId: existing.workspaceId,
            matterId: existing.matterId,
            version: existing.version,
          })
        }
        return {
          ok: true,
          action: isBusy ? 'steer' : 'resume',
          sticky: true,
          layer: 'L2',
          sessionId: existing.id,
          session: this.store.getSession(existing.id) || existing,
          result: res,
        }
      }
      const created = await this.dispatchNewSession({
        workspaceId: plan.workspaceId,
        agent: targetAgent,
        accessMode: parsed.accessMode,
        prompt: clean,
        title: `#${plan.workspaceId} ${clean.slice(0, 32)}`,
        sourceChannel: channel,
      })
      if (!created || !created.ok) return created || { ok: false, error: '派单失败' }
      if (messageId && created.session) {
        this.bindMessageSession({
          channel,
          userId,
          chatId,
          messageId,
          sessionId: created.session.id,
          workspaceId: created.session.workspaceId || plan.workspaceId,
          matterId: created.session.matterId,
          version: created.session.version,
        })
      }
      return { ok: true, action: 'handoff', layer: 'L2', session: created.session, plan }
    }

    // L3: 歧义待确认 -> 存入 pending_dispatches 并弹出飞书一键归位确认卡，绝不盲目新建
    const wsCache = this.createWorkspaceCheckCache()
    const summaryList = (explicitWs !== null
      ? this.store.listSessionsSummary(explicitWs)
      : this.store.listSessionsSummary()) || []
    const verifiedPool = summaryList.filter(
      (s) => this.isValidSession(s, explicitWs, wsCache) && matchesExplicitScope(s)
    )
    const verifiedById = new Map(verifiedPool.map((s) => [String(s.id), s]))
    let candidates = []
    if (plan && Array.isArray(plan.candidates) && plan.candidates.length > 0) {
      const seen = new Set()
      for (const c of plan.candidates) {
        const cid = String(c?.sessionId || '').trim()
        if (!cid || seen.has(cid)) continue
        const real = verifiedById.get(cid)
        if (!real) continue
        if (String(real.workspaceId || '').trim() !== String(c.workspaceId || '').trim()) continue
        if (String(real.agent || '').trim().toLowerCase() !== String(c.agent || '').trim().toLowerCase()) continue
        seen.add(cid)
        candidates.push(this.toCandidate(real))
        if (candidates.length >= 2) break
      }
    }
    if (candidates.length === 0) {
      candidates = verifiedPool.slice(0, 2).map((s) => this.toCandidate(s))
    }

    return this.createL3Confirmation({
      channel,
      userId,
      chatId,
      messageId,
      rawText: clean,
      workspaceId: explicitWs || (plan && plan.workspaceId) || parsed.workspaceId,
      agent: explicitAgent || (plan && plan.agent) || parsed.agent,
      reason: (plan && plan.reason) || '未能唯一锁定历史会话，请确认归位方式',
      candidates,
      plan,
    })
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

    // 2. L3 归位确认：续接某个候选历史会话（严格限制为 pendingDispatch 已列候选）
    if (action === 'confirm_resume') {
      const pd = this.store.getPendingDispatch(pendingDispatchId)
      if (!pd || pd.status !== 'pending') return { ok: false, error: '待确认派单不存在或已处理' }
      const listedCandidates = Array.isArray(pd.plan?.candidates) ? pd.plan.candidates : []
      const matchedCandidate = listedCandidates.find(
        (c) => c && String(c.sessionId) === String(sessionId || '')
      )
      if (!matchedCandidate) {
        return { ok: false, code: 'candidate_not_listed', error: '目标会话不在已列候选中，拒绝续接' }
      }
      const candWsId = String(matchedCandidate.workspaceId || '').trim()
      const candAgent = String(matchedCandidate.agent || '').trim().toLowerCase()
      const target = this.store.getSession(sessionId)
      if (
        !candWsId ||
        !candAgent ||
        !this.isValidSession(target, candWsId) ||
        String(target.agent || '').trim().toLowerCase() !== candAgent
      ) {
        return { ok: false, code: 'session_invalid', error: '目标历史会话不存在或工作区/Agent 与候选不一致' }
      }
      const isBusy = target.state?.phase === 'running' || target.state?.phase === 'starting'
      const res = await this.sendToSession(target.id, {
        text: pd.rawText,
        mode: isBusy ? 'steer' : 'queue',
        sourceChannel: channel,
      })
      if (!res || res.ok === false) {
        return res || { ok: false, error: '发送消息到会话失败' }
      }
      this.store.resolvePendingDispatch(pd.id, { status: 'resumed', resolvedSessionId: target.id })
      const sourceMessageId = pd.plan?.sourceMessageId || pd.messageId || ''
      if (sourceMessageId) {
        this.bindMessageSession({
          channel: pd.channel || channel,
          userId: pd.userId,
          chatId: pd.chatId,
          messageId: sourceMessageId,
          sessionId: target.id,
          workspaceId: target.workspaceId,
          matterId: target.matterId,
          version: target.version,
        })
      }
      return {
        ok: true,
        action: 'confirmed_resume',
        sessionId: target.id,
        session: this.store.getSession(target.id) || target,
        result: res,
      }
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
      if (!created || !created.ok) return created || { ok: false, error: '派单失败' }
      this.store.resolvePendingDispatch(pd.id, { status: 'created_new', resolvedSessionId: created.session.id })
      const sourceMessageId = pd.plan?.sourceMessageId || pd.messageId || ''
      if (sourceMessageId && created.session) {
        this.bindMessageSession({
          channel: pd.channel || channel,
          userId: pd.userId,
          chatId: pd.chatId,
          messageId: sourceMessageId,
          sessionId: created.session.id,
          workspaceId: created.session.workspaceId || wsId,
          matterId: created.session.matterId,
          version: created.session.version,
        })
      }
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
      return created && created.ok ? { ok: true, action: 'relayed', session: created.session } : created
    }

    return { ok: false, error: `未知卡片动作: ${action}` }
  }

  // 出口：向所有注册的外部通道推送结构化卡片（仅发送成功且携带 sessionId 时持久化绑定）
  async notify(kind, payload = {}) {
    const results = []
    for (const [name, ch] of this.channels.entries()) {
      if (typeof ch.notify !== 'function') continue
      try {
        const r = await ch.notify(kind, payload)
        if (r && r.ok === true && r.messageId && payload.sessionId) {
          const sess = this.store.getSession ? this.store.getSession(payload.sessionId) : null
          this.bindMessageSession({
            channel: r.channel || name,
            userId: r.userId || payload.userId || ch?.config?.allowedOpenId || '',
            chatId: r.chatId || payload.chatId || '',
            messageId: r.messageId,
            sessionId: payload.sessionId,
            workspaceId: payload.workspaceId || sess?.workspaceId || '',
            matterId: payload.matterId ?? sess?.matterId,
            version: payload.version ?? sess?.version,
          })
        }
        results.push({ channel: name, ok: Boolean(r && r.ok !== false), result: r })
      } catch (err) {
        results.push({ channel: name, ok: false, error: String((err && err.message) || err) })
      }
    }
    return results
  }
}
