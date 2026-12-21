// Node 原生零依赖流式 ACP stdio 客户端（支持实时 chunk/tool_call 与 L1 真挂起 session/request_permission 拦截）
import { spawn } from 'node:child_process'

const AUTH_ERROR_RE = /login|sign.?in|登录|authenticat|unauthori[sz]ed|api.?key|not logged in/i

function mapToolOp(kind, title = '') {
  const s = `${kind || ''} ${title || ''}`.toLowerCase()
  if (/write|edit|delete|remove|patch|create|save/.test(s)) return 'WRITE'
  if (/exec|bash|shell|terminal|command|run/.test(s)) return 'EXEC'
  return 'READ'
}

export function isRiskyToolCall(toolCall = {}, accessMode = 'read') {
  const kind = String(toolCall.kind || '').toLowerCase()
  const title = String(toolCall.title || '').toLowerCase()
  const raw = `${kind} ${title}`
  // 只读会话下，任何写/执行/删除都必须挂起审批
  if (accessMode !== 'write') {
    if (/write|edit|delete|remove|patch|create|exec|bash|shell|terminal|command|run|send|post|push/.test(raw)) {
      return true
    }
    return false
  }
  // 写会话下，破坏性删除或外部发送/推送仍触发审批
  if (/delete|remove|rm\s+-rf|drop\s+table|public.?send|git\s+push|deploy|publish/.test(raw)) {
    return true
  }
  return false
}

export function resolveAcpModelOption(configOptions = [], requestedModel = null) {
  const modelOpt = (Array.isArray(configOptions) ? configOptions : []).find(
    (o) => o && (o.id === 'model' || o.category === 'model'),
  )
  if (!modelOpt) return null
  const avail = []
  for (const g of Array.isArray(modelOpt.options) ? modelOpt.options : []) {
    if (g && Array.isArray(g.options)) {
      for (const o of g.options) if (o && o.value !== undefined) avail.push(o.value)
    } else if (g && g.value !== undefined) {
      avail.push(g.value)
    }
  }
  const current = modelOpt.currentValue || null
  const rawReq = String(requestedModel || '').trim()
  if (!rawReq) {
    // 未指定时，按 DSH 默认首选优先级锁定：DeepSeek V4.1 Flash 0.11 倍率主力 > 混元 4 Flash 免费版备选 > 低倍率付费版
    const preferredOrder = [
      '["workbuddy","deepseek-v4.1-flash"]',
      '["workbuddy-global","deepseek-v4.1-flash"]',
      '["workbuddy","hy4flash-free"]',
      '["workbuddy-global","hy4flash-free"]',
      '["workbuddy","hy4flash"]',
      '["workbuddy-global","hy4flash"]',
    ]
    const freePref = preferredOrder.find((p) => avail.includes(p)) || null
    return {
      configId: modelOpt.id || 'model',
      value: freePref || current,
      current,
      changed: Boolean(freePref && freePref !== current),
    }
  }
  const normalizedTuple = rawReq.startsWith('[')
    ? rawReq
    : rawReq.includes('/')
      ? JSON.stringify(rawReq.split('/'))
      : null
  const matched =
    avail.find((v) => v === rawReq) ||
    (normalizedTuple ? avail.find((v) => v === normalizedTuple) : null) ||
    avail.find((v) => String(v).includes(rawReq)) ||
    null
  const chosen = matched || current
  return {
    configId: modelOpt.id || 'model',
    value: chosen,
    current,
    changed: Boolean(chosen && chosen !== current),
  }
}

export function runAcpTurn({
  command,
  args = [],
  cwd,
  env,
  prompt,
  model = null,
  resumeSid = null,
  turnTimeoutMs = 10 * 60 * 1000,
  setupOnlyTimeout = false,
  onSpawn,
  onStep,
  onPermissionRequest,
  killGroup,
  strictReceiptReview = null, // internal owned review only
  onNativeAccepted = null,
  onNativeDelivery = null,
}) {
  if(strictReceiptReview && (typeof prompt!=='string'||!prompt.trim())) {
    strictReceiptReview.onFailure?.({stage:'launcher',disposition:'not_sent'})
    return Promise.reject(new Error('RECEIPT_REVIEW_PROMPT_REQUIRED'))
  }
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const pgid = child.pid
    if (typeof onSpawn === 'function') onSpawn({ child, pid: child.pid, pgid })

    let rpcSeq = 0
    const pendingRpc = new Map() // id -> { resolve, reject, method }
    let stdoutBuf = ''
    let stderrText = '',reviewStderrTail='',reviewPolicyLines=[]
    let muteReplay = false
    let finished = false
    let sessionId = resumeSid || ''
    const answerParts = ['']
    let lastChunkEmitAt = 0,receiptPromptSent=false,receiptReviewStarted=false,receiptReply='',ownedNativeAck=false
    let observedModel=null
    let reviewStage="initialize", reviewMayHaveSent=false, reviewTerminal=false

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      try { child.stdin.end() } catch { /* ignore */ }
      if (typeof killGroup === 'function') killGroup(pgid, 'SIGTERM')
    }

    const failAll = (err) => {
      if (finished) return
      finished = true
      if(strictReceiptReview?.onFailure){
        try{strictReceiptReview.onFailure({stage:reviewStage,
          disposition:reviewTerminal?'provider_terminal':reviewMayHaveSent?'unknown':'not_sent',
          code:/^RECEIPT_REVIEW_[A-Z_]+$/.test(err?.message||'')?err.message:
            /ACP .*失败/.test(err?.message||'')?'ACP_PROVIDER_REJECTED':
            /鉴权/.test(err?.message||'')?'ACP_AUTHENTICATION_ERROR':
            /提前退出/.test(err?.message||'')?'ACP_PROCESS_EXITED':'ACP_CONNECTION_ERROR'})}catch{}
      }
      cleanup()
      for (const { reject: r } of pendingRpc.values()) r(err)
      pendingRpc.clear()
      reject(err)
    }

    const timer =
      turnTimeoutMs > 0
        ? setTimeout(() => {
            failAll(new Error(setupOnlyTimeout ? 'ACP 握手/会话初始化已超过既有时限；尚未发送任务' : `ACP 超时熔断（>${Math.round(turnTimeoutMs / 1000)}s），已清理进程组`))
          }, turnTimeoutMs)
        : null
    if (timer && typeof timer.unref === 'function') timer.unref()

    const sendRaw = (obj) => {
      if (finished || child.stdin.destroyed) return
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`)
      } catch (err) {
        failAll(err)
      }
    }

    const request = (method, params) =>
      new Promise((res, rej) => {
        if (finished) return rej(new Error('ACP session already closed'))
        const id = ++rpcSeq
        pendingRpc.set(id, { resolve: res, reject: rej, method })
        sendRaw({ id, method, params })
      })

    const handleIncoming = async (msg) => {
      const { method, params = {}, id } = msg

      if (method === 'session/update' && !muteReplay) {
        const update = params.update || {}
        const kind = update.sessionUpdate
        if(strictReceiptReview){
          if(params.sessionId!==sessionId||!receiptPromptSent)return
          if(kind==='tool_call'||kind==='tool_call_update')
            return failAll(new Error('RECEIPT_REVIEW_TOOL_NOT_ALLOWED'))
          if(['agent_message_chunk','agent_thought_chunk'].includes(kind)&&update.content?.type==='text'){
            const text=String(update.content.text||'')
            if(text.trim()&&!receiptReviewStarted){
              if(strictReceiptReview.onStarted(sessionId)!==true)return failAll(new Error('RECEIPT_REVIEW_ASSIGNMENT_EXPIRED'))
              receiptReviewStarted=true
            }
            // Native thought activity proves execution, but is never stored or displayed.
            if(kind==='agent_thought_chunk')return
            receiptReply+=text
            if(Buffer.byteLength(receiptReply)>16*1024)return failAll(new Error('RECEIPT_REVIEW_REPLY_TOO_LONG'))
          }
          return
        }
        if(onNativeAccepted&&(!receiptPromptSent||!sessionId||params.sessionId!==sessionId))return
        if(onNativeAccepted&&!ownedNativeAck&&(
           (kind==='tool_call'&&update.toolCallId)||
           (['agent_message_chunk','agent_thought_chunk'].includes(kind)&&update.content?.type==='text'&&
             typeof update.content.text==='string'&&update.content.text.trim()))){
          ownedNativeAck=true;onNativeAccepted({sid:sessionId})
        }
        if (kind === 'agent_message_chunk' && update.content && update.content.type === 'text') {
          const chunk = String(update.content.text || '')
          answerParts[answerParts.length - 1] += chunk
          const now = Date.now()
          if (typeof onStep === 'function' && chunk.trim() && now - lastChunkEmitAt >= 400) {
            lastChunkEmitAt = now
            onStep({
              op: 'THOUGHT',
              target: 'ACP 流式输出',
              detail: answerParts[answerParts.length - 1].slice(-260),
            })
          }
        } else if (kind === 'agent_thought_chunk' && update.content && update.content.text) {
          if (typeof onStep === 'function') {
            onStep({
              op: 'THOUGHT',
              target: 'ACP 思维链',
              detail: String(update.content.text).slice(0, 280),
            })
          }
        } else if (kind === 'tool_call') {
          answerParts.push('')
          if (typeof onStep === 'function') {
            onStep({
              op: mapToolOp(update.kind, update.title),
              target: String(update.title || update.kind || 'tool_call'),
              detail: JSON.stringify(update.rawInput || update.locations || {}).slice(0, 260),
            })
          }
        }
        return
      }

      if (method === 'session/request_permission' && id !== undefined) {
        if(strictReceiptReview){
          sendRaw({id,result:{outcome:{outcome:'cancelled'}}})
          return failAll(new Error('RECEIPT_REVIEW_PERMISSION_NOT_ALLOWED'))
        }
        const toolCall = params.toolCall || {}
        const options = Array.isArray(params.options) ? params.options : []
        const allowOpt =
          options.find((o) => o && o.kind === 'allow_once') ||
          options.find((o) => o && o.kind === 'allow_always') ||
          options[0]
        const rejectOpt =
          options.find((o) => o && o.kind === 'reject_once') ||
          options.find((o) => o && o.kind === 'reject_always') ||
          null

        let approved = true
        if (typeof onPermissionRequest === 'function') {
          try {
            const decision = await onPermissionRequest({ toolCall, options })
            approved = Boolean(decision && decision.approved)
          } catch {
            approved = false
          }
        }

        if (typeof onStep === 'function') {
          onStep({
            op: approved ? 'APPROVE' : 'DENY',
            target: String(toolCall.title || toolCall.kind || 'permission'),
            detail: approved ? '权限申请已放行' : '权限申请已被人工/策略拒绝',
          })
        }

        let outcome
        if (approved && allowOpt) {
          outcome = { outcome: 'selected', optionId: allowOpt.optionId }
        } else if (!approved && rejectOpt) {
          outcome = { outcome: 'selected', optionId: rejectOpt.optionId }
        } else {
          outcome = { outcome: 'cancelled' }
        }
        sendRaw({ id, result: { outcome } })
        return
      }

      if (method && id !== undefined) {
        sendRaw({ id, error: { code: -32601, message: 'Method not offered by Raya ACP client' } })
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8')
      const lines = stdoutBuf.split('\n')
      stdoutBuf = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let msg
        try { msg = JSON.parse(trimmed) } catch { continue }
        if (!msg || typeof msg !== 'object') continue

        if (msg.id !== undefined && !msg.method && pendingRpc.has(msg.id)) {
          const waiter = pendingRpc.get(msg.id)
          pendingRpc.delete(msg.id)
          if (msg.error) {
            const errMsg = typeof msg.error === 'string' ? msg.error : msg.error.message || JSON.stringify(msg.error)
            const needsLogin = (msg.error && msg.error.code === -32000) || AUTH_ERROR_RE.test(errMsg)
            waiter.reject(
              new Error(
                needsLogin
                  ? `需要登录鉴权（${waiter.method}）：${errMsg.slice(0, 300)}`
                  : `ACP ${waiter.method} 失败：${errMsg.slice(0, 300)}`,
              ),
            )
          } else {
            waiter.resolve(msg.result || {})
          }
        } else {
          handleIncoming(msg).catch(() => {})
        }
      }
    })

    child.stderr.on('data', (c) => {
      if(strictReceiptReview?.requiresPolicyLine){
        reviewStderrTail+=c.toString('utf8')
        if(reviewStderrTail.length>32000)reviewStderrTail=reviewStderrTail.slice(-16384)
        const lines=reviewStderrTail.split('\n')
        reviewStderrTail=lines.pop()||''
        for(const line of lines)if(line.startsWith('RAYA_REVIEW_NO_TOOLS_V1 ')&&reviewPolicyLines.length<8)reviewPolicyLines.push(line.trimEnd())
      }else stderrText += c.toString('utf8')
    })

    child.on('error', (err) => failAll(err))

    child.on('close', (code) => {
      if (finished) return
      const tail = stderrText.trim().slice(-300)
      if (AUTH_ERROR_RE.test(tail)) {
        return failAll(new Error(`需要登录鉴权：${tail}`))
      }
      failAll(new Error(`ACP 进程提前退出（code=${code}）${tail ? `：${tail}` : ''}`))
    })

    // 主协议握手与会话执行流程
    ;(async () => {
      try {
        const hello = await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'raya-core', version: '1.0.0-alpha.2' },
        })

        if(strictReceiptReview&&resumeSid)throw new Error('RECEIPT_REVIEW_REQUIRES_OWN_SESSION')
        reviewStage="session_setup"
        const where = { cwd, mcpServers: [] }
        let opened = null
        if (resumeSid) {
          const caps = hello.agentCapabilities || {}
          if (caps.sessionCapabilities && typeof caps.sessionCapabilities.resume === 'object') {
            opened = await request('session/resume', { ...where, sessionId: resumeSid })
            sessionId = resumeSid
          } else if (caps.loadSession) {
            muteReplay = true
            opened = await request('session/load', { ...where, sessionId: resumeSid })
            muteReplay = false
            answerParts.length = 0
            answerParts.push('')
            sessionId = resumeSid
          } else {
            opened = await request('session/new', where)
            sessionId = opened.sessionId || ''
          }
        } else {
          opened = await request('session/new', where)
          sessionId = opened.sessionId || ''
        }

        // 精细化模型锁定：解析 DSH/ACP configOptions（兼容 ["provider","model"] 元组与 provider/model 字符串）
        let activeModel = model || null
        observedModel=(opened?.configOptions||[]).find(o=>o?.id==='model'||o?.category==='model')?.currentValue||null
        const modelPlan = strictReceiptReview&&!model ? null : resolveAcpModelOption(opened && opened.configOptions, model)
        if (modelPlan && modelPlan.value) {
          activeModel = modelPlan.value
          if (modelPlan.changed) {
            try {
              const setRes = await request('session/set_config_option', {
                sessionId,
                configId: modelPlan.configId,
                value: modelPlan.value,
              })
              const afterPlan = resolveAcpModelOption(setRes && setRes.configOptions, modelPlan.value)
              if (afterPlan && afterPlan.current) {activeModel=afterPlan.current;observedModel=afterPlan.current}
            } catch {
              // 某些 ACP 服务端不支持动态切换模型时优雅降级
            }
          }
        }
        if (typeof onStep === 'function') {
          onStep({
            op: 'THOUGHT',
            target: 'ACP 工作区与模型已锁定',
            detail: `cwd: ${cwd}${activeModel ? ` · model: ${activeModel}` : ''}`,
          })
        }

        if (setupOnlyTimeout) {
          if (!sessionId || child.stdin.destroyed) throw new Error('ACP 会话未就绪，未发送任务')
          if (timer) clearTimeout(timer)
        }
        reviewStage="profile_check"
        if(strictReceiptReview&&!sessionId)throw new Error('RECEIPT_REVIEW_SESSION_NOT_PROVIDED')
        if(strictReceiptReview?.requiresPolicyLine){
          // The prior stderr signal and new-session reply use different pipes.
          // Allow only short arrival jitter; a missing or mismatched scope cannot prompt.
          const validPolicy=()=>reviewPolicyLines.some(line=>strictReceiptReview.requiresPolicyLine(line,sessionId)===true)
          for(let i=0;i<20&&!validPolicy();i++)await new Promise(r=>setTimeout(r,25))
          if(!validPolicy()||finished)throw new Error('RECEIPT_REVIEW_NO_SCOPED_POLICY')
        }
        if(strictReceiptReview&&strictReceiptReview.expectedModel&&observedModel!==strictReceiptReview.expectedModel)
          throw new Error('RECEIPT_REVIEW_MODEL_NOT_AVAILABLE')
        receiptPromptSent=true
        // Set uncertainty before invoking any write; lack of ACK is not proof of no send.
        reviewStage="prompt";reviewMayHaveSent=true
        const result = await request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
        })

        receiptPromptSent=false
        reviewStage="terminal"
        // Only the bound response to this prompt and an affirmative end_turn count.
        reviewTerminal=result.stopReason==='end_turn'
        if(strictReceiptReview){
          if(result.stopReason!=='end_turn'||!receiptReviewStarted||!receiptReply.trim())
            throw new Error('RECEIPT_REVIEW_INCOMPLETE')
          if(strictReceiptReview.onResult({sid:sessionId,stopReason:result.stopReason,reply:receiptReply})!==true)
            throw new Error('RECEIPT_REVIEW_UNBOUND_VERDICT')
        }
        if (setupOnlyTimeout && ['failed','cancelled','interrupted','error'].includes(String(result.stopReason || '').toLowerCase())) {
          throw new Error('ACP 原生回合已终止：' + String(result.stopReason))
        }
        const cleaned = answerParts.map((p) => p.trim()).filter(Boolean)
        const summary = cleaned[cleaned.length - 1] || 'ACP 回合已完成。'
        if(onNativeDelivery && ownedNativeAck && result.stopReason==='end_turn' && cleaned.length &&
           answerParts.at(-1).trim()===summary)onNativeDelivery({sid:sessionId,text:summary})
        finished = true
        cleanup()
        resolve({
          summary,
          externalSid: sessionId || null,
          stopReason: result.stopReason || 'end_turn',
          durationMs: Date.now() - startedAt,
        })
      } catch (err) {
        failAll(err)
      }
    })()
  })
}
