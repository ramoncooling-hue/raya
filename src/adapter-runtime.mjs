// 统一 Agent 适配器运行时（Phase 1a + 1b：agents.json 注册表 + 流式 ACP + WorkBuddy 桌面直连 + 原生 CLI + 五重护栏）
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync, unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AgentRegistry, parseEnvFile } from './agent-registry.mjs'
import { runAcpTurn } from './acp-client.mjs'
import { takeDirectorySnapshot, diffSnapshots } from './fs-guard.mjs'
import {
  probeWorkBuddyDesktop,
  runWorkBuddyDesktopTurn,
  steerWorkBuddyDesktop,
} from './wb-acp-adapter.mjs'
import { T3Bridge, resolveSeatMapping, assertSupervisedRuntimeMode } from './t3-bridge.mjs'

const AUTH_ERROR_RE = /login|sign.?in|登录|authenticat|unauthori[sz]ed|api.?key|not logged in/i

function extractJsonObject(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') return parsed
  } catch { /* try last JSON object */ }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      if (parsed && typeof parsed === 'object') return parsed
    } catch { /* ignore */ }
  }
  return null
}

const HOST_SESSION_VARS = [
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_THREAD_ID',
  'CODEX_CI',
  'CODEX_SANDBOX',
]

export function buildSanitizedEnv(extra = {}, envFile = null) {
  const env = { ...process.env }
  for (const key of HOST_SESSION_VARS) delete env[key]
  env.RAYA_ACTIVE = '1'
  let warnings = []
  if (envFile) {
    const parsed = parseEnvFile(envFile)
    Object.assign(env, parsed.env)
    warnings = parsed.warnings
  }
  return Object.assign(env, extra, warnings.length ? { _RAYA_ENV_WARNINGS: warnings.join('; ') } : {})
}

export function killProcessGroup(pgid, signal = 'SIGTERM') {
  const id = Number(pgid)
  if (!Number.isInteger(id) || id <= 0) return false
  try {
    process.kill(-id, signal)
    return true
  } catch {
    try {
      process.kill(id, signal)
      return true
    } catch {
      return false
    }
  }
}

export function resolveWorkBuddyAcpRoute({ agentInfo, probedList = [], model = null }) {
  const rawModel = String(model || '').trim()
  const isCustomLocal = rawModel.startsWith('custom-local:')
  const wantsFreeOrLowTier =
    !rawModel ||
    /^(workbuddy(-global)?\/)?(hy4flash-free|hy4flash)$/i.test(rawModel)
  if (agentInfo && agentInfo.id === 'WorkBuddy' && !isCustomLocal && wantsFreeOrLowTier) {
    const dshInfo = probedList.find((a) => a && a.id === 'DSH' && a.binary)
    if (dshInfo) {
      const targetModel = !rawModel
        ? 'workbuddy/hy4flash-free'
        : rawModel.includes('/')
          ? rawModel
          : `workbuddy/${rawModel}`
      return {
        routedToDsh: true,
        command: dshInfo.binary,
        args: dshInfo.args || ['--profile', 'acp'],
        model: targetModel,
        extraEnv: {},
      }
    }
  }
  return {
    routedToDsh: false,
    command: agentInfo.binary,
    args: agentInfo.args || [],
    model: rawModel || null,
    extraEnv:
      agentInfo && agentInfo.id === 'WorkBuddy' && rawModel
        ? { CODEBUDDY_MODEL: rawModel, WORKBUDDY_ACP_MODEL: rawModel }
        : {},
  }
}

// GeminiDock（gemini-app-run）参数组装：新派发用 --dir/--brief/--timeout；
// 同工作区续聊通过 --conv-id 复用既有对话（binary basename 区分，不走 ACP 分支）。
export function buildGeminiDockArgs({ cwd, briefPath, resumeSid = null, timeoutMin = 10 }) {
  const args = ['--dir', cwd, '--brief', briefPath, '--timeout', String(timeoutMin)]
  if (resumeSid) args.push('--conv-id', String(resumeSid))
  return args
}

export function resolveAgyCliTurnPlan({ session = {}, prompt = '' } = {}) {
  const isDesktopImported = session.origin === 'imported' && session.nativeChannel !== 'agv-cli'
  const resumeCliSid = session.cliExternalSid || (!isDesktopImported ? session.externalSid : null) || null
  const canResumeCli = Boolean(resumeCliSid)
  let effectivePrompt = String(prompt || '')
  if (!canResumeCli && isDesktopImported) {
    const history = Array.isArray(session.messages)
      ? session.messages.filter((m) => {
          const txt = String(m?.content || '').trim()
          return txt && !txt.includes('正在执行中，下方思维链与工具轨迹实时更新')
        })
      : []
    const shortId = session.externalSid ? String(session.externalSid).slice(0, 8) : ''
    const title = String(session.title || '历史对话').trim()
    const header = `[续接 AGV 对话「${title}」${shortId ? `(${shortId})` : ''}]`
    if (history.length > 0) {
      const recent = history
        .slice(-6)
        .map((m) => `${m.role === 'user' ? 'Owner' : (m.who || 'Assistant')}: ${String(m.content || '').slice(0, 400)}`)
        .join('\n')
      effectivePrompt = `${header}\n以下是该对话最近的历史上下文，请无缝续接并直接回答用户最新指令：\n${recent}\n\n用户最新指令：\n${effectivePrompt}`
    } else {
      effectivePrompt = `${header}\n\n用户最新指令：\n${effectivePrompt}`
    }
  }
  return {
    isDesktopImported,
    resumeCliSid,
    canResumeCli,
    effectivePrompt,
  }
}

export class AdapterRuntime {
  constructor({ registry, agentRegistry, turnTimeoutMs, wbDesktopProbe, t3Bridge } = {}) {
    this.registry = registry
    this.agentRegistry = agentRegistry || new AgentRegistry()
    this.turnTimeoutMs = Number(turnTimeoutMs || process.env.RAYA_TURN_TIMEOUT_MS || 30 * 60 * 1000)
    this.wbDesktopProbe = wbDesktopProbe || probeWorkBuddyDesktop
    this.t3Bridge = t3Bridge || new T3Bridge()
    this.activeChildren = new Map() // sessionId -> { child?, pgid?, controller?, wbCandidate?, t3ThreadId?, t3RunId?, t3Abort?, externalSid?, timer, exited }
  }

  async getT3Status() {
    const health = await this.t3Bridge.healthCheck()
    return {
      ...health,
      seats: this.t3Bridge.getMappedSeats(),
      defaultEnabled: process.env.RAYA_T3_DEFAULT === '1',
    }
  }

  async revertCheckpoint({ threadId, checkpointId, scopeId = null, restoreFiles = true }) {
    return this.t3Bridge.revertCheckpoint({ threadId, checkpointId, scopeId, restoreFiles })
  }

  probeAgents() {
    return this.agentRegistry.probeAll()
  }

  async probeAgentsAsync() {
    const list = this.agentRegistry.probeAll()
    const wb = await this.wbDesktopProbe().catch(() => ({ available: false, sidecars: [] }))
    return list.map((a) => {
      if (a.kind !== 'wb-acp') return a
      if (wb.available) {
        return {
          ...a,
          mode: 'wb-desktop-sse',
          nativeReady: true,
          nativeSteer: true,
          status: a.cooldown ? 'cooldown' : 'ready',
          sidecarPort: wb.sidecars[0]?.port || null,
        }
      }
      return {
        ...a,
        mode: a.binary
          ? (a.binary.endsWith('.mjs') ? 'wb-cli-bundled' : 'acp-stdio-fallback')
          : 'local-diagnostic-fallback',
        nativeReady: Boolean(a.binary),
        nativeSteer: false,
      }
    })
  }

  getAgentCatalog() {
    return this.probeAgents()
  }

  async nativeSteer(sessionId, text) {
    const entry = this.activeChildren.get(sessionId)
    if (!entry) {
      return { ok: false, steered: false, reason: 'no_active_turn' }
    }
    if (entry.t3ThreadId && this.t3Bridge) {
      try {
        await this.t3Bridge.sendMessage({
          threadId: entry.t3ThreadId,
          text,
          mode: 'steer',
          targetRunId: entry.t3RunId || null,
        })
        return { ok: true, steered: true, engine: 't3', threadId: entry.t3ThreadId }
      } catch (err) {
        return { ok: false, steered: false, reason: String((err && err.message) || err) }
      }
    }
    if (!entry.wbCandidate) {
      return { ok: false, steered: false, reason: 'not_wb_desktop_turn' }
    }
    return steerWorkBuddyDesktop({
      candidate: entry.wbCandidate,
      sid: entry.externalSid || entry.wbCandidate.sid,
      text,
    })
  }

  async abort(sessionId, graceMs = 1500) {
    const entry = this.activeChildren.get(sessionId)
    if (!entry) return false
    if (entry.timer) clearTimeout(entry.timer)
    if (typeof entry.t3Abort === 'function') {
      try { await entry.t3Abort() } catch { /* ignore */ }
      this.activeChildren.delete(sessionId)
      return true
    }
    if (entry.controller) {
      entry.controller.abort()
      this.activeChildren.delete(sessionId)
      return true
    }
    killProcessGroup(entry.pgid, 'SIGTERM')
    await Promise.race([
      entry.exited,
      new Promise((resolve) =>
        setTimeout(() => {
          killProcessGroup(entry.pgid, 'SIGKILL')
          resolve()
        }, graceMs),
      ),
    ])
    this.activeChildren.delete(sessionId)
    return true
  }

  #registerChild(sessionId, child, onSpawn, onTimeout) {
    const pgid = child.pid
    let resolveExited
    const exited = new Promise((r) => { resolveExited = r })
    child.once('close', () => resolveExited())
    child.once('error', () => resolveExited())

    const timer =
      this.turnTimeoutMs > 0
        ? setTimeout(() => {
            killProcessGroup(pgid, 'SIGTERM')
            setTimeout(() => killProcessGroup(pgid, 'SIGKILL'), 1500)
            if (typeof onTimeout === 'function') onTimeout()
          }, this.turnTimeoutMs)
        : null
    if (timer && typeof timer.unref === 'function') timer.unref()

    this.activeChildren.set(sessionId, { child, pgid, timer, exited })
    if (typeof onSpawn === 'function') onSpawn({ pid: child.pid, pgid })
  }

  #cleanupChild(sessionId) {
    const entry = this.activeChildren.get(sessionId)
    if (entry && entry.timer) clearTimeout(entry.timer)
    this.activeChildren.delete(sessionId)
  }

  // 执行一个回合：实时回调 onStep / onPermissionRequest / onT3Meta / onDone / onError
  async runTurn({
    session,
    workspace,
    prompt,
    mode = 'direct',
    engine = null,
    runtimeMode = null,
    model = null,
    onSpawn,
    onStep,
    onPermissionRequest,
    onT3Meta,
    onDone,
    onError,
  }) {
    const startedAt = Date.now()
    const steps = []
    const emitStep = (step) => {
      const full = { ...step, ms: `${Date.now() - startedAt}ms` }
      steps.push(full)
      onStep(full, steps)
    }

    const cwd = workspace && workspace.path && existsSync(workspace.path) ? workspace.path : process.cwd()
    const probedList = this.probeAgents()
    const agentInfo =
      probedList.find((a) => a.id.toLowerCase() === String(session.agent || '').toLowerCase()) ||
      probedList.find((a) => a.id === 'DSH')

    // 护栏 #3：300s 失败冷却检查
    if (agentInfo && agentInfo.cooldown && agentInfo.cooldown.active) {
      return onError(
        `${agentInfo.id} 处于失败冷却中（剩余 ${agentInfo.cooldown.remainingSec}s，上次原因：${agentInfo.cooldown.reason}）`,
      )
    }

    const env = buildSanitizedEnv({}, agentInfo ? agentInfo.envFile : null)
    const beforeSnap = takeDirectorySnapshot(cwd)

    const finishWithGuard = ({ summary, externalSid, cliExternalSid, nativeChannel, durationMs }) => {
      this.agentRegistry.clearCooldown(agentInfo ? agentInfo.id : session.agent)
      const afterSnap = takeDirectorySnapshot(cwd)
      const touchedFiles = diffSnapshots(beforeSnap, afterSnap)
      const readonlyViolation = session.accessMode !== 'write' && touchedFiles.length > 0 ? touchedFiles : []
      if (touchedFiles.length > 0) {
        emitStep({
          op: readonlyViolation.length ? 'GUARD' : 'DIFF',
          target: readonlyViolation.length ? '只读越界修改告警' : '目录快照交付物统计',
          detail: `${touchedFiles.length} 个文件变更：${touchedFiles.slice(0, 8).join(', ')}`,
        })
      }
      onDone({
        summary,
        externalSid,
        cliExternalSid,
        nativeChannel,
        steps,
        touchedFiles,
        readonlyViolation,
        durationMs: durationMs ?? Date.now() - startedAt,
      })
    }

    const failWithCooldown = (reason) => {
      const msg = String(reason || '')
      // 单回合工具权限拒绝或退出码 0 不属于 CLI 崩溃/不可用，不触发 300s 全局席位冷却锁死
      const isSoftTurnError = /required the .+ permission|headless mode cannot prompt|退出码 0/i.test(msg)
      if (agentInfo && agentInfo.binary && !isSoftTurnError) {
        this.agentRegistry.recordFailure(agentInfo.id, msg)
      }
      onError(msg)
    }

    // 0. 双引擎路由：T3 纯本地执行底座（仅对 T3 映射席位生效，WorkBuddy/ExternalBridge 始终走原生；T3 离线自动平滑降级）
    const wantT3 = engine === 't3' || session.engine === 't3' || process.env.RAYA_T3_DEFAULT === '1'
    const t3Seat = resolveSeatMapping(session.agent)
    if (wantT3 && t3Seat && this.t3Bridge) {
      const safeRuntimeMode =
        runtimeMode || (session.accessMode === 'write' ? 'auto-accept-edits' : 'approval-required')
      try {
        assertSupervisedRuntimeMode(safeRuntimeMode)
      } catch (secErr) {
        return onError(String((secErr && secErr.message) || secErr))
      }
      const health = await this.t3Bridge.healthCheck().catch(() => ({ online: false }))
      if (health && health.online) {
        const routed = await this.#runT3Turn({
          session,
          cwd,
          prompt,
          mode,
          seat: t3Seat,
          runtimeMode: safeRuntimeMode,
          emitStep,
          onPermissionRequest,
          onT3Meta,
          onDone: finishWithGuard,
          onError: failWithCooldown,
          startedAt,
        })
        if (routed !== 'fallback_native') return
      } else {
        emitStep({
          op: 'THOUGHT',
          target: 'T3 底座离线降级',
          detail: `T3 (${this.t3Bridge.origin}) 当前离线，已自动平滑降级至 Raya 原生执行引擎`,
        })
      }
    }

    // 1. WorkBuddy 桌面直连优先（原生 HTTP/SSE + session/steer），未运行则自动回退 codebuddy --acp
    if (agentInfo && agentInfo.kind === 'wb-acp') {
      const wb = await this.wbDesktopProbe().catch(() => ({ available: false, sidecars: [] }))
      if (wb.available && wb.sidecars[0]) {
        const candidate = wb.sidecars[0]
        const controller = new AbortController()
        this.activeChildren.set(session.id, {
          controller,
          wbCandidate: candidate,
          externalSid: session.externalSid || candidate.sid || null,
          timer: null,
          exited: Promise.resolve(),
        })
        emitStep({
          op: 'THOUGHT',
          target: 'WorkBuddy 桌面直连',
          detail: `已连接本地 sidecar（127.0.0.1:${candidate.port}，支持原生 session/steer）`,
        })
        try {
          const res = await runWorkBuddyDesktopTurn({
            candidate,
            sid: session.externalSid || candidate.sid || '',
            cwd,
            prompt,
            timeoutMs: this.turnTimeoutMs,
            signal: controller.signal,
            onStep: emitStep,
          })
          this.#cleanupChild(session.id)
          return finishWithGuard(res)
        } catch (err) {
          this.#cleanupChild(session.id)
          return failWithCooldown(String((err && err.message) || err))
        }
      }
    }

    // 1.5 WorkBuddy 内置 CLI（WorkBuddy.app/cli/dist/codebuddy-lite-wb.mjs，自动复用本机 WorkBuddy 本地网关）
    if (agentInfo && agentInfo.binary && agentInfo.kind === 'wb-acp' && /\.(m?js|cjs)$/.test(agentInfo.binary)) {
      return this.#runWorkBuddyCli({
        binary: agentInfo.binary,
        env,
        session,
        cwd,
        prompt,
        emitStep,
        onSpawn,
        onDone: finishWithGuard,
        onError: failWithCooldown,
        startedAt,
      })
    }

    // 1.6 GeminiDock（~/.local/bin/gemini-app-run）原生任务书分支：必须先于 ACP 判定，绝不误进 ACP
    if (
      agentInfo &&
      agentInfo.kind === 'gemini' &&
      path.basename(agentInfo.binary || '') === 'gemini-app-run'
    ) {
      return this.#runGeminiDockTurn({
        binary: agentInfo.binary,
        env,
        session,
        cwd,
        prompt,
        emitStep,
        onSpawn,
        onDone: finishWithGuard,
        onError: failWithCooldown,
        startedAt,
      })
    }

    // 2. 流式 ACP（DSH / WorkBuddy CLI 回退 / 原生 Gemini CLI）
    if (
      agentInfo &&
      agentInfo.binary &&
      (agentInfo.kind === 'acp' ||
        agentInfo.kind === 'wb-acp' ||
        (agentInfo.kind === 'gemini' && path.basename(agentInfo.binary) !== 'agy'))
    ) {
      const wbRoute = resolveWorkBuddyAcpRoute({ agentInfo, probedList, model })
      const acpEnv = { ...env, ...wbRoute.extraEnv }
      const acpModel = wbRoute.model
      const norm = (p) => String(p || '').replace(/\/+$/, '')
      const sameWorkspaceCwd = !session.sourceCwd || norm(session.sourceCwd) === norm(cwd)
      const effectiveResumeSid = sameWorkspaceCwd ? session.externalSid || null : null
      if (session.externalSid && !sameWorkspaceCwd) {
        emitStep({
          op: 'THOUGHT',
          target: `${agentInfo.id} 工作区纠偏`,
          detail: `旧会话绑定于 ${session.sourceCwd}，已为当前项目 ${cwd} 开启精准新会话，避免回落默认工作区`,
        })
      }
      if (wbRoute.routedToDsh) {
        emitStep({
          op: 'THOUGHT',
          target: 'WorkBuddy 0 端口免费池分流',
          detail: `已自动分流至 DSH ACP 0 端口模型池（model: ${acpModel}）`,
        })
      }
      emitStep({
        op: 'THOUGHT',
        target: `${agentInfo.id} 流式 ACP`,
        detail: `拉起 ACP 进程：${wbRoute.command} ${(wbRoute.args || []).join(' ')}（cwd: ${cwd}${acpModel ? ` · model: ${acpModel}` : ''}）`,
      })
      try {
        const res = await runAcpTurn({
          command: wbRoute.command,
          args: wbRoute.args || [],
          cwd,
          env: acpEnv,
          prompt,
          model: acpModel,
          resumeSid: effectiveResumeSid,
          turnTimeoutMs: this.turnTimeoutMs,
          killGroup: killProcessGroup,
          onSpawn: ({ child, pid, pgid }) => {
            this.#registerChild(session.id, child, onSpawn)
          },
          onStep: emitStep,
          onPermissionRequest,
        })
        this.#cleanupChild(session.id)
        return finishWithGuard(res)
      } catch (err) {
        this.#cleanupChild(session.id)
        return failWithCooldown(String((err && err.message) || err))
      }
    }

    // 2.5 Gemini 零配置回退到 agy（使用便宜充裕的 Gemini 4 Hydrogen 模型，绝不使用昂贵的 Carbon）
    if (agentInfo && agentInfo.binary && agentInfo.kind === 'gemini' && path.basename(agentInfo.binary) === 'agy') {
      return this.#runAgyCli({
        binary: agentInfo.binary,
        env,
        session,
        cwd,
        prompt,
        model: process.env.RAYA_GEMINI_MODEL || 'Gemini 4 Hydrogen (Medium)',
        emitStep,
        onSpawn,
        onDone: finishWithGuard,
        onError: failWithCooldown,
        startedAt,
      })
    }

    // 3. 原生 Claude Code CLI（只读会话事前降权 --permission-mode plan）
    if (agentInfo && agentInfo.binary && agentInfo.kind === 'claude') {
      return this.#runClaudeCli({
        binary: agentInfo.binary,
        env,
        session,
        cwd,
        prompt,
        emitStep,
        onSpawn,
        onDone: finishWithGuard,
        onError: failWithCooldown,
        startedAt,
      })
    }

    // 4. 原生 Codex CLI（只读会话事前降权 --sandbox read-only）
    if (agentInfo && agentInfo.binary && agentInfo.kind === 'codex') {
      return this.#runCodexCli({
        binary: agentInfo.binary,
        env,
        session,
        cwd,
        prompt,
        emitStep,
        onSpawn,
        onDone: finishWithGuard,
        onError: failWithCooldown,
        startedAt,
      })
    }

    // 5. 原生 Antigravity CLI（agy -p --output-format json）
    if (agentInfo && agentInfo.binary && agentInfo.kind === 'agy') {
      return this.#runAgyCli({
        binary: agentInfo.binary,
        env,
        session,
        cwd,
        prompt,
        model,
        emitStep,
        onSpawn,
        onDone: finishWithGuard,
        onError: failWithCooldown,
        startedAt,
      })
    }

    // 6. 原生 ZCode CLI（智谱 zcode -p --cwd --json）
    if (agentInfo && agentInfo.binary && agentInfo.kind === 'zcode') {
      return this.#runZcodeCli({
        binary: agentInfo.binary,
        env,
        session,
        cwd,
        prompt,
        emitStep,
        onSpawn,
        onDone: finishWithGuard,
        onError: failWithCooldown,
        startedAt,
      })
    }

    // 7. 未安装对应二进制时的真实本地 FS 只读核验兜底
    return this.#runLocalFsTurn({ session, workspace, prompt, mode, emitStep, onDone: finishWithGuard, startedAt })
  }

  #resolveWorkBuddyGatewayEnv(baseEnv) {
    const runEnv = { ...baseEnv }
    if (!runEnv.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS) {
      runEnv.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS = '8192'
    }
    if (!runEnv.CODEBUDDY_API_KEY) {
      const candidateKeyFiles = [
        process.env.RAYA_WB_GATEWAY_KEY_FILE,
        path.join(os.homedir(), 'Documents', '04-industry-research', '03-deliverables', 'local-gateway', '.local-gateway-key'),
        path.join(os.homedir(), '.config', 'raya', 'workbuddy-gateway.key'),
      ].filter(Boolean)
      for (const f of candidateKeyFiles) {
        try {
          if (existsSync(f)) {
            const key = readFileSync(f, 'utf8').trim()
            if (key) {
              runEnv.CODEBUDDY_API_KEY = key
              if (!runEnv.CODEBUDDY_BASE_URL) {
                runEnv.CODEBUDDY_BASE_URL = process.env.RAYA_WB_GATEWAY_URL || 'http://127.0.0.1:8795/v1'
              }
              break
            }
          }
        } catch { /* ignore */ }
      }
    }
    return runEnv
  }

  #runGeminiDockTurn({ binary, env, session, cwd, prompt, emitStep, onSpawn, onDone, onError, startedAt }) {
    const briefPath = path.join(os.tmpdir(), `raya-gemini-brief-${Date.now()}.md`)
    const norm = (p) => String(p || '').replace(/\/+$/, '')
    const sameWorkspaceCwd = !session.sourceCwd || norm(session.sourceCwd) === norm(cwd)
    const resumeSid = sameWorkspaceCwd ? session.externalSid || null : null
    const args = buildGeminiDockArgs({ cwd, briefPath, resumeSid, timeoutMin: 10 })

    return new Promise((resolveTurn) => {
      let settled = false
      const settle = (fn, value) => {
        if (settled) return
        settled = true
        resolveTurn(fn(value))
      }
      let briefWritten = false
      try {
        writeFileSync(briefPath, String(prompt || ''), 'utf8')
        briefWritten = true
      } catch (err) {
        return settle(onError, `GeminiDock 任务书写入失败：${String((err && err.message) || err)}`)
      }

      emitStep({
        op: 'THOUGHT',
        target: 'GeminiDock 任务书派发',
        detail: `已写入临时任务书 ${briefPath}（cwd: ${cwd}${resumeSid ? `，续聊: ${resumeSid}` : ''}，timeout: ${args[args.indexOf('--timeout') + 1]} 分钟）`,
      })

      const child = spawn(binary, args, {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let timedOut = false
      this.#registerChild(session.id, child, onSpawn, () => {
        timedOut = true
      })

      let stdoutText = ''
      let stderrText = ''
      child.stdout.on('data', (c) => { stdoutText += c.toString('utf8') })
      child.stderr.on('data', (c) => { stderrText += c.toString('utf8') })
      child.on('error', (err) => {
        this.#cleanupChild(session.id)
        if (briefWritten) {
          try { unlinkSync(briefPath) } catch { /* ignore */ }
        }
        settle(onError, `GeminiDock 启动失败：${String((err && err.message) || err)}`)
      })
      child.on('close', (code) => {
        this.#cleanupChild(session.id)
        if (briefWritten) {
          try { unlinkSync(briefPath) } catch { /* ignore */ }
        }
        if (settled) return
        if (timedOut) {
          return settle(onError, `GeminiDock 超时熔断（>${Math.round(this.turnTimeoutMs / 1000)}s），已清理进程组`)
        }

        const cleaned = String(stdoutText || '').trim()
        let externalSid = session.externalSid || null
        const convLine = cleaned.match(/(?:^|\s)conv[=:]\s*([^\s"',}]+)/im)
        if (convLine) externalSid = convLine[1]
        const jsonObj = extractJsonObject(cleaned)
        if (jsonObj && (jsonObj.conv_id || jsonObj.convId || jsonObj.conv)) {
          externalSid = String(jsonObj.conv_id || jsonObj.convId || jsonObj.conv)
        }

        const resultPathMatch = cleaned.match(/(?:^|\s)(\S*result\.md)\s*$/im) ||
          cleaned.match(/(\S+result\.md)/i)
        let summary = ''
        if (resultPathMatch) {
          const resultPath = path.isAbsolute(resultPathMatch[1])
            ? resultPathMatch[1]
            : path.resolve(cwd, resultPathMatch[1])
          try {
            if (existsSync(resultPath)) {
              summary = readFileSync(resultPath, 'utf8')
                .split(/\r?\n/)
                .filter((line) => line.trim() !== 'DONE')
                .join('\n')
                .trim()
            }
          } catch { /* 文件读取失败则回退 stdout 文本 */ }
        }
        if (!summary) {
          summary = cleaned
            .split(/\r?\n/)
            .filter((line) => !/^\s*(\S*result\.md|conv[=:])/i.test(line))
            .join('\n')
            .trim()
        }

        if (code !== 0 && !summary) {
          const tail = (stderrText || cleaned).trim().slice(-300)
          return settle(onError, `GeminiDock 退出码 ${code}：${tail || '未返回结果'}`)
        }
        settle(onDone, {
          summary: summary || 'GeminiDock 回合已完成。',
          externalSid,
          durationMs: Date.now() - startedAt,
        })
      })
    })
  }

  #runWorkBuddyCli({ binary, env, session, cwd, prompt, emitStep, onSpawn, onDone, onError, startedAt }) {
    const runEnv = this.#resolveWorkBuddyGatewayEnv(env)
    const model = process.env.RAYA_WB_MODEL || 'glm-5.1'
    const args = [binary, '-p', prompt, '--output-format', 'stream-json', '--model', model]
    if (session.accessMode !== 'write') args.push('--permission-mode', 'plan')

    emitStep({
      op: 'THOUGHT',
      target: 'WorkBuddy Native CLI',
      detail: `拉起 WorkBuddy CLI（model: ${model}，cwd: ${cwd}${runEnv.CODEBUDDY_BASE_URL ? `，gateway: ${runEnv.CODEBUDDY_BASE_URL}` : ''}）`,
    })

    const child = spawn(process.execPath, args, {
      cwd,
      env: runEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timedOut = false
    this.#registerChild(session.id, child, onSpawn, () => {
      timedOut = true
    })

    let buf = ''
    let finalText = ''
    let externalSid = session.externalSid || null
    let stderrText = ''

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const ev = JSON.parse(line)
          if (ev.session_id) externalSid = ev.session_id
          if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
            for (const block of ev.message.content) {
              if (block.type === 'thinking' && block.thinking) {
                emitStep({ op: 'THOUGHT', target: 'WorkBuddy 思维链', detail: block.thinking.slice(0, 300) })
              } else if (block.type === 'tool_use') {
                emitStep({
                  op: /write|edit/i.test(block.name) ? 'WRITE' : /bash|exec/i.test(block.name) ? 'EXEC' : 'READ',
                  target: block.name,
                  detail: JSON.stringify(block.input || {}).slice(0, 260),
                })
              } else if (block.type === 'text' && block.text) {
                finalText = block.text
              }
            }
          } else if (ev.type === 'result' && typeof ev.result === 'string' && ev.result.trim()) {
            finalText = ev.result
          }
        } catch { /* non-json line */ }
      }
    })

    child.stderr.on('data', (c) => { stderrText += c.toString('utf8') })
    child.on('error', (err) => {
      this.#cleanupChild(session.id)
      onError(err.message)
    })
    child.on('close', (code) => {
      this.#cleanupChild(session.id)
      if (timedOut) {
        return onError(`WorkBuddy CLI 超时熔断（>${Math.round(this.turnTimeoutMs / 1000)}s），已清理进程组`)
      }
      if (!finalText) {
        const tail = (stderrText || buf).trim().slice(-300)
        return onError(`WorkBuddy CLI 退出码 ${code}：${tail || '未返回有效结果（请确认 WorkBuddy 本地网关 127.0.0.1:8795 已启动）'}`)
      }
      onDone({
        summary: finalText,
        externalSid,
        durationMs: Date.now() - startedAt,
      })
    })
  }

  #runClaudeCli({ binary, env, session, cwd, prompt, emitStep, onSpawn, onDone, onError, startedAt }) {
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose']
    if (session.accessMode !== 'write') args.push('--permission-mode', 'plan')
    if (session.externalSid) args.push('--resume', session.externalSid)

    emitStep({ op: 'THOUGHT', target: 'Claude Code Native CLI', detail: `拉起原生进程：${binary}（cwd: ${cwd}，mode: ${session.accessMode || 'read'}）` })
    const child = spawn(binary, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timedOut = false
    this.#registerChild(session.id, child, onSpawn, () => {
      timedOut = true
    })

    let buf = ''
    let finalText = ''
    let externalSid = session.externalSid || null
    let stderrText = ''

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const ev = JSON.parse(line)
          if (ev.session_id) externalSid = ev.session_id
          if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
            for (const block of ev.message.content) {
              if (block.type === 'thinking' && block.thinking) {
                emitStep({ op: 'THOUGHT', target: 'Claude 思维链', detail: block.thinking.slice(0, 300) })
              } else if (block.type === 'tool_use') {
                emitStep({
                  op: /write|edit/i.test(block.name) ? 'WRITE' : /bash|exec/i.test(block.name) ? 'EXEC' : 'READ',
                  target: block.name,
                  detail: JSON.stringify(block.input || {}).slice(0, 260),
                })
              } else if (block.type === 'text' && block.text) {
                finalText = block.text
              }
            }
          } else if (ev.type === 'result' && ev.result) {
            finalText = String(ev.result)
          }
        } catch { /* non-json line */ }
      }
    })

    child.stderr.on('data', (c) => { stderrText += c.toString('utf8') })
    child.on('error', (err) => {
      this.#cleanupChild(session.id)
      onError(err.message)
    })
    child.on('close', (code) => {
      this.#cleanupChild(session.id)
      if (timedOut) {
        return onError(`Claude CLI 超时熔断（>${Math.round(this.turnTimeoutMs / 1000)}s），已清理进程组`)
      }
      if (code !== 0 && !finalText) {
        return onError(`Claude CLI 退出码 ${code}: ${stderrText.slice(0, 300)}`)
      }
      onDone({
        summary: finalText || 'Claude Code 回合已完成。',
        externalSid,
        durationMs: Date.now() - startedAt,
      })
    })
  }

  #runCodexCli({ binary, env, session, cwd, prompt, emitStep, onSpawn, onDone, onError, startedAt }) {
    const args = session.externalSid
      ? ['exec', 'resume', session.externalSid, '--skip-git-repo-check', '--json', prompt]
      : ['exec', '--skip-git-repo-check', '--json', ...(session.accessMode !== 'write' ? ['--sandbox', 'read-only'] : []), prompt]

    emitStep({ op: 'THOUGHT', target: 'Codex Native CLI', detail: `拉起原生进程：${binary}（cwd: ${cwd}，mode: ${session.accessMode || 'read'}${session.externalSid ? `，resume: ${session.externalSid}` : ''}）` })
    const child = spawn(binary, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timedOut = false
    this.#registerChild(session.id, child, onSpawn, () => {
      timedOut = true
    })

    let buf = ''
    let finalText = ''
    let externalSid = session.externalSid || null
    let stderrText = ''

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const ev = JSON.parse(line)
          if (ev.thread_id) externalSid = ev.thread_id
          if (ev.type === 'item.completed' && ev.item) {
            if (ev.item.type === 'reasoning') {
              emitStep({ op: 'THOUGHT', target: 'Codex 推理', detail: String(ev.item.text || '').slice(0, 280) })
            } else if (ev.item.type === 'command_execution') {
              emitStep({ op: 'EXEC', target: ev.item.command || 'shell', detail: String(ev.item.aggregated_output || '').slice(0, 260) })
            } else if (ev.item.type === 'agent_message') {
              finalText = String(ev.item.text || '')
            }
          }
        } catch { /* ignore */ }
      }
    })

    child.stderr.on('data', (c) => { stderrText += c.toString('utf8') })
    child.on('error', (err) => {
      this.#cleanupChild(session.id)
      onError(err.message)
    })
    child.on('close', (code) => {
      this.#cleanupChild(session.id)
      if (timedOut) {
        return onError(`Codex CLI 超时熔断（>${Math.round(this.turnTimeoutMs / 1000)}s），已清理进程组`)
      }
      if (code !== 0 && !finalText) {
        return onError(`Codex CLI 退出码 ${code}: ${stderrText.slice(0, 300)}`)
      }
      onDone({
        summary: finalText || 'Codex 回合已完成。',
        externalSid,
        durationMs: Date.now() - startedAt,
      })
    })
  }

  #runAgyCli({ binary, env, session, cwd, prompt, model = null, emitStep, onSpawn, onDone, onError, startedAt }) {
    const timeoutMin = Math.max(1, Math.floor(this.turnTimeoutMs / 60000))
    const { isDesktopImported, resumeCliSid, canResumeCli, effectivePrompt } = resolveAgyCliTurnPlan({ session, prompt })
    const args = ['-p', effectivePrompt, '--output-format', 'stream-json', '--print-timeout', `${timeoutMin}m`]
    if (model) args.push('--model', model)
    if (session.accessMode === 'write') {
      args.push('--mode', 'accept-edits', '--dangerously-skip-permissions')
    } else {
      args.push('--mode', 'plan', '--dangerously-skip-permissions')
    }
    if (canResumeCli) args.push('--conversation', resumeCliSid)

    emitStep({ op: 'THOUGHT', target: model ? `Gemini (${model}) CLI` : 'Antigravity Native CLI', detail: `拉起原生进程：${binary}（cwd: ${cwd}${resumeCliSid ? `，resume: ${resumeCliSid}` : ''}）` })
    const child = spawn(binary, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timedOut = false
    this.#registerChild(session.id, child, onSpawn, () => { timedOut = true })

    let stdoutText = ''
    let streamBuf = ''
    let streamFinalResponse = ''
    let streamConvId = null
    let streamError = ''
    let lastStepAt = Date.now()
    const seenStepIndices = new Set()
    let stderrText = ''
    const heartbeat = setInterval(() => {
      if (Date.now() - lastStepAt >= 28_000) {
        emitStep({ op: 'THOUGHT', target: 'Antigravity 心跳', detail: '正在思考与执行任务中...' })
      }
    }, 30_000)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()

    child.stdout.on('data', (c) => {
      const chunk = c.toString('utf8')
      stdoutText += chunk
      streamBuf += chunk
      const lines = streamBuf.split('\n')
      streamBuf = lines.pop() || ''
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const ev = JSON.parse(line)
          if (ev.conversation_id) streamConvId = String(ev.conversation_id)
          if (ev.event === 'init' && ev.init) {
            lastStepAt = Date.now()
            emitStep({
              op: 'THOUGHT',
              target: 'Antigravity 就绪',
              detail: `模型：${ev.init.model || 'default'}（权限：${ev.init.permission_mode || 'auto'}）`,
            })
          } else if (ev.event === 'step_update' && ev.step_update) {
            const su = ev.step_update
            const stType = String(su.step_type || '')
            if (su.text_delta && stType === 'agent_response') {
              streamFinalResponse += String(su.text_delta)
            } else if (stType && stType !== 'user_input' && su.state === 'ACTIVE') {
              const stepKey = `${su.step_index ?? ''}:${stType}`
              if (!seenStepIndices.has(stepKey)) {
                seenStepIndices.add(stepKey)
                lastStepAt = Date.now()
                emitStep({
                  op: /write|edit|replace/i.test(stType) ? 'WRITE' : /command|exec|mcp/i.test(stType) ? 'EXEC' : 'THOUGHT',
                  target: `Antigravity · ${stType}`,
                  detail: String(su.text_delta || su.tool_name || '执行中...').slice(0, 220),
                })
              }
            }
          } else if (ev.event === 'result' && ev.result) {
            if (ev.result.conversation_id) streamConvId = String(ev.result.conversation_id)
            if (ev.result.response) streamFinalResponse = String(ev.result.response)
            if (ev.result.error) streamError = String(ev.result.error)
          }
        } catch { /* ignore non-json line */ }
      }
    })
    child.stderr.on('data', (c) => { stderrText += c.toString('utf8') })
    child.on('error', (err) => {
      clearInterval(heartbeat)
      this.#cleanupChild(session.id)
      onError(err.message)
    })
    child.on('close', (code) => {
      clearInterval(heartbeat)
      this.#cleanupChild(session.id)
      if (timedOut) return onError(`Antigravity CLI 超时熔断（>${Math.round(this.turnTimeoutMs / 1000)}s），已清理进程组`)
      const fallbackData = !streamFinalResponse.trim() ? extractJsonObject(stdoutText) : null
      const finalText = String(streamFinalResponse || (fallbackData && fallbackData.response) || '').trim()
      const newConvId = String(streamConvId || (fallbackData && fallbackData.conversation_id) || '') || null
      if (!finalText) {
        const tail = (streamError || stderrText || stdoutText).trim().slice(-300)
        const needsLogin = AUTH_ERROR_RE.test(tail)
        return onError(
          needsLogin
            ? `Antigravity 需要登录鉴权：${tail}`
            : `Antigravity CLI 退出码 ${code}：${tail || '未返回有效 JSON 结果'}`,
        )
      }
      const outExternalSid = isDesktopImported
        ? (session.externalSid || newConvId)
        : (newConvId || session.externalSid || null)
      const outCliExternalSid = newConvId || session.cliExternalSid || (!isDesktopImported ? session.externalSid : null) || null
      const outNativeChannel = isDesktopImported
        ? (session.nativeChannel || 'agv-desktop')
        : (session.nativeChannel || (session.origin === 'imported' ? 'agv-cli' : 'raya-cli'))
      onDone({
        summary: finalText,
        externalSid: outExternalSid,
        cliExternalSid: outCliExternalSid,
        nativeChannel: outNativeChannel,
        durationMs: Date.now() - startedAt,
      })
    })
  }

  #runZcodeCli({ binary, env, session, cwd, prompt, emitStep, onSpawn, onDone, onError, startedAt }) {
    const runEnv = { ...env }
    try {
      const builtin = path.resolve(path.dirname(realpathSync(binary)), '..', 'config', 'provider', 'zcode-builtin.json')
      if (!runEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE && existsSync(builtin)) {
        runEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin
      }
    } catch { /* ignore */ }

    const args = ['-p', prompt, '--cwd', cwd, '--json']
    if (session.externalSid) args.push('--resume', session.externalSid)
    const cmd = binary.endsWith('.cjs') || binary.endsWith('.js') ? process.execPath : binary
    const spawnArgs = cmd === process.execPath ? [binary, ...args] : args

    emitStep({ op: 'THOUGHT', target: 'ZCode Native CLI', detail: `拉起原生进程：${binary}（cwd: ${cwd}）` })
    const child = spawn(cmd, spawnArgs, {
      cwd,
      env: runEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timedOut = false
    this.#registerChild(session.id, child, onSpawn, () => { timedOut = true })

    let stdoutText = ''
    let stderrText = ''
    child.stdout.on('data', (c) => { stdoutText += c.toString('utf8') })
    child.stderr.on('data', (c) => { stderrText += c.toString('utf8') })
    child.on('error', (err) => {
      this.#cleanupChild(session.id)
      onError(err.message)
    })
    child.on('close', (code) => {
      this.#cleanupChild(session.id)
      if (timedOut) return onError(`ZCode CLI 超时熔断（>${Math.round(this.turnTimeoutMs / 1000)}s），已清理进程组`)
      const data = extractJsonObject(stdoutText)
      if (!data || !String(data.response || '').trim()) {
        const tail = (stderrText || stdoutText).trim().slice(-300)
        const needsLogin = AUTH_ERROR_RE.test(tail)
        return onError(needsLogin ? `ZCode 需要登录鉴权：${tail}` : `ZCode CLI 退出码 ${code}：${tail || '未返回有效 JSON'}`)
      }
      onDone({
        summary: String(data.response),
        externalSid: String(data.sessionId || session.externalSid || '') || null,
        durationMs: Date.now() - startedAt,
      })
    })
  }

  async #runT3Turn({
    session,
    cwd,
    prompt,
    mode,
    seat,
    runtimeMode,
    emitStep,
    onPermissionRequest,
    onT3Meta,
    onDone,
    onError,
    startedAt,
  }) {
    let threadId = session.t3ThreadId || null
    let lastEventSeq = Number(session.lastEventSeq || 0)
    let activeRunId = null
    let subHandle = null
    let finalText = ''
    let settled = false
    const handledApprovals = new Set()

    const persistMeta = () => {
      if (typeof onT3Meta === 'function' && threadId) {
        try {
          onT3Meta({ engine: 't3', t3ThreadId: threadId, lastEventSeq })
        } catch { /* ignore */ }
      }
    }

    const cleanup = () => {
      try { subHandle?.unsubscribe() } catch { /* ignore */ }
      this.#cleanupChild(session.id)
    }

    const finishOk = (summary) => {
      if (settled) return
      settled = true
      persistMeta()
      cleanup()
      onDone({
        summary: summary || finalText || `${seat.seat} (T3) 回合已完成。`,
        externalSid: threadId,
        durationMs: Date.now() - startedAt,
      })
    }

    const finishErr = (reason) => {
      if (settled) return
      settled = true
      persistMeta()
      cleanup()
      onError(reason)
    }

    // 1. 建线程或续发消息（若握手/建线程前即断连则平滑降级原生）
    try {
      if (!threadId) {
        const launched = await this.t3Bridge.launchThread({
          cwd,
          agentId: seat.seat,
          title: session.title || `${seat.seat} 任务`,
          text: prompt,
          runtimeMode,
        })
        threadId = launched.threadId
        activeRunId = launched.runId || null
        persistMeta()
        emitStep({
          op: 'THOUGHT',
          target: `T3 本地底座 (${seat.provider})`,
          detail: `已创建受控线程 ${threadId}（runtimeMode: ${runtimeMode}，model: ${seat.model}）`,
        })
      } else {
        await this.t3Bridge.sendMessage({
          threadId,
          text: prompt,
          mode: mode === 'steer' ? 'steer' : 'direct',
        })
        persistMeta()
        emitStep({
          op: 'THOUGHT',
          target: `T3 本地底座 (${seat.provider})`,
          detail: `续接既有 T3 线程 ${threadId}（afterSeq: ${lastEventSeq}）`,
        })
      }
    } catch (err) {
      if (err && err.code === 'forbidden_runtime_mode') {
        finishErr(String(err.message || err))
        return 't3_error'
      }
      emitStep({
        op: 'THOUGHT',
        target: 'T3 底座回退原生',
        detail: `T3 派发异常（${String((err && err.message) || err).slice(0, 120)}），自动降级原生引擎执行`,
      })
      return 'fallback_native'
    }

    // 2. 登记超时与中止句柄
    const timer =
      this.turnTimeoutMs > 0
        ? setTimeout(() => {
            this.t3Bridge.interruptThread(threadId, { runId: activeRunId, reason: 'raya_timeout' }).catch(() => {})
            finishErr(`T3 回合超时熔断（>${Math.round(this.turnTimeoutMs / 1000)}s）`)
          }, this.turnTimeoutMs)
        : null
    if (timer && typeof timer.unref === 'function') timer.unref()

    const activeEntry = {
      t3ThreadId: threadId,
      t3RunId: activeRunId,
      timer,
      exited: Promise.resolve(),
      t3Abort: async () => {
        try { subHandle?.unsubscribe() } catch { /* ignore */ }
        await this.t3Bridge.interruptThread(threadId, { runId: activeRunId, reason: 'cancelled_by_raya' }).catch(() => {})
      },
    }
    this.activeChildren.set(session.id, activeEntry)

    const handleRuntimeRequest = (reqObj) => {
      if (!reqObj || typeof reqObj !== 'object') return
      const reqId = reqObj.requestId || reqObj.id
      if (!reqId || handledApprovals.has(reqId)) return
      const st = String(reqObj.status || 'pending').toLowerCase()
      if (!['pending', 'requested', 'open', 'waiting'].includes(st)) return
      handledApprovals.add(reqId)

      const toolCall = {
        id: reqId,
        kind: reqObj.kind || reqObj.type || 'approval',
        title: reqObj.title || reqObj.summary || reqObj.command || 'T3 受控权限审批',
        input: reqObj.detail || reqObj.payload || reqObj.input || reqObj,
      }
      emitStep({
        op: 'GUARD',
        target: `T3 受控审批 (${toolCall.kind})`,
        detail: String(toolCall.title).slice(0, 260),
      })
      if (typeof onPermissionRequest === 'function') {
        Promise.resolve(
          onPermissionRequest({ toolCall, t3Request: { threadId, requestId: reqId } }),
        )
          .then((res) =>
            this.t3Bridge.respondApproval({
              threadId,
              requestId: reqId,
              decision: res && res.approved ? 'accept' : 'decline',
              feedback: (res && res.reason) || '',
            }),
          )
          .catch(() => {})
      }
    }

    const handleTurnItem = (item) => {
      if (!item || typeof item !== 'object') return
      const kind = String(item.type || item.kind || '').toLowerCase()
      if (kind === 'assistant_message') {
        const text = String(item.text || item.content || '')
        if (text) finalText = text
      } else if (kind === 'reasoning') {
        emitStep({ op: 'THOUGHT', target: `${seat.seat} 推理`, detail: String(item.text || item.summary || '').slice(0, 280) })
      } else if (kind === 'command_execution' || kind === 'dynamic_tool') {
        emitStep({
          op: 'EXEC',
          target: String(item.command || item.toolName || item.title || kind),
          detail: String(item.output || item.summary || item.text || '').slice(0, 260),
        })
      } else if (kind === 'file_change') {
        emitStep({
          op: 'WRITE',
          target: String(item.path || item.title || 'file_change'),
          detail: String(item.summary || item.diff || '').slice(0, 260),
        })
      } else if (kind === 'file_search' || kind === 'web_search') {
        emitStep({
          op: 'READ',
          target: String(item.query || item.title || kind),
          detail: String(item.summary || item.text || '').slice(0, 260),
        })
      } else if (kind === 'approval_request') {
        handleRuntimeRequest(item)
      }
    }

    const processEvent = (ev) => {
      if (settled || !ev || typeof ev !== 'object') return
      const seq = Number(ev.sequence ?? ev.snapshotSequence ?? 0)
      if (seq > lastEventSeq) {
        lastEventSeq = seq
        persistMeta()
      }

      if (ev.kind === 'snapshot') {
        const proj = ev.projection || ev.snapshot || {}
        const reqs = Array.isArray(proj.runtimeRequests) ? proj.runtimeRequests : []
        for (const r of reqs) handleRuntimeRequest(r)
        const msgs = Array.isArray(proj.messages) ? proj.messages : []
        for (const m of msgs) {
          if (m && m.role === 'assistant' && (m.text || m.content)) {
            finalText = String(m.text || m.content)
          }
        }
        const runs = Array.isArray(proj.runs) ? proj.runs : []
        const latestRun = runs[runs.length - 1]
        if (latestRun?.id) {
          activeRunId = latestRun.id
          activeEntry.t3RunId = activeRunId
        }
        const runStatus = String(latestRun?.status || '').toLowerCase()
        if (latestRun && ['completed', 'done', 'settled', 'succeeded'].includes(runStatus) && finalText) {
          finishOk(finalText)
        }
        return
      }

      const payload = ev.event && typeof ev.event === 'object' ? ev.event : ev
      const type = String(payload.type || ev.type || '')
      if (type === 'turn-item.updated' || payload.item) {
        handleTurnItem(payload.item || payload)
      } else if (type === 'message.updated' || payload.message) {
        const m = payload.message || payload
        if (m && m.role === 'assistant' && (m.text || m.content)) {
          finalText = String(m.text || m.content)
        }
      } else if (type === 'runtime-request.updated' || payload.runtimeRequest) {
        handleRuntimeRequest(payload.runtimeRequest || payload)
      } else if (type === 'run.updated' || type === 'run.created' || payload.run) {
        const run = payload.run || payload
        if (run.id || run.runId) {
          activeRunId = run.id || run.runId
          activeEntry.t3RunId = activeRunId
        }
        const st = String(run.status || '').toLowerCase()
        if (['completed', 'done', 'settled', 'succeeded'].includes(st)) {
          finishOk(run.finalText || run.summary || finalText)
        } else if (['failed', 'error', 'cancelled', 'interrupted'].includes(st)) {
          finishErr(String(run.error || run.reason || `T3 run ${st}`))
        }
      } else if (type === 'turn.completed') {
        finishOk(payload.summary || payload.text || finalText)
      } else if (type === 'turn.failed') {
        finishErr(String(payload.error || payload.reason || 'T3 turn failed'))
      }
    }

    // 3. 订阅线程事件流直至本轮收敛
    try {
      subHandle = await this.t3Bridge.subscribeThread(threadId, {
        afterSequence: lastEventSeq,
        onEvent: (ev) => processEvent(ev),
        onError: (err) => finishErr(`T3 事件流中断：${String((err && err.message) || err)}`),
        onEnd: () => {
          if (!settled && finalText) finishOk(finalText)
        },
      })
    } catch (subErr) {
      cleanup()
      emitStep({
        op: 'THOUGHT',
        target: 'T3 订阅异常降级',
        detail: `T3 subscribeThread 失败（${String((subErr && subErr.message) || subErr).slice(0, 120)}），回退原生引擎`,
      })
      return 'fallback_native'
    }

    return 't3_started'
  }

  async #runLocalFsTurn({ session, workspace, prompt, mode, emitStep, onDone, startedAt }) {
    const wsName = workspace ? workspace.name : '未知工作区'
    emitStep({
      op: 'THOUGHT',
      target: `${session.agent} · 本地只读核验兜底`,
      detail: `未检测到 ${session.agent} 原生二进制，降级为真实工作区只读核验（${mode}）。`,
    })
    const ctx = workspace ? this.registry.getWorkspaceContext(workspace.id) : null
    emitStep({
      op: 'READ',
      target: ctx && ctx.mounted ? `${ctx.path}/BRIEF.md & WORKORDERS.md` : wsName,
      detail: ctx && ctx.mounted
        ? `BRIEF ${ctx.brief.split('\n').length} 行，未闭环 Open Loops ${ctx.openLoops.filter((l) => !l.done).length} 项。`
        : '该工作区目录未挂载，使用注册表摘要响应。',
    })
    const summary = `已在工作区 **${wsName}** 完成本地只读核验（指令：「${prompt.slice(0, 60)}${prompt.length > 60 ? '...' : ''}」）。\n> 提示：未检测到 \`${session.agent}\` 可执行文件，请在 \`~/.config/raya/agents.json\` 或环境变量中配置后自动切换原生执行。`
    onDone({
      summary,
      externalSid: session.externalSid,
      durationMs: Date.now() - startedAt,
    })
  }
}
