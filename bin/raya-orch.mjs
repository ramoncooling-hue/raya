#!/usr/bin/env node
// Raya 3.0 · Step 1 极薄 CLI + 本机 stdio MCP（4 工具免弹窗）
// 零外部依赖：CLI 走本机 HTTP API（RAYA_API_URL，默认 http://127.0.0.1:8790）；
// --mcp 走纯 stdio JSON-RPC 2.0，暴露 raya_orch_dispatch / raya_orch_done / raya_orch_ask / raya_orch_gate。
const DEFAULT_API_URL = 'http://127.0.0.1:8790'

const TOOLS = [
  {
    name: 'raya_orch_dispatch',
    title: 'Raya 跨 Agent 派单',
    description:
      '向另一 Agent 发起跨 Agent 派单（自动建协同 Run/任务/派单，写租约与权限红线由 Raya 内核强制校验）。返回 run / task / dispatch / preamble。',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: '工作区 ID，如 02' },
        fromSessionId: { type: 'string', description: '发起方（主）会话 ID' },
        toAgent: { type: 'string', description: '目标 Agent，如 DSH / Codex / Antigravity' },
        spec: { type: 'string', description: '任务说明（越具体越好）' },
        title: { type: 'string', description: '任务标题（可选，默认取 spec 前 120 字）' },
        toModel: { type: 'string', description: '目标模型（可选）' },
        writeScope: {
          type: 'string',
          description: "写作用域：read-only | workspace-write | path:<subpath>，默认 read-only",
        },
        permission: {
          type: 'string',
          description: '权限：read | approval-required | auto-accept-edits（不得宽于父权限，禁止 full-access）',
        },
        runId: { type: 'string', description: '复用已有协同 Run（可选）' },
        parentTaskId: { type: 'string', description: '父任务 ID（可选，用于嵌套派单，最大 3 层）' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: '依赖任务 ID 列表（可选）' },
      },
      required: ['workspaceId', 'fromSessionId', 'toAgent', 'spec'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'raya_orch_done',
    title: 'Raya 派单完工回执',
    description: '提交派单完工回执（含结论与产出文件），触发主窗口自动唤醒；旧重试或错误 dispatchId 会被拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 ID' },
        dispatchId: { type: 'string', description: '派单 ID（必须与 taskId 匹配且处于 running）' },
        summary: { type: 'string', description: '结论摘要' },
        files: { type: 'array', items: { type: 'string' }, description: '产出文件列表' },
        status: { type: 'string', enum: ['done', 'failed'], description: '回执状态，默认 done' },
      },
      required: ['taskId', 'dispatchId', 'summary'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'raya_orch_ask',
    title: 'Raya 派单向主会话提问',
    description: '子 Agent 就任务细节向主会话提问（非阻塞，任务保持 running，主窗口被唤醒）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 ID' },
        dispatchId: { type: 'string', description: '派单 ID' },
        question: { type: 'string', description: '问题正文' },
        detail: { type: 'string', description: '补充上下文（可选）' },
      },
      required: ['taskId', 'dispatchId', 'question'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'raya_orch_gate',
    title: 'Raya 派单人工决策门禁',
    description: '挂起任务并创建 DecisionGate（复用 approvals 表），等待人工放行/驳回；驳回必须填写理由。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 ID' },
        dispatchId: { type: 'string', description: '派单 ID' },
        question: { type: 'string', description: '待人工拍板的问题' },
        detail: { type: 'string', description: '补充上下文（可选）' },
        workspaceId: { type: 'string', description: '工作区 ID（可选）' },
        agent: { type: 'string', description: '发起 Agent（可选）' },
      },
      required: ['taskId', 'dispatchId', 'question'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
]

const TOOL_ROUTES = {
  raya_orch_dispatch: { path: '/api/v6/orch/dispatch', body: (a) => a },
  raya_orch_done: { path: '/api/v6/orch/done', body: (a) => a },
  raya_orch_ask: { path: '/api/v6/orch/ask', body: (a) => a },
  raya_orch_gate: { path: '/api/v6/orch/gate', body: (a) => a },
}

function apiBase() {
  return String(process.env.RAYA_API_URL || DEFAULT_API_URL).replace(/\/+$/, '')
}

async function callApi(pathname, payload = {}) {
  const headers = { 'content-type': 'application/json' }
  const token = String(process.env.RAYA_API_TOKEN || '').trim()
  if (token) headers.authorization = `Bearer ${token}`
  let res
  try {
    res = await fetch(`${apiBase()}${pathname}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload || {}),
    })
  } catch (err) {
    return {
      ok: false,
      code: 'raya_api_unreachable',
      error: `无法连接 Raya 本地 API（${apiBase()}）：${String((err && err.message) || err)}。请先 npm start 启动 raya-core，或用 RAYA_API_URL 指定地址。`,
    }
  }
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = { ok: res.ok, raw: text }
  }
  if (!body || typeof body !== 'object') body = { ok: res.ok, raw: text }
  if (body.ok === undefined) body.ok = res.ok
  if (body.ok === false && !body.code) body.code = `http_${res.status}`
  return body
}

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        out[key] = true
      } else {
        out[key] = next
        i += 1
      }
    } else {
      out._.push(token)
    }
  }
  return out
}

function splitList(value) {
  if (value === undefined || value === null || value === true) return []
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

const HELP = `raya-orch · Raya 3.0 Step 1 跨 Agent 互派 CLI

用法:
  node bin/raya-orch.mjs dispatch --workspace <ws> --from <sid> --to <agent> --spec "<任务>" [--write-scope read-only] [--model <m>]
  node bin/raya-orch.mjs done --task <taskId> --dispatch <dispatchId> --summary "<结论>" [--files "a.md,b.mjs"]
  node bin/raya-orch.mjs ask --task <taskId> --dispatch <dispatchId> --question "<问题>"
  node bin/raya-orch.mjs gate --task <taskId> --dispatch <dispatchId> --question "<待拍板>"
  node bin/raya-orch.mjs inbox --session <sid> [--unread]
  node bin/raya-orch.mjs --mcp            # 启动 stdio MCP Server（4 工具免弹窗）

环境变量:
  RAYA_API_URL    默认 http://127.0.0.1:8790
  RAYA_API_TOKEN  远程/带鉴权时使用（本机回环可省略）
`

async function runCli(argv) {
  const [command, ...rest] = argv
  const args = parseArgs(rest)

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stderr.write(HELP)
    return { ok: true, help: true }
  }

  if (command === 'dispatch') {
    const payload = {
      workspaceId: args.workspace || args['workspace-id'],
      fromSessionId: args.from || args['from-session'],
      toAgent: args.to || args.agent,
      spec: args.spec,
      title: args.title,
      toModel: args.model || null,
      writeScope: args['write-scope'] || 'read-only',
      permission: args.permission,
      runId: args.run || null,
      parentTaskId: args['parent-task'] || null,
      dependsOn: splitList(args['depends-on']),
    }
    const missing = ['workspaceId', 'fromSessionId', 'toAgent', 'spec'].filter((k) => !payload[k])
    if (missing.length) {
      return { ok: false, code: 'missing_arguments', error: `缺少参数：${missing.join(', ')}（见 --help）` }
    }
    return callApi('/api/v6/orch/dispatch', payload)
  }

  if (command === 'done') {
    const payload = {
      taskId: args.task,
      dispatchId: args.dispatch,
      summary: args.summary,
      files: splitList(args.files),
      ...(args.status !== undefined && args.status !== true ? { status: String(args.status) } : {}),
    }
    if (!payload.taskId || !payload.dispatchId || !payload.summary) {
      return { ok: false, code: 'missing_arguments', error: '缺少参数：--task / --dispatch / --summary' }
    }
    return callApi('/api/v6/orch/done', payload)
  }

  if (command === 'ask' || command === 'gate') {
    const payload = {
      taskId: args.task,
      dispatchId: args.dispatch,
      question: args.question,
      detail: args.detail || '',
      sessionId: args.session || null,
      workspaceId: args.workspace || null,
      agent: args.agent || null,
    }
    if (!payload.taskId || !payload.dispatchId || !payload.question) {
      return { ok: false, code: 'missing_arguments', error: '缺少参数：--task / --dispatch / --question' }
    }
    return callApi(command === 'ask' ? '/api/v6/orch/ask' : '/api/v6/orch/gate', payload)
  }

  if (command === 'inbox') {
    const sessionId = args.session || args['session-id']
    if (!sessionId) return { ok: false, code: 'missing_arguments', error: '缺少参数：--session' }
    const url = `${apiBase()}/api/v6/orch/inbox?sessionId=${encodeURIComponent(sessionId)}${args.unread ? '&unreadOnly=1' : ''}`
    const headers = {}
    const token = String(process.env.RAYA_API_TOKEN || '').trim()
    if (token) headers.authorization = `Bearer ${token}`
    try {
      const res = await fetch(url, { headers })
      const body = await res.json()
      return body
    } catch (err) {
      return { ok: false, code: 'raya_api_unreachable', error: `无法连接 Raya 本地 API：${String((err && err.message) || err)}` }
    }
  }

  return { ok: false, code: 'unknown_command', error: `未知命令：${command}（见 --help）` }
}

// ── stdio MCP（JSON-RPC 2.0，换行分隔，零依赖）──
function writeMessage(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

async function handleMcpMessage(raw) {
  let msg = null
  try {
    msg = JSON.parse(raw)
  } catch {
    writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }
  if (!msg || typeof msg !== 'object') {
    writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
    return
  }
  const hasId = msg.id !== undefined && msg.id !== null
  const id = hasId ? msg.id : null
  const method = String(msg.method || '')
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {}

  // 通知（无 id）一律不回包
  if (!hasId && method.startsWith('notifications/')) return

  if (method === 'initialize') {
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'raya-orch', version: '1.0.0' },
        instructions:
          'Raya 3.0 跨 Agent 互派工具。派单前确认 writeScope/permission；完工务必用 raya_orch_done 回执，否则主窗口不会自动唤醒。',
      },
    })
    return
  }

  if (method === 'ping') {
    writeMessage({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }

  if (method === 'tools/call') {
    const name = String(params.name || '')
    const route = TOOL_ROUTES[name]
    if (!route) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'unknown_tool', error: `未知工具：${name}` }) }],
          isError: true,
        },
      })
      return
    }
    const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    const body = await callApi(route.path, route.body(toolArgs))
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(body) }],
        structuredContent: body,
        isError: body.ok === false,
      },
    })
    return
  }

  writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
}

function startMcpServer() {
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let idx = buffer.indexOf('\n')
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line) {
        handleMcpMessage(line).catch((err) => {
          process.stderr.write(`[raya-orch] mcp handler error: ${String((err && err.message) || err)}\n`)
        })
      }
      idx = buffer.indexOf('\n')
    }
  })
  process.stdin.on('end', () => {
    const rest = buffer.trim()
    if (rest) handleMcpMessage(rest).finally(() => process.exit(0))
    else process.exit(0)
  })
  process.stdin.on('error', () => process.exit(0))
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--mcp')) {
    startMcpServer()
    return
  }
  const result = await runCli(argv)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exitCode = result && result.ok === false ? 1 : 0
}

main().catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, code: 'cli_crash', error: String((err && err.message) || err) }, null, 2)}\n`,
  )
  process.exitCode = 1
})
