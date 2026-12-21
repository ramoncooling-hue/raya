// Step 2: Raya 专属编排大脑（Gemini Flash 双通道：HTTP API 直连 / 本机 agy --model flash 零配置回退 + decisions.jsonl 反向注入）
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const DEFAULT_AGY_PATHS = [
  path.join(os.homedir(), '.local', 'bin', 'agy'),
  '/opt/homebrew/bin/agy',
  '/usr/local/bin/agy',
]

const AGENT_ROLE_RULES = [
  'Gemini(gemini-dev): builder, 默认第一主力(充裕低成本), 常规开发/前端/调研优先派给它',
  'WorkBuddy(wb-dev): builder, 按需补位(免费/积分充裕), 全栈开发与国内模型场景',
  'DSH(深度): steward, 按需补位, 日常巡检与长文本整理',
  'Antigravity(反重力): planner, 总架构师(稀缺额度), 仅用于复杂需求拆解与架构评审',
  'Codex: tester, 按次计费(高成本), 严禁自动编排主动派单, 仅在用户显式点名@Codex或手动指定时调用',
  'ExternalBridge(外部桥): bridge, 内部只读邮箱桥接, 不接受主动派单',
]

function extractJsonFromText(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  // 去掉 ```json ... ``` 包裹
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : text
  try {
    const parsed = JSON.parse(candidate)
    if (parsed && typeof parsed === 'object') return parsed
  } catch { /* fall through */ }
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1))
      if (parsed && typeof parsed === 'object') return parsed
    } catch { /* ignore */ }
  }
  return null
}

function findLocalAgy(customPath = null) {
  if (customPath && existsSync(customPath)) return customPath
  if (process.env.AGY_BIN && existsSync(process.env.AGY_BIN)) return process.env.AGY_BIN
  for (const p of DEFAULT_AGY_PATHS) {
    if (existsSync(p)) return p
  }
  return null
}

export class RayaBrain {
  constructor({
    store,
    registry,
    agentRegistry = null,
    apiKey = process.env.GEMINI_API_KEY || process.env.RAYA_BRAIN_API_KEY || '',
    baseUrl = process.env.RAYA_BRAIN_BASE_URL || '',
    model = process.env.RAYA_BRAIN_MODEL || 'gemini-2.5-flash',
    agyPath = null,
    timeoutMs = Number(process.env.RAYA_BRAIN_TIMEOUT_MS || 20_000),
    fetchImpl = globalThis.fetch,
    cliRunner = null,
    disableLocalCli = false,
  } = {}) {
    this.store = store
    this.registry = registry
    this.agentRegistry = agentRegistry
    this.apiKey = apiKey
    this.baseUrl = baseUrl
    this.model = model
    this.agyPath = agyPath
    this.timeoutMs = timeoutMs
    this.fetchImpl = fetchImpl
    this.cliRunner = cliRunner
    this.disableLocalCli = disableLocalCli
  }

  // 构建 <= 3KB 轻量上下文快照（工作区 + Top 20 会话 + 6 大席位规则 + 最近 10 条决策台账）
  buildContextSnapshot({ activeWorkspaceId = null } = {}) {
    const workspaces = (this.registry ? this.registry.listWorkspaces() : []).map((w) => ({
      id: w.id,
      name: w.name,
    }))
    const sessions = (this.store ? this.store.listSessionsSummary() : []).slice(0, 20).map((s) => ({
      id: s.id,
      ws: s.workspaceId,
      agent: s.agent,
      title: String(s.title || '').slice(0, 36),
      phase: s.state?.phase || 'idle',
      origin: s.origin || 'raya',
    }))
    const decisions = (this.store && typeof this.store.readRecentDecisions === 'function'
      ? this.store.readRecentDecisions(10)
      : []
    ).map((d) => ({
      ws: d.workspaceId,
      agent: d.agent,
      decision: d.decision,
      reason: String(d.reason || '').slice(0, 60),
    }))

    const payload = {
      user: 'Owner',
      activeWorkspaceId,
      workspaces,
      sessions,
      agents: AGENT_ROLE_RULES,
      recentDecisions: decisions,
    }
    let text = JSON.stringify(payload)
    if (text.length > 3000) {
      payload.sessions = payload.sessions.slice(0, 10)
      payload.recentDecisions = payload.recentDecisions.slice(-5)
      text = JSON.stringify(payload)
    }
    return { payload, text, decisionsCount: decisions.length }
  }

  async #callHttpBrain(systemPrompt, userPrompt) {
    if (!this.apiKey || typeof this.fetchImpl !== 'function') return null
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      // OpenAI 兼容网关（RAYA_BRAIN_BASE_URL）
      if (this.baseUrl) {
        const url = `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            temperature: 0.1,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: controller.signal,
        })
        if (!res.ok) return null
        const data = await res.json()
        const content = data?.choices?.[0]?.message?.content || ''
        return extractJsonFromText(content)
      }

      // Gemini Native REST API
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
        signal: controller.signal,
      })
      if (!res.ok) return null
      const data = await res.json()
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || ''
      return extractJsonFromText(text)
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async #callAgyCliBrain(prompt) {
    if (this.disableLocalCli) return null
    if (typeof this.cliRunner === 'function') {
      try {
        const out = await this.cliRunner(prompt)
        return typeof out === 'object' && out !== null ? out : extractJsonFromText(out)
      } catch {
        return null
      }
    }
    const agyBin = findLocalAgy(this.agyPath)
    if (!agyBin) return null

    return new Promise((resolve) => {
      const agyModel = process.env.RAYA_BRAIN_AGY_MODEL || 'Gemini 4 Hydrogen (Low)'
      const args = [
        '-p',
        prompt,
        '--model',
        agyModel,
        '--mode',
        'plan',
        '--disable-slash-commands',
        '--output-format',
        'json',
      ]
      const child = spawn(agyBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, RAYA_ACTIVE: '1' },
      })
      let stdout = ''
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        resolve(null)
      }, this.timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      child.stdout.on('data', (c) => { stdout += c.toString('utf8') })
      child.on('error', () => {
        clearTimeout(timer)
        resolve(null)
      })
      child.on('close', () => {
        clearTimeout(timer)
        const outer = extractJsonFromText(stdout)
        if (!outer) return resolve(null)
        if (outer.intent || outer.action) return resolve(outer)
        if (outer.response) return resolve(extractJsonFromText(outer.response))
        resolve(null)
      })
    })
  }

  async #invokeModel(systemPrompt, userPrompt) {
    if (this.apiKey) {
      const httpRes = await this.#callHttpBrain(systemPrompt, userPrompt)
      if (httpRes) return { source: 'http', data: httpRes }
    }
    const cliRes = await this.#callAgyCliBrain(`${systemPrompt}\n\n用户输入与上下文：\n${userPrompt}`)
    if (cliRes) return { source: 'agy-flash', data: cliRes }
    return { source: 'local-rules', data: null }
  }

  // 主编排规划入口：返回标准 BrainPlan JSON
  async plan(text, { activeWorkspaceId = null } = {}) {
    const raw = String(text || '').trim()
    const ctx = this.buildContextSnapshot({ activeWorkspaceId })

    const systemPrompt = [
      '你是 Raya 编排大脑，服务于 Owner 的多 Agent 个人指挥中枢。',
      '请严格输出合法 JSON（不要 Markdown 解释），结构如下：',
      '{"intent":"personal_answer|resume_existing|single_dispatch|multi_stage_pipeline|ambiguous_need_confirm","confidence":0.0,"reply":"简短中文回复","targetSessionId":null,"workspaceId":null,"agent":null,"accessMode":"read","stages":[],"candidates":[]}',
      '规则：',
      '1. 个人日程/待办/审批概览/寒暄 -> intent="personal_answer"；',
      '2. 常规开发/改动/调研默认优先派给 Gemini；按需补位 WorkBuddy 或 DSH；绝不主动派给按次计费的 Codex（除非用户明确点名 Codex）；',
      '3. 若用户要求“先规划/评审再开发/写代码”，优先生成 multi_stage_pipeline（Stage 0: Antigravity/read，Stage 1: Gemini 或 WorkBuddy/write）；',
      '4. 若命中已有历史会话（如继续刚才的/接着改），优先 intent="resume_existing" 并填 targetSessionId；',
      '5. 必须遵守 recentDecisions 中的历史审批/拒绝约束，绝不重复触犯已拒绝规则。',
    ].join('\n')

    const modelRes = await this.#invokeModel(systemPrompt, `上下文：${ctx.text}\n指令：${raw}`)
    if (modelRes.data && modelRes.data.intent) {
      return this.#normalizePlan(modelRes.data, modelRes.source, ctx.decisionsCount)
    }
    return this.#fallbackPlan(raw, ctx)
  }

  #normalizePlan(data, source, decisionsCount) {
    const validIntents = new Set([
      'personal_answer',
      'resume_existing',
      'single_dispatch',
      'multi_stage_pipeline',
      'ambiguous_need_confirm',
    ])
    const intent = validIntents.has(data.intent) ? data.intent : 'single_dispatch'
    return {
      source,
      intent,
      confidence: typeof data.confidence === 'number' ? data.confidence : 0.85,
      reply: String(data.reply || ''),
      targetSessionId: data.targetSessionId || null,
      workspaceId: data.workspaceId || null,
      agent: data.agent || null,
      accessMode: data.accessMode === 'write' ? 'write' : 'read',
      stages: Array.isArray(data.stages) ? data.stages : [],
      candidates: Array.isArray(data.candidates) ? data.candidates : [],
      recentDecisionsCount: decisionsCount,
    }
  }

  #fallbackPlan(raw, ctx) {
    const workspaces = ctx.payload.workspaces || []
    const sessions = ctx.payload.sessions || []

    // 1. 明确的多阶段接力需求（先规划/设计/反重力 -> 再开发/写代码/Gemini/WorkBuddy）
    const isPipeline =
      /(先.*(规划|设计|评审|方案).*(再|然后|接着|交给).*(开发|实现|写|编码|落地))|((反重力|antigravity).*(然后|再|交给|接力).*(gemini|workbuddy|wb-dev|codex))/i.test(
        raw,
      )
    const wsHit = this.#matchWorkspaceFromText(raw, workspaces, ctx.payload.activeWorkspaceId)

    if (isPipeline) {
      const builderAgent = /workbuddy|wb-dev|后端|全栈/i.test(raw) ? 'WorkBuddy' : 'Gemini'
      const targetWs = wsHit || workspaces[0]?.id || '02'
      return {
        source: 'local-rules',
        intent: 'multi_stage_pipeline',
        confidence: 0.9,
        reply: `已规划 2 阶段接力流水线：先由 Antigravity（只读规划）产出方案，确认后自动携带方案与同工作区目录交接给 ${builderAgent} 开发。`,
        targetSessionId: null,
        workspaceId: targetWs,
        agent: 'Antigravity',
        accessMode: 'read',
        stages: [
          { agent: 'Antigravity', accessMode: 'read', goal: `需求拆解与架构规划：${raw}` },
          { agent: builderAgent, accessMode: 'write', goal: `按上一棒方案完成开发实现与自测：${raw}` },
        ],
        candidates: [],
        recentDecisionsCount: ctx.decisionsCount,
      }
    }

    // 2. 续聊意图（继续/接着/刚才）
    if (/继续|接着|刚才|上一轮|上次那个/i.test(raw) && sessions.length > 0) {
      const matched = sessions.find((s) => (wsHit ? s.ws === wsHit : true)) || sessions[0]
      return {
        source: 'local-rules',
        intent: 'resume_existing',
        confidence: 0.84,
        reply: `已为你锁定历史会话「${matched.title}」（#${matched.ws} · ${matched.agent}），可原地续聊。`,
        targetSessionId: matched.id,
        workspaceId: matched.ws,
        agent: matched.agent,
        accessMode: 'read',
        stages: [],
        candidates: [],
        recentDecisionsCount: ctx.decisionsCount,
      }
    }

    // 3. 个人日常事务
    const hasExplicitTarget = /#\d{2}/.test(raw) || /@(Antigravity|反重力|Gemini|gemini-dev|WorkBuddy|wb-dev|Codex|DSH)/i.test(raw)
    if (!hasExplicitTarget && /日程|日历|今天|待办|外部桥|邮箱|早报|汇总|总结|审批|状态|你好|hi/i.test(raw)) {
      return {
        source: 'local-rules',
        intent: 'personal_answer',
        confidence: 0.92,
        reply: '',
        targetSessionId: null,
        workspaceId: null,
        agent: null,
        accessMode: 'read',
        stages: [],
        candidates: [],
        recentDecisionsCount: ctx.decisionsCount,
      }
    }

    // 4. 默认单兵派单
    const agent = this.#matchAgentFromText(raw)
    return {
      source: 'local-rules',
      intent: 'single_dispatch',
      confidence: hasExplicitTarget ? 0.95 : 0.78,
      reply: '',
      targetSessionId: null,
      workspaceId: wsHit || workspaces[0]?.id || '02',
      agent,
      accessMode: /\/write|写代码|修改|重构|开发|实现/i.test(raw) ? 'write' : 'read',
      stages: [],
      candidates: [],
      recentDecisionsCount: ctx.decisionsCount,
    }
  }

  #matchWorkspaceFromText(raw, workspaces, fallbackWs = null) {
    const numHit = raw.match(/#(\d{2})/)
    if (numHit) return numHit[1]
    for (const ws of workspaces) {
      const shortName = String(ws.name || '').replace(/^\d+-/, '').trim()
      if (shortName.length >= 2 && raw.includes(shortName)) return ws.id
    }
    if (/industry-research|行业研究|BP/i.test(raw)) return workspaces.find((w) => /industry-research|行业研究/.test(w.name))?.id || '04'
    if (/Customer Alpha|account-alpha|AICC|energy/i.test(raw)) return workspaces.find((w) => /Customer Alpha|account-alpha|energy|AICC/.test(w.name))?.id || '05'
    return fallbackWs || null
  }

  #matchAgentFromText(raw) {
    const lower = raw.toLowerCase()
    if (/@?(antigravity|反重力|agy)/i.test(lower)) return 'Antigravity'
    if (/@?(gemini|gemini-dev|前端|审美|ui)/i.test(lower)) return 'Gemini'
    if (/@?(workbuddy|wb-dev|codebuddy|wb)/i.test(lower)) return 'WorkBuddy'
    if (/@?(codex|gpt|测试|单测|审查)/i.test(lower)) return 'Codex'
    if (/@?(dsh|深度|巡检)/i.test(lower)) return 'DSH'
    return 'DSH'
  }

  // Step 4: 移动端/飞书三层粘性续接语义消歧（严禁盲目新建零散对话）
  async resolveMobileCommand(text, { activeWorkspaceId = null } = {}) {
    const raw = String(text || '').trim()
    const ctx = this.buildContextSnapshot({ activeWorkspaceId })
    const sessions = ctx.payload.sessions || []
    const workspaces = ctx.payload.workspaces || []

    const systemPrompt = [
      '你是 Raya 移动端粘性路由大脑。用户从手机/飞书发来一句口语化指令，绝不能盲目新建零散会话。',
      '请严格输出合法 JSON：',
      '{"action":"resume_existing|handoff_in_workspace|ambiguous_need_confirm","confidence":0.0,"targetSessionId":null,"workspaceId":null,"agent":null,"reason":"简短原因","candidates":[{"sessionId":"...","workspaceId":"...","agent":"...","title":"..."}]}',
      '规则：',
      '1. 若能高置信度(>=0.75)对应到已有会话 -> action="resume_existing" 并填 targetSessionId；',
      '2. 若高置信度对应到明确工作区但需换另一个 Agent 接手 -> action="handoff_in_workspace"；',
      '3. 若模糊/多项目可能命中(confidence < 0.75) -> action="ambiguous_need_confirm"，在 candidates 列出最多 2 个最可能的历史会话。',
    ].join('\n')

    const modelRes = await this.#invokeModel(systemPrompt, `上下文：${ctx.text}\n手机指令：${raw}`)
    if (modelRes.data && modelRes.data.action) {
      const d = modelRes.data
      const confidence = typeof d.confidence === 'number' ? d.confidence : 0.6
      const action = confidence < 0.75 ? 'ambiguous_need_confirm' : d.action
      return {
        source: modelRes.source,
        action,
        confidence,
        targetSessionId: d.targetSessionId || null,
        workspaceId: d.workspaceId || null,
        agent: d.agent || null,
        prompt: raw,
        reason: String(d.reason || ''),
        candidates: Array.isArray(d.candidates) ? d.candidates.slice(0, 2) : [],
      }
    }

    // 本地粘性规则兜底：先匹配工作区 + 关键词打分
    const wsHit = this.#matchWorkspaceFromText(raw, workspaces, null)
    const explicitAgent = /@(Antigravity|反重力|Gemini|gemini-dev|WorkBuddy|wb-dev|Codex|DSH)/i.test(raw)
      ? this.#matchAgentFromText(raw)
      : null

    // 按标题词重叠 + 工作区命中给现有会话打分
    const scored = sessions.map((s) => {
      let score = 0
      if (wsHit && s.ws === wsHit) score += 0.55
      if (explicitAgent && s.agent.toLowerCase() === explicitAgent.toLowerCase()) score += 0.3
      const titleTokens = String(s.title || '').match(/[\u4e00-\u9fa5]{2,}|[a-zA-Z0-9]{3,}/g) || []
      for (const tk of titleTokens) {
        if (raw.toLowerCase().includes(tk.toLowerCase())) {
          score += 0.28
          break
        }
      }
      return { session: s, score }
    }).sort((a, b) => b.score - a.score)

    const top = scored[0]
    if (top && top.score >= 0.75) {
      return {
        source: 'local-rules',
        action: 'resume_existing',
        confidence: Math.min(0.95, top.score),
        targetSessionId: top.session.id,
        workspaceId: top.session.ws,
        agent: top.session.agent,
        prompt: raw,
        reason: `高置信度命中已有会话「${top.session.title}」`,
        candidates: scored.slice(0, 2).map((x) => ({
          sessionId: x.session.id,
          workspaceId: x.session.ws,
          agent: x.session.agent,
          title: x.session.title,
        })),
      }
    }

    if (wsHit && explicitAgent) {
      return {
        source: 'local-rules',
        action: 'handoff_in_workspace',
        confidence: 0.82,
        targetSessionId: null,
        workspaceId: wsHit,
        agent: explicitAgent,
        prompt: raw,
        reason: `明确指定工作区 #${wsHit} 由 ${explicitAgent} 接手`,
        candidates: scored.slice(0, 2).map((x) => ({
          sessionId: x.session.id,
          workspaceId: x.session.ws,
          agent: x.session.agent,
          title: x.session.title,
        })),
      }
    }

    // 歧义 -> 绝不盲目新建，返回确认候选项
    return {
      source: 'local-rules',
      action: 'ambiguous_need_confirm',
      confidence: top ? top.score : 0.3,
      targetSessionId: null,
      workspaceId: wsHit || workspaces[0]?.id || '02',
      agent: explicitAgent || 'DSH',
      prompt: raw,
      reason: '指令未明确指向唯一会话，需你一键确认归位',
      candidates: scored.slice(0, 2).map((x) => ({
        sessionId: x.session.id,
        workspaceId: x.session.ws,
        agent: x.session.agent,
        title: x.session.title,
      })),
    }
  }

  // 生成 3 行主管汇报摘要
  summarizeReport({ workspaceName, agent, summary = '', touchedFiles = [] }) {
    const cleanSummary = String(summary || '')
      .replace(/[#>*`]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    const line1 = `进度结论：${cleanSummary.slice(0, 120) || `${agent} 已完成本轮执行`}`
    const line2 =
      touchedFiles.length > 0
        ? `产物目录：${workspaceName}（变更 ${touchedFiles.length} 个文件：${touchedFiles.slice(0, 3).join(', ')}）`
        : `产物目录：${workspaceName}（只读分析/规划，未修改磁盘文件）`
    const nextAgent = agent === 'Antigravity' ? 'Gemini' : agent === 'Gemini' || agent === 'WorkBuddy' ? 'Codex' : 'WorkBuddy'
    const line3 = `下一步建议：可直接在原会话追问，或一键递交 ${nextAgent} 接力下一棒`
    return { line1, line2, line3, suggestedNextAgent: nextAgent }
  }
}
