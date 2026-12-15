// Step 3: 多阶段项目接力流水线引擎（规划 -> 执行 -> /goal 确定性核验 -> 自动回唤验收 -> 3 轮熔断 / 黄灯拍板）
// 硬约束：child_permission <= parent_permission（read < approval-required < auto-accept-edits；严禁 full-access / danger-full-access）
import { exec } from 'node:child_process'

export const PERMISSION_RANK = Object.freeze({
  read: 0,
  'approval-required': 1,
  'auto-accept-edits': 2,
})

export const FORBIDDEN_PERMISSIONS = new Set(['full-access', 'danger-full-access'])

export function normalizeStagePermission(perm, accessMode = 'read') {
  if (perm !== undefined && perm !== null && String(perm).trim() !== '') {
    const raw = String(perm).trim().toLowerCase()
    if (raw === 'write') return 'approval-required'
    return raw
  }
  return accessMode === 'write' ? 'approval-required' : 'read'
}

export function assertChildPermissionNotWider(parentPerm, childPerm) {
  const parent = String(parentPerm || '').trim().toLowerCase()
  const child = String(childPerm || '').trim().toLowerCase()

  if (FORBIDDEN_PERMISSIONS.has(parent)) {
    const err = new Error(
      `Forbidden parent permission "${parent}": full-access / danger-full-access is always rejected`,
    )
    err.code = 'forbidden_permission'
    throw err
  }
  if (FORBIDDEN_PERMISSIONS.has(child)) {
    const err = new Error(
      `Forbidden child permission "${child}": full-access / danger-full-access is always rejected`,
    )
    err.code = 'forbidden_permission'
    throw err
  }
  if (!(parent in PERMISSION_RANK)) {
    const err = new Error(
      `Unknown parent permission "${parent}": expected one of read | approval-required | auto-accept-edits`,
    )
    err.code = 'invalid_permission'
    throw err
  }
  if (!(child in PERMISSION_RANK)) {
    const err = new Error(
      `Unknown child permission "${child}": expected one of read | approval-required | auto-accept-edits`,
    )
    err.code = 'invalid_permission'
    throw err
  }
  if (PERMISSION_RANK[child] > PERMISSION_RANK[parent]) {
    const err = new Error(
      `Permission escalation blocked: child_permission "${child}" (rank ${PERMISSION_RANK[child]}) exceeds parent_permission "${parent}" (rank ${PERMISSION_RANK[parent]})`,
    )
    err.code = 'permission_escalation_blocked'
    throw err
  }
  return {
    ok: true,
    parent,
    child,
    parentRank: PERMISSION_RANK[parent],
    childRank: PERMISSION_RANK[child],
  }
}

function permissionToRuntimeMode(permission) {
  return permission === 'auto-accept-edits' ? 'auto-accept-edits' : 'approval-required'
}

function normalizeDecisionOptions(options) {
  if (Array.isArray(options) && options.length > 0) {
    return options.slice(0, 4).map((opt, idx) => {
      const fallbackId = String.fromCharCode(65 + idx) // A, B, C, D
      if (typeof opt === 'string') {
        return {
          id: fallbackId,
          label: opt.trim() || `${fallbackId} 方案`,
          action: idx === 0 ? 'retry' : 'advance',
        }
      }
      const id = String(opt?.id || fallbackId).trim() || fallbackId
      const action = String(opt?.action || (idx === 0 ? 'retry' : 'advance')).trim().toLowerCase()
      return {
        id,
        label: String(opt?.label || opt?.text || `${id} 方案`).trim(),
        action,
      }
    })
  }
  return [
    { id: 'A', label: 'A · 按当前方向继续返工修复', action: 'retry' },
    { id: 'B', label: 'B · 跳过验收直接推进下一棒', action: 'advance' },
  ]
}

function extractJsonCandidates(text) {
  const out = []
  const raw = String(text || '').trim()
  if (!raw) return out

  const fencedRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let m
  while ((m = fencedRe.exec(raw))) {
    out.push(m[1].trim())
  }
  out.push(raw)
  const firstBrace = raw.indexOf('{')
  const lastBrace = raw.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    out.push(raw.slice(firstBrace, lastBrace + 1))
  }
  return out
}

export function parseReviewerVerdict(rawText) {
  const raw = String(rawText || '').trim()
  const validVerdicts = new Set(['GREEN_CONTINUE', 'RETRY_FIX', 'YELLOW_ESCALATE'])

  for (const candidate of extractJsonCandidates(raw)) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object') {
        const v = String(parsed.verdict || parsed.decision || parsed.status || '')
          .trim()
          .toUpperCase()
        if (validVerdicts.has(v)) {
          return {
            verdict: v,
            reason: String(parsed.reason || parsed.summary || '').trim(),
            notes: String(parsed.notes || parsed.reviewNotes || parsed.feedback || '').trim(),
            decisionPrompt: String(parsed.decisionPrompt || parsed.prompt || parsed.summary || parsed.reason || '').trim(),
            options: Array.isArray(parsed.options) && parsed.options.length > 0 ? normalizeDecisionOptions(parsed.options) : null,
            raw,
          }
        }
      }
    } catch { /* try next candidate */ }
  }

  const markerRe = /(?:^|[\s:*`\[({"'])(GREEN_CONTINUE|RETRY_FIX|YELLOW_ESCALATE)(?:$|[\s:*`\])}"'.,;:!])/i
  const match = markerRe.exec(raw)
  if (match) {
    const verdict = match[1].toUpperCase()
    const cleanReason = raw
      .replace(new RegExp(verdict, 'gi'), '')
      .replace(/^\s*[:：\-–—|]+\s*/gm, '')
      .trim()
      .slice(0, 400)
    return {
      verdict,
      reason: cleanReason || verdict,
      notes: cleanReason,
      decisionPrompt: cleanReason || `验收返回 ${verdict}，请拍板决定下一步`,
      options: null,
      raw,
    }
  }

  return {
    verdict: 'YELLOW_ESCALATE',
    reason: '验收席位未返回有效判定标记（GREEN_CONTINUE / RETRY_FIX / YELLOW_ESCALATE），已安全升级人工拍板',
    notes: raw.slice(0, 500),
    decisionPrompt: '自动验收结论不明确，请拍板继续返工或推进下一棒。',
    options: null,
    raw,
  }
}

function defaultRunGoalCmd(cmd, cwd, timeoutMs = 60_000) {
  const startedAt = Date.now()
  return new Promise((resolve) => {
    exec(
      String(cmd),
      {
        cwd: cwd || process.cwd(),
        timeout: Number(timeoutMs || 60_000),
        maxBuffer: 2 * 1024 * 1024,
        shell: '/bin/sh',
      },
      (err, stdout, stderr) => {
        const combined = [String(stdout || ''), String(stderr || '')]
          .filter((s) => s.trim())
          .join('\n')
          .trim()
          .slice(0, 4000)
        const durationMs = Date.now() - startedAt
        if (!err) {
          return resolve({
            passed: true,
            exitCode: 0,
            output: combined,
            cmd: String(cmd),
            durationMs,
          })
        }
        const exitCode = typeof err.code === 'number' ? err.code : err.killed ? 124 : 1
        const output = combined || String(err.message || 'command failed').slice(0, 1000)
        return resolve({
          passed: false,
          exitCode,
          output: err.killed ? `${output}\n[goalCmd timeout]` : output,
          cmd: String(cmd),
          durationMs,
        })
      },
    )
  })
}

export class PipelineRunner {
  constructor({
    store,
    registry,
    dispatchTurn,
    broadcast = () => {},
    onYellowEscalate = null,
    runGoalCmd = null,
  }) {
    this.store = store
    this.registry = registry
    this.dispatchTurn = dispatchTurn // ({ workspaceId, agent, accessMode, permission, runtimeMode, title, prompt, pipelineId, stageIndex, role?, handoff? }) => { ok, status?, error?, session }
    this.broadcast = broadcast
    this.onYellowEscalate = onYellowEscalate
    this.runGoalCmd = typeof runGoalCmd === 'function' ? runGoalCmd : defaultRunGoalCmd
  }

  #effectiveParentPermission(pipeline, stage) {
    const pipeParent = String(pipeline.parentPermission || 'auto-accept-edits').trim().toLowerCase()
    assertChildPermissionNotWider(pipeParent, 'read')
    if (stage && stage.parentPermission) {
      const stageParent = String(stage.parentPermission).trim().toLowerCase()
      assertChildPermissionNotWider(pipeParent, stageParent)
      return stageParent
    }
    return pipeParent
  }

  #checkStagePermission(pipeline, stage, childPerm = null) {
    const parentPerm = this.#effectiveParentPermission(pipeline, stage)
    const targetPerm = childPerm || normalizeStagePermission(stage.permission ?? stage.runtimeMode, stage.accessMode)
    return assertChildPermissionNotWider(parentPerm, targetPerm)
  }

  async createPipeline({
    workspaceId,
    title,
    mode = 'semi_auto',
    parentPermission = 'auto-accept-edits',
    stages = [],
  }) {
    if (!workspaceId) return { ok: false, status: 400, error: '缺少 workspaceId' }
    if (!Array.isArray(stages) || stages.length === 0) {
      return { ok: false, status: 400, error: 'stages 不能为空' }
    }

    const rawParentPerm =
      parentPermission !== undefined && parentPermission !== null
        ? String(parentPermission).trim().toLowerCase()
        : 'auto-accept-edits'

    try {
      assertChildPermissionNotWider(rawParentPerm, 'read')
    } catch (err) {
      return {
        ok: false,
        status: 403,
        code: err.code || 'permission_escalation_blocked',
        error: err.message,
      }
    }

    const normStages = stages.map((st, idx) => {
      const explicitPerm = st.permission !== undefined ? st.permission : st.runtimeMode
      const accessMode =
        st.accessMode === 'write'
          ? 'write'
          : st.accessMode === 'read'
            ? 'read'
            : explicitPerm === 'read'
              ? 'read'
              : explicitPerm === 'approval-required' || explicitPerm === 'auto-accept-edits'
                ? 'write'
                : idx === 0
                  ? 'read'
                  : 'write'
      const permission = normalizeStagePermission(explicitPerm, accessMode)
      return {
        index: idx,
        agent: st.agent || (idx === 0 ? 'Antigravity' : 'Gemini'),
        accessMode,
        permission,
        parentPermission: st.parentPermission ? String(st.parentPermission).trim().toLowerCase() : null,
        goal: String(st.goal || '').trim() || `阶段 ${idx + 1} 任务`,
        specPath: st.specPath ? String(st.specPath).trim() : '',
        goalCmd: st.goalCmd ? String(st.goalCmd).trim() : '',
        goalTimeoutMs: Number(st.goalTimeoutMs || 60_000),
        autoReview: Boolean(st.autoReview),
        reviewerAgent: String(st.reviewerAgent || 'Antigravity').trim() || 'Antigravity',
        maxRetries: Number.isFinite(Number(st.maxRetries)) ? Math.max(1, Number(st.maxRetries)) : 3,
        retryCount: 0,
        status: 'pending',
        sessionId: null,
        reviewSessionId: null,
        summary: '',
        touchedFiles: [],
        verifyResult: null,
        lastVerdict: null,
        reviewHistory: [],
        startedAt: null,
        completedAt: null,
      }
    })

    // 事前硬门禁：校验所有阶段权限满足 child_permission <= parent_permission，且绝不含 full-access
    for (const st of normStages) {
      try {
        const effParent = st.parentPermission || rawParentPerm
        assertChildPermissionNotWider(rawParentPerm, effParent)
        assertChildPermissionNotWider(effParent, st.permission)
      } catch (err) {
        return {
          ok: false,
          status: 403,
          code: err.code || 'permission_escalation_blocked',
          error: `Stage ${st.index + 1} (${st.agent}): ${err.message}`,
        }
      }
    }

    const pipeline = this.store.createPipeline({
      workspaceId,
      title: String(title || normStages[0].goal).slice(0, 80),
      mode: mode === 'auto' ? 'auto' : 'semi_auto',
      parentPermission: rawParentPerm,
      stages: normStages,
      currentStage: 0,
      status: 'running',
      escalation: null,
    })

    const launch = await this.#launchStage(pipeline, 0)
    if (!launch.ok) {
      this.store.updatePipeline(pipeline.id, { status: 'error' })
      return launch
    }
    return { ok: true, pipeline: launch.pipeline, session: launch.session }
  }

  async advancePipeline(
    pipelineId,
    {
      overrideAgent = null,
      overrideGoal = null,
      accessMode = null,
      permission = null,
      runtimeMode = null,
      parentPermission = null,
      skipWorkorder = false,
      extraContext = '',
    } = {},
  ) {
    const pipeline = this.store.getPipeline(pipelineId)
    if (!pipeline) return { ok: false, status: 404, error: '流水线不存在' }
    if (pipeline.status === 'completed') {
      return { ok: false, status: 400, error: '流水线已全部完成' }
    }

    const prevIdx = pipeline.currentStage
    const nextIdx = prevIdx + 1
    if (nextIdx >= pipeline.stages.length) {
      const done = this.store.updatePipeline(pipeline.id, { status: 'completed', escalation: null })
      this.broadcast('pipeline.updated', done)
      return { ok: true, pipeline: done, completed: true }
    }

    const stages = pipeline.stages.map((s) => ({ ...s }))
    if (overrideAgent) stages[nextIdx].agent = overrideAgent
    if (overrideGoal) stages[nextIdx].goal = String(overrideGoal).trim()
    if (accessMode) stages[nextIdx].accessMode = accessMode === 'write' ? 'write' : 'read'
    if (parentPermission) stages[nextIdx].parentPermission = String(parentPermission).trim().toLowerCase()

    const explicitPerm = permission !== null && permission !== undefined ? permission : runtimeMode
    if (explicitPerm !== null && explicitPerm !== undefined) {
      stages[nextIdx].permission = normalizeStagePermission(explicitPerm, stages[nextIdx].accessMode)
      if (stages[nextIdx].permission === 'read') stages[nextIdx].accessMode = 'read'
      else if (stages[nextIdx].permission === 'approval-required' || stages[nextIdx].permission === 'auto-accept-edits') {
        stages[nextIdx].accessMode = 'write'
      }
    } else if (accessMode) {
      stages[nextIdx].permission = normalizeStagePermission(null, stages[nextIdx].accessMode)
    } else if (!stages[nextIdx].permission) {
      stages[nextIdx].permission = normalizeStagePermission(null, stages[nextIdx].accessMode)
    }

    // 硬门禁：推进到下一棒前必须通过 child_permission <= parent_permission 检查
    try {
      this.#checkStagePermission(pipeline, stages[nextIdx])
    } catch (err) {
      return {
        ok: false,
        status: 403,
        code: err.code || 'permission_escalation_blocked',
        error: err.message,
      }
    }

    const updated = this.store.updatePipeline(pipeline.id, {
      stages,
      currentStage: nextIdx,
      status: 'running',
      escalation: null,
    })

    // 写 WORKORDERS.md 交接记录
    if (!skipWorkorder) {
      try {
        const prevStage = stages[prevIdx]
        const nextStage = stages[nextIdx]
        this.registry.prependWorkorder(pipeline.workspaceId, {
          agent: `${prevStage.agent} → ${nextStage.agent}`,
          status: 'DOING',
          task: `流水线交接：${prevStage.agent} → ${nextStage.agent}（${pipeline.title.slice(0, 32)}）`,
          outputPath: (prevStage.touchedFiles || []).slice(0, 3).join(', ') || '按上一棒规划实施',
          openLoop: `等待 ${nextStage.agent} 完成开发交付`,
        })
      } catch { /* non-fatal */ }
    }

    return this.#launchStage(updated, nextIdx, stages[prevIdx], { extraContext })
  }

  async #launchStage(pipeline, stageIdx, prevStage = null, { retryFeedback = '', extraContext = '' } = {}) {
    const stages = pipeline.stages.map((s) => ({ ...s }))
    const st = stages[stageIdx]
    const stagePerm = normalizeStagePermission(st.permission ?? st.runtimeMode, st.accessMode)

    // 每次派发执行前强制执行权限不变量检查
    try {
      this.#checkStagePermission(pipeline, st, stagePerm)
    } catch (err) {
      return {
        ok: false,
        status: 403,
        code: err.code || 'permission_escalation_blocked',
        error: err.message,
      }
    }

    const ws = this.registry.getWorkspaceContext ? this.registry.getWorkspaceContext(pipeline.workspaceId) : null
    const wsPath = ws && ws.mounted ? ws.path : ''

    // 拼装交接上下文（同文件夹 cwd + 上一棒摘要与产物文件 + 最近决策台账 + 返工日志/拍板指示）
    const decisions = typeof this.store.readRecentDecisions === 'function' ? this.store.readRecentDecisions(5) : []
    const promptParts = [`[流水线第 ${stageIdx + 1}/${stages.length} 棒 · ${pipeline.title}]`]
    if (wsPath) promptParts.push(`工作区目录：${wsPath}`)
    if (st.specPath) promptParts.push(`规格文档（specPath）：${st.specPath}`)
    if (st.goalCmd) promptParts.push(`验收命令（goalCmd）：${st.goalCmd}`)
    promptParts.push(`权限上限（permission）：${stagePerm}`)

    if (prevStage) {
      promptParts.push(`\n上一棒执行者：${prevStage.agent}`)
      if (prevStage.summary) promptParts.push(`上一棒结论摘要：\n${prevStage.summary.slice(0, 1200)}`)
      if (Array.isArray(prevStage.touchedFiles) && prevStage.touchedFiles.length > 0) {
        promptParts.push(`上一棒产出/变更文件：${prevStage.touchedFiles.join(', ')}`)
      }
    }
    if (decisions.length > 0) {
      promptParts.push(
        `\n历史决策约束（必须遵守）：\n${decisions.map((d) => `- [${d.decision}] #${d.workspaceId} ${d.agent}: ${d.reason}`).join('\n')}`,
      )
    }
    if (retryFeedback) {
      promptParts.push(`\n【第 ${st.retryCount}/${st.maxRetries} 次自动返工反馈】\n${retryFeedback}`)
    }
    if (extraContext) {
      promptParts.push(`\n【补充决策/上下文】\n${extraContext}`)
    }
    promptParts.push(`\n本棒目标：${st.goal}`)

    const res = await this.dispatchTurn({
      workspaceId: pipeline.workspaceId,
      agent: st.agent,
      accessMode: st.accessMode,
      permission: stagePerm,
      runtimeMode: permissionToRuntimeMode(stagePerm),
      title: `${pipeline.title} · Stage ${stageIdx + 1}(${st.agent})${st.retryCount > 0 ? ` #Retry${st.retryCount}` : ''}`,
      prompt: promptParts.join('\n'),
      pipelineId: pipeline.id,
      stageIndex: stageIdx,
      role: 'executor',
    })

    if (!res || !res.ok) {
      return {
        ok: false,
        status: res?.status || 500,
        error: res?.error || '派单失败',
        holder: res?.holder || null,
      }
    }

    stages[stageIdx] = {
      ...st,
      permission: stagePerm,
      status: 'running',
      sessionId: res.session.id,
      reviewSessionId: null,
      startedAt: st.startedAt || new Date().toISOString(),
    }
    const saved = this.store.updatePipeline(pipeline.id, {
      stages,
      currentStage: stageIdx,
      status: 'running',
    })
    this.broadcast('pipeline.updated', saved)
    return { ok: true, pipeline: saved, session: res.session }
  }

  async #launchReviewer(pipeline, stages, stageIdx, handoffPayload) {
    const st = stages[stageIdx]
    const reviewerAgent = st.reviewerAgent || 'Antigravity'

    // 唤醒验收席位前强制校验 read <= parent_permission
    try {
      this.#checkStagePermission(pipeline, st, 'read')
    } catch (err) {
      return this.#triggerYellowEscalate(pipeline, stages, stageIdx, {
        reason: `唤醒验收席位权限校验失败：${err.message}`,
        decisionPrompt: `验收席位 ${reviewerAgent} 权限校验被拦截，请人工介入处理。`,
      })
    }

    const reviewPrompt = [
      `[自动验收唤醒 · 流水线 ${pipeline.title} · Stage ${stageIdx + 1}/${stages.length}]`,
      `你是本流水线的架构验收席位（${reviewerAgent}），请基于以下执行产出与确定性验证结果给出严格结构化判定。`,
      `严禁省略判定标记；请返回 JSON 对象：{"verdict":"GREEN_CONTINUE|RETRY_FIX|YELLOW_ESCALATE","reason":"一句话原因","notes":"详细意见","decisionPrompt":"若需人工拍板请给出一句话阻塞结论","options":[{"id":"A","label":"A · 方案A","action":"retry"},{"id":"B","label":"B · 方案B","action":"advance"}]}`,
      `\n### 结构化交接负载 (Handoff Payload)\n\`\`\`json\n${JSON.stringify(handoffPayload, null, 2)}\n\`\`\``,
    ].join('\n')

    const res = await this.dispatchTurn({
      workspaceId: pipeline.workspaceId,
      agent: reviewerAgent,
      accessMode: 'read',
      permission: 'read',
      runtimeMode: 'approval-required',
      title: `${pipeline.title} · Stage ${stageIdx + 1} 自动验收(${reviewerAgent})`,
      prompt: reviewPrompt,
      pipelineId: pipeline.id,
      stageIndex: stageIdx,
      role: 'reviewer',
      handoff: handoffPayload,
    })

    if (!res || !res.ok || !res.session) {
      return this.#triggerYellowEscalate(pipeline, stages, stageIdx, {
        reason: `自动唤醒验收席位 ${reviewerAgent} 失败：${res?.error || 'dispatch_failed'}`,
        decisionPrompt: `自动唤醒 ${reviewerAgent} 验收失败，请拍板继续返工或跳过验收推进下一棒。`,
      })
    }

    stages[stageIdx] = {
      ...st,
      status: 'reviewing',
      reviewSessionId: res.session.id,
    }
    const saved = this.store.updatePipeline(pipeline.id, {
      stages,
      status: 'reviewing',
    })
    this.broadcast('pipeline.reviewStarted', {
      pipelineId: saved.id,
      stageIndex: stageIdx,
      reviewerAgent,
      reviewSessionId: res.session.id,
      handoff: handoffPayload,
    })
    this.broadcast('pipeline.updated', saved)
    return saved
  }

  async #triggerYellowEscalate(
    pipeline,
    stages,
    stageIdx,
    {
      reason = '需人工拍板决策',
      decisionPrompt = '',
      options = null,
      notes = '',
      circuitBreakerTripped = false,
    } = {},
  ) {
    const st = stages[stageIdx]
    const cleanPrompt =
      String(decisionPrompt || reason || '自动流转遇到阻塞，请拍板决定下一步。')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200)
    const normOptions = normalizeDecisionOptions(options)
    const escalation = {
      stageIndex: stageIdx,
      agent: st.agent,
      reviewerAgent: st.reviewerAgent || 'Antigravity',
      decisionPrompt: cleanPrompt,
      options: normOptions,
      reason: String(reason || cleanPrompt).trim().slice(0, 400),
      reviewNotes: String(notes || '').trim().slice(0, 800),
      circuitBreakerTripped: Boolean(circuitBreakerTripped),
      retryCount: Number(st.retryCount || 0),
      maxRetries: Number(st.maxRetries || 3),
      verifyResult: st.verifyResult || null,
      escalatedAt: new Date().toISOString(),
      resolution: null,
    }

    stages[stageIdx] = {
      ...st,
      status: 'awaiting_decision',
    }

    const paused = this.store.updatePipeline(pipeline.id, {
      stages,
      status: 'awaiting_decision',
      escalation,
    })

    this.broadcast('pipeline.yellowEscalated', {
      pipelineId: paused.id,
      workspaceId: paused.workspaceId,
      title: paused.title,
      pipeline: paused,
      escalation,
    })
    this.broadcast('pipeline.updated', paused)

    if (typeof this.onYellowEscalate === 'function') {
      try {
        await this.onYellowEscalate({ pipeline: paused, escalation })
      } catch { /* notification error must not corrupt pipeline state */ }
    }

    return paused
  }

  // 当某个会话回合结束时回调：
  // 1. 若命中运行中的 executor 阶段 -> 运行 goalCmd -> autoReview 自动唤醒 reviewer / 或按 mode 推进/暂停
  // 2. 若命中 reviewing 中的 reviewer 会话 -> 解析 GREEN_CONTINUE / RETRY_FIX(+3轮熔断) / YELLOW_ESCALATE
  async onSessionCompleted({ sessionId, summary = '', touchedFiles = [] }) {
    const active = this.store
      .listPipelines()
      .filter((p) => p.status === 'running' || p.status === 'reviewing')

    for (const pipe of active) {
      const idx = pipe.currentStage
      const st = pipe.stages[idx]
      if (!st) continue

      // 情况 A：执行阶段完成
      if (pipe.status === 'running' && st.sessionId === sessionId) {
        const stages = pipe.stages.map((s) => ({ ...s }))
        const cleanSummary = String(summary || '').slice(0, 1500)
        const cleanFiles = Array.isArray(touchedFiles) ? touchedFiles : []

        let verifyResult = null
        if (st.goalCmd) {
          const ws = this.registry.getWorkspaceContext ? this.registry.getWorkspaceContext(pipe.workspaceId) : null
          const cwd = ws && ws.mounted ? ws.path : process.cwd()
          verifyResult = await this.runGoalCmd(st.goalCmd, cwd, st.goalTimeoutMs)
        }

        stages[idx] = {
          ...st,
          summary: cleanSummary,
          touchedFiles: cleanFiles,
          verifyResult,
        }

        // autoReview 模式：自动唤醒 reviewerAgent 验收（零人工复制）
        if (st.autoReview) {
          const handoffPayload = {
            pipelineId: pipe.id,
            workspaceId: pipe.workspaceId,
            stageIndex: idx,
            stageTotal: stages.length,
            executorAgent: st.agent,
            reviewerAgent: st.reviewerAgent || 'Antigravity',
            specPath: st.specPath || '',
            goal: st.goal,
            executorReply: cleanSummary,
            touchedFiles: cleanFiles,
            verifyResult,
            retryCount: st.retryCount || 0,
            maxRetries: st.maxRetries || 3,
          }
          return this.#launchReviewer(pipe, stages, idx, handoffPayload)
        }

        // 非 autoReview 保持原有逻辑（100% 兼容既有 semi_auto / auto 行为）
        stages[idx] = {
          ...stages[idx],
          status: 'done',
          completedAt: new Date().toISOString(),
        }

        const isLast = idx >= stages.length - 1
        if (isLast) {
          const completed = this.store.updatePipeline(pipe.id, { stages, status: 'completed', escalation: null })
          this.broadcast('pipeline.updated', completed)
          return completed
        }

        if (pipe.mode === 'auto') {
          this.store.updatePipeline(pipe.id, { stages, status: 'running' })
          const nextRes = await this.advancePipeline(pipe.id)
          return nextRes.pipeline || this.store.getPipeline(pipe.id)
        }

        // 默认 semi_auto：暂停在 waiting_confirm，等待 Owner 一键递交下一棒
        const waiting = this.store.updatePipeline(pipe.id, { stages, status: 'waiting_confirm' })
        this.broadcast('pipeline.updated', waiting)
        return waiting
      }

      // 情况 B：自动验收席位完成，解析结构化判定并自动流转
      if (pipe.status === 'reviewing' && st.reviewSessionId === sessionId) {
        const stages = pipe.stages.map((s) => ({ ...s }))
        const parsed = parseReviewerVerdict(summary)
        const history = Array.isArray(st.reviewHistory) ? [...st.reviewHistory] : []
        history.push({
          at: new Date().toISOString(),
          reviewerAgent: st.reviewerAgent || 'Antigravity',
          reviewSessionId: sessionId,
          verdict: parsed.verdict,
          reason: parsed.reason,
          notes: parsed.notes,
          verifyPassed: st.verifyResult ? Boolean(st.verifyResult.passed) : null,
        })

        stages[idx] = {
          ...st,
          lastVerdict: parsed,
          reviewHistory: history,
        }

        // 1. GREEN_CONTINUE：原子更新 WORKORDERS.md + 零人工打扰自动推进下一棒
        if (parsed.verdict === 'GREEN_CONTINUE') {
          const isLast = idx >= stages.length - 1
          stages[idx] = {
            ...stages[idx],
            status: 'done',
            completedAt: new Date().toISOString(),
          }

          try {
            const reviewer = st.reviewerAgent || 'Antigravity'
            const nextAgent = !isLast ? stages[idx + 1].agent : null
            this.registry.prependWorkorder(pipe.workspaceId, {
              agent: `${st.agent} → ${reviewer} (GREEN_CONTINUE)`,
              status: isLast ? 'DONE' : 'DOING',
              task: `自动验收通过 [Stage ${idx + 1}/${stages.length}]：${pipe.title.slice(0, 36)}${st.goalCmd ? `（goalCmd exit=${st.verifyResult?.exitCode ?? 0}）` : ''}`,
              outputPath: (st.touchedFiles || []).slice(0, 4).join(', ') || st.specPath || '按阶段目标交付',
              openLoop: isLast ? '流水线已完成自动验收闭环' : `已自动推进下一棒：${nextAgent}`,
            })
          } catch { /* non-fatal */ }

          if (isLast) {
            const completed = this.store.updatePipeline(pipe.id, {
              stages,
              status: 'completed',
              escalation: null,
            })
            this.broadcast('pipeline.updated', completed)
            return completed
          }

          this.store.updatePipeline(pipe.id, { stages, status: 'running', escalation: null })
          const nextRes = await this.advancePipeline(pipe.id, { skipWorkorder: true })
          return nextRes.pipeline || this.store.getPipeline(pipe.id)
        }

        // 2. RETRY_FIX：带失败日志与验收意见打回执行者；若 retryCount >= maxRetries (3) 触发熔断转 YELLOW_ESCALATE
        if (parsed.verdict === 'RETRY_FIX') {
          const nextRetryCount = Number(st.retryCount || 0) + 1
          const maxRetries = Number(st.maxRetries || 3)
          stages[idx] = {
            ...stages[idx],
            retryCount: nextRetryCount,
          }

          if (nextRetryCount >= maxRetries) {
            const breakerReason = `已触发 ${maxRetries} 轮返工熔断上限（第 ${nextRetryCount} 次 RETRY_FIX）：${parsed.reason || '验收持续未通过'}`
            const breakerPrompt = `Stage ${idx + 1} (${st.agent}) 已连续 ${maxRetries} 轮未通过自动验收，已熔断暂停，请拍板下一步。`
            return this.#triggerYellowEscalate(pipe, stages, idx, {
              reason: breakerReason,
              decisionPrompt: breakerPrompt,
              options: parsed.options,
              notes: parsed.notes,
              circuitBreakerTripped: true,
            })
          }

          const feedbackLines = [
            `验收席位（${st.reviewerAgent || 'Antigravity'}）判定：RETRY_FIX`,
            parsed.reason ? `驳回原因：${parsed.reason}` : null,
            parsed.notes && parsed.notes !== parsed.reason ? `修改建议：${parsed.notes}` : null,
            st.verifyResult
              ? `goalCmd 验证结果：passed=${st.verifyResult.passed}, exitCode=${st.verifyResult.exitCode}\n输出日志：\n${String(st.verifyResult.output || '').slice(0, 1500)}`
              : null,
          ].filter(Boolean)

          const persisted = this.store.updatePipeline(pipe.id, { stages, status: 'running' })
          const prevStage = idx > 0 ? stages[idx - 1] : null
          const relaunched = await this.#launchStage(persisted, idx, prevStage, {
            retryFeedback: feedbackLines.join('\n'),
          })
          if (!relaunched.ok) {
            return this.#triggerYellowEscalate(persisted, stages, idx, {
              reason: `自动返工重派失败：${relaunched.error || 'dispatch_failed'}`,
              decisionPrompt: `Stage ${idx + 1} 自动返工重派失败（${relaunched.error || '未知错误'}），请拍板处理。`,
              notes: feedbackLines.join('\n'),
            })
          }
          this.broadcast('pipeline.retryDispatched', {
            pipelineId: persisted.id,
            stageIndex: idx,
            retryCount: nextRetryCount,
            maxRetries,
            sessionId: relaunched.session.id,
          })
          return relaunched.pipeline
        }

        // 3. YELLOW_ESCALATE：暂停在 awaiting_decision，持久化并触发 SSE + 飞书 + 首页告警
        return this.#triggerYellowEscalate(pipe, stages, idx, {
          reason: parsed.reason || '验收席位请求人工拍板',
          decisionPrompt: parsed.decisionPrompt || parsed.reason,
          options: parsed.options,
          notes: parsed.notes,
          circuitBreakerTripped: false,
        })
      }
    }

    return null
  }

  // 人工拍板解锁 awaiting_decision 流水线并自动恢复流转
  async decidePipeline(pipelineId, { option, note = '', actor = 'Owner', permission = null } = {}) {
    const pipeline = this.store.getPipeline(pipelineId)
    if (!pipeline) return { ok: false, status: 404, error: '流水线不存在' }
    if (pipeline.status !== 'awaiting_decision') {
      return {
        ok: false,
        status: 409,
        code: 'pipeline_not_awaiting_decision',
        error: `流水线当前状态为 ${pipeline.status}，未处于 awaiting_decision 待拍板状态`,
      }
    }

    const optRaw = String(option || '').trim()
    if (!optRaw) {
      return { ok: false, status: 400, error: '必须指定拍板选项 option（如 A / B / retry / advance / abort）' }
    }

    const escalation = pipeline.escalation || {}
    const opts = Array.isArray(escalation.options) ? escalation.options : normalizeDecisionOptions(null)
    const matched =
      opts.find((o) => String(o.id || '').toLowerCase() === optRaw.toLowerCase()) ||
      opts.find((o) => String(o.action || '').toLowerCase() === optRaw.toLowerCase()) ||
      opts.find((o) => String(o.label || '').toLowerCase() === optRaw.toLowerCase()) ||
      null

    let resolvedAction = matched ? matched.action : optRaw.toLowerCase()
    if (!['retry', 'advance', 'skip', 'abort', 'cancel'].includes(resolvedAction)) {
      resolvedAction = /^b$/i.test(optRaw) ? 'advance' : 'retry'
    }

    const resolution = {
      option: matched ? matched.id : optRaw,
      label: matched ? matched.label : optRaw,
      action: resolvedAction,
      note: String(note || '').trim(),
      actor: String(actor || 'Owner').trim() || 'Owner',
      decidedAt: new Date().toISOString(),
    }

    // 落盘 decisions.jsonl 审计台账
    if (typeof this.store.recordDecision === 'function') {
      try {
        this.store.recordDecision({
          workspaceId: pipeline.workspaceId,
          agent: pipeline.stages[pipeline.currentStage]?.agent || 'Pipeline',
          decision: `pipeline:${resolution.option}:${resolution.action}`,
          reason: resolution.note || `${resolution.actor} 拍板选择 ${resolution.label}`,
          pipelineId: pipeline.id,
        })
      } catch { /* non-fatal */ }
    }

    const idx = pipeline.currentStage
    const stages = pipeline.stages.map((s) => ({ ...s }))
    const resolvedEscalation = { ...escalation, resolution }

    // 选项动作 1：中止流水线
    if (resolvedAction === 'abort' || resolvedAction === 'cancel') {
      stages[idx] = { ...stages[idx], status: 'cancelled' }
      const cancelled = this.store.updatePipeline(pipeline.id, {
        stages,
        status: 'cancelled',
        escalation: resolvedEscalation,
      })
      this.broadcast('pipeline.decisionResolved', { pipelineId: cancelled.id, resolution, pipeline: cancelled })
      this.broadcast('pipeline.updated', cancelled)
      return { ok: true, pipeline: cancelled, session: null, resolution }
    }

    // 选项动作 2：跳过/接受当前阶段并自动推进下一棒
    if (resolvedAction === 'advance' || resolvedAction === 'skip') {
      stages[idx] = {
        ...stages[idx],
        status: 'done',
        completedAt: new Date().toISOString(),
      }
      const isLast = idx >= stages.length - 1
      try {
        this.registry.prependWorkorder(pipeline.workspaceId, {
          agent: `${resolution.actor} (黄灯拍板 ${resolution.option})`,
          status: isLast ? 'DONE' : 'DOING',
          task: `人工拍板推进 [Stage ${idx + 1}/${stages.length}]：${pipeline.title.slice(0, 32)}（${resolution.label}）`,
          outputPath: (stages[idx].touchedFiles || []).slice(0, 3).join(', ') || '人工拍板放行',
          openLoop: isLast ? '流水线已完成闭环' : `自动推进下一棒：${stages[idx + 1].agent}`,
        })
      } catch { /* non-fatal */ }

      if (isLast) {
        const completed = this.store.updatePipeline(pipeline.id, {
          stages,
          status: 'completed',
          escalation: resolvedEscalation,
        })
        this.broadcast('pipeline.decisionResolved', { pipelineId: completed.id, resolution, pipeline: completed })
        this.broadcast('pipeline.updated', completed)
        return { ok: true, pipeline: completed, session: null, resolution }
      }

      this.store.updatePipeline(pipeline.id, {
        stages,
        status: 'running',
        escalation: resolvedEscalation,
      })
      const adv = await this.advancePipeline(pipeline.id, {
        permission,
        skipWorkorder: true,
        extraContext: `[人工拍板推进 · ${resolution.actor}] 选项：${resolution.label}${resolution.note ? `；指示：${resolution.note}` : ''}`,
      })
      if (!adv.ok) return adv
      this.broadcast('pipeline.decisionResolved', { pipelineId: adv.pipeline.id, resolution, pipeline: adv.pipeline })
      return { ok: true, pipeline: adv.pipeline, session: adv.session || null, resolution }
    }

    // 选项动作 3（默认 A / retry）：重置熔断计数并携带人工拍板指示自动重启当前阶段
    if (permission) {
      stages[idx].permission = normalizeStagePermission(permission, stages[idx].accessMode)
    }
    stages[idx] = {
      ...stages[idx],
      retryCount: 0,
      reviewSessionId: null,
      status: 'pending',
    }
    const updated = this.store.updatePipeline(pipeline.id, {
      stages,
      status: 'running',
      escalation: resolvedEscalation,
    })

    const prevStage = idx > 0 ? stages[idx - 1] : null
    const resumed = await this.#launchStage(updated, idx, prevStage, {
      extraContext: `[人工拍板恢复 · ${resolution.actor}] 选项：${resolution.label}${resolution.note ? `；补充指示：${resolution.note}` : ''}`,
    })
    if (!resumed.ok) return resumed

    this.broadcast('pipeline.decisionResolved', { pipelineId: resumed.pipeline.id, resolution, pipeline: resumed.pipeline })
    return { ok: true, pipeline: resumed.pipeline, session: resumed.session, resolution }
  }
}
