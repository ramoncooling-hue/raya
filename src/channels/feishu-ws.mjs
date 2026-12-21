// 飞书自建应用 WebSocket 长连接通道（出站零公网端口 · open_id 唯一白名单 · 五类交互卡片 · 3s 先 ACK 后异步）
// Step 4 升级：新增 L3 一键归位确认卡（dispatch_confirm）与 3 行主管汇报卡（completed + 一键接力开发按钮）
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { parseEnvFile } from '../agent-registry.mjs'

export function loadFeishuConfig({
  envFile = process.env.RAYA_CHANNELS_ENV || path.join(os.homedir(), '.config', 'raya', 'channels.env'),
} = {}) {
  let fileEnv = {}
  let warnings = []
  if (envFile && existsSync(envFile)) {
    try {
      const parsed = parseEnvFile(envFile)
      fileEnv = parsed.env
      warnings = parsed.warnings
    } catch { /* ignore */ }
  }
  const appId = process.env.FEISHU_APP_ID || fileEnv.FEISHU_APP_ID || ''
  const appSecret = process.env.FEISHU_APP_SECRET || fileEnv.FEISHU_APP_SECRET || ''
  const allowedOpenId = process.env.FEISHU_ALLOWED_OPEN_ID || fileEnv.FEISHU_ALLOWED_OPEN_ID || ''
  const configured = Boolean(appId && appSecret && allowedOpenId)
  return { configured, appId, appSecret, allowedOpenId, envFile, warnings }
}

// 构造黄灯拍板交互卡片（1 句话阻塞结论 + A/B 交互拍板按钮，点选后自动解锁恢复流水线）
export function buildYellowEscalateCard({
  pipelineId = '',
  workspaceId = '02',
  title = '自动流转遇到阻塞',
  summary = '',
  reason = '',
  options = [],
} = {}) {
  const rawSummary = String(summary || reason || '自动验收遇到阻塞，请拍板决定下一步。')
    .replace(/\s+/g, ' ')
    .trim()
  // 收敛为简洁 1 句话摘要（保留首个中文句末标点或英文句末标点+空白，或截断 160 字）
  const sentenceMatch = /^(.+?(?:[。！？]|[.!?](?=\s|$)))/.exec(rawSummary)
  const oneSentence = (sentenceMatch ? sentenceMatch[1] : rawSummary).slice(0, 160)

  const normOptions =
    Array.isArray(options) && options.length > 0
      ? options.slice(0, 4).map((opt, idx) => {
          const fallbackId = String.fromCharCode(65 + idx) // A, B, C, D
          if (typeof opt === 'string') {
            return {
              id: fallbackId,
              label: opt.trim() || `${fallbackId} 方案`,
              action: idx === 0 ? 'retry' : 'advance',
            }
          }
          const id = String(opt?.id || fallbackId).trim() || fallbackId
          return {
            id,
            label: String(opt?.label || opt?.text || `${id} 方案`).trim(),
            action: String(opt?.action || (idx === 0 ? 'retry' : 'advance')).trim().toLowerCase(),
          }
        })
      : [
          { id: 'A', label: 'A · 按当前方向继续返工修复', action: 'retry' },
          { id: 'B', label: 'B · 跳过验收直接推进下一棒', action: 'advance' },
        ]

  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'yellow',
      title: {
        tag: 'plain_text',
        content: `🟡 需你拍板 · #${workspaceId || '02'} ${String(title || '自动流转阻塞').slice(0, 36)}`,
      },
    },
    elements: [
      {
        tag: 'markdown',
        content: `**阻塞结论**：${oneSentence}\n**流水线 ID**：\`${pipelineId || '-'}\``,
      },
      {
        tag: 'action',
        actions: normOptions.map((opt, idx) => ({
          tag: 'button',
          text: { tag: 'plain_text', content: opt.label.slice(0, 40) },
          type: idx === 0 ? 'primary' : 'default',
          value: {
            action: 'pipeline_decide',
            pipelineId,
            workspaceId: workspaceId || '02',
            option: opt.id,
            optionAction: opt.action,
            note: opt.label,
          },
        })),
      },
    ],
  }
}

// 构造飞书交互卡片（schema 2.0 兼容格式）
export function buildFeishuCard(kind, payload = {}) {
  if (kind === 'yellow_escalate') {
    return buildYellowEscalateCard(payload)
  }

  if (kind === 'receipt') {
    return {
      config: { wide_screen_mode: true },
      header: {
        template: 'blue',
        title: { tag: 'plain_text', content: `📥 Raya 已受理 · #${payload.workspaceId || '02'} @${payload.agent || 'DSH'}` },
      },
      elements: [
        {
          tag: 'markdown',
          content: `**任务**：${String(payload.prompt || '').slice(0, 200)}\n**会话 ID**：\`${payload.sessionId || '-'}\` ｜ **权限**：\`${payload.accessMode || 'read'}\`\n> 直接引用回复本卡片可随时 **Steer 插话** 或 **Resume 续聊**。`,
        },
      ],
    }
  }

  // Step 4 L3：歧义归位一键确认卡（严禁盲目新建零散对话）
  if (kind === 'dispatch_confirm') {
    const candidates = Array.isArray(payload.candidates) ? payload.candidates.slice(0, 2) : []
    const actions = candidates.map((c, idx) => ({
      tag: 'button',
      text: {
        tag: 'plain_text',
        content: `📎 续接 #${c.workspaceId} ${c.agent}：${String(c.title || '').slice(0, 14)}`,
      },
      type: idx === 0 ? 'primary' : 'default',
      value: {
        action: 'confirm_resume',
        pendingDispatchId: payload.pendingDispatchId,
        sessionId: c.sessionId,
      },
    }))
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: `➕ 在 #${payload.workspaceId || '02'} 新建独立会话` },
      type: 'default',
      value: {
        action: 'confirm_new',
        pendingDispatchId: payload.pendingDispatchId,
        workspaceId: payload.workspaceId || '02',
        agent: payload.agent || 'DSH',
      },
    })
    return {
      config: { wide_screen_mode: true },
      header: {
        template: 'indigo',
        title: { tag: 'plain_text', content: `🧭 Raya 归位确认 · 请选择续接历史对话` },
      },
      elements: [
        {
          tag: 'markdown',
          content: `**你的指令**：${String(payload.rawText || '').slice(0, 200)}\n**原因**：${payload.reason || '未明确指定唯一会话，为避免碎片化新建请一键归位'}`,
        },
        { tag: 'action', actions },
      ],
    }
  }

  if (kind === 'approval') {
    return {
      config: { wide_screen_mode: true },
      header: {
        template: 'orange',
        title: { tag: 'plain_text', content: `⚠️ 需拍板审批 · #${payload.workspaceId || '02'} (${payload.agent || 'Agent'})` },
      },
      elements: [
        {
          tag: 'markdown',
          content: `**审批项**：${payload.title || '高风险操作审批'}\n**详情**：${String(payload.detail || '').slice(0, 300)}\n**审批单号**：\`${payload.approvalId || ''}\``,
        },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '✅ 批准执行' },
              type: 'primary',
              value: { action: 'approve', approvalId: payload.approvalId, sessionId: payload.sessionId },
            },
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '⛔ 驳回（安全拦截）' },
              type: 'danger',
              value: { action: 'reject', approvalId: payload.approvalId, sessionId: payload.sessionId, reason: '飞书移动端人工驳回' },
            },
          ],
        },
      ],
    }
  }

  if (kind === 'alert') {
    return {
      config: { wide_screen_mode: true },
      header: {
        template: 'red',
        title: { tag: 'plain_text', content: `🚨 Raya 异常提醒 · #${payload.workspaceId || '02'} (${payload.agent || 'Agent'})` },
      },
      elements: [
        {
          tag: 'markdown',
          content: `**原因**：${String(payload.reason || '执行异常').slice(0, 300)}\n**会话 ID**：\`${payload.sessionId || '-'}\``,
        },
      ],
    }
  }

  // completed（Step 4 升级：3 行主管汇报卡 + 一键接力开发按钮）
  const cleanSummary = String(payload.summary || '')
    .replace(/[#>*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const touched = Array.isArray(payload.touchedFiles) && payload.touchedFiles.length
    ? `${payload.touchedFiles.length} 个文件（${payload.touchedFiles.slice(0, 4).join(', ')}）`
    : '只读分析/规划（无磁盘修改）'

  const line1 = `**1. 进度结论**：${cleanSummary.slice(0, 140) || '本轮任务已完成'}`
  const line2 = `**2. 产物目录**：#${payload.workspaceId || '02'} ｜ ${touched} ｜ 耗时 ${payload.durationMs || 0}ms`
  const line3 = `**3. 下一步**：引用本卡片继续追问原会话，或点击下方一键递交开发接力`

  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: `✅ 任务完成 · #${payload.workspaceId || '02'} @${payload.agent || 'Agent'}` },
    },
    elements: [
      {
        tag: 'markdown',
        content: `${line1}\n${line2}\n${line3}`,
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '🚀 递交 Gemini 开发' },
            type: 'primary',
            value: {
              action: 'relay_next',
              sessionId: payload.sessionId,
              workspaceId: payload.workspaceId || '02',
              targetAgent: 'Gemini',
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '🛠️ 递交 WorkBuddy 开发' },
            type: 'default',
            value: {
              action: 'relay_next',
              sessionId: payload.sessionId,
              workspaceId: payload.workspaceId || '02',
              targetAgent: 'WorkBuddy',
            },
          },
        ],
      },
    ],
  }
}

export class FeishuWsChannel {
  constructor({ gateway, config, sdkLoader } = {}) {
    this.gateway = gateway
    this.config = config || loadFeishuConfig()
    this.sdkLoader = sdkLoader || (() => import('@larksuiteoapi/node-sdk'))
    this.client = null
    this.wsClient = null
    this.status = { connected: false, configured: Boolean(this.config.configured), reason: 'not_started' }
  }

  isAllowedSender(openId) {
    return Boolean(this.config.allowedOpenId && String(openId || '') === this.config.allowedOpenId)
  }

  handleMessageEvent(data) {
    const senderOpenId = data?.sender?.sender_id?.open_id || ''
    if (!this.isAllowedSender(senderOpenId)) {
      return { ok: false, ignored: 'unauthorized_open_id' }
    }
    const eventId = data?.event_id || data?.message?.message_id || ''
    const messageId = data?.message?.message_id || ''
    const chatId = data?.message?.chat_id || ''
    const replyToMessageId = data?.message?.parent_id || data?.message?.root_id || null
    let text = ''
    try {
      const parsed = JSON.parse(data?.message?.content || '{}')
      text = String(parsed.text || '').replace(/@_user_\d+/g, '').trim()
    } catch {
      text = String(data?.message?.content || '').trim()
    }
    if (!text) return { ok: false, ignored: 'empty_text' }

    setImmediate(async () => {
      try {
        const res = await this.gateway.handleIncomingMessage({
          channel: 'feishu',
          eventId,
          messageId,
          replyToMessageId,
          userId: senderOpenId,
          chatId,
          text,
        })
        if (
          res &&
          res.ok &&
          !res.duplicate &&
          (res.action === 'dispatched' || res.action === 'resume' || res.action === 'steer' || res.action === 'handoff') &&
          res.session
        ) {
          const receiptRes = await this.notify('receipt', {
            workspaceId: res.session.workspaceId,
            agent: res.session.agent,
            accessMode: res.session.accessMode,
            sessionId: res.session.id,
            matterId: res.session.matterId,
            version: res.session.version,
            prompt: res.parsed?.prompt || text,
            userId: this.config.allowedOpenId,
            chatId,
          })
          if (
            receiptRes &&
            receiptRes.ok === true &&
            receiptRes.messageId &&
            this.gateway &&
            typeof this.gateway.bindMessageSession === 'function'
          ) {
            this.gateway.bindMessageSession({
              channel: 'feishu',
              userId: this.config.allowedOpenId,
              chatId: receiptRes.chatId || chatId,
              messageId: receiptRes.messageId,
              sessionId: res.session.id,
              workspaceId: res.session.workspaceId,
              matterId: res.session.matterId,
              version: res.session.version,
            })
          }
        }
      } catch { /* logged via gateway */ }
    })
    return { ok: true, acked: true }
  }

  handleCardActionEvent(data) {
    const operatorOpenId = data?.operator?.open_id || data?.open_id || ''
    if (!this.isAllowedSender(operatorOpenId)) {
      return { toast: { type: 'error', content: '无权限操作此审批单' } }
    }
    const val = data?.action?.value || {}
    const eventId =
      data?.header?.event_id ||
      data?.token ||
      `card-${val.approvalId || val.pendingDispatchId || val.pipelineId || val.sessionId}-${val.action}-${val.option || ''}`
    setImmediate(async () => {
      try {
        await this.gateway.handleCardAction({
          channel: 'feishu',
          eventId,
          action: val.action,
          approvalId: val.approvalId,
          pendingDispatchId: val.pendingDispatchId,
          pipelineId: val.pipelineId,
          option: val.option,
          note: val.note,
          actor: operatorOpenId ? `Owner (feishu:${operatorOpenId.slice(0, 8)})` : 'Owner (Feishu)',
          sessionId: val.sessionId,
          workspaceId: val.workspaceId,
          agent: val.agent,
          targetAgent: val.targetAgent,
          reason: val.reason || (val.action === 'approve' ? '飞书卡片批准' : '飞书移动端人工驳回'),
        })
      } catch { /* ignore */ }
    })
    const toastMap = {
      approve: { type: 'success', content: '已提交批准，桌面端同步恢复执行' },
      reject: { type: 'warning', content: '已提交驳回，记录落盘 decisions.jsonl' },
      confirm_resume: { type: 'success', content: '已归位续接历史会话' },
      confirm_new: { type: 'info', content: '已在该工作区新建独立会话' },
      relay_next: { type: 'success', content: `已一键递交 ${val.targetAgent || '开发'} 接力` },
      pipeline_decide: { type: 'success', content: `已提交拍板选择（${val.option || '确认'}），流水线自动恢复流转` },
    }
    return {
      toast: toastMap[val.action] || { type: 'info', content: '已提交处理' },
    }
  }

  async notify(kind, payload = {}) {
    const card = buildFeishuCard(kind, payload)
    if (!this.client || !this.config.allowedOpenId) {
      return { ok: false, skipped: true, reason: 'client_not_connected', card }
    }
    const resp = await this.client.im.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: this.config.allowedOpenId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    })
    if (resp && typeof resp.code === 'number' && resp.code !== 0) {
      return { ok: false, code: resp.code, error: resp.msg || 'feishu_send_failed' }
    }
    const messageId = resp?.data?.message_id || null
    const chatId = resp?.data?.chat_id || payload.chatId || ''
    if (!messageId) {
      return { ok: false, error: 'missing_message_id', chatId }
    }
    return { ok: true, messageId, chatId, userId: this.config.allowedOpenId }
  }

  async start() {
    if (!this.config.configured) {
      this.status = { connected: false, configured: false, reason: 'missing_channels_env' }
      return this.status
    }
    try {
      const lark = await this.sdkLoader()
      this.client = new lark.Client({ appId: this.config.appId, appSecret: this.config.appSecret })
      const dispatcher = new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => this.handleMessageEvent(data),
        'card.action.trigger': async (data) => this.handleCardActionEvent(data),
      })
      this.wsClient = new lark.WSClient({
        appId: this.config.appId,
        appSecret: this.config.appSecret,
      })
      await this.wsClient.start({ eventDispatcher: dispatcher })
      this.status = { connected: true, configured: true, reason: 'connected' }
      return this.status
    } catch (err) {
      const msg = String((err && err.message) || err)
      this.status = {
        connected: false,
        configured: true,
        reason: /Cannot find package|ERR_MODULE_NOT_FOUND/.test(msg)
          ? 'sdk_not_installed (请运行 npm install @larksuiteoapi/node-sdk)'
          : msg.slice(0, 200),
      }
      return this.status
    }
  }

  async stop() {
    if (this.wsClient && typeof this.wsClient.close === 'function') {
      try { await this.wsClient.close() } catch { /* ignore */ }
    }
    this.status.connected = false
  }
}
