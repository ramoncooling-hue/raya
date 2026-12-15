// 个人首页总管引擎（HomeSteward）：严格遵守「闭环 A 个人直办 vs 闭环 B 项目派单」双层边界
// Step 2 升级：接入 RayaBrain（Gemini Flash 双通道 + decisions.jsonl 反向注入）与多阶段流水线状态
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { parseDispatchCommand } from './channel-gateway.mjs'

const PERSONAL_INTENT_RE = /日历|日程|排程|空档|会议|今天.*事|明天.*事|待办|todo|进展|进度|概览|brief|谁在做|总结一下|状态/i

export class HomeSteward {
  constructor({ store, registry, runtime, rayaBrain = null, externalBridgeInboxPath, calendarCachePath } = {}) {
    this.store = store
    this.registry = registry
    this.runtime = runtime
    this.rayaBrain = rayaBrain
    this.externalBridgeInboxPath =
      externalBridgeInboxPath || process.env.RAYA_EXTERNAL_BRIDGE_INBOX || path.join(os.homedir(), '.config', 'raya', 'externalBridge-inbox.json')
    this.calendarCachePath =
      calendarCachePath || process.env.RAYA_CALENDAR_CACHE || path.join(os.homedir(), '.config', 'raya', 'calendar-cache.json')
    this.yellowAlerts = new Map() // pipelineId -> { pipelineId, workspaceId, title, summary, reason, options, escalatedAt }
  }

  pushYellowAlert(alert) {
    if (!alert || !alert.pipelineId) return
    this.yellowAlerts.set(String(alert.pipelineId), {
      pipelineId: String(alert.pipelineId),
      workspaceId: String(alert.workspaceId || '02'),
      title: String(alert.title || ''),
      summary: String(alert.summary || alert.reason || ''),
      reason: String(alert.reason || ''),
      options: Array.isArray(alert.options) ? alert.options : [],
      escalatedAt: alert.escalatedAt || new Date().toISOString(),
    })
  }

  clearYellowAlert(pipelineId) {
    if (!pipelineId) return
    this.yellowAlerts.delete(String(pipelineId))
  }

  // 外部任务桥（ExternalBridge）私有邮箱定点产出拉取桥：仅吸收 Owner 亲办且有明确目标/截止时间的事项
  syncExternalBridgeBridge() {
    if (!this.externalBridgeInboxPath || !existsSync(this.externalBridgeInboxPath)) {
      return { ok: true, synced: 0, source: 'not_configured', path: this.externalBridgeInboxPath }
    }
    try {
      const raw = JSON.parse(readFileSync(this.externalBridgeInboxPath, 'utf8'))
      const items = Array.isArray(raw) ? raw : Array.isArray(raw.tasks) ? raw.tasks : []
      let synced = 0
      for (const item of items) {
        if (!item || !item.title) continue
        if (item.owner && !/owner/i.test(String(item.owner))) continue
        this.store.upsertPersonalTodo({
          id: item.id || undefined,
          title: item.title,
          source: 'externalBridge',
          workspaceId: item.workspaceId || null,
          dueText: item.dueText || item.deadline || '',
          goal: item.goal || '',
          done: Boolean(item.done),
        })
        synced += 1
      }
      return { ok: true, synced, source: 'externalBridge_bridge', at: new Date().toISOString() }
    } catch (err) {
      return { ok: false, synced: 0, error: String((err && err.message) || err) }
    }
  }

  // 获取 5 日日历（合并本地日历缓存 + SQLite 原地重排覆写层）
  getCalendar() {
    let baseEvents = []
    if (this.calendarCachePath && existsSync(this.calendarCachePath)) {
      try {
        const raw = JSON.parse(readFileSync(this.calendarCachePath, 'utf8'))
        baseEvents = Array.isArray(raw) ? raw : Array.isArray(raw.events) ? raw.events : []
      } catch {
        baseEvents = []
      }
    }
    const overrides = this.store.listCalendarOverrides()
    const merged = baseEvents.map((ev) => {
      const ov = overrides.get(ev.id)
      return ov
        ? { ...ev, day: ov.day, startHour: ov.startHour, duration: ov.duration, timeText: ov.timeText, rescheduled: true, rescheduleNote: ov.note }
        : ev
    })
    return {
      ok: true,
      source: baseEvents.length ? 'local_cache' : 'empty',
      events: merged,
      overrideCount: overrides.size,
    }
  }

  // 原地应用本周排程重排（持久化到 SQLite，不污染任何项目文件夹）
  applyCalendarPlan(changes = []) {
    if (!Array.isArray(changes) || changes.length === 0) {
      return { ok: false, error: 'changes 不能为空数组' }
    }
    for (const ch of changes) {
      if (!ch || !ch.eventId || !ch.day) continue
      this.store.saveCalendarOverride({
        eventId: String(ch.eventId),
        day: String(ch.day),
        startHour: Number(ch.startHour ?? 9),
        duration: Number(ch.duration ?? 1),
        timeText: String(ch.timeText || ''),
        note: String(ch.note || 'Raya 原地排程优化'),
      })
    }
    return { ok: true, applied: changes.length, calendar: this.getCalendar() }
  }

  // 高信噪比首页聚合总览（单次请求替代前端 N 次循环拉取）
  async getOverview() {
    const allSessions = this.store.listSessionsSummary()
    const pendingApprovals = this.store.listPendingApprovals()
    const readAcks = this.store.listWorkspaceReadAcks()
    const workspaces = this.registry.listWorkspaces()
    const wsNameMap = new Map(workspaces.map((w) => [w.id, w.name]))

    const activeAgents = allSessions
      .filter((s) => s.state.phase === 'starting' || s.state.phase === 'running')
      .map((s) => ({
        sessionId: s.id,
        workspaceId: s.workspaceId,
        workspaceName: wsNameMap.get(s.workspaceId) || s.workspaceId,
        agent: s.agent,
        title: s.title,
        phase: s.state.phase,
        liveStep: s.liveStep,
        accessMode: s.accessMode,
        origin: s.origin || 'raya',
        updatedAt: s.updatedAt,
      }))

    const pipelines = typeof this.store.listPipelines === 'function' ? this.store.listPipelines() : []
    const escalatedPipelines = pipelines.filter((p) => p.status === 'awaiting_decision')
    const yellowEscalations = escalatedPipelines.map((p) => {
      const live = this.yellowAlerts.get(p.id)
      const esc = p.escalation || {}
      return {
        pipelineId: p.id,
        workspaceId: p.workspaceId,
        workspaceName: wsNameMap.get(p.workspaceId) || p.workspaceId,
        title: p.title,
        decisionPrompt: esc.decisionPrompt || live?.summary || esc.reason || '自动流转遇到阻塞，等待拍板',
        reason: esc.reason || live?.reason || '',
        options: Array.isArray(esc.options) && esc.options.length > 0 ? esc.options : live?.options || [],
        escalatedAt: esc.escalatedAt || live?.escalatedAt || p.updatedAt,
      }
    })

    const projectsBrief = workspaces.map((w) => {
      const wsSessions = allSessions.filter((s) => s.workspaceId === w.id)
      const wsEscalations = yellowEscalations.filter((e) => e.workspaceId === w.id)
      const needsYouCount = pendingApprovals.filter((a) => a.workspace_id === w.id).length + wsEscalations.length
      const runningCount = wsSessions.filter((s) => s.state.phase === 'running' || s.state.phase === 'starting').length
      const latest = wsSessions[0] || null
      const ackedAt = readAcks.get(w.id) || ''
      const unreadDone = Boolean(
        needsYouCount === 0 &&
          runningCount === 0 &&
          latest &&
          latest.state.phase === 'idle' &&
          (!ackedAt || latest.updatedAt > ackedAt),
      )
      return {
        ...w,
        sessionCount: wsSessions.length,
        importedCount: wsSessions.filter((s) => s.origin === 'imported').length,
        runningCount,
        needsYouCount,
        yellowEscalationCount: wsEscalations.length,
        unreadDone,
        leadAgent: latest ? latest.agent : 'DSH',
        signalSummary:
          wsEscalations.length > 0
            ? `🟡 有 ${wsEscalations.length} 条流水线黄灯待拍板：${wsEscalations[0].decisionPrompt.slice(0, 48)}`
            : needsYouCount > 0
              ? `有 ${needsYouCount} 项待审批门禁等你拍板`
              : runningCount > 0
                ? `${latest.agent} 正在推进：${latest.liveStep}`
                : unreadDone
                  ? `${latest.agent} 已完成「${latest.title}」，待你查阅`
                  : '当前空闲',
      }
    })

    const highlightedProjects = projectsBrief.filter((p) => p.needsYouCount > 0 || p.unreadDone)
    const agents = await this.runtime.probeAgentsAsync()
    const todos = this.store.listPersonalTodos()
    const calendar = this.getCalendar()

    // 补齐「✦ 今日」首页真实执行指标
    const now = new Date()
    const todayUtc = now.toISOString().slice(0, 10)
    const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const isTodayStr = (val) => {
      const s = String(val || '').trim()
      if (!s) return false
      return s.startsWith(todayLocal) || s.startsWith(todayUtc)
    }

    const activeAgentIds = new Set(activeAgents.map((a) => a.sessionId))
    const allDispatches = typeof this.store.listOrchDispatches === 'function' ? this.store.listOrchDispatches() : []
    const activeExtraDispatches = allDispatches.filter(
      (d) => (d.status === 'running' || d.status === 'queued') && (!d.toSessionId || !activeAgentIds.has(d.toSessionId)),
    )
    const runningCount = activeAgents.length + activeExtraDispatches.length

    const todayDoneDispatches = allDispatches.filter(
      (d) => d.status === 'done' && isTodayStr(d.finishedAt || d.updatedAt),
    )
    const doneDispatchSessionIds = new Set(todayDoneDispatches.map((d) => d.toSessionId).filter(Boolean))
    const todayCompletedSessions = allSessions.filter(
      (s) => s.state.phase === 'idle' && isTodayStr(s.updatedAt) && !doneDispatchSessionIds.has(s.id),
    )
    let todayDoneWorkorders = 0
    for (const w of workspaces) {
      if (!w.mounted || typeof this.registry.getWorkspaceContext !== 'function') continue
      const ctx = this.registry.getWorkspaceContext(w.id)
      const recent = Array.isArray(ctx?.recentWorkorders) ? ctx.recentWorkorders : []
      for (const wo of recent) {
        if (isTodayStr(wo.date) && /done|完成/i.test(String(wo.status || ''))) {
          todayDoneWorkorders += 1
        }
      }
    }
    const todayCompletedCount = todayDoneDispatches.length + todayCompletedSessions.length + todayDoneWorkorders

    const pendingApprovalsCount = pendingApprovals.length + yellowEscalations.length
    const weekdayCn = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()]
    const todayEventsCount = (calendar.events || []).filter((ev) => {
      const d = String(ev?.day || ev?.date || '').trim()
      if (!d) return false
      const lower = d.toLowerCase()
      return (
        isTodayStr(d) ||
        lower === 'today' ||
        d === '今日' ||
        d === '今天' ||
        d === weekdayCn
      )
    }).length

    const activeWorkspacesCount = projectsBrief.filter(
      (p) => p.sessionCount > 0 || p.runningCount > 0 || p.needsYouCount > 0,
    ).length
    const totalSessionsCount = allSessions.length

    const stats = {
      runningCount,
      todayCompletedCount,
      pendingApprovalsCount,
      todayEventsCount,
      activeWorkspacesCount,
      totalSessionsCount,
    }

    return {
      ok: true,
      at: now.toISOString(),
      stats,
      needsYou: pendingApprovals.map((ap) => ({
        ...ap,
        workspaceName: wsNameMap.get(ap.workspace_id) || ap.workspace_id,
      })),
      yellowEscalations,
      activeAgents,
      highlightedProjects,
      workspaces: projectsBrief,
      agents,
      todos,
      calendar,
      pipelines,
      inboxCount: allSessions.filter((s) => s.workspaceId === 'inbox').length,
    }
  }

  // 首页双闭环对话入口：接入 RayaBrain（Gemini Flash），同时严格兼容 personal / project_draft 契约
  async handleHomeChat({ text, targetAgent = null, activeWorkspaceId = null }) {
    const clean = String(text || '').trim()
    if (!clean) return { ok: false, error: '请输入指令内容' }

    const overview = await this.getOverview()
    const hasExplicitTarget = Boolean(targetAgent) || /(?:^|\s)(?:#(0[2-9]|[1-9]\d)|@\S+)/.test(clean)

    const brainPlan = this.rayaBrain
      ? await this.rayaBrain.plan(clean, { activeWorkspaceId }).catch(() => null)
      : null

    const isPersonal =
      !hasExplicitTarget &&
      ((brainPlan && brainPlan.intent === 'personal_answer') || (!brainPlan && PERSONAL_INTENT_RE.test(clean)))

    // 闭环 A：个人总管本体直办（原地回答，绝不污染项目文件夹）
    if (isPersonal) {
      const pendingTodos = overview.todos.filter((t) => !t.done)
      const lines = [
        brainPlan && brainPlan.reply ? (brainPlan.reply.includes('Owner') ? brainPlan.reply : `Owner，${brainPlan.reply}`) : 'Owner，当前全局盘点：',
        `- **待你拍板**：${overview.needsYou.length} 项`,
        `- **正在运行的 Agent**：${overview.activeAgents.length} 个${overview.activeAgents.length ? `（${overview.activeAgents.map((a) => `${a.agent}@#${a.workspaceId}`).join('、')}）` : ''}`,
        `- **高信噪比项目（阻塞/已完成待阅）**：${overview.highlightedProjects.length} 个`,
        `- **个人亲办待办**：${pendingTodos.length} 项`,
      ]
      const actions = []
      if (/日历|日程|排程|空档|会议/.test(clean)) {
        actions.push({ type: 'open_calendar_plan', label: '在日历页展开本周排程优化' })
      }
      if (/待办|todo/i.test(clean)) {
        actions.push({ type: 'refresh_todos', label: '同步外部任务桥待办' })
      }
      return {
        ok: true,
        loop: 'personal',
        intent: 'personal_answer',
        brainSource: brainPlan ? brainPlan.source : 'local-rules',
        recentDecisionsCount: brainPlan ? brainPlan.recentDecisionsCount : 0,
        reply: lines.join('\n'),
        actions,
        snapshot: {
          needsYouCount: overview.needsYou.length,
          activeCount: overview.activeAgents.length,
          highlightedCount: overview.highlightedProjects.length,
          todoCount: pendingTodos.length,
        },
      }
    }

    // 闭环 B：项目级任务拆解 / 多阶段接力流水线 / 续聊历史会话
    const parsed = parseDispatchCommand(clean, {
      defaultWorkspaceId: (brainPlan && brainPlan.workspaceId) || overview.workspaces[0]?.id || '02',
      defaultAgent: targetAgent || (brainPlan && brainPlan.agent) || 'DSH',
      resolveAgent: (tok) => this.runtime.agentRegistry.resolveAgent(tok),
    })

    let workspaceId = parsed.ok ? parsed.workspaceId : (brainPlan && brainPlan.workspaceId) || '02'
    if (!/(?:^|\s)#(0[2-9]|[1-9]\d)\b/.test(clean)) {
      if (brainPlan && brainPlan.workspaceId && overview.workspaces.some((w) => w.id === brainPlan.workspaceId)) {
        workspaceId = brainPlan.workspaceId
      } else {
        const hit = overview.workspaces.find((w) => {
          const shortName = w.name.replace(/^\d+-/, '')
          return shortName && clean.includes(shortName)
        })
        if (hit) workspaceId = hit.id
      }
    }

    const agent = targetAgent || (parsed.ok && parsed.hasExplicitAgent ? parsed.agent : (brainPlan && brainPlan.agent) || (parsed.ok ? parsed.agent : 'DSH'))
    const prompt = parsed.ok ? parsed.prompt : clean
    const ws = overview.workspaces.find((w) => w.id === workspaceId)
    const title = prompt.slice(0, 36)
    const intent = brainPlan ? brainPlan.intent : 'single_dispatch'
    const stages = brainPlan && Array.isArray(brainPlan.stages) ? brainPlan.stages : []

    return {
      ok: true,
      loop: 'project_draft',
      intent,
      brainSource: brainPlan ? brainPlan.source : 'local-rules',
      confidence: brainPlan ? brainPlan.confidence : 0.85,
      recentDecisionsCount: brainPlan ? brainPlan.recentDecisionsCount : 0,
      targetSessionId: brainPlan ? brainPlan.targetSessionId : null,
      stages,
      candidates: brainPlan && Array.isArray(brainPlan.candidates) ? brainPlan.candidates : [],
      reply:
        (brainPlan && brainPlan.reply) ||
        (intent === 'multi_stage_pipeline'
          ? `已为你规划 ${stages.length} 阶段接力流水线，目标工作区 **${ws ? ws.name : workspaceId}**，确认后一键启动。`
          : `已为你拆解为项目级任务，准备路由至 **${ws ? ws.name : workspaceId}**，推荐由 **${agent}** 承接。你可以选择后台派发留在首页，或派发后直接进入项目工作区。`),
      draft: {
        workspaceId,
        workspaceName: ws ? ws.name : workspaceId,
        agent,
        accessMode: parsed.ok && parsed.accessMode === 'write' ? 'write' : (brainPlan && brainPlan.accessMode) || 'read',
        title,
        prompt,
        targetSessionId: brainPlan ? brainPlan.targetSessionId : null,
        stages,
      },
    }
  }
}
