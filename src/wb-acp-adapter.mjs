// WorkBuddy（CodeBuddy 桌面 sidecar）直连适配器：HTTP/SSE 实时流 + pac-shim 自愈 + 原生 session/steer
// 若桌面 sidecar 未运行或 macOS sysctl 读取失败，返回 unavailable 由上层无缝回退至 codebuddy --acp
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PAC_SHIM = path.join(HERE, 'pac-shim.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const PY_ENV = String.raw`
import ctypes, json, struct, sys
pid = int(sys.argv[1])
try:
    libc = ctypes.CDLL(None)
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0:
        print('{}'); sys.exit(0)
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        print('{}'); sys.exit(0)
    data = buf.raw[:size.value]
    argc = struct.unpack('<i', data[:4])[0]
    i = 4
    while i < len(data) and data[i] != 0: i += 1
    while i < len(data) and data[i] == 0: i += 1
    for _ in range(argc):
        while i < len(data) and data[i] != 0: i += 1
        i += 1
    env = {}
    while i < len(data):
        end = data.find(b'\0', i)
        if end < 0: break
        item = data[i:end].decode('utf-8', 'replace')
        if not item: break
        if '=' in item:
            k, v = item.split('=', 1)
            env[k] = v
        i = end + 1
    print(json.dumps(env))
except Exception:
    print('{}')
`

function execText(exe, args, options = {}) {
  return execFileSync(exe, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024, ...options })
}

function readProcessEnv(pid) {
  for (const exe of [process.env.PYTHON3, '/usr/bin/python3', '/opt/homebrew/bin/python3', 'python3'].filter(Boolean)) {
    try {
      const out = execText(exe, ['-', String(pid)], { input: PY_ENV })
      const line = String(out).trim().split('\n').filter(Boolean).pop()
      if (!line) continue
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object') return parsed
    } catch { /* try next python3 */ }
  }
  return null
}

function findListeningPort(pid) {
  for (const lsof of ['/usr/sbin/lsof', '/usr/bin/lsof', 'lsof']) {
    try {
      const out = execText(lsof, ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)])
      const match = /127\.0\.0\.1:(\d+)/.exec(out)
      if (match) return Number(match[1])
    } catch { /* ignore */ }
  }
  return null
}

function listSidecarPids() {
  for (const pgrep of ['/usr/bin/pgrep', '/opt/homebrew/bin/pgrep', 'pgrep']) {
    try {
      const out = execText(pgrep, ['-f', 'codebuddy --serve'])
      const pids = String(out)
        .split('\n')
        .map((l) => Number(l.trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
      if (pids.length) return [...new Set(pids)]
    } catch { /* ignore */ }
  }
  return []
}

async function checkGatewayHealth(port, password) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
      headers: { authorization: `Bearer ${password}` },
      signal: AbortSignal.timeout(2500),
    })
    if (!res.ok) return null
    const body = await res.json()
    return body && body.data && body.data.status === 'ok' ? body.data : null
  } catch {
    return null
  }
}

function pacAlive(sock) {
  return new Promise((resolve) => {
    if (!sock) return resolve(false)
    const socket = net.connect({ path: sock })
    const timer = setTimeout(() => { socket.destroy(); resolve(false) }, 600)
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true) })
    socket.once('error', () => { clearTimeout(timer); resolve(false) })
  })
}

export async function ensurePacShim(sock) {
  if (!sock) return true
  if (await pacAlive(sock)) return true
  try {
    if (existsSync(sock)) {
      try { unlinkSync(sock) } catch { /* ignore */ }
    }
    const child = spawn(process.execPath, [PAC_SHIM, sock], { detached: true, stdio: 'ignore' })
    child.unref()
  } catch {
    return false
  }
  for (let i = 0; i < 16; i += 1) {
    await sleep(120)
    if (await pacAlive(sock)) return true
  }
  return false
}

export async function discoverWorkBuddySidecars() {
  const found = []
  for (const pid of listSidecarPids()) {
    const env = readProcessEnv(pid)
    if (!env || !env.CODEBUDDY_GATEWAY_PASSWORD) continue
    const port = findListeningPort(pid)
    if (!port) continue
    const info = await checkGatewayHealth(port, env.CODEBUDDY_GATEWAY_PASSWORD)
    if (!info) continue
    found.push({
      pid,
      port,
      password: env.CODEBUDDY_GATEWAY_PASSWORD,
      pacSock: env.WORKBUDDY_PAC_RPC_SOCKET || '',
      sid: env.CODEBUDDY_SIDECAR_READY_SESSION_ID || '',
    })
  }
  return found
}

export async function probeWorkBuddyDesktop() {
  try {
    const sidecars = await discoverWorkBuddySidecars()
    return { available: sidecars.length > 0, sidecars }
  } catch {
    return { available: false, sidecars: [] }
  }
}

function parseSseBlock(block, onMessage) {
  for (const line of block.split('\n')) {
    if (!line.startsWith('data:')) continue
    const raw = line.slice(5).trim()
    if (!raw || raw === '[DONE]') continue
    try { onMessage(JSON.parse(raw)) } catch { /* ignore */ }
  }
}

export async function wbRpc(candidate, connectionId, id, method, params, { timeoutMs = 60000, stopWhen, onNotification, signal } = {}) {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const out = { responses: [], notifications: [] }
  try {
    const res = await fetch(`http://127.0.0.1:${candidate.port}/api/v1/acp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${candidate.password}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'acp-connection-id': connectionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`WorkBuddy ACP ${method} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
    const ct = res.headers.get('content-type') || ''
    if (ct.includes('application/json')) {
      const text = await res.text()
      try { out.responses.push(JSON.parse(text)) } catch { out.raw = text.slice(0, 300) }
      return out
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        parseSseBlock(block, (msg) => {
          if (msg.id !== undefined && msg.id !== null) out.responses.push(msg)
          else if (msg.method) {
            out.notifications.push(msg)
            if (typeof onNotification === 'function') onNotification(msg)
          }
        })
      }
      if (stopWhen && stopWhen(out)) break
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
  return out
}

async function connectGateway(candidate) {
  const res = await fetch(`http://127.0.0.1:${candidate.port}/api/v1/acp/connect`, {
    method: 'POST',
    headers: { authorization: `Bearer ${candidate.password}`, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(10000),
  })
  const body = await res.json()
  const id = body && (body.connectionId || (body.data && body.data.connectionId))
  if (!id) throw new Error(`WorkBuddy acp/connect 未返回 connectionId`)
  return id
}

// 原生 session/steer：直接往正在运行的 WorkBuddy 回合插话，不中断当前轮
export async function steerWorkBuddyDesktop({ candidate, sid, text }) {
  const target = candidate || (await discoverWorkBuddySidecars())[0]
  if (!target) return { ok: false, steered: false, reason: 'sidecar_unavailable' }
  const sessionId = sid || target.sid
  if (!sessionId) return { ok: false, steered: false, reason: 'missing_session_id' }

  await ensurePacShim(target.pacSock)
  const connectionId = await connectGateway(target)
  await wbRpc(target, connectionId, 'init', 'initialize', { protocolVersion: 1, clientCapabilities: {} }, {
    timeoutMs: 15000,
    stopWhen: (o) => o.responses.length > 0,
  })

  const blocks = [{ type: 'text', text }]
  const params = {
    sessionId,
    contentBlocks: blocks,
    clientUserMessageId: `raya-steer-${Date.now()}`,
    _meta: { 'codebuddy.ai': { queueOrigin: 'steer', queueAcceptedAt: Date.now(), contentBlocks: blocks } },
  }
  const res = await wbRpc(target, connectionId, 'steer', 'session/steer', params, {
    timeoutMs: 20000,
    stopWhen: (o) => o.responses.length > 0,
  })
  const resp = res.responses.find((r) => r.id === 'steer')
  if (resp && resp.error) return { ok: false, steered: false, error: JSON.stringify(resp.error).slice(0, 200) }
  const result = (resp && resp.result) || {}
  if (result.steered === true) {
    return { ok: true, steered: true, ownerRequestId: result.ownerRequestId || '' }
  }
  return { ok: false, steered: false, reason: result.reason || 'not_steerable' }
}

// 执行 WorkBuddy 桌面回合（流式 SSE 实时推送 onStep）
export async function runWorkBuddyDesktopTurn({ candidate, sid, cwd, prompt, timeoutMs = 240000, onStep, signal }) {
  const startedAt = Date.now()
  const target = candidate || (await discoverWorkBuddySidecars())[0]
  if (!target) throw new Error('WorkBuddy 桌面 sidecar 未运行')

  await ensurePacShim(target.pacSock)
  const connectionId = await connectGateway(target)
  await wbRpc(target, connectionId, 'init', 'initialize', { protocolVersion: 1, clientCapabilities: {} }, {
    timeoutMs: 15000,
    stopWhen: (o) => o.responses.length > 0,
    signal,
  })

  let sessionId = sid || target.sid || ''
  if (sessionId) {
    let firstRespAt = 0
    const loaded = await wbRpc(
      target,
      connectionId,
      'load',
      'session/load',
      { sessionId, cwd, mcpServers: [] },
      {
        timeoutMs: 45000,
        stopWhen: (o) => {
          if (o.responses.length && !firstRespAt) firstRespAt = Date.now()
          return Boolean(firstRespAt) && Date.now() > firstRespAt + 800
        },
        signal,
      },
    )
    if (loaded.responses[0] && loaded.responses[0].error) {
      const created = await wbRpc(target, connectionId, 'new', 'session/new', { cwd, mcpServers: [] }, {
        timeoutMs: 20000,
        stopWhen: (o) => o.responses.length > 0,
        signal,
      })
      sessionId = created.responses[0]?.result?.sessionId || sessionId
    }
  } else {
    const created = await wbRpc(target, connectionId, 'new', 'session/new', { cwd, mcpServers: [] }, {
      timeoutMs: 20000,
      stopWhen: (o) => o.responses.length > 0,
      signal,
    })
    sessionId = created.responses[0]?.result?.sessionId || ''
  }

  let textOut = ''
  let lastEmitAt = 0
  const promptRes = await wbRpc(
    target,
    connectionId,
    'prompt',
    'session/prompt',
    { sessionId, prompt: [{ type: 'text', text: prompt }] },
    {
      timeoutMs: Math.max(timeoutMs, 30000),
      stopWhen: (o) => o.responses.some((r) => r.id === 'prompt'),
      signal,
      onNotification: (n) => {
        const update = n.params && n.params.update
        if (!update) return
        if (update.sessionUpdate === 'agent_message_chunk') {
          const piece = (update.content && (update.content.text || update.content.markdown)) || ''
          textOut += piece
          const now = Date.now()
          if (typeof onStep === 'function' && piece.trim() && now - lastEmitAt >= 400) {
            lastEmitAt = now
            onStep({ op: 'THOUGHT', target: 'WorkBuddy 桌面流式输出', detail: textOut.slice(-260) })
          }
        } else if (update.sessionUpdate === 'tool_call' && typeof onStep === 'function') {
          onStep({
            op: /write|edit/i.test(String(update.kind || '')) ? 'WRITE' : /exec|bash/i.test(String(update.kind || '')) ? 'EXEC' : 'READ',
            target: String(update.title || update.kind || 'tool_call'),
            detail: JSON.stringify(update.rawInput || {}).slice(0, 240),
          })
        }
      },
    },
  )

  const resp = promptRes.responses.find((r) => r.id === 'prompt')
  if (resp && resp.error) throw new Error(`WorkBuddy session/prompt 失败：${JSON.stringify(resp.error).slice(0, 300)}`)
  return {
    summary: textOut.trim() || 'WorkBuddy 回合已完成。',
    externalSid: sessionId || null,
    stopReason: resp?.result?.stopReason || 'end_turn',
    durationMs: Date.now() - startedAt,
  }
}
