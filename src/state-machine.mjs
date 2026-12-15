// 会话权威状态机（拆借自 AionUi crates/aionui-session + Orca dispatchId 权威）
// 原则：只有 4 个顶层状态；无 I/O、无墙钟自动超时；按钮可用性只挂能力位，不挂声明。

export const SESSION_PHASES = Object.freeze({
  STARTING: 'starting',
  RUNNING: 'running',
  ERROR: 'error',
  IDLE: 'idle',
})

export const ADMISSION = Object.freeze({
  STARTED: 'started',
  QUEUED: 'queued',
  NO_TURN: 'noturn',
})

export function createInitialSessionState(now = Date.now()) {
  return {
    phase: SESSION_PHASES.IDLE,
    epoch: 0,
    turnGen: 0,
    dispatchId: null,
    sinceEpoch: now,
    sawSubstantiveOutput: false,
    terminalResultSeen: false,
    requiresAction: {
      approval: 0,
      auth: 0,
      question: 0,
    },
    subagents: 0,
    errorReason: null,
  }
}

export function isRequiresAction(state) {
  const r = (state && state.requiresAction) || {}
  return (Number(r.approval) || 0) + (Number(r.auth) || 0) + (Number(r.question) || 0) > 0
}

// 三个派生判定：前端按钮可用性的唯一真相源（修复 AionUi MX-QUEUE-3 与 CR-15 同类缺陷）
export function canSendMessage(state) {
  return Boolean(state && state.phase === SESSION_PHASES.IDLE)
}

export function canQueueMessage(state, acceptsProactiveInput = true) {
  return Boolean(
    acceptsProactiveInput &&
      state &&
      state.phase === SESSION_PHASES.RUNNING &&
      !isRequiresAction(state),
  )
}

export function canCancel(state) {
  return Boolean(
    state &&
      (state.phase === SESSION_PHASES.STARTING || state.phase === SESSION_PHASES.RUNNING),
  )
}

export function capabilitiesFor(
  state,
  { acceptsProactiveInput = true, nativeSteer = false, interactivePermission = false } = {},
) {
  const canQueue = canQueueMessage(state, acceptsProactiveInput)
  const cancelable = canCancel(state)
  return {
    canSend: canSendMessage(state),
    canQueue,
    canSteer: canQueue,
    nativeSteer: Boolean(canQueue && nativeSteer),
    cancelAndRedirect: Boolean(cancelable && !nativeSteer && !isRequiresAction(state)),
    interactivePermission: Boolean(interactivePermission),
    canCancel: cancelable,
    needsAction: isRequiresAction(state),
  }
}

// 纯函数归约器：仅在外部相位变化时吐出 transition，内部累加器变化静默更新
export function reduceSessionEvent(prev, event) {
  const next = {
    ...prev,
    requiresAction: { ...(prev.requiresAction || { approval: 0, auth: 0, question: 0 }) },
  }
  const prevPhase = prev.phase
  const type = event && event.type

  switch (type) {
    case 'TURN_STARTED': {
      next.phase = SESSION_PHASES.STARTING
      next.turnGen = (prev.turnGen || 0) + 1
      next.dispatchId = event.dispatchId || `dsp-${Date.now().toString(36)}-${next.turnGen}`
      next.sinceEpoch = event.at || Date.now()
      next.sawSubstantiveOutput = false
      next.terminalResultSeen = false
      next.errorReason = null
      break
    }
    case 'FIRST_FRAME':
    case 'TRACE_STEP': {
      if (prev.phase === SESSION_PHASES.STARTING || prev.phase === SESSION_PHASES.RUNNING) {
        next.phase = SESSION_PHASES.RUNNING
        if (event.substantive) next.sawSubstantiveOutput = true
      }
      break
    }
    case 'REQUIRE_ACTION': {
      const kind = ['approval', 'auth', 'question'].includes(event.kind) ? event.kind : 'approval'
      next.phase = SESSION_PHASES.RUNNING
      next.requiresAction[kind] = (next.requiresAction[kind] || 0) + 1
      break
    }
    case 'RESOLVE_ACTION': {
      const kind = ['approval', 'auth', 'question'].includes(event.kind) ? event.kind : 'approval'
      next.requiresAction[kind] = Math.max(0, (next.requiresAction[kind] || 0) - 1)
      break
    }
    case 'TURN_COMPLETED': {
      // Orca 机制：若携带 dispatchId，必须与当前 dispatchId 匹配，防多源回执错配
      if (event.dispatchId && prev.dispatchId && event.dispatchId !== prev.dispatchId) {
        return { state: prev, transition: null, ignored: 'dispatchId_mismatch' }
      }
      next.phase = SESSION_PHASES.IDLE
      next.terminalResultSeen = true
      next.requiresAction = { approval: 0, auth: 0, question: 0 }
      next.errorReason = null
      break
    }
    case 'TURN_CANCELLED': {
      if (!canCancel(prev)) return { state: prev, transition: null, ignored: 'not_cancellable' }
      next.phase = SESSION_PHASES.IDLE
      next.requiresAction = { approval: 0, auth: 0, question: 0 }
      break
    }
    case 'TURN_FAILED': {
      next.phase = SESSION_PHASES.ERROR
      next.errorReason = String(event.reason || '执行异常中断')
      next.requiresAction = { approval: 0, auth: 0, question: 0 }
      break
    }
    case 'RESET_TO_IDLE': {
      next.phase = SESSION_PHASES.IDLE
      next.errorReason = null
      next.requiresAction = { approval: 0, auth: 0, question: 0 }
      break
    }
    default:
      return { state: prev, transition: null }
  }

  let transition = null
  if (next.phase !== prevPhase) {
    next.epoch = (prev.epoch || 0) + 1
    transition = { from: prevPhase, to: next.phase, epoch: next.epoch, turnGen: next.turnGen }
  }
  return { state: next, transition }
}

// 三态准入回执计算（发消息绝不模糊：立刻开跑 / 入队 / 折进当前回合 / 明确拒绝）
export function computeCommandAdmission(
  state,
  { mode = 'auto', acceptsProactiveInput = true, nativeSteer = false } = {},
) {
  if (state.phase === SESSION_PHASES.IDLE || state.phase === SESSION_PHASES.ERROR) {
    return { accepted: true, admission: ADMISSION.STARTED, turnGen: (state.turnGen || 0) + 1 }
  }
  if (isRequiresAction(state)) {
    return {
      accepted: false,
      code: 'requires_action',
      error: '当前会话正在等待人工审批/确认，请先处理置顶决策卡',
    }
  }
  if (!acceptsProactiveInput) {
    return {
      accepted: false,
      code: 'proactive_unsupported',
      error: '该执行器不支持运行中注入，请等待当前回合结束或新开并行会话',
    }
  }
  if (mode === 'steer') {
    return {
      accepted: true,
      admission: ADMISSION.NO_TURN,
      steerStrategy: nativeSteer ? 'native_steer' : 'cancel_and_redirect',
      turnGen: state.turnGen || 1,
    }
  }
  return { accepted: true, admission: ADMISSION.QUEUED, turnGen: state.turnGen || 1 }
}
