// 纯本地 T3 Code 无头执行底座薄桥（127.0.0.1:3773，严禁启用 T3 Connect）
// 纯 Node 25 内置能力（native fetch + globalThis.WebSocket + node:child_process），零新增 npm 依赖
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_T3_ORIGIN = 'http://127.0.0.1:3773'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export const ALLOWED_RUNTIME_MODES = new Set(['approval-required', 'auto-accept-edits'])
export const FORBIDDEN_RUNTIME_MODES = new Set(['full-access', 'danger-full-access'])

// Owner 真实 6 席位中的 4 个 T3 托管席位（WorkBuddy 与 ExternalBridge 保留 Raya 原生路径）
export const T3_SEAT_MAP = Object.freeze({
  Antigravity: Object.freeze({ provider: 'antigravity', model: 'gemini-4-hydrogen' }),
  Gemini: Object.freeze({ provider: 'raya-gemini-acp', model: 'default' }),
  Codex: Object.freeze({ provider: 'codex', model: 'gpt-5.4' }),
  DSH: Object.freeze({ provider: 'raya-dsh-acp', model: '["deepseek-account","deepseek-v4-pro"]' }),
})

export const T3_NATIVE_ONLY_SEATS = Object.freeze(['WorkBuddy', 'ExternalBridge'])

export function assertLocalOrigin(origin = DEFAULT_T3_ORIGIN) {
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    throw new Error(`Invalid T3 origin: ${origin}`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`Refusing non-local T3 origin (${origin}): T3 Connect / remote hosts are forbidden`)
  }
  return `${parsed.protocol}//${parsed.host}`
}

export function assertSupervisedRuntimeMode(runtimeMode = 'approval-required') {
  const mode = String(runtimeMode || '').trim()
  if (FORBIDDEN_RUNTIME_MODES.has(mode) || !ALLOWED_RUNTIME_MODES.has(mode)) {
    const err = new Error(
      `Forbidden T3 runtimeMode "${mode}": Raya enforces supervised mode ('approval-required' | 'auto-accept-edits')`,
    )
    err.code = 'forbidden_runtime_mode'
    throw err
  }
  return mode
}

export function resolveSeatMapping(agentId) {
  const needle = String(agentId || '').trim().toLowerCase()
  if (!needle) return null
  for (const [seat, spec] of Object.entries(T3_SEAT_MAP)) {
    if (seat.toLowerCase() === needle) return { seat, ...spec }
  }
  return null
}

function isRunnable(filePath) {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function versionSortDesc(a, b) {
  const ta = a.split(/(\d+)/)
  const tb = b.split(/(\d+)/)
  for (let i = 0; i < Math.max(ta.length, tb.length); i += 1) {
    const pa = ta[i] || ''
    const pb = tb[i] || ''
    if (pa === pb) continue
    const na = /^\d+$/.test(pa) ? Number(pa) : null
    const nb = /^\d+$/.test(pb) ? Number(pb) : null
    if (na !== null && nb !== null) return nb - na
    return pb.localeCompare(pa)
  }
  return 0
}

export function resolveT3Binary(overridePath = null) {
  const explicit = overridePath || process.env.RAYA_T3_BIN || ''
  if (explicit && isRunnable(explicit)) return explicit

  const versionsDir = path.join(os.homedir(), '.t3', 'runtime', 'versions')
  if (existsSync(versionsDir)) {
    try {
      const dirs = readdirSync(versionsDir).sort(versionSortDesc)
      for (const ver of dirs) {
        const candidate = path.join(versionsDir, ver, 't3')
        if (isRunnable(candidate)) return candidate
      }
    } catch { /* ignore */ }
  }

  const workspaceFallback = path.resolve(HERE, '..', '..', '20261211_t3_raya_bridge', 'node_modules', '.bin', 't3')
  if (isRunnable(workspaceFallback)) return workspaceFallback
  return null
}

function readLocalServerVersion() {
  try {
    const p = path.join(os.homedir(), '.t3', 'userdata', 'server-runtime.json')
    if (!existsSync(p)) return null
    const data = JSON.parse(readFileSync(p, 'utf8'))
    return data.serverVersion || (typeof data.version === 'string' ? data.version : null)
  } catch {
    return null
  }
}

function makeId(prefix) {
  return `${prefix}:${crypto.randomUUID()}`
}

function normalizeDecision(decision) {
  const d = String(decision || 'accept').trim()
  if (d === 'approve' || d === 'approved' || d === 'allow') return 'accept'
  if (d === 'reject' || d === 'rejected' || d === 'deny') return 'decline'
  return d
}

function extractRpcError(cause) {
  if (!cause) return 'T3 RPC Failure'
  if (typeof cause === 'string') return cause
  if (typeof cause.message === 'string') return cause.message
  if (cause.defect && typeof cause.defect.message === 'string') return cause.defect.message
  if (cause.failure && typeof cause.failure.message === 'string') return cause.failure.message
  try {
    return JSON.stringify(cause).slice(0, 300)
  } catch {
    return 'T3 RPC Failure'
  }
}

function toWsOrigin(httpOrigin) {
  return httpOrigin.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:')
}

export class T3Bridge {
  constructor({
    origin = process.env.RAYA_T3_ORIGIN || DEFAULT_T3_ORIGIN,
    t3Bin = null,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    issueBearer = null,
    execCli = null,
    healthTimeoutMs = 1500,
    rpcTimeoutMs = 20_000,
    enableCliFallback = true,
  } = {}) {
    this.origin = assertLocalOrigin(origin)
    this.t3Bin = t3Bin
    this.fetchImpl = fetchImpl
    this.WebSocketImpl = WebSocketImpl
    this.issueBearerOverride = issueBearer
    this.execCliOverride = execCli
    this.healthTimeoutMs = Number(healthTimeoutMs || 1500)
    this.rpcTimeoutMs = Number(rpcTimeoutMs || 20_000)
    this.enableCliFallback = enableCliFallback !== false

    this.ws = null
    this.connectPromise = null
    this.reqSeq = 1
    this.pending = new Map() // id -> { resolve, reject, timer }
    this.streams = new Map() // id -> { onChunk, onEnd, onError }
    this.projectByCwd = new Map() // normalized cwd -> projectId
    this.closed = false
    this.reconnectAttempts = 0
  }

  getMappedSeats() {
    return Object.entries(T3_SEAT_MAP).map(([seat, spec]) => ({ seat, ...spec }))
  }

  async healthCheck() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.healthTimeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const res = await this.fetchImpl(this.origin, { method: 'GET', signal: controller.signal })
      const online = Boolean(res && res.status >= 200 && res.status < 500)
      const headerVer = res?.headers?.get ? res.headers.get('x-t3-version') || res.headers.get('server') : null
      return {
        online,
        origin: this.origin,
        serverVersion: headerVer || (online ? readLocalServerVersion() : null),
        mappedSeats: Object.keys(T3_SEAT_MAP),
        nativeOnlySeats: [...T3_NATIVE_ONLY_SEATS],
      }
    } catch {
      return {
        online: false,
        origin: this.origin,
        serverVersion: null,
        mappedSeats: Object.keys(T3_SEAT_MAP),
        nativeOnlySeats: [...T3_NATIVE_ONLY_SEATS],
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async #execT3Cli(args, { timeoutMs = 30_000 } = {}) {
    if (typeof this.execCliOverride === 'function') {
      return this.execCliOverride(args, { timeoutMs })
    }
    const bin = resolveT3Binary(this.t3Bin)
    if (!bin) {
      const err = new Error('Local t3 binary not found (checked RAYA_T3_BIN, ~/.t3/runtime/versions/*/t3, bridge node_modules)')
      err.code = 't3_binary_missing'
      throw err
    }
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 })
    return { stdout: String(stdout || ''), stderr: String(stderr || '') }
  }

  async issueShortLivedBearer() {
    if (typeof this.issueBearerOverride === 'function') {
      return String(await this.issueBearerOverride()).trim()
    }
    const { stdout } = await this.#execT3Cli(['auth', 'session', 'issue', '--ttl', '2m', '--token-only'], {
      timeoutMs: 8000,
    })
    const token = stdout.trim()
    if (!token) throw new Error('T3 auth session issue returned empty token')
    return token
  }

  async requestWsTicket(bearerToken) {
    const res = await this.fetchImpl(`${this.origin}/api/auth/websocket-ticket/rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearerToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    if (!res || !res.ok) {
      throw new Error(`T3 websocket-ticket exchange failed (${res ? res.status : 'no_response'})`)
    }
    const text = await res.text()
    try {
      const data = JSON.parse(text)
      const ticket = data?.ticket || data?.wsTicket || data?.token
      if (ticket) return String(ticket)
    } catch { /* plain text ticket */ }
    if (text.trim()) return text.trim()
    throw new Error('T3 websocket-ticket response did not contain ticket')
  }

  async connect() {
    if (this.closed) throw new Error('T3Bridge is closed')
    if (this.ws && this.ws.readyState === 1) return this.ws
    if (this.connectPromise) return this.connectPromise

    this.connectPromise = (async () => {
      const bearer = await this.issueShortLivedBearer()
      const ticket = await this.requestWsTicket(bearer)
      const wsUrl = `${toWsOrigin(this.origin)}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`
      const WsCtor = this.WebSocketImpl
      if (typeof WsCtor !== 'function') {
        throw new Error('WebSocket implementation unavailable in current Node runtime')
      }

      const socket = new WsCtor(wsUrl)
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try { socket.close() } catch { /* ignore */ }
          reject(new Error(`T3 WebSocket handshake timeout (${this.rpcTimeoutMs}ms)`))
        }, Math.min(this.rpcTimeoutMs, 8000))
        if (typeof timer.unref === 'function') timer.unref()

        const onOpen = () => {
          clearTimeout(timer)
          cleanup()
          resolve()
        }
        const onError = (ev) => {
          clearTimeout(timer)
          cleanup()
          reject(new Error(`T3 WebSocket connection failed: ${ev?.message || ev?.error?.message || 'error'}`))
        }
        const onClose = (ev) => {
          clearTimeout(timer)
          cleanup()
          reject(new Error(`T3 WebSocket closed during handshake (code=${ev?.code || 0})`))
        }
        const cleanup = () => {
          socket.removeEventListener('open', onOpen)
          socket.removeEventListener('error', onError)
          socket.removeEventListener('close', onClose)
        }
        socket.addEventListener('open', onOpen)
        socket.addEventListener('error', onError)
        socket.addEventListener('close', onClose)
      })

      socket.addEventListener('message', (ev) => this.#handleWsMessage(ev.data))
      socket.addEventListener('close', () => this.#handleWsDisconnect(socket))
      socket.addEventListener('error', () => { /* handled by close */ })

      this.ws = socket
      this.reconnectAttempts = 0
      return socket
    })()

    try {
      return await this.connectPromise
    } finally {
      this.connectPromise = null
    }
  }

  #handleWsDisconnect(socket) {
    if (this.ws === socket) this.ws = null
    const err = new Error('T3 WebSocket disconnected')
    err.code = 't3_ws_disconnected'
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer)
      this.pending.delete(id)
      p.reject(err)
    }
    for (const [id, st] of this.streams.entries()) {
      this.streams.delete(id)
      if (typeof st.onError === 'function') st.onError(err)
    }
  }

  #handleWsMessage(rawData) {
    const text = typeof rawData === 'string' ? rawData : Buffer.from(rawData).toString('utf8')
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    const frames = Array.isArray(parsed) ? parsed : [parsed]
    for (const frame of frames) {
      if (!frame || typeof frame !== 'object') continue
      const reqId = frame.requestId !== undefined ? String(frame.requestId) : null
      if (frame._tag === 'Exit' && reqId) {
        const pending = this.pending.get(reqId)
        if (pending) {
          clearTimeout(pending.timer)
          this.pending.delete(reqId)
          if (frame.exit?._tag === 'Success') pending.resolve(frame.exit.value)
          else pending.reject(new Error(extractRpcError(frame.exit?.cause || frame.exit)))
        }
        const stream = this.streams.get(reqId)
        if (stream) {
          this.streams.delete(reqId)
          if (frame.exit?._tag === 'Failure' && typeof stream.onError === 'function') {
            stream.onError(new Error(extractRpcError(frame.exit?.cause || frame.exit)))
          } else if (typeof stream.onEnd === 'function') {
            stream.onEnd(frame.exit?.value)
          }
        }
      } else if (frame._tag === 'Chunk' && reqId) {
        const stream = this.streams.get(reqId)
        if (stream && Array.isArray(frame.values)) {
          for (const val of frame.values) {
            if (typeof stream.onChunk === 'function') stream.onChunk(val)
          }
        }
      }
    }
  }

  async rpcRequest(tag, payload = {}) {
    const socket = await this.connect()
    const id = String(this.reqSeq++)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`T3 RPC timeout for ${tag} (${this.rpcTimeoutMs}ms)`))
      }, this.rpcTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }))
    })
  }

  async rpcStream(tag, payload = {}, { onChunk, onEnd, onError } = {}) {
    const socket = await this.connect()
    const id = String(this.reqSeq++)
    this.streams.set(id, { onChunk, onEnd, onError })
    socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }))
    return {
      requestId: id,
      unsubscribe: () => {
        if (!this.streams.has(id)) return
        this.streams.delete(id)
        if (this.ws && this.ws.readyState === 1) {
          try {
            this.ws.send(JSON.stringify({ _tag: 'Interrupt', requestId: id }))
          } catch { /* ignore */ }
        }
      },
    }
  }

  async ensureProject(cwd, { title } = {}) {
    const normalizedCwd = path.resolve(String(cwd || process.cwd()))
    if (this.projectByCwd.has(normalizedCwd)) {
      return { projectId: this.projectByCwd.get(normalizedCwd), workspaceRoot: normalizedCwd }
    }

    // 1. 先查 shell snapshot 中是否已登记同目录项目
    try {
      const snapshot = await new Promise((resolve, reject) => {
        let handle = null
        let settled = false
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true
            handle?.unsubscribe()
            resolve(null)
          }
        }, 4000)
        if (typeof timer.unref === 'function') timer.unref()
        this.rpcStream('orchestration.subscribeShell', {}, {
          onChunk: (item) => {
            if (!settled && item && item.kind === 'snapshot') {
              settled = true
              clearTimeout(timer)
              handle?.unsubscribe()
              resolve(item.snapshot || item)
            }
          },
          onError: (err) => {
            if (!settled) {
              settled = true
              clearTimeout(timer)
              reject(err)
            }
          },
        }).then((h) => { handle = h }).catch((err) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            reject(err)
          }
        })
      })
      const projects = Array.isArray(snapshot?.projects) ? snapshot.projects : []
      const hit = projects.find((p) => p && p.workspaceRoot && path.resolve(p.workspaceRoot) === normalizedCwd)
      if (hit && hit.id) {
        this.projectByCwd.set(normalizedCwd, hit.id)
        return { projectId: hit.id, workspaceRoot: normalizedCwd, title: hit.title || path.basename(normalizedCwd) }
      }
    } catch { /* fallback to project.create */ }

    // 2. 不存在则创建项目
    const projectId = makeId('project')
    const projTitle = title || path.basename(normalizedCwd) || 'Raya Workspace'
    await this.rpcRequest('projects.mutate', {
      type: 'project.create',
      commandId: makeId('cmd'),
      projectId,
      title: projTitle,
      workspaceRoot: normalizedCwd,
    })
    this.projectByCwd.set(normalizedCwd, projectId)
    return { projectId, workspaceRoot: normalizedCwd, title: projTitle }
  }

  async launchThread({
    projectId = null,
    cwd,
    agentId,
    title = '',
    text = '',
    runtimeMode = 'approval-required',
    worktree = null,
  }) {
    const safeMode = assertSupervisedRuntimeMode(runtimeMode)
    const mapping = resolveSeatMapping(agentId)
    if (!mapping) {
      const err = new Error(`Seat "${agentId}" is not mapped to T3 (stays on Raya native engine)`)
      err.code = 'seat_not_t3_mapped'
      throw err
    }

    const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd()
    let pid = projectId
    try {
      if (!pid) {
        const proj = await this.ensureProject(resolvedCwd)
        pid = proj.projectId
      }
      const payload = {
        commandId: makeId('cmd'),
        projectId: pid,
        title: String(title || text.slice(0, 60) || `${mapping.seat} task`),
        modelSelection: {
          instanceId: mapping.provider,
          provider: mapping.provider,
          model: mapping.model,
        },
        runtimeMode: safeMode,
        interactionMode: 'default',
        ...(worktree ? { workspaceStrategy: typeof worktree === 'string' ? { type: 'worktree', branch: worktree } : worktree } : {}),
        ...(text
          ? {
              initialMessage: {
                messageId: makeId('msg'),
                text: String(text),
                attachments: [],
              },
            }
          : {}),
      }
      const raw = await this.rpcRequest('orchestration.launchThread', payload)
      const threadId = raw?.threadId || raw?.thread?.id || raw?.id || null
      if (!threadId) throw new Error('T3 launchThread returned no threadId')
      return {
        threadId,
        projectId: pid,
        runtimeMode: safeMode,
        provider: mapping.provider,
        model: mapping.model,
        runId: raw?.runId || null,
        via: 'ws',
        raw,
      }
    } catch (wsErr) {
      if (!this.enableCliFallback || wsErr?.code === 'forbidden_runtime_mode') throw wsErr
      const args = [
        'thread',
        'start',
        '--provider',
        mapping.provider,
        '--model',
        mapping.model,
        '--json',
      ]
      if (title) args.push('--title', String(title))
      if (typeof worktree === 'string' && worktree) args.push('--worktree', worktree)
      args.push(resolvedCwd, String(text || 'Continue task'))
      const { stdout } = await this.#execT3Cli(args)
      const data = JSON.parse(stdout.trim())
      const threadId = data?.threadId || data?.id || null
      if (!threadId) throw wsErr
      return {
        threadId,
        projectId: data?.projectId || pid,
        runtimeMode: safeMode,
        provider: mapping.provider,
        model: mapping.model,
        runId: data?.runId || null,
        via: 'cli-fallback',
        raw: data,
      }
    }
  }

  async sendMessage({ threadId, text, mode = 'queue', targetRunId = null }) {
    if (!threadId) throw new Error('sendMessage requires threadId')
    const dispatchMode =
      mode === 'steer' && targetRunId
        ? { type: 'steer_active', targetRunId }
        : mode === 'direct' || mode === 'auto' || mode === 'steer'
          ? { type: 'start_immediately' }
          : { type: 'queue_after_active' }
    try {
      const raw = await this.rpcRequest('orchestration.dispatchCommand', {
        type: 'message.dispatch',
        commandId: makeId('cmd'),
        threadId,
        messageId: makeId('msg'),
        text: String(text || ''),
        attachments: [],
        dispatchMode,
      })
      return { ok: true, threadId, via: 'ws', raw }
    } catch (wsErr) {
      if (!this.enableCliFallback) throw wsErr
      const { stdout } = await this.#execT3Cli(['thread', 'send', '--json', threadId, String(text || '')])
      const raw = stdout.trim() ? JSON.parse(stdout.trim()) : {}
      return { ok: true, threadId, via: 'cli-fallback', raw }
    }
  }

  async getThreadProjection(threadId) {
    if (!threadId) throw new Error('getThreadProjection requires threadId')
    try {
      return await this.rpcRequest('orchestration.getThreadProjection', {
        threadId,
        acceptPrunedOffWindowMessages: true,
      })
    } catch (wsErr) {
      if (!this.enableCliFallback) throw wsErr
      const { stdout } = await this.#execT3Cli(['thread', 'show', '--json', threadId])
      return JSON.parse(stdout.trim())
    }
  }

  async subscribeThread(threadId, { afterSequence = 0, onEvent, onError, onEnd } = {}) {
    if (!threadId) throw new Error('subscribeThread requires threadId')
    let lastSequence = Number(afterSequence || 0)
    const payload = { threadId }
    if (lastSequence > 0) payload.afterSequence = lastSequence

    const handle = await this.rpcStream('orchestration.subscribeThread', payload, {
      onChunk: (item) => {
        if (!item || typeof item !== 'object') return
        const seq = Number(item.sequence ?? item.snapshotSequence ?? item.throughSequence ?? 0)
        if (seq > lastSequence) lastSequence = seq
        if (typeof onEvent === 'function') {
          onEvent({ ...item, sequence: seq || lastSequence }, item)
        }
      },
      onError,
      onEnd,
    })

    return {
      requestId: handle.requestId,
      unsubscribe: handle.unsubscribe,
      getLastSequence: () => lastSequence,
    }
  }

  async interruptThread(threadId, { runId = null, reason = 'interrupted_by_raya' } = {}) {
    if (!threadId) return { ok: false, reason: 'missing_threadId' }
    if (runId) {
      const raw = await this.rpcRequest('orchestration.dispatchCommand', {
        type: 'run.interrupt',
        commandId: makeId('cmd'),
        threadId,
        runId,
        reason,
      })
      return { ok: true, threadId, runId, raw }
    }
    const raw = await this.rpcRequest('orchestration.forceStopThread', { threadId })
    return { ok: true, threadId, raw }
  }

  async revertCheckpoint({ threadId, checkpointId, scopeId = null, restoreFiles = true }) {
    if (!threadId || !checkpointId) {
      throw new Error('revertCheckpoint requires threadId and checkpointId')
    }
    let resolvedScopeId = scopeId
    if (!resolvedScopeId) {
      try {
        const proj = await this.getThreadProjection(threadId)
        const checkpoints = proj?.checkpoints || proj?.projection?.checkpoints || []
        const hit = checkpoints.find((c) => c && (c.id === checkpointId || c.checkpointId === checkpointId))
        resolvedScopeId = hit?.scopeId || proj?.checkpointScopes?.[0]?.id || 'default'
      } catch {
        resolvedScopeId = 'default'
      }
    }
    const raw = await this.rpcRequest('orchestration.dispatchCommand', {
      type: 'checkpoint.rollback',
      commandId: makeId('cmd'),
      threadId,
      scopeId: resolvedScopeId,
      checkpointId,
      restoreFiles: restoreFiles !== false,
    })
    return { ok: true, threadId, checkpointId, scopeId: resolvedScopeId, raw }
  }

  async respondApproval({ threadId, requestId, decision = 'accept', feedback = '' }) {
    if (!threadId || !requestId) {
      throw new Error('respondApproval requires threadId and requestId')
    }
    const mapped = normalizeDecision(decision)
    const raw = await this.rpcRequest('orchestration.dispatchCommand', {
      type: 'runtime-request.respond',
      commandId: makeId('cmd'),
      threadId,
      requestId,
      decision: mapped,
      ...(feedback ? { feedback: String(feedback) } : {}),
    })
    return { ok: true, threadId, requestId, decision: mapped, raw }
  }

  close() {
    this.closed = true
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer)
      this.pending.delete(id)
      p.reject(new Error('T3Bridge closed'))
    }
    this.streams.clear()
    if (this.ws) {
      try { this.ws.close() } catch { /* ignore */ }
      this.ws = null
    }
  }
}
