// Step 1: 跨 Agent 互派闭环内核（邮箱 + 写租约互斥 + 权限红线 + 嵌套/返工熔断 + DecisionGate + 级联停止）
// 硬约束：零外部依赖；child_permission <= parent_permission；严禁 full-access / danger-full-access；
// 写租约无 worktree 护栏，同项目同时只允许 1 个非只读派单。
import { fileURLToPath } from 'node:url'
import { normalizeStagePermission, assertChildPermissionNotWider } from './pipeline-runner.mjs'

const ORCH_CLI_PATH = fileURLToPath(new URL('../bin/raya-orch.mjs', import.meta.url))

export const ORCH_MAX_NESTING_DEPTH = 3
export const ORCH_DEFAULT_MAX_REWORK = 3
export const ORCH_TERMINAL_TASK_STATUSES = Object.freeze(['completed', 'failed', 'blocked', 'cancelled'])
export const ORCH_ALLOWED_DONE_STATUSES = Object.freeze(['done', 'failed'])

// 错误码 → HTTP 状态（server.mjs 直接映射，CLI / MCP 复用同一套 code）
export const ORCH_ERROR_STATUS = Object.freeze({
  MISSING_REQUIRED_FIELD: 400,
  INVALID_DISPATCH_STATUS: 400,
  INVALID_DEPENDENCY: 400,
  RUN_NOT_FOUND: 404,
  TASK_NOT_FOUND: 404,
  DISPATCH_NOT_FOUND: 404,
  GATE_NOT_FOUND: 404,
  NOT_A_DECISION_GATE: 400,
  ORCH_SESSION_NOT_FOUND: 404,
  PARENT_TASK_RUN_MISMATCH: 400,
  MAX_NESTING_DEPTH_EXCEEDED: 400,
  WRITE_SCOPE_PERMISSION_MISMATCH: 400,
  TASK_BLOCKED: 409,
  WRITE_LEASE_CONFLICT: 409,
  STALE_OR_INVALID_DISPATCH: 409,
  GATE_ALREADY_RESOLVED: 409,
  ORCH_CHILD_DISPATCH_FAILED: 502,
  forbidden_permission: 403,
  permission_escalation_blocked: 403,
  invalid_permission: 400,
})

export class OrchestrationError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    if (extra && typeof extra === 'object') Object.assign(this, extra)
    this.name = 'OrchestrationError'
    this.code = code
    this.status = ORCH_ERROR_STATUS[code] || 400
  }
}

const TERMINAL = new Set(ORCH_TERMINAL_TASK_STATUSES)
const ACTIVE_DISPATCH = new Set(['queued', 'running', 'blocked'])

function shortId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function cleanScope(scope) {
  return String(scope || 'read-only').trim().toLowerCase() || 'read-only'
}

function pathOf(scope) {
  const s = cleanScope(scope)
  if (!s.startsWith('path:')) return null
  const cleaned = s
    .slice('path:'.length)
    .replace(/\\/g, '/')
    .replace(/^(\.\/|\/)+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
  return cleaned || null
}

// 权限词表对齐 pipeline-runner：read-only → read，workspace-write → approval-required
export function normalizeOrchPermission(permission, writeScope = 'read-only') {
  const scope = cleanScope(writeScope)
  const raw = permission === undefined || permission === null ? '' : String(permission).trim().toLowerCase()
  if (!raw || raw === 'read-only' || raw === 'readonly') {
    return scope === 'read-only' ? 'read' : 'approval-required'
  }
  const aliased = raw === 'workspace-write' || raw === 'path' ? 'approval-required' : raw
  return normalizeStagePermission(aliased, scope === 'read-only' ? 'read' : 'write')
}

// workspace-write 与任何非只读冲突；两个 path:<p> 若互为前缀冲突
export function writeScopesConflict(a, b) {
  const sa = cleanScope(a)
  const sb = cleanScope(b)
  if (sa === 'read-only' || sb === 'read-only') return false
  if (sa === 'workspace-write' || sb === 'workspace-write') return true
  const pa = pathOf(sa)
  const pb = pathOf(sb)
  if (!pa || !pb) return true // 未知写作用域一律保守视为冲突
  return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)
}

export class OrchestrationEngine {
  constructor({
    store,
    runtime = null,
    onEvent = null,
    onWakeSession = null,
    dispatchChild = null,
    autoRework = false,
  } = {}) {
    if (!store) throw new Error('OrchestrationEngine requires a store')
    this.store = store
    this.runtime = runtime
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {}
    this.onWakeSession = typeof onWakeSession === 'function' ? onWakeSession : null
    this.dispatchChild = typeof dispatchChild === 'function' ? dispatchChild : null
    this.autoRework = Boolean(autoRework)
  }

  #emit(name, payload) {
    try {
      this.onEvent(name, payload)
    } catch {
      /* 事件流发射失败绝不影响状态机落库 */
    }
  }

  async #wake(payload) {
    if (!this.onWakeSession) return null
    try {
      return await this.onWakeSession(payload)
    } catch {
      return null
    }
  }

  #refreshRunStatus(runId) {
    const run = this.store.getOrchRun(runId)
    if (!run) return null
    const tasks = this.store.listOrchTasks(runId)
    if (tasks.length === 0) return run
    if (!tasks.every((t) => TERMINAL.has(t.status))) return run
    const anyBad = tasks.some((t) => t.status === 'failed' || t.status === 'blocked')
    const nextStatus = anyBad ? 'failed' : 'completed'
    return run.status === nextStatus ? run : this.store.updateOrchRun(runId, { status: nextStatus })
  }

  #inTx(fn) {
    return typeof this.store.runInTransaction === 'function' ? this.store.runInTransaction(fn) : fn()
  }

  // 统一写准入检查：覆盖全部活跃 orch 写租约（含多路径与未退出子回合）以及手动 write 会话
  #checkWriteAdmission(workspaceId, scope, { excludeDispatchId = null, excludeSessionId = null } = {}) {
    if (scope === 'read-only') return
    const activeLeases =
      typeof this.store.listActiveWriteLeases === 'function'
        ? this.store.listActiveWriteLeases(workspaceId, excludeDispatchId)
        : [this.store.findActiveWriteLease(workspaceId, excludeDispatchId)].filter(Boolean)
    for (const holder of activeLeases) {
      if (writeScopesConflict(holder.writeScope, scope)) {
        throw new OrchestrationError(
          'WRITE_LEASE_CONFLICT',
          `工作区 ${workspaceId} 已有写租约持有者 ${holder.toAgent}（${holder.id}，${holder.writeScope}），拒绝创建脏派单`,
          {
            workspaceId,
            holderDispatchId: holder.id,
            holderAgent: holder.toAgent,
            holderWriteScope: holder.writeScope,
            requestedWriteScope: scope,
          },
        )
      }
    }
    const leasedSessionIds = new Set(activeLeases.map((h) => h.toSessionId).filter(Boolean))
    const sessionHolders =
      typeof this.store.listWorkspaceWriteHolders === 'function'
        ? this.store.listWorkspaceWriteHolders(workspaceId, excludeSessionId)
        : typeof this.store.getWorkspaceWriteHolder === 'function'
          ? [this.store.getWorkspaceWriteHolder(workspaceId, excludeSessionId)].filter(Boolean)
          : []
    for (const sess of sessionHolders) {
      if (leasedSessionIds.has(sess.id)) continue
      throw new OrchestrationError(
        'WRITE_LEASE_CONFLICT',
        `工作区 ${workspaceId} 已有运行中的写会话 ${sess.agent}（${sess.id}），拒绝并行写入`,
        {
          workspaceId,
          holderSessionId: sess.id,
          holderAgent: sess.agent,
          holderWriteScope: 'workspace-write',
          requestedWriteScope: scope,
        },
      )
    }
  }

  buildPreamble({ runId, taskId, dispatchId, title, spec, writeScope, permission, toAgent, parentTaskId, depth }) {
    const scope = cleanScope(writeScope)
    const scopeLine =
      scope === 'read-only'
        ? '只读：禁止修改任何文件，只输出结论/方案/文件清单'
        : scope === 'workspace-write'
          ? '可写：限本工作区内修改（同项目写租约已由 Raya 独占授予你）'
          : `可写：仅限子路径 ${pathOf(scope) || scope}`
    return [
      `[Raya 跨 Agent 派单] ${toAgent} · ${title}`,
      `runId=${runId} taskId=${taskId} dispatchId=${dispatchId} depth=${depth}${parentTaskId ? ` parentTaskId=${parentTaskId}` : ''}`,
      `权限=${permission}（${scopeLine}）`,
      `任务：${String(spec || '').trim().slice(0, 1200)}`,
      '回执 4 条（任选其一，均可零弹窗调用）：',
      `1) 完工：node "${ORCH_CLI_PATH}" done --task ${taskId} --dispatch ${dispatchId} --summary "<结论>" --files "a.md,b.mjs"`,
      `2) 提问：node "${ORCH_CLI_PATH}" ask --task ${taskId} --dispatch ${dispatchId} --question "<问题>"`,
      `3) 拍板：node "${ORCH_CLI_PATH}" gate --task ${taskId} --dispatch ${dispatchId} --question "<待人工拍板>"`,
      '4) MCP：直接调用工具 raya_orch_done / raya_orch_ask / raya_orch_gate（免 Bash 审批弹窗）',
    ].join('\n')
  }

  async dispatchTask({
    runId = null,
    workspaceId,
    fromSessionId,
    toAgent,
    toModel = null,
    title = null,
    spec,
    dependsOn = [],
    writeScope = 'read-only',
    permission = null,
    parentTaskId = null,
    parentPermission = null,
    runTitle = null,
  } = {}) {
    if (!workspaceId) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 workspaceId')
    if (!fromSessionId) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 fromSessionId（主会话）')
    if (!toAgent) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 toAgent（目标 Agent）')
    const cleanSpec = String(spec || '').trim()
    if (!cleanSpec) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 spec（任务说明）')

    const scope = cleanScope(writeScope)
    const depIds = Array.isArray(dependsOn)
      ? [...new Set(dependsOn.map((d) => String(d || '').trim()).filter(Boolean))]
      : []
    const taskTitle = String(title || cleanSpec).slice(0, 120)
    const taskId = shortId('task')
    const dispatchId = shortId('dsp')

    // 所有准入校验、写租约占坑、Run/Task/Dispatch 落库在同一同步事务内完成，消灭并发竞态与空 Run 残留
    const committed = this.#inTx(() => {
      let run = null
      if (runId) {
        run = this.store.getOrchRun(runId)
        if (!run) throw new OrchestrationError('RUN_NOT_FOUND', `协同 Run 不存在：${runId}`)
      }
      const effectiveWorkspaceId = run ? run.workspaceId : workspaceId
      const effectiveParentPerm = run ? run.parentPermission : parentPermission || 'auto-accept-edits'

      // 嵌套深度熔断
      let depth = 0
      if (parentTaskId) {
        const parentTask = this.store.getOrchTask(parentTaskId)
        if (!parentTask) throw new OrchestrationError('TASK_NOT_FOUND', `父任务不存在：${parentTaskId}`)
        if (run && parentTask.runId !== run.id) {
          throw new OrchestrationError('PARENT_TASK_RUN_MISMATCH', '父任务不属于该协同 Run')
        }
        depth = parentTask.depth + 1
        if (depth > ORCH_MAX_NESTING_DEPTH) {
          throw new OrchestrationError(
            'MAX_NESTING_DEPTH_EXCEEDED',
            `嵌套深度 ${depth} 超过上限 ${ORCH_MAX_NESTING_DEPTH}，拒绝继续派生`,
            { depth, maxDepth: ORCH_MAX_NESTING_DEPTH },
          )
        }
      }

      // 权限红线：禁止 full-access / danger-full-access，子权限不得宽于父权限
      const normalizedPerm = normalizeOrchPermission(permission, scope)
      if (scope !== 'read-only' && normalizedPerm === 'read') {
        throw new OrchestrationError(
          'WRITE_SCOPE_PERMISSION_MISMATCH',
          `写作用域 ${scope} 与只读权限 read 冲突：请显式授予 approval-required 或 auto-accept-edits`,
        )
      }
      try {
        assertChildPermissionNotWider(effectiveParentPerm, normalizedPerm)
      } catch (err) {
        throw new OrchestrationError(err.code || 'invalid_permission', err.message, {
          parentPermission: effectiveParentPerm,
          childPermission: normalizedPerm,
        })
      }

      // 依赖校验：所有 dependsOn 必须存在且同 Run；未全部 completed 时仅入队不启动
      let depsSatisfied = true
      for (const depId of depIds) {
        if (depId === taskId) {
          throw new OrchestrationError('INVALID_DEPENDENCY', `任务不能依赖自身：${depId}`)
        }
        const depTask = this.store.getOrchTask(depId)
        if (!depTask) {
          throw new OrchestrationError('INVALID_DEPENDENCY', `依赖任务不存在：${depId}`)
        }
        if (run && depTask.runId !== run.id) {
          throw new OrchestrationError('INVALID_DEPENDENCY', `依赖任务 ${depId} 不属于当前协同 Run`)
        }
        if (depTask.status !== 'completed') depsSatisfied = false
      }

      // 写租约互斥校验在创建 Run 之前执行，冲突时绝不产生空 Run
      if (depsSatisfied && scope !== 'read-only') {
        this.#checkWriteAdmission(effectiveWorkspaceId, scope)
      }

      if (!run) {
        run = this.store.createOrchRun({
          workspaceId,
          rootSessionId: fromSessionId,
          title: String(runTitle || title || cleanSpec).slice(0, 80),
          parentPermission: effectiveParentPerm,
        })
      }

      const preamble = this.buildPreamble({
        runId: run.id,
        taskId,
        dispatchId,
        title: taskTitle,
        spec: cleanSpec,
        writeScope: scope,
        permission: normalizedPerm,
        toAgent,
        parentTaskId,
        depth,
      })

      const task = this.store.createOrchTask({
        id: taskId,
        runId: run.id,
        parentTaskId,
        depth,
        title: taskTitle,
        spec: cleanSpec,
        dependsOn: depIds,
        status: depsSatisfied ? 'dispatched' : 'pending',
      })
      const dispatch = this.store.createOrchDispatch({
        id: dispatchId,
        runId: run.id,
        taskId,
        fromSessionId,
        toAgent,
        toModel,
        toSessionId: null,
        workspaceId: effectiveWorkspaceId,
        writeScope: scope,
        permission: normalizedPerm,
        status: depsSatisfied ? 'running' : 'queued',
      })
      this.store.postOrchMessage({
        runId: run.id,
        taskId,
        dispatchId,
        fromSessionId,
        toSessionId: `agent:${toAgent}`,
        kind: 'dispatch',
        payload: {
          runId: run.id,
          taskId,
          dispatchId,
          fromSessionId,
          toAgent,
          toModel,
          toSessionId: null,
          workspaceId: effectiveWorkspaceId,
          writeScope: scope,
          permission: normalizedPerm,
          depth,
          parentTaskId: parentTaskId || null,
          title: taskTitle,
          spec: cleanSpec,
          preamble,
          waitingOnDependencies: !depsSatisfied,
        },
      })
      const freshRun = this.store.updateOrchRun(run.id, { status: 'active' })
      return {
        run: freshRun || run,
        task,
        dispatch,
        preamble,
        effectiveWorkspaceId,
        normalizedPerm,
        depth,
        depsSatisfied,
      }
    })

    let { run, task, dispatch, preamble } = committed
    const { effectiveWorkspaceId, normalizedPerm, depth, depsSatisfied } = committed

    // 上游依赖未完成：保持 pending/queued，不拉起子执行器
    if (!depsSatisfied) {
      this.#emit('orch.queued', {
        runId: run.id,
        taskId,
        dispatchId,
        toAgent,
        dependsOn: depIds,
      })
      return { run, task, dispatch, preamble, waitingOnDependencies: true }
    }

    // 租约已同步占坑后再异步拉起子会话
    if (this.dispatchChild) {
      let toSessionId = null
      try {
        const child = await this.dispatchChild({
          runId: run.id,
          taskId,
          dispatchId,
          workspaceId: effectiveWorkspaceId,
          fromSessionId,
          toAgent,
          toModel,
          title: taskTitle,
          prompt: preamble,
          spec: cleanSpec,
          writeScope: scope,
          permission: normalizedPerm,
          depth,
        })
        toSessionId = (child && (child.sessionId || child.session?.id)) || null
      } catch (err) {
        this.store.updateOrchDispatch(dispatchId, {
          status: 'failed',
          finishedAt: new Date().toISOString(),
        })
        this.store.updateOrchTask(taskId, {
          status: 'failed',
          resultSummary: `子会话派发失败：${String((err && err.message) || err)}`,
        })
        this.#refreshRunStatus(run.id)
        throw new OrchestrationError(
          'ORCH_CHILD_DISPATCH_FAILED',
          `子会话派发失败：${String((err && err.message) || err)}`,
        )
      }
      const latestDispatch = this.store.getOrchDispatch(dispatchId)
      if (!latestDispatch || latestDispatch.status !== 'running') {
        if (toSessionId && this.runtime && typeof this.runtime.abort === 'function') {
          try {
            await this.runtime.abort(toSessionId)
          } catch { /* ignore */ }
        }
        return {
          run: this.store.getOrchRun(run.id) || run,
          task: this.store.getOrchTask(taskId) || task,
          dispatch: latestDispatch || dispatch,
          preamble,
        }
      }
      if (toSessionId) {
        dispatch = this.store.updateOrchDispatch(dispatchId, { toSessionId }) || dispatch
        if (this.store.db) {
          this.store.db
            .prepare("UPDATE orch_messages SET to_session_id = ? WHERE dispatch_id = ? AND kind = 'dispatch'")
            .run(String(toSessionId), String(dispatchId))
        }
      }
    }

    this.#emit('orch.dispatched', {
      runId: run.id,
      taskId,
      dispatchId,
      toAgent,
      writeScope: scope,
      permission: normalizedPerm,
    })

    return { run, task, dispatch, preamble }
  }

  async completeDispatch({ taskId, dispatchId, summary = '', files = [], status = 'done' } = {}) {
    if (!taskId || !dispatchId) {
      throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 taskId / dispatchId')
    }
    const rawStatus =
      status === undefined || status === null || String(status).trim() === ''
        ? 'done'
        : String(status).trim().toLowerCase()
    if (!ORCH_ALLOWED_DONE_STATUSES.includes(rawStatus)) {
      throw new OrchestrationError(
        'INVALID_DISPATCH_STATUS',
        `回执 status 仅支持 ${ORCH_ALLOWED_DONE_STATUSES.join(' / ')}，收到：${status}`,
        { receivedStatus: status },
      )
    }
    const finalStatus = rawStatus
    const fileList = (Array.isArray(files) ? files : String(files || '').split(','))
      .map((f) => String(f).trim())
      .filter(Boolean)
    const cleanSummary = String(summary || '').trim()

    const committed = this.#inTx(() => {
      const dispatch = this.store.getOrchDispatch(dispatchId)
      // 回执权威校验（防旧重试覆盖）：必须存在、属于该 task、且仍处于 running
      if (!dispatch || dispatch.taskId !== taskId || dispatch.status !== 'running') {
        throw new OrchestrationError(
          'STALE_OR_INVALID_DISPATCH',
          `回执被拒：dispatch=${dispatchId} 与 task=${taskId} 不匹配或已处于终态（当前 ${dispatch ? dispatch.status : 'missing'}）`,
          { taskId, dispatchId, currentStatus: dispatch ? dispatch.status : null },
        )
      }
      const task = this.store.getOrchTask(taskId)
      if (!task) throw new OrchestrationError('TASK_NOT_FOUND', `任务不存在：${taskId}`)

      this.store.updateOrchDispatch(dispatchId, {
        status: finalStatus,
        finishedAt: new Date().toISOString(),
      })

      let nextTask = null
      let blocked = false
      if (finalStatus === 'done') {
        nextTask = this.store.updateOrchTask(taskId, {
          status: 'completed',
          resultSummary: cleanSummary,
          resultFiles: fileList,
        })
      } else {
        const reworkCount = task.reworkCount + 1
        const maxRework = task.maxRework || ORCH_DEFAULT_MAX_REWORK
        blocked = reworkCount >= maxRework
        nextTask = this.store.updateOrchTask(taskId, {
          status: blocked ? 'blocked' : 'failed',
          reworkCount,
          resultSummary: cleanSummary,
          resultFiles: fileList,
        })
      }

      const payload = {
        runId: dispatch.runId,
        taskId,
        dispatchId,
        toAgent: dispatch.toAgent,
        toSessionId: dispatch.toSessionId,
        summary: cleanSummary,
        files: fileList,
        status: finalStatus,
        taskStatus: nextTask.status,
        reworkCount: nextTask.reworkCount,
        maxRework: nextTask.maxRework,
      }

      // 邮箱回执：完工/失败都回到主会话（失败用于驱动返工决策）
      const receiptMsg = this.store.postOrchMessage({
        runId: dispatch.runId,
        taskId,
        dispatchId,
        fromSessionId: dispatch.toSessionId || null,
        toSessionId: dispatch.fromSessionId,
        kind: 'worker_done',
        payload,
      })

      // 3 轮返工熔断：升级为主会话人工介入
      if (blocked) {
        this.store.postOrchMessage({
          runId: dispatch.runId,
          taskId,
          dispatchId,
          fromSessionId: dispatch.toSessionId || null,
          toSessionId: dispatch.fromSessionId,
          kind: 'escalation',
          payload: {
            ...payload,
            reason: 'rework_exhausted',
            message: `任务「${task.title}」连续失败 ${nextTask.reworkCount} 轮（上限 ${nextTask.maxRework}），已熔断为 blocked，等待人工介入`,
          },
        })
      }

      // 轻量结构化 traceMeta 回执（不写大块冗余正文，避免主会话上下文膨胀）
      if (this.store.getSession(dispatch.fromSessionId)) {
        const icon = finalStatus === 'done' ? '↩' : blocked ? '⛔' : '⚠️'
        this.store.addMessage({
          sessionId: dispatch.fromSessionId,
          role: 'system',
          who: `Orch · ${dispatch.toAgent}`,
          content: `${icon} ${dispatch.toAgent} ${finalStatus === 'done' ? '已完工' : blocked ? '返工熔断已升级' : '本轮失败'}：${cleanSummary.slice(0, 160) || '(无结论)'}`,
          traceMeta: `orch.worker_done · run=${dispatch.runId} · task=${taskId} · dispatch=${dispatchId} · status=${finalStatus} · files=${fileList.length}`,
        })
      }

      const run = this.#refreshRunStatus(dispatch.runId)
      return { dispatch, nextTask, blocked, payload, receiptMsg, run }
    })

    const { dispatch, nextTask, blocked, payload, receiptMsg, run } = committed
    if (blocked) {
      this.#emit('orch.escalation', { ...payload, reason: 'rework_exhausted' })
    }
    if (finalStatus === 'done') {
      this.#emit('orch.worker_done', payload)
    } else {
      this.#emit('orch.worker_failed', payload)
    }

    // 自动唤醒主窗口
    await this.#wake({
      sessionId: dispatch.fromSessionId,
      runId: dispatch.runId,
      taskId,
      dispatchId,
      messageId: receiptMsg?.id || null,
      message: { ...payload, kind: 'worker_done' },
      task: nextTask,
      run,
    })

    return { ok: true, run, task: nextTask, dispatch: this.store.getOrchDispatch(dispatchId), blocked }
  }

  // 返工重派（同一 task 新 dispatch，不计入嵌套深度，累计 rework_count 直至熔断）
  async reworkTask({ taskId, note = '', spec = null } = {}) {
    if (!taskId) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 taskId')
    const dispatchId = shortId('dsp')

    const committed = this.#inTx(() => {
      const task = this.store.getOrchTask(taskId)
      if (!task) throw new OrchestrationError('TASK_NOT_FOUND', `任务不存在：${taskId}`)
      if (task.status === 'blocked' || task.reworkCount >= task.maxRework) {
        throw new OrchestrationError(
          'TASK_BLOCKED',
          `任务 ${taskId} 已达返工上限（${task.reworkCount}/${task.maxRework}），必须先人工介入`,
        )
      }
      const previous = this.store
        .listOrchDispatches({ taskId })
        .filter((d) => d.status !== 'cancelled')
        .pop()
      if (!previous) throw new OrchestrationError('DISPATCH_NOT_FOUND', '该任务没有可返工的历史派单')
      if (previous.writeScope !== 'read-only') {
        this.#checkWriteAdmission(previous.workspaceId, previous.writeScope)
      }

      const nextSpec = String(spec || task.spec).trim()
      const preamble = this.buildPreamble({
        runId: task.runId,
        taskId: task.id,
        dispatchId,
        title: `返工 · ${task.title}`,
        spec: note ? `${nextSpec}\n\n返工说明：${note}` : nextSpec,
        writeScope: previous.writeScope,
        permission: previous.permission,
        toAgent: previous.toAgent,
        parentTaskId: task.parentTaskId,
        depth: task.depth,
      })

      const dispatch = this.store.createOrchDispatch({
        id: dispatchId,
        runId: task.runId,
        taskId: task.id,
        fromSessionId: previous.fromSessionId,
        toAgent: previous.toAgent,
        toModel: previous.toModel,
        toSessionId: previous.toSessionId || null,
        workspaceId: previous.workspaceId,
        writeScope: previous.writeScope,
        permission: previous.permission,
        status: 'running',
      })
      const nextTask = this.store.updateOrchTask(task.id, { status: 'dispatched' })
      this.store.updateOrchRun(task.runId, { status: 'active' })
      this.store.postOrchMessage({
        runId: task.runId,
        taskId: task.id,
        dispatchId,
        fromSessionId: previous.fromSessionId,
        toSessionId: previous.toSessionId || `agent:${previous.toAgent}`,
        kind: 'dispatch',
        payload: {
          runId: task.runId,
          taskId: task.id,
          dispatchId,
          toAgent: previous.toAgent,
          rework: true,
          reworkCount: task.reworkCount,
          note: String(note || ''),
          preamble,
        },
      })
      return { task, previous, nextSpec, preamble, dispatch, nextTask }
    })

    let { dispatch } = committed
    const { task, previous, nextSpec, preamble, nextTask } = committed

    // 无论历史派单是否已有 toSessionId，返工都必须真正触发子执行器（复用旧会话或新建会话）
    if (this.dispatchChild) {
      let toSessionId = previous.toSessionId || null
      try {
        const child = await this.dispatchChild({
          runId: task.runId,
          taskId: task.id,
          dispatchId,
          workspaceId: previous.workspaceId,
          fromSessionId: previous.fromSessionId,
          toAgent: previous.toAgent,
          toModel: previous.toModel,
          title: `返工 · ${task.title}`,
          prompt: preamble,
          spec: nextSpec,
          writeScope: previous.writeScope,
          permission: previous.permission,
          depth: task.depth,
          reuseSessionId: previous.toSessionId || null,
          rework: true,
          note: String(note || ''),
        })
        toSessionId = (child && (child.sessionId || child.session?.id)) || toSessionId
      } catch (err) {
        this.store.updateOrchDispatch(dispatchId, {
          status: 'failed',
          finishedAt: new Date().toISOString(),
        })
        this.store.updateOrchTask(task.id, {
          status: 'failed',
          resultSummary: `返工子会话派发失败：${String((err && err.message) || err)}`,
        })
        this.#refreshRunStatus(task.runId)
        throw new OrchestrationError(
          'ORCH_CHILD_DISPATCH_FAILED',
          `返工子会话派发失败：${String((err && err.message) || err)}`,
        )
      }
      if (toSessionId && toSessionId !== dispatch.toSessionId) {
        dispatch = this.store.updateOrchDispatch(dispatchId, { toSessionId }) || dispatch
        if (this.store.db) {
          this.store.db
            .prepare("UPDATE orch_messages SET to_session_id = ? WHERE dispatch_id = ? AND kind = 'dispatch'")
            .run(String(toSessionId), String(dispatchId))
        }
      }
    }

    this.#emit('orch.rework', { runId: task.runId, taskId: task.id, dispatchId, reworkCount: task.reworkCount })
    return { ok: true, task: nextTask, dispatch, preamble }
  }

  // 非阻塞提问：唤醒主窗口，任务保持 running
  async requestQuestion({ taskId, dispatchId, question, detail = '', sessionId = null } = {}) {
    const { task, dispatch } = this.#requireLiveDispatch({ taskId, dispatchId })
    const text = String(question || '').trim()
    if (!text) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 question')
    const msg = this.store.postOrchMessage({
      runId: dispatch.runId,
      taskId,
      dispatchId,
      fromSessionId: dispatch.toSessionId || sessionId || null,
      toSessionId: dispatch.fromSessionId,
      kind: 'question',
      payload: {
        runId: dispatch.runId,
        taskId,
        dispatchId,
        toAgent: dispatch.toAgent,
        question: text,
        detail: String(detail || ''),
        blocking: false,
      },
    })
    this.#emit('orch.question', { runId: dispatch.runId, taskId, dispatchId, question: text })
    await this.#wake({
      sessionId: dispatch.fromSessionId,
      runId: dispatch.runId,
      taskId,
      dispatchId,
      message: { kind: 'question', question: text, blocking: false },
      task,
    })
    return { ok: true, message: msg, task, dispatch }
  }

  async requestGate({ taskId, dispatchId, sessionId = null, workspaceId = null, agent = null, question, detail = '' } = {}) {
    const text = String(question || '').trim()
    if (!text) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 question')
    const dispatch = this.store.getOrchDispatch(dispatchId)
    if (!dispatch || dispatch.taskId !== taskId) {
      throw new OrchestrationError('STALE_OR_INVALID_DISPATCH', `门禁被拒：dispatch=${dispatchId} 与 task=${taskId} 不匹配`)
    }
    if (dispatch.status !== 'running') {
      throw new OrchestrationError('STALE_OR_INVALID_DISPATCH', `门禁被拒：派单已处于 ${dispatch.status} 状态`)
    }
    const task = this.store.getOrchTask(taskId)
    if (!task) throw new OrchestrationError('TASK_NOT_FOUND', `任务不存在：${taskId}`)

    // approvals.session_id 有外键约束：回退到子会话/主会话，均不存在则显式报错
    const candidates = [sessionId, dispatch.toSessionId, dispatch.fromSessionId].filter(Boolean)
    const gateSessionId = candidates.find((sid) => this.store.getSession(sid)) || null
    if (!gateSessionId) {
      throw new OrchestrationError(
        'ORCH_SESSION_NOT_FOUND',
        '无法定位 DecisionGate 归属会话（sessionId / 子会话 / 主会话均不存在）',
      )
    }

    const approval = this.store.createApproval({
      sessionId: gateSessionId,
      workspaceId: workspaceId || dispatch.workspaceId,
      agent: agent || dispatch.toAgent,
      kind: 'decision_gate',
      title: text.slice(0, 120),
      detail: String(detail || text),
    })

    const nextTask = this.store.updateOrchTask(taskId, { status: 'blocked' })
    const nextDispatch = this.store.updateOrchDispatch(dispatchId, { status: 'blocked' })
    const msg = this.store.postOrchMessage({
      runId: dispatch.runId,
      taskId,
      dispatchId,
      fromSessionId: dispatch.toSessionId || gateSessionId,
      toSessionId: dispatch.fromSessionId,
      kind: 'question',
      payload: {
        runId: dispatch.runId,
        taskId,
        dispatchId,
        approvalId: approval.id,
        toAgent: dispatch.toAgent,
        question: text,
        detail: String(detail || ''),
        blocking: true,
        gate: true,
      },
    })
    this.#emit('orch.gate_requested', {
      runId: dispatch.runId,
      taskId,
      dispatchId,
      approvalId: approval.id,
      question: text,
      agent: agent || dispatch.toAgent,
    })
    await this.#wake({
      sessionId: dispatch.fromSessionId,
      runId: dispatch.runId,
      taskId,
      dispatchId,
      message: { kind: 'question', approvalId: approval.id, question: text, blocking: true },
      task: nextTask,
    })
    return { ok: true, approval, task: nextTask, dispatch: nextDispatch, message: msg }
  }

  async resolveGate({ approvalId, decision, reason = '' } = {}) {
    if (!approvalId) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 approvalId')
    const raw = String(decision || '').trim().toLowerCase()
    const normalized =
      raw === 'approve' || raw === 'approved' ? 'approve' : raw === 'reject' || raw === 'rejected' ? 'reject' : null
    if (!normalized) throw new OrchestrationError('MISSING_REQUIRED_FIELD', 'decision 必须为 approve / reject')
    if (normalized === 'reject' && [...String(reason || '').trim()].length < 4) {
      throw new OrchestrationError('MISSING_REQUIRED_FIELD', '拒绝决策必须填写至少 4 个字的理由')
    }

    const committed = this.#inTx(() => {
      const approval = this.store.getApproval(approvalId)
      if (!approval) throw new OrchestrationError('GATE_NOT_FOUND', `DecisionGate 不存在：${approvalId}`)
      if (approval.kind !== 'decision_gate') {
        throw new OrchestrationError(
          'NOT_A_DECISION_GATE',
          `审批单 ${approvalId} 不是 decision_gate（kind=${approval.kind}）`,
        )
      }
      // 首次决议锁定：已决再决直接拒绝，防止并发冲突覆盖
      if (approval.status !== 'pending') {
        throw new OrchestrationError('GATE_ALREADY_RESOLVED', `DecisionGate ${approvalId} 已决议（${approval.status}），拒绝重复决议`, {
          approvalId,
          currentStatus: approval.status,
        })
      }

      const gateMsg = this.store.findOrchGateMessage(approvalId)
      if (!gateMsg) {
        const decided = this.store.decideApproval(approvalId, {
          decision: normalized,
          reason: String(reason || '').trim() || (normalized === 'approve' ? '人工放行' : '人工驳回'),
        })
        return { orphaned: true, approval: decided }
      }
      const { taskId, dispatchId, runId } = gateMsg
      const dispatch = this.store.getOrchDispatch(dispatchId)
      if (!dispatch) throw new OrchestrationError('DISPATCH_NOT_FOUND', `派单不存在：${dispatchId}`)
      const currentRun = this.store.getOrchRun(runId)
      const currentTask = this.store.getOrchTask(taskId)
      // G1：Run/Task 已取消或派单不再处于 blocked 时，严禁通过审批复活已取消任务
      if (
        !currentRun ||
        currentRun.status === 'cancelled' ||
        (currentTask && currentTask.status === 'cancelled') ||
        dispatch.status !== 'blocked'
      ) {
        throw new OrchestrationError(
          'STALE_OR_INVALID_DISPATCH',
          `门禁已失效：派单 ${dispatchId} 当前为 ${dispatch.status}（run=${currentRun ? currentRun.status : 'missing'}），拒绝复活`,
          { approvalId, taskId, dispatchId, runId, dispatchStatus: dispatch.status },
        )
      }
      // W3：写作用域门禁放行前必须重验写租约与活跃写会话，避免并发双写
      if (normalized === 'approve' && dispatch.writeScope !== 'read-only') {
        this.#checkWriteAdmission(dispatch.workspaceId, dispatch.writeScope, {
          excludeDispatchId: dispatchId,
          excludeSessionId: dispatch.toSessionId || null,
        })
      }

      const decided = this.store.decideApproval(approvalId, {
        decision: normalized,
        reason: String(reason || '').trim() || (normalized === 'approve' ? '人工放行' : '人工驳回'),
      })

      if (normalized === 'approve') {
        const task = this.store.updateOrchTask(taskId, { status: 'running' })
        const nextDispatch = this.store.updateOrchDispatch(dispatchId, { status: 'running' })
        const payload = {
          runId,
          taskId,
          dispatchId,
          approvalId,
          decision: 'approved',
          reason: String(reason || '').trim() || '人工放行',
        }
        this.store.postOrchMessage({
          runId,
          taskId,
          dispatchId,
          fromSessionId: dispatch.fromSessionId,
          toSessionId: dispatch.toSessionId || `agent:${dispatch.toAgent}`,
          kind: 'gate_resolved',
          payload,
        })
        return { orphaned: false, approved: true, decided, task, dispatch, nextDispatch, payload, runId, taskId, dispatchId }
      }

      const task = this.store.updateOrchTask(taskId, { status: 'failed' })
      const nextDispatch = this.store.updateOrchDispatch(dispatchId, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
      })
      const payload = {
        runId,
        taskId,
        dispatchId,
        approvalId,
        decision: 'rejected',
        reason: String(reason || '').trim() || '人工驳回',
      }
      this.store.postOrchMessage({
        runId,
        taskId,
        dispatchId,
        fromSessionId: dispatch.fromSessionId,
        toSessionId: dispatch.toSessionId || `agent:${dispatch.toAgent}`,
        kind: 'gate_resolved',
        payload,
      })
      this.store.postOrchMessage({
        runId,
        taskId,
        dispatchId,
        fromSessionId: dispatch.toSessionId || null,
        toSessionId: dispatch.fromSessionId,
        kind: 'gate_resolved',
        payload: { ...payload, notify: 'main' },
      })
      this.#refreshRunStatus(runId)
      return { orphaned: false, approved: false, decided, task, dispatch, nextDispatch, payload, runId, taskId, dispatchId }
    })

    if (committed.orphaned) {
      return { ok: true, approval: committed.approval, task: null, dispatch: null, orphaned: true }
    }
    const { approved, decided, task, dispatch, nextDispatch, payload, runId, taskId, dispatchId } = committed
    this.#emit('orch.gate_resolved', payload)
    if (approved) {
      if (dispatch.toSessionId) {
        await this.#wake({
          sessionId: dispatch.toSessionId,
          runId,
          taskId,
          dispatchId,
          message: { kind: 'gate_resolved', ...payload },
          task,
          dispatch: nextDispatch,
        })
      }
      return { ok: true, approval: decided, task, dispatch: nextDispatch }
    }
    await this.#wake({
      sessionId: dispatch.fromSessionId,
      runId,
      taskId,
      dispatchId,
      message: { kind: 'gate_resolved', ...payload },
      task,
      dispatch: nextDispatch,
    })
    return { ok: true, approval: decided, task, dispatch: nextDispatch }
  }

  async cancelRunOrTask({ runId = null, taskId = null } = {}) {
    if (!runId && !taskId) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 runId 或 taskId')
    let run = null
    if (runId) {
      run = this.store.getOrchRun(runId)
      if (!run) throw new OrchestrationError('RUN_NOT_FOUND', `协同 Run 不存在：${runId}`)
    }
    const rootTask = taskId ? this.store.getOrchTask(taskId) : null
    if (taskId && !rootTask) throw new OrchestrationError('TASK_NOT_FOUND', `任务不存在：${taskId}`)
    const effectiveRunId = run ? run.id : rootTask.runId
    if (!run) run = this.store.getOrchRun(effectiveRunId)

    const allTasks = this.store.listOrchTasks(effectiveRunId)
    const targets = new Set()
    if (rootTask) {
      targets.add(rootTask.id)
      // 递归收集全部 parent_task_id 后代
      let grew = true
      while (grew) {
        grew = false
        for (const t of allTasks) {
          if (t.parentTaskId && targets.has(t.parentTaskId) && !targets.has(t.id)) {
            targets.add(t.id)
            grew = true
          }
        }
      }
    } else {
      for (const t of allTasks) targets.add(t.id)
    }

    const cancelledTasks = []
    const cancelledDispatches = []
    for (const t of allTasks) {
      if (!targets.has(t.id)) continue
      if (t.status !== 'completed' && t.status !== 'cancelled') {
        cancelledTasks.push(this.store.updateOrchTask(t.id, { status: 'cancelled' }))
      }
      for (const d of this.store.listOrchDispatches({ taskId: t.id })) {
        if (!ACTIVE_DISPATCH.has(d.status)) continue
        cancelledDispatches.push(
          this.store.updateOrchDispatch(d.id, { status: 'cancelled', finishedAt: new Date().toISOString() }),
        )
        // 释放子进程：runtime 在线时中断对应子会话
        if (this.runtime && d.toSessionId && typeof this.runtime.abort === 'function') {
          try {
            await this.runtime.abort(d.toSessionId)
          } catch {
            /* 子进程可能已自然退出 */
          }
        }
      }
    }

    // G1：级联取消关联的 pending DecisionGate，彻底阻止旧审批复活已取消任务
    if (typeof this.store.cancelPendingOrchApprovals === 'function') {
      this.store.cancelPendingOrchApprovals({
        runId: effectiveRunId,
        taskIds: [...targets],
        dispatchIds: cancelledDispatches.map((d) => d.id),
        reason: 'run_or_task_cancelled',
      })
    }

    const remaining = this.store.listOrchTasks(effectiveRunId)
    const activeLeft = remaining.some((t) => !TERMINAL.has(t.status))
    let nextRun = this.store.getOrchRun(effectiveRunId)
    if (!taskId || !activeLeft) {
      nextRun = this.store.updateOrchRun(effectiveRunId, { status: 'cancelled' })
    }
    this.#emit('orch.cancelled', {
      runId: effectiveRunId,
      taskId: taskId || null,
      cancelledTaskIds: cancelledTasks.map((t) => t.id),
      cancelledDispatchIds: cancelledDispatches.map((d) => d.id),
    })
    return { ok: true, run: nextRun || run, cancelledTasks, cancelledDispatches }
  }

  // L1/L2：子会话崩溃或无回执退出时收敛其仍处于 queued/running 的派单，保留 blocked（等待人工门禁）
  settleChildSessionExit(sessionId, { failed = false, reason = '' } = {}) {
    if (!sessionId) return []
    const pending = this.store
      .listOrchDispatches({})
      .filter((d) => d.toSessionId === sessionId && (d.status === 'running' || d.status === 'queued'))
    if (pending.length === 0) return []

    const settled = []
    for (const d of pending) {
      const cleanReason =
        String(reason || '').trim() || (failed ? '子会话异常退出' : '子会话已退出但未提交完工回执')
      const summary = failed
        ? `子会话执行异常退出：${cleanReason}`
        : `子会话已退出但未提交完工/门禁回执（${cleanReason}）`

      const item = this.#inTx(() => {
        const cur = this.store.getOrchDispatch(d.id)
        if (!cur || (cur.status !== 'running' && cur.status !== 'queued')) return null
        const task = this.store.getOrchTask(cur.taskId)
        if (!task) return null

        this.store.updateOrchDispatch(cur.id, {
          status: 'failed',
          finishedAt: new Date().toISOString(),
        })
        const reworkCount = task.reworkCount + 1
        const maxRework = task.maxRework || ORCH_DEFAULT_MAX_REWORK
        const blocked = reworkCount >= maxRework
        const nextTask = this.store.updateOrchTask(task.id, {
          status: blocked ? 'blocked' : 'failed',
          reworkCount,
          resultSummary: summary,
        })
        const payload = {
          runId: cur.runId,
          taskId: cur.taskId,
          dispatchId: cur.id,
          toAgent: cur.toAgent,
          toSessionId: cur.toSessionId,
          summary,
          files: [],
          status: 'failed',
          taskStatus: nextTask.status,
          reworkCount: nextTask.reworkCount,
          maxRework: nextTask.maxRework,
          exitReason: cleanReason,
        }
        const receiptMsg = this.store.postOrchMessage({
          runId: cur.runId,
          taskId: cur.taskId,
          dispatchId: cur.id,
          fromSessionId: cur.toSessionId || null,
          toSessionId: cur.fromSessionId,
          kind: 'worker_done',
          payload,
        })
        if (blocked) {
          this.store.postOrchMessage({
            runId: cur.runId,
            taskId: cur.taskId,
            dispatchId: cur.id,
            fromSessionId: cur.toSessionId || null,
            toSessionId: cur.fromSessionId,
            kind: 'escalation',
            payload: {
              ...payload,
              reason: 'rework_exhausted',
              message: `任务「${task.title}」连续失败 ${nextTask.reworkCount} 轮（上限 ${nextTask.maxRework}），已熔断为 blocked，等待人工介入`,
            },
          })
        }
        if (this.store.getSession(cur.fromSessionId)) {
          this.store.addMessage({
            sessionId: cur.fromSessionId,
            role: 'system',
            who: `Orch · ${cur.toAgent}`,
            content: `${blocked ? '⛔' : '⚠️'} ${cur.toAgent} ${blocked ? '返工熔断已升级' : '执行失败'}：${summary.slice(0, 160)}`,
            traceMeta: `orch.worker_failed · run=${cur.runId} · task=${cur.taskId} · dispatch=${cur.id} · reason=${cleanReason.slice(0, 60)}`,
          })
        }
        const run = this.#refreshRunStatus(cur.runId)
        return { dispatch: cur, nextTask, blocked, payload, receiptMsg, run }
      })

      if (!item) continue
      settled.push(item)
      if (item.blocked) {
        this.#emit('orch.escalation', { ...item.payload, reason: 'rework_exhausted' })
      }
      this.#emit('orch.worker_failed', item.payload)
      this.#wake({
        sessionId: item.dispatch.fromSessionId,
        runId: item.dispatch.runId,
        taskId: item.dispatch.taskId,
        dispatchId: item.dispatch.id,
        messageId: item.receiptMsg?.id || null,
        message: { ...item.payload, kind: 'worker_done' },
        task: item.nextTask,
        run: item.run,
      }).catch(() => {})
    }
    return settled
  }

  #requireLiveDispatch({ taskId, dispatchId }) {
    if (!taskId || !dispatchId) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 taskId / dispatchId')
    const dispatch = this.store.getOrchDispatch(dispatchId)
    if (!dispatch || dispatch.taskId !== taskId) {
      throw new OrchestrationError('STALE_OR_INVALID_DISPATCH', `派单 ${dispatchId} 与任务 ${taskId} 不匹配`)
    }
    if (dispatch.status !== 'running') {
      throw new OrchestrationError('STALE_OR_INVALID_DISPATCH', `派单已处于 ${dispatch.status} 状态，拒绝重复操作`)
    }
    const task = this.store.getOrchTask(taskId)
    if (!task) throw new OrchestrationError('TASK_NOT_FOUND', `任务不存在：${taskId}`)
    return { task, dispatch }
  }

  // 前端契约：项目下协同 Run 及其 tasks / dispatches 一次性返回（单行内联派单条渲染）
  listRuns(workspaceId = null) {
    return this.store.listOrchRuns(workspaceId).map((run) => ({
      ...run,
      tasks: this.store.listOrchTasks(run.id),
      dispatches: this.store.listOrchDispatches({ runId: run.id }),
    }))
  }

  getInbox(sessionId, { unreadOnly = false } = {}) {
    if (!sessionId) throw new OrchestrationError('MISSING_REQUIRED_FIELD', '缺少 sessionId')
    return this.store.listOrchInbox(sessionId, { unreadOnly })
  }
}
