import test from 'node:test'
import assert from 'node:assert/strict'
import { ChannelGateway } from '../src/channel-gateway.mjs'
import { FeishuWsChannel } from '../src/channels/feishu-ws.mjs'

function createMemoryContinuity() {
  const rows = new Map()
  const keyOf = ({ channel, userId, chatId, messageId }) =>
    `${channel}::${userId}::${chatId}::${messageId}`

  return {
    rows,
    bind({ channel, userId, chatId, messageId, sessionId, workspaceId, matterId, version }) {
      if (!channel || !userId || !chatId || !messageId || !sessionId || !workspaceId) {
        return { ok: false, code: 'invalid_args' }
      }
      const record = {
        channel: String(channel),
        userId: String(userId),
        chatId: String(chatId),
        messageId: String(messageId),
        sessionId: String(sessionId),
        workspaceId: String(workspaceId),
        ...(matterId !== undefined ? { matterId } : {}),
        ...(version !== undefined ? { version } : {}),
      }
      rows.set(keyOf(record), record)
      return { ok: true, ...record }
    },
    resolve({ channel, userId, chatId, messageId }) {
      const exact = rows.get(keyOf({ channel, userId, chatId, messageId }))
      if (exact) {
        return { ok: true, ...exact }
      }
      for (const rec of rows.values()) {
        if (rec.messageId === String(messageId)) {
          if (rec.channel !== String(channel)) return { ok: false, code: 'channel_mismatch' }
          if (rec.userId !== String(userId)) return { ok: false, code: 'user_mismatch' }
          if (rec.chatId !== String(chatId)) return { ok: false, code: 'chat_mismatch' }
        }
      }
      return { ok: false, code: 'not_found' }
    },
  }
}

function createMockStore({ sessions = [], validWorkspaces = ['02', '04'] } = {}) {
  const sessionMap = new Map(sessions.map((s) => [s.id, s]))
  const workspaceSet = new Set(validWorkspaces)
  const claimedEvents = new Set()
  const pendingDispatches = new Map()
  let pdSeq = 1

  return {
    db: {},
    sessions: sessionMap,
    workspaces: workspaceSet,
    pendingDispatches,
    claimChannelEvent(eventId, channel) {
      const k = `${channel}:${eventId}`
      if (claimedEvents.has(k)) return false
      claimedEvents.add(k)
      return true
    },
    getWorkspace(wsId) {
      return workspaceSet.has(String(wsId)) ? { id: String(wsId) } : null
    },
    getSession(id) {
      return sessionMap.get(id) || null
    },
    listSessionsSummary(workspaceId) {
      const all = [...sessionMap.values()]
      if (!workspaceId) return all
      return all.filter((s) => String(s.workspaceId) === String(workspaceId))
    },
    createPendingDispatch({ channel, userId, chatId, rawText, plan }) {
      const id = `pd_${pdSeq++}`
      const pd = { id, status: 'pending', channel, userId, chatId, rawText, plan }
      pendingDispatches.set(id, pd)
      return pd
    },
    getPendingDispatch(id) {
      return pendingDispatches.get(id) || null
    },
    resolvePendingDispatch(id, patch) {
      const pd = pendingDispatches.get(id)
      if (!pd) return null
      Object.assign(pd, patch)
      return pd
    },
  }
}

function createRuntime() {
  return {
    agentRegistry: {
      resolveAgent(tok) {
        const lower = String(tok || '').toLowerCase()
        if (lower === 'dsh') return { id: 'DSH' }
        if (lower === 'gemini') return { id: 'Gemini' }
        if (lower === 'workbuddy') return { id: 'WorkBuddy' }
        return null
      },
    },
  }
}

function flushImmediate() {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
}

test('引用重启：重启后重建 ChannelGateway 仍可精确引用续接，且出站与飞书直接 receipt 仅成功绑定', async () => {
  const continuity = createMemoryContinuity()
  const store = createMockStore({ sessions: [] })
  const runtime = createRuntime()
  const sentTo = []
  let brainCalls = 0
  let sessSeq = 1

  const dispatchNewSession = async ({ workspaceId, agent, accessMode, prompt, title }) => {
    const sess = {
      id: `sess_${sessSeq++}`,
      workspaceId,
      agent,
      accessMode,
      title,
      state: { phase: 'idle' },
      messages: [],
    }
    store.sessions.set(sess.id, sess)
    return { ok: true, session: sess }
  }

  const sendToSession = async (sessionId, payload) => {
    sentTo.push({ sessionId, payload })
    return { ok: true, sessionId }
  }

  const rayaBrain = {
    async resolveMobileCommand() {
      brainCalls += 1
      return { action: 'resume_existing', confidence: 0.99, targetSessionId: 'sess_1' }
    },
  }

  const gateway1 = new ChannelGateway({
    store,
    runtime,
    rayaBrain,
    continuity,
    dispatchNewSession,
    sendToSession,
    decideApproval: async () => ({ ok: true }),
  })

  // 注册通道：模拟一次成功出站和一次失败出站
  let nextNotifyResp = { ok: true, messageId: 'om_out_1', chatId: 'oc_dm_1', userId: 'ou_owner' }
  gateway1.registerChannel('feishu', {
    config: { allowedOpenId: 'ou_owner' },
    async notify() {
      return nextNotifyResp
    },
  })

  // 1. 入站派单成功 -> 绑定 om_in_1
  const dispatched = await gateway1.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_init_1',
    messageId: 'om_in_1',
    userId: 'ou_owner',
    chatId: 'oc_dm_1',
    text: '#02 @DSH 启动跨端联调',
  })
  assert.equal(dispatched.ok, true)
  assert.equal(dispatched.action, 'dispatched')
  assert.equal(
    continuity.resolve({ channel: 'feishu', userId: 'ou_owner', chatId: 'oc_dm_1', messageId: 'om_in_1' }).ok,
    true
  )

  // 2. 出站通知成功 -> 绑定 om_out_1；出站失败 -> 不绑定 om_out_fail
  await gateway1.notify('completed', {
    sessionId: dispatched.session.id,
    workspaceId: '02',
    userId: 'ou_owner',
    chatId: 'oc_dm_1',
  })
  assert.equal(
    continuity.resolve({ channel: 'feishu', userId: 'ou_owner', chatId: 'oc_dm_1', messageId: 'om_out_1' }).ok,
    true
  )

  nextNotifyResp = { ok: false, messageId: 'om_out_fail', chatId: 'oc_dm_1', userId: 'ou_owner' }
  await gateway1.notify('completed', {
    sessionId: dispatched.session.id,
    workspaceId: '02',
    userId: 'ou_owner',
    chatId: 'oc_dm_1',
  })
  assert.equal(
    continuity.resolve({ channel: 'feishu', userId: 'ou_owner', chatId: 'oc_dm_1', messageId: 'om_out_fail' }).ok,
    false
  )

  // 3. 模拟进程重启：新建 gateway2，完全无内存 Map，仅共享 continuity 与 store
  const gateway2 = new ChannelGateway({
    store,
    runtime,
    rayaBrain,
    continuity,
    dispatchNewSession,
    sendToSession,
    decideApproval: async () => ({ ok: true }),
  })

  const resumed = await gateway2.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_reply_after_restart',
    messageId: 'om_reply_2',
    replyToMessageId: 'om_out_1',
    userId: 'ou_owner',
    chatId: 'oc_dm_1',
    text: '继续补齐边界测试',
  })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.action, 'resume')
  assert.equal(resumed.sessionId, dispatched.session.id)
  assert.equal(brainCalls, 0)
  assert.equal(sentTo.length, 1)
  assert.equal(
    continuity.resolve({ channel: 'feishu', userId: 'ou_owner', chatId: 'oc_dm_1', messageId: 'om_reply_2' }).ok,
    true
  )

  // 4. 飞书直接 receipt：响应带 chat_id 时按 allowedOpenId + 响应 chat_id 绑定；响应缺 chat_id 时回退入站 chat_id；失败时不绑定
  const feishu = new FeishuWsChannel({
    gateway: gateway2,
    config: { configured: true, appId: 'cli_x', appSecret: 'sec_x', allowedOpenId: 'ou_owner' },
  })
  let mockCreateResp = { code: 0, data: { message_id: 'om_rcpt_resp', chat_id: 'oc_resp_dm' } }
  feishu.client = {
    im: {
      message: {
        create: async () => mockCreateResp,
      },
    },
  }

  feishu.handleMessageEvent({
    event_id: 'evt_feishu_1',
    sender: { sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'om_fs_in_1',
      chat_id: 'oc_fs_group_1',
      content: JSON.stringify({ text: '#04 @Gemini /new 飞书直接回执测试' }),
    },
  })
  await flushImmediate()
  assert.equal(
    continuity.resolve({ channel: 'feishu', userId: 'ou_owner', chatId: 'oc_resp_dm', messageId: 'om_rcpt_resp' }).ok,
    true
  )

  mockCreateResp = { code: 0, data: { message_id: 'om_rcpt_fallback' } }
  feishu.handleMessageEvent({
    event_id: 'evt_feishu_2',
    sender: { sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'om_fs_in_2',
      chat_id: 'oc_fs_group_2',
      content: JSON.stringify({ text: '#04 @Gemini /new 回退入站 chat_id' }),
    },
  })
  await flushImmediate()
  assert.equal(
    continuity.resolve({ channel: 'feishu', userId: 'ou_owner', chatId: 'oc_fs_group_2', messageId: 'om_rcpt_fallback' }).ok,
    true
  )

  mockCreateResp = { code: 99991663, msg: 'send failed', data: { message_id: 'om_rcpt_err', chat_id: 'oc_resp_dm' } }
  feishu.handleMessageEvent({
    event_id: 'evt_feishu_3',
    sender: { sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'om_fs_in_3',
      chat_id: 'oc_fs_group_3',
      content: JSON.stringify({ text: '#04 @Gemini /new 发送失败不绑定' }),
    },
  })
  await flushImmediate()
  assert.equal(
    continuity.resolve({ channel: 'feishu', userId: 'ou_owner', chatId: 'oc_resp_dm', messageId: 'om_rcpt_err' }).ok,
    false
  )
})

test('错聊天/错用户/失效会话与工作区：引用回复必须停下要求确认，绝不滑到最新会话或模型', async () => {
  const continuity = createMemoryContinuity()
  const store = createMockStore({
    sessions: [
      { id: 'sess_1', workspaceId: '02', agent: 'DSH', title: '旧会话', state: { phase: 'idle' } },
      { id: 'sess_latest', workspaceId: '02', agent: 'DSH', title: '最新会话', state: { phase: 'idle' } },
    ],
  })
  const runtime = createRuntime()
  let sendCalls = 0
  let dispatchCalls = 0
  let brainCalls = 0
  const confirmCards = []

  const gateway = new ChannelGateway({
    store,
    runtime,
    continuity,
    rayaBrain: {
      async resolveMobileCommand() {
        brainCalls += 1
        return { action: 'resume_existing', confidence: 0.99, targetSessionId: 'sess_latest' }
      },
    },
    dispatchNewSession: async () => {
      dispatchCalls += 1
      return { ok: true, session: { id: 'sess_new', workspaceId: '02', agent: 'DSH', state: { phase: 'idle' } } }
    },
    sendToSession: async () => {
      sendCalls += 1
      return { ok: true }
    },
    decideApproval: async () => ({ ok: true }),
  })
  gateway.registerChannel('feishu', {
    async notify(kind, payload) {
      if (kind === 'dispatch_confirm') confirmCards.push(payload)
      return { ok: true, messageId: `om_confirm_${confirmCards.length}`, chatId: payload.chatId, userId: payload.userId }
    },
  })

  continuity.bind({
    channel: 'feishu',
    userId: 'ou_owner',
    chatId: 'oc_chat_A',
    messageId: 'om_bound_1',
    sessionId: 'sess_1',
    workspaceId: '02',
  })

  // 1. 错聊天
  const wrongChat = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_wrong_chat',
    messageId: 'om_wc_1',
    replyToMessageId: 'om_bound_1',
    userId: 'ou_owner',
    chatId: 'oc_chat_B',
    text: '在另一个群里引用',
  })
  assert.equal(wrongChat.ok, true)
  assert.equal(wrongChat.action, 'awaiting_confirm')
  assert.equal(wrongChat.layer, 'L3')
  assert.equal(wrongChat.code, 'chat_mismatch')
  assert.equal(sendCalls, 0)
  assert.equal(dispatchCalls, 0)
  assert.equal(brainCalls, 0)

  // 2. 错用户
  const wrongUser = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_wrong_user',
    messageId: 'om_wu_1',
    replyToMessageId: 'om_bound_1',
    userId: 'ou_other',
    chatId: 'oc_chat_A',
    text: '换用户引用',
  })
  assert.equal(wrongUser.action, 'awaiting_confirm')
  assert.equal(wrongUser.code, 'user_mismatch')
  assert.equal(sendCalls, 0)
  assert.equal(brainCalls, 0)

  // 3. 工作区失效
  store.workspaces.delete('02')
  const invalidWs = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_invalid_ws',
    messageId: 'om_iws_1',
    replyToMessageId: 'om_bound_1',
    userId: 'ou_owner',
    chatId: 'oc_chat_A',
    text: '工作区已删',
  })
  assert.equal(invalidWs.action, 'awaiting_confirm')
  assert.equal(invalidWs.code, 'workspace_invalid')
  assert.equal(sendCalls, 0)
  assert.equal(brainCalls, 0)

  // 4. 会话失效
  store.workspaces.add('02')
  store.sessions.delete('sess_1')
  const invalidSess = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_invalid_sess',
    messageId: 'om_is_1',
    replyToMessageId: 'om_bound_1',
    userId: 'ou_owner',
    chatId: 'oc_chat_A',
    text: '原会话已删',
  })
  assert.equal(invalidSess.action, 'awaiting_confirm')
  assert.equal(invalidSess.code, 'session_invalid')
  assert.equal(sendCalls, 0)
  assert.equal(brainCalls, 0)
  assert.equal(confirmCards.length, 4)
})

test('歧义处理：显式 #区 @agent 与 L1/L2 多会话一律走 L3；唯一会话与 /new 保留；confirm_resume 限已列候选', async () => {
  const continuity = createMemoryContinuity()
  const store = createMockStore({
    sessions: [
      { id: 'sess_a', workspaceId: '02', agent: 'DSH', title: '任务A', state: { phase: 'idle' } },
      { id: 'sess_b', workspaceId: '02', agent: 'DSH', title: '任务B', state: { phase: 'idle' } },
      { id: 'sess_unique', workspaceId: '04', agent: 'Gemini', title: '唯一会话', state: { phase: 'idle' } },
    ],
  })
  const runtime = createRuntime()
  const sentTo = []
  const dispatched = []
  let brainPlan = null

  const gateway = new ChannelGateway({
    store,
    runtime,
    continuity,
    rayaBrain: {
      async resolveMobileCommand() {
        return brainPlan
      },
    },
    dispatchNewSession: async (args) => {
      const sess = {
        id: `sess_new_${dispatched.length + 1}`,
        workspaceId: args.workspaceId,
        agent: args.agent,
        title: args.title,
        state: { phase: 'idle' },
      }
      store.sessions.set(sess.id, sess)
      dispatched.push(sess)
      return { ok: true, session: sess }
    },
    sendToSession: async (sessionId, payload) => {
      sentTo.push({ sessionId, payload })
      return { ok: true, sessionId }
    },
    decideApproval: async () => ({ ok: true }),
  })

  // 1. 显式 #02 @DSH 有 2 个可用会话 -> 走 L3，不选最近
  const expAmb = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_exp_amb',
    messageId: 'om_exp_amb',
    userId: 'ou_owner',
    chatId: 'oc_1',
    text: '#02 @DSH 补齐文档',
  })
  assert.equal(expAmb.action, 'awaiting_confirm')
  assert.equal(expAmb.layer, 'L3')
  assert.deepEqual(
    expAmb.candidates.map((c) => c.sessionId),
    ['sess_a', 'sess_b']
  )
  assert.equal(sentTo.length, 0)

  // 2. confirm_resume 传入未列出的候选 sess_unique -> 拒绝
  const badConfirm = await gateway.handleCardAction({
    channel: 'feishu',
    eventId: 'evt_card_bad',
    action: 'confirm_resume',
    pendingDispatchId: expAmb.pendingDispatch.id,
    sessionId: 'sess_unique',
  })
  assert.equal(badConfirm.ok, false)
  assert.equal(badConfirm.code, 'candidate_not_listed')
  assert.equal(sentTo.length, 0)
  assert.equal(store.getPendingDispatch(expAmb.pendingDispatch.id).status, 'pending')

  // 3. confirm_resume 传入已列候选 sess_b -> 成功并绑定原入站消息
  const okConfirm = await gateway.handleCardAction({
    channel: 'feishu',
    eventId: 'evt_card_ok',
    action: 'confirm_resume',
    pendingDispatchId: expAmb.pendingDispatch.id,
    sessionId: 'sess_b',
  })
  assert.equal(okConfirm.ok, true)
  assert.equal(okConfirm.action, 'confirmed_resume')
  assert.equal(okConfirm.sessionId, 'sess_b')
  assert.equal(sentTo.length, 1)
  assert.equal(
    continuity.resolve({ channel: 'feishu', userId: 'ou_owner', chatId: 'oc_1', messageId: 'om_exp_amb' }).sessionId,
    'sess_b'
  )

  // 4. 显式 #04 @Gemini 仅 1 个唯一会话 -> 保持原续接路径
  const uniqueRes = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_unique',
    messageId: 'om_unique',
    userId: 'ou_owner',
    chatId: 'oc_1',
    text: '#04 @Gemini 继续优化',
  })
  assert.equal(uniqueRes.ok, true)
  assert.equal(uniqueRes.action, 'resume')
  assert.equal(uniqueRes.sessionId, 'sess_unique')

  // 5. 显式 /new -> 保持直接新建
  const newRes = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_force_new',
    messageId: 'om_force_new',
    userId: 'ou_owner',
    chatId: 'oc_1',
    text: '#02 @DSH /new 开新线程',
  })
  assert.equal(newRes.ok, true)
  assert.equal(newRes.action, 'dispatched')
  assert.equal(dispatched.length, 1)

  // 6. L1 同区同 Agent 多会话 -> 走 L3 确认
  brainPlan = { action: 'resume_existing', confidence: 0.92, targetSessionId: 'sess_a' }
  const l1Amb = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_l1_amb',
    messageId: 'om_l1_amb',
    userId: 'ou_owner',
    chatId: 'oc_1',
    text: '继续刚才 02 的事',
  })
  assert.equal(l1Amb.action, 'awaiting_confirm')
  assert.equal(l1Amb.layer, 'L3')

  // 7. L2 同区同 Agent 多会话 -> 走 L3 确认
  brainPlan = { action: 'handoff_in_workspace', confidence: 0.9, workspaceId: '02', agent: 'DSH' }
  const l2Amb = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_l2_amb',
    messageId: 'om_l2_amb',
    userId: 'ou_owner',
    chatId: 'oc_1',
    text: '交给 02 的 DSH 处理',
  })
  assert.equal(l2Amb.action, 'awaiting_confirm')
  assert.equal(l2Amb.layer, 'L3')
})

test('去重：重复入站 eventId 与重复卡片回调 eventId 均幂等跳过，不重复执行或绑定', async () => {
  const continuity = createMemoryContinuity()
  const store = createMockStore({
    sessions: [
      { id: 'sess_u', workspaceId: '04', agent: 'Gemini', title: '单会话', state: { phase: 'idle' } },
    ],
  })
  const runtime = createRuntime()
  let sendCalls = 0
  let approvalCalls = 0

  const gateway = new ChannelGateway({
    store,
    runtime,
    continuity,
    dispatchNewSession: async () => ({ ok: true, session: { id: 'sess_x', workspaceId: '04', agent: 'Gemini', state: { phase: 'idle' } } }),
    sendToSession: async () => {
      sendCalls += 1
      return { ok: true }
    },
    decideApproval: async () => {
      approvalCalls += 1
      return { ok: true }
    },
  })

  const first = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_dup_msg',
    messageId: 'om_dup_1',
    userId: 'ou_owner',
    chatId: 'oc_1',
    text: '#04 @Gemini 仅执行一次',
  })
  const second = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_dup_msg',
    messageId: 'om_dup_1',
    userId: 'ou_owner',
    chatId: 'oc_1',
    text: '#04 @Gemini 仅执行一次',
  })
  assert.equal(first.ok, true)
  assert.equal(first.action, 'resume')
  assert.equal(second.ok, true)
  assert.equal(second.duplicate, true)
  assert.equal(sendCalls, 1)

  const card1 = await gateway.handleCardAction({
    channel: 'feishu',
    eventId: 'evt_dup_card',
    action: 'approve',
    approvalId: 'apr_1',
  })
  const card2 = await gateway.handleCardAction({
    channel: 'feishu',
    eventId: 'evt_dup_card',
    action: 'approve',
    approvalId: 'apr_1',
  })
  assert.equal(card1.ok, true)
  assert.equal(card2.ok, true)
  assert.equal(card2.duplicate, true)
  assert.equal(approvalCalls, 1)
})

test('工作区校验单次遍历缓存：100个同区会话 findMatchingSessions 调用 listWorkspaces 不超2次，卸载后立刻无候选', () => {
  const continuity = createMemoryContinuity()
  const sessions = Array.from({ length: 100 }, (_, i) => ({
    id: `sess_bulk_${i}`,
    workspaceId: '02',
    agent: 'DSH',
    title: `会话 ${i}`,
    state: { phase: 'idle' },
  }))
  const store = createMockStore({ sessions, validWorkspaces: ['02'] })
  let mounted = true
  let listWorkspacesCalls = 0
  const runtime = {
    ...createRuntime(),
    registry: {
      listWorkspaces() {
        listWorkspacesCalls += 1
        return [{ id: '02', mounted }]
      },
    },
  }

  const gateway = new ChannelGateway({
    store,
    runtime,
    continuity,
    dispatchNewSession: async () => ({ ok: true }),
    sendToSession: async () => ({ ok: true }),
    decideApproval: async () => ({ ok: true }),
  })

  const matched = gateway.findMatchingSessions('02', 'DSH')
  assert.equal(matched.length, 100)
  assert.ok(listWorkspacesCalls <= 2, `expected <= 2 listWorkspaces calls, got ${listWorkspacesCalls}`)

  mounted = false
  const afterUnmount = gateway.findMatchingSessions('02', 'DSH')
  assert.equal(afterUnmount.length, 0)
})

test('显式 #02 范围约束：模型建议跨区会话或隐藏/伪造候选必须被拦截并取真实标题', async () => {
  const continuity = createMemoryContinuity()
  const store = createMockStore({
    sessions: [
      { id: 'sess_04', workspaceId: '04', agent: 'WorkBuddy', title: '04 融资会话', state: { phase: 'idle' } },
      { id: 'sess_02_hidden', workspaceId: '02', agent: 'DSH', title: '隐藏会话', hidden: true, state: { phase: 'idle' } },
      { id: 'sess_02_real', workspaceId: '02', agent: 'DSH', title: '真实标题', state: { phase: 'idle' } },
    ],
  })
  const runtime = createRuntime()
  let sendCalls = 0

  const gateway = new ChannelGateway({
    store,
    runtime,
    continuity,
    rayaBrain: {
      async resolveMobileCommand() {
        return {
          action: 'resume_existing',
          confidence: 0.99,
          targetSessionId: 'sess_04',
          candidates: [
            { sessionId: 'sess_04', workspaceId: '04', agent: 'WorkBuddy', title: '跨区候选' },
            { sessionId: 'sess_02_hidden', workspaceId: '02', agent: 'DSH', title: '伪造隐藏候选' },
            { sessionId: 'sess_02_real', workspaceId: '02', agent: 'DSH', title: '模型篡改标题' },
          ],
        }
      },
    },
    dispatchNewSession: async () => ({ ok: true }),
    sendToSession: async () => {
      sendCalls += 1
      return { ok: true }
    },
    decideApproval: async () => ({ ok: true }),
  })

  const res = await gateway.handleIncomingMessage({
    channel: 'feishu',
    eventId: 'evt_scope_block_02',
    messageId: 'om_scope_02',
    userId: 'ou_owner',
    chatId: 'oc_scope',
    text: '#02 继续核对',
  })
  assert.equal(res.ok, true)
  assert.equal(res.action, 'awaiting_confirm')
  assert.equal(res.layer, 'L3')
  assert.equal(sendCalls, 0)
  assert.deepEqual(res.candidates, [
    { sessionId: 'sess_02_real', workspaceId: '02', agent: 'DSH', title: '真实标题' },
  ])

  // confirm_resume 拒绝跨区会话
  const badConfirm = await gateway.handleCardAction({
    channel: 'feishu',
    eventId: 'evt_scope_confirm_bad',
    action: 'confirm_resume',
    pendingDispatchId: res.pendingDispatch.id,
    sessionId: 'sess_04',
  })
  assert.equal(badConfirm.ok, false)
  assert.equal(badConfirm.code, 'candidate_not_listed')
  assert.equal(sendCalls, 0)
})
