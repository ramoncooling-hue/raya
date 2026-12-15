#!/usr/bin/env node
// Raya Core 主服务（独立原生核心，监听 127.0.0.1:8790，状态外置 ~/.config/raya/data/）
import http from 'node:http'
import crypto from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, readdirSync, statSync, lstatSync, realpathSync, openSync, readSync, closeSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  createInitialSessionState,
  reduceSessionEvent,
  computeCommandAdmission,
  capabilitiesFor,
  ADMISSION,
} from './state-machine.mjs'
import { validateApprovalDecision, validateQueueItem, SECURITY_CONTRACT } from './trust-and-queue.mjs'
import { RayaStore } from './store.mjs'
import { WorkspaceRegistry } from './workspace-registry.mjs'
import { AdapterRuntime, killProcessGroup } from './adapter-runtime.mjs'
import { isRiskyToolCall } from './acp-client.mjs'
import { ChannelGateway } from './channel-gateway.mjs'
import { FeishuWsChannel } from './channels/feishu-ws.mjs'
import { WorkspaceWatcher } from './workspace-watcher.mjs'
import { writeWikiProposal } from './wiki-proposer.mjs'
import { buildWikiGraph } from './wiki-graph.mjs'
import { HomeSteward } from './home-steward.mjs'
import { RayaScheduler } from './scheduler.mjs'
import { SessionImporter } from './session-importer.mjs'
import { RayaBrain } from './raya-brain.mjs'
import { PipelineRunner } from './pipeline-runner.mjs'
import { OrchestrationEngine, OrchestrationError } from './orchestration-engine.mjs'
import { OntoThinkBridge } from './ontothink-bridge.mjs'
import { ControlTower } from './control-tower.mjs'
import { TaskGraph } from './task-graph.mjs'
import { jumpToNativeAgent } from './native-jumper.mjs'
import { GeminiManualWatcher } from './gemini-manual-watcher.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

function loadOrCreateApiToken(dataDir, overrideToken) {
  if (overrideToken) return String(overrideToken)
  if (process.env.RAYA_API_TOKEN) return String(process.env.RAYA_API_TOKEN)
  const tokenFile = path.join(path.dirname(dataDir), 'api-token')
  try {
    if (existsSync(tokenFile)) {
      const existing = readFileSync(tokenFile, 'utf8').trim()
      if (existing.length >= 16) return existing
    }
    mkdirSync(path.dirname(tokenFile), { recursive: true })
    const token = crypto.randomBytes(24).toString('hex')
    writeFileSync(tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tokenFile, 0o600) } catch { /* ignore */ }
    return token
  } catch {
    return crypto.randomBytes(24).toString('hex')
  }
}

const TREE_IGNORE = new Set(['node_modules', '.git', '.DS_Store', '.playwright-mcp', '.gemini-task', '.vscode', '.idea'])
const PREVIEW_TEXT_EXT = new Set(['.md', '.txt', '.json', '.mjs', '.js', '.html', '.yml', '.yaml'])
const PREVIEW_MAX_BYTES = 8 * 1024

function isPathInside(root, target) {
  const r = path.resolve(root)
  const t = path.resolve(target)
  return t === r || t.startsWith(r + path.sep)
}

function resolveWithin(root, relPath) {
  const base = path.resolve(root)
  const target = path.resolve(base, String(relPath || ''))
  return isPathInside(base, target) ? target : null
}

function safeLstat(full) {
  try {
    const st = lstatSync(full)
    return { isDir: st.isDirectory(), isSymlink: st.isSymbolicLink(), size: st.size, mtimeMs: st.mtimeMs }
  } catch {
    return null
  }
}

function listDirSafe(dir, maxEntries = 80) {
  const out = []
  try {
    for (const name of readdirSync(dir)) {
      if (TREE_IGNORE.has(name)) continue
      const full = path.join(dir, name)
      const st = safeLstat(full)
      if (!st) continue
      out.push({ name, isDir: st.isDir, isSymlink: st.isSymlink, size: st.size, mtimeMs: st.mtimeMs })
      if (out.length >= maxEntries) break
    }
  } catch { /* unreadable dir -> empty */ }
  return out
}

// 安全浅层目录树（最多 2 层，不跟随符号链接）：供三栏前端文件面板只读展示
function buildWorkspaceTree(root) {
  const toNode = (e, withChildren) => {
    const node = { name: e.name, type: e.isDir ? 'dir' : 'file', size: e.size, mtimeMs: e.mtimeMs }
    if (e.isSymlink) node.symlink = true
    if (withChildren && e.isDir && !e.isSymlink) {
      node.children = listDirSafe(path.join(root, e.name)).map((c) => ({
        name: c.name,
        type: c.isDir ? 'dir' : 'file',
        size: c.size,
        mtimeMs: c.mtimeMs,
        ...(c.isSymlink ? { symlink: true } : {}),
      }))
    }
    return node
  }
  return listDirSafe(root).map((e) => toNode(e, true))
}

function workspaceFilePreview(root, relPath) {
  const target = resolveWithin(root, relPath)
  if (!target) return { status: 400, body: { ok: false, code: 'path_escape', error: '路径不可逃逸工作区' } }
  let st
  try {
    st = statSync(target)
  } catch {
    return { status: 404, body: { ok: false, code: 'not_found', error: '文件不存在' } }
  }
  if (!st.isFile()) return { status: 400, body: { ok: false, code: 'not_a_file', error: '不是文件' } }
  try {
    // 注意：macOS /var -> /private/var，需把 root 也 realpath 后再比较
    if (!isPathInside(realpathSync(path.resolve(root)), realpathSync(target))) {
      return { status: 400, body: { ok: false, code: 'path_escape', error: '符号链接指向工作区外' } }
    }
  } catch {
    return { status: 404, body: { ok: false, code: 'not_found', error: '文件不可读' } }
  }
  const ext = path.extname(target).toLowerCase()
  const meta = {
    path: String(relPath),
    name: path.basename(target),
    size: st.size,
    ext: ext || '(none)',
    mtimeMs: st.mtimeMs,
  }
  if (!PREVIEW_TEXT_EXT.has(ext)) {
    return {
      status: 200,
      body: { ok: true, ...meta, binary: true, preview: null, notice: '二进制或不支持的扩展名，仅返回元信息' },
    }
  }
  const readLen = Math.min(st.size, PREVIEW_MAX_BYTES)
  const buf = Buffer.alloc(readLen)
  let fd
  try {
    fd = openSync(target, 'r')
    if (readLen > 0) readSync(fd, buf, 0, readLen, 0)
  } catch (err) {
    return { status: 200, body: { ok: true, ...meta, binary: false, preview: null, notice: `读取失败：${err.message}` } }
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
  }
  return {
    status: 200,
    body: {
      ok: true,
      ...meta,
      binary: false,
      preview: buf.toString('utf8'),
      truncated: st.size > PREVIEW_MAX_BYTES,
      ...(st.size > PREVIEW_MAX_BYTES ? { notice: `文件 ${st.size} 字节，仅返回前 8KB` } : {}),
    },
  }
}

function readWorkbuddyModelList() {
  try {
    const arr = JSON.parse(readFileSync(path.join(os.homedir(), '.workbuddy', 'models.json'), 'utf8'))
    if (!Array.isArray(arr)) return null
    const models = arr
      .map((m) => ({ id: String(m?.id || ''), name: String(m?.name || m?.id || '') }))
      .filter((m) => m.id)
    return models.length ? models : null
  } catch { return null }
}

function readDshModelList() {
  try {
    const text = readFileSync(path.join(os.homedir(), '.dsh', 'profiles', 'acp', 'cordis.patch.yml'), 'utf8')
    const models = []
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*-\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/.exec(line)
      if (m && !models.includes(m[1])) models.push(m[1])
    }
    const provider = /^\s*provider:\s*([^\s]+)/m.exec(text)?.[1] || null
    const model = /^\s*model:\s*([^\s]+)/m.exec(text)?.[1] || null
    return models.length ? { models, defaultProvider: provider, defaultModel: model } : null
  } catch { return null }
}

// 主力席位模型清单：只读本机已知配置，绝不外呼网络 / 不阻塞；失败优雅降级到默认值
function collectAgentModels() {
  const wb = readWorkbuddyModelList()
  const dsh = readDshModelList()
  const seats = [
    {
      id: 'Antigravity',
      name: 'Antigravity（反重力）',
      models: ['gemini-4-hydrogen-low', 'gemini-4-carbon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high'],
      defaultModel: 'gemini-4-hydrogen-low',
      source: 'agy-models',
    },
    {
      id: 'DSH',
      name: 'DeepSeek Harness',
      models: Array.from(
        new Set([
          'workbuddy/deepseek-v4.1-flash',
          'workbuddy-global/deepseek-v4.1-flash',
          'workbuddy/hy4flash-free',
          'workbuddy-global/hy4flash-free',
          'workbuddy/hy4flash',
          'workbuddy-global/hy4flash',
          ...(dsh?.models?.length ? dsh.models : ['deepseek-v4.1-flash-1017', 'claude-sonnet-5', 'gemini-4-neon']),
        ]),
      ),
      defaultModel: 'workbuddy/deepseek-v4.1-flash',
      defaultProvider: 'workbuddy',
      source: dsh ? 'dsh-acp-profile' : 'reasonable-default',
    },
    {
      id: 'WorkBuddy',
      name: 'WorkBuddy',
      models: Array.from(
        new Set([
          'hy4flash-free',
          'hy4flash',
          ...(wb?.length ? wb.map((m) => m.name || m.id) : ['glm-5.3', 'deepseek-v4.1-flash', 'grok-4.7', 'gpt-6-astra']),
        ]),
      ),
      defaultModel: 'hy4flash-free',
      source: wb ? 'workbuddy-models-json' : 'reasonable-default',
      poolHint: '默认优先走 DSH 0 端口模型池中的免费混元 4 Flash（workbuddy/hy4flash-free），备选低倍率 hy4flash',
    },
    {
      id: 'Codex',
      name: 'Codex（OpenAI）',
      models: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.5', 'gpt-5.6-terra'],
      defaultModel: 'gpt-6-astra',
      source: 'reasonable-default',
    },
  ]
  return { ok: true, at: new Date().toISOString(), seats }
}

// 跨 Agent 子会话首轮衔接提示词拼装（纯函数）：融合派单 preamble + 上游父会话近期对话摘要 + OntoThink 项目上下文包
export function composeChildHandoffPrompt({ contextPack = null, recentParentMessages = [], preamble = '', spec = '' } = {}) {
  const sections = []
  const cleanPreamble = String(preamble || '').trim()
  const cleanSpec = String(spec || '').trim()
  if (cleanPreamble) {
    sections.push(cleanPreamble)
  } else if (cleanSpec) {
    sections.push(`## 本次任务说明\n${cleanSpec}`)
  }

  const parentLines = (Array.isArray(recentParentMessages) ? recentParentMessages : [])
    .filter((m) => m && String(m.content || '').trim())
    .slice(-4)
    .map((m) => {
      const who = String(m.who || m.role || '对话').trim()
      const text = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 300)
      return `- [${who}] ${text}`
    })
  if (parentLines.length > 0) {
    sections.push(`## 上游对话摘要（父会话近期消息）\n${parentLines.join('\n')}`)
  }

  const packMarkdown = typeof contextPack === 'string'
    ? contextPack.trim()
    : String(contextPack?.markdown || '').trim()
  if (packMarkdown) {
    sections.push(`## 项目与知识上下文（OntoThink）\n${packMarkdown}`)
  }

  if (cleanPreamble && cleanSpec && !cleanPreamble.includes(cleanSpec.slice(0, 60))) {
    sections.push(`## 完整任务要求\n${cleanSpec}`)
  }

  return sections.join('\n\n')
}

export function createRayaServer({
  port = Number(process.env.RAYA_PORT || process.env.RAYA_PORT || 8790),
  host = process.env.RAYA_HOST || process.env.RAYA_HOST || '127.0.0.1',
  dataDir = process.env.RAYA_DATA_DIR || path.join(os.homedir(), '.config', 'raya', 'data'),
  docsRoot,
  activeMatterRoot,
  apiToken: customApiToken,
  turnTimeoutMs,
  agentRegistry,
  wbDesktopProbe,
  t3Bridge,
  feishuChannel: customFeishuChannel,
  importerPaths,
  rayaBrain: customRayaBrain,
  disableBrainLocalCli = false,
  proposalsDir,
  wikiBaseDir,
  wikiRoot,
  externalBridgeInboxPath,
  calendarCachePath,
  enableWatcher = true,
  disableWatchers = false,
  controlTowerGeminiTasksDir,
  controlTowerStateFilePath,
  jumpExecFn = null,
  seedDemo = false,
  autoImportOnStart = false,
  disableOrchAutoWake = false,
} = {}) {
  const store = new RayaStore(dataDir)
  const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot })
  const ontothinkBridge = new OntoThinkBridge({
    dataDir,
    registry,
    wikiRoot: wikiRoot || (wikiBaseDir ? path.join(wikiBaseDir, 'wiki') : undefined),
  })
  const runtime = new AdapterRuntime({ registry, agentRegistry, turnTimeoutMs, wbDesktopProbe, t3Bridge })
  const apiToken = loadOrCreateApiToken(dataDir, customApiToken)
  const sseClients = new Set()
  const pendingPermissionWaiters = new Map() // approvalId -> { resolve, sessionId }
  const controlTowerTurnBindings = new Map() // sessionId -> { runId, taskId, workspaceId, agent, settled }
  let gateway = null
  let pipelineRunner = null
  let homeSteward = null
  let taskGraph = null

  const settleControlTowerTurn = (sessionId, { type = 'delivered', summary = '', artifacts = [] } = {}) => {
    const binding = controlTowerTurnBindings.get(sessionId)
    if (!binding || binding.settled || !taskGraph) return null
    binding.settled = true
    controlTowerTurnBindings.delete(sessionId)
    const evType = type === 'delivered' || type === 'failed' || type === 'cancelled' ? type : 'delivered'
    try {
      const res = taskGraph.recordEvent({
        runId: binding.runId,
        taskId: binding.taskId,
        type: evType,
        summary: String(summary || '').slice(0, 260),
        artifacts: Array.isArray(artifacts) ? artifacts.map(String).filter(Boolean) : [],
        source: 'control-tower-lifecycle',
      })
      broadcast('controlTower.updated', {
        reason: `turn_${evType}`,
        workspaceId: binding.workspaceId,
        sessionId,
        runId: binding.runId,
        taskId: binding.taskId,
        agent: binding.agent,
        at: new Date().toISOString(),
      })
      return res
    } catch {
      return null
    }
  }

  const rejectSessionPermissionWaiters = (sessionId, reason = 'session_aborted') => {
    for (const [apId, waiter] of pendingPermissionWaiters.entries()) {
      if (waiter.sessionId === sessionId) {
        pendingPermissionWaiters.delete(apId)
        waiter.resolve({ approved: false, reason })
      }
    }
  }

  // Startup Reconcile：重启/崩溃自恢复，清理残留孤儿进程组并收敛卡死的 running/starting 会话
  const recoveredSessions = store.reconcileInterruptedSessions(({ pgid, pid }) => {
    killProcessGroup(pgid || pid, 'SIGTERM')
  })
  const recoveredOrchDispatches = store.reconcileInterruptedOrchDispatches(recoveredSessions)

  const orchNotices = []
  const MAX_ORCH_NOTICES = 100

  function pushOrchNotice(notice) {
    if (!notice || !notice.kind) return null
    const item = {
      id: notice.id || `ntc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind: String(notice.kind),
      level: notice.level || (notice.kind === 'orch.escalation' || notice.kind === 'approval.created' ? 'action' : 'info'),
      workspaceId: String(notice.workspaceId || ''),
      runId: notice.runId || null,
      taskId: notice.taskId || null,
      dispatchId: notice.dispatchId || null,
      approvalId: notice.approvalId || null,
      agent: notice.agent || null,
      title: String(notice.title || '').slice(0, 140),
      summary: String(notice.summary || '').slice(0, 300),
      createdAt: notice.createdAt || new Date().toISOString(),
    }
    orchNotices.unshift(item)
    if (orchNotices.length > MAX_ORCH_NOTICES) orchNotices.length = MAX_ORCH_NOTICES
    broadcast('orch.notice', item)
    return item
  }

  // 广播事件（遵循 AionUi 原则：非 OPEN 绝不缓冲旧帧，重连后客户端拉全量快照）
  function broadcast(name, data) {
    if (name === 'pipeline.decisionResolved' && data?.pipelineId && homeSteward && typeof homeSteward.clearYellowAlert === 'function') {
      homeSteward.clearYellowAlert(data.pipelineId)
    }
    const payload = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res)
        continue
      }
      try {
        res.write(payload)
      } catch {
        sseClients.delete(res)
      }
    }
    if (name === 'approval.created' && data?.approval) {
      const ap = data.approval
      pushOrchNotice({
        kind: 'approval.created',
        level: 'action',
        workspaceId: ap.workspace_id || ap.workspaceId || '',
        approvalId: ap.id || null,
        agent: ap.agent || null,
        title: ap.title || '待人工拍板',
        summary: ap.detail || ap.title || '需要人工审批确认',
      })
    }
    if (
      name !== 'controlTower.updated' &&
      (name.startsWith('orch.') ||
        name === 'session.turnCompleted' ||
        name === 'conversation.turnCompleted' ||
        name.startsWith('approval.'))
    ) {
      broadcast('controlTower.updated', { reason: name, at: new Date().toISOString() })
    }
  }

  // 首次启动时在 02-raya-control-tower 种下 1 条真实工作区体检会话 + 1 条审批演示卡，开箱即可操作
  function seedIfEmpty() {
    if (store.listSessions().length > 0) return
    const ctx = registry.getWorkspaceContext('02')
    const s1 = store.createSession({
      id: 'sess-02-dsh-init',
      workspaceId: '02',
      agent: 'DSH',
      title: '#S-01 02-raya-control-tower 启动体检',
      state: createInitialSessionState(),
      liveStep: '空闲 · 已完成启动自检，随时可下发新任务',
    })
    store.addMessage({
      sessionId: s1.id,
      role: 'agent',
      who: 'DSH 总管',
      content: `Raya Core v1.0.0-alpha.1 已就绪（端口 ${port}，SQLite WAL 已启用）。已扫描工作区 ${ctx ? ctx.name : '02-raya-control-tower'}，读取到 ${ctx ? ctx.openLoops.length : 0} 条 Open Loops 与 ${ctx ? ctx.recentWorkorders.length : 0} 条最新工单。`,
      traceMeta: '2 步真实磁盘读取 · 启动自检',
      steps: [
        { op: 'READ', target: `${ctx ? ctx.path : '02-raya-control-tower'}/BRIEF.md`, detail: `已轻读 BRIEF.md（${ctx ? ctx.brief.split('\n').length : 0} 行）。`, ms: '8ms' },
        { op: 'READ', target: `${ctx ? ctx.path : '02-raya-control-tower'}/WORKORDERS.md`, detail: `已轻读前 30 行，解析出 ${ctx ? ctx.openLoops.filter((l) => !l.done).length : 0} 个未闭环待办。`, ms: '11ms' },
      ],
    })

    // 演示一条真实的 Route C Decision Gate（验证 trust.mjs ≥4 字拒绝理由）
    let apState = createInitialSessionState()
    apState = reduceSessionEvent(apState, { type: 'TURN_STARTED' }).state
    apState = reduceSessionEvent(apState, { type: 'REQUIRE_ACTION', kind: 'approval' }).state
    const s2 = store.createSession({
      id: 'sess-02-codex-gate',
      workspaceId: '02',
      agent: 'Codex',
      title: '#S-02 切换 Raya.app 默认入口至 8790',
      state: apState,
      liveStep: '等待人工审批（Decision Gate）· 批准或拒绝后自动解锁',
    })
    store.addMessage({
      sessionId: s2.id,
      role: 'agent',
      who: 'Codex',
      content: '已准备好将 `Raya.app` 的默认入口指向新版 `8790`（raya-core）。涉及桌面端入口变更，已触发置顶审批门禁。',
      traceMeta: '1 步策略检查 · 等待人工审批',
      steps: [
        { op: 'THOUGHT', target: '安全门禁检查', detail: '修改桌面端默认端口属于高影响变更，触发 Decision Gate 等待人工批准或填写 ≥4 字拒绝理由。', ms: '6ms' },
      ],
    })
    store.createApproval({
      sessionId: s2.id,
      workspaceId: '02',
      agent: 'Codex',
      kind: 'approval',
      title: '批准将 Raya.app 默认入口指向 raya-core (8790)',
      detail: '验证 trust.mjs 门禁：拒绝时必须填写至少 4 个字理由，决策将 append-only 落盘 data/decisions.jsonl。',
    })
  }
  if (seedDemo) seedIfEmpty()

  // 核心驱动：启动回合 + 实时推送 TraceStep + 回合结束自动事件驱动排空队列（告别 5 秒轮询）
  function startTurn(sessionId, prompt, { mode = 'direct', engine = null, runtimeMode = null, model = null } = {}) {
    const sess = store.getSession(sessionId)
    if (!sess) return
    const ws = registry.getWorkspaceContext(sess.workspaceId)
    const dispatchId = `dsp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`

    const { state: sStarting } = reduceSessionEvent(sess.state, { type: 'TURN_STARTED', dispatchId })
    store.updateSessionState(sessionId, sStarting, { liveStep: `启动中 · 正在唤醒 ${sess.agent}...` })
    broadcast('session.stateChanged', { sessionId, state: sStarting, capabilities: capabilitiesFor(sStarting) })

    const msgId = store.addMessage({
      sessionId,
      role: 'agent',
      who: sess.agent,
      content: '正在执行中，下方思维链与工具轨迹实时更新...',
      traceMeta: '执行中...',
      steps: [],
    })
    broadcast('session.messageAdded', { sessionId, msgId })

    let lastPersistAt = 0
    runtime.runTurn({
      session: store.getSession(sessionId),
      workspace: ws,
      prompt,
      mode,
      engine,
      runtimeMode,
      model,
      onT3Meta: ({ engine: eng, t3ThreadId, lastEventSeq }) => {
        store.updateSessionT3Meta(sessionId, { engine: eng, t3ThreadId, lastEventSeq })
      },
      onSpawn: ({ pid, pgid }) => {
        store.setActiveProcess(sessionId, { pid, pgid })
      },
      onStep: (step, allSteps) => {
        const cur = store.getSession(sessionId)
        if (!cur) return
        const { state: sRun } = reduceSessionEvent(cur.state, { type: 'TRACE_STEP', substantive: true })
        const liveStep = `运行中 [${allSteps.length} 步]：${step.op} ${step.target}`
        store.updateSessionState(sessionId, sRun, { liveStep })
        const now = Date.now()
        if (now - lastPersistAt >= 200 || allSteps.length <= 2) {
          lastPersistAt = now
          store.updateMessage(msgId, { traceMeta: `${allSteps.length} 步工具调用 · 执行中...`, steps: allSteps })
        }
        broadcast('session.traceStep', { sessionId, msgId, step, liveStep, state: sRun })
      },
      onPermissionRequest: async ({ toolCall, t3Request = null }) => {
        const cur = store.getSession(sessionId)
        if (!cur) return { approved: false, reason: 'session_missing' }
        if (!t3Request && !isRiskyToolCall(toolCall, cur.accessMode)) {
          return { approved: true, reason: 'safe_auto_allow' }
        }
        const prefix = t3Request ? 'T3 受控审批' : 'ACP 权限拦截'
        const title = `${prefix}：${toolCall.title || toolCall.kind || '高风险工具调用'}`
        const detail = `工作区 ${cur.workspaceId}（${cur.accessMode} 模式）请求执行工具：${JSON.stringify(toolCall).slice(0, 300)}`
        const ap = store.createApproval({
          sessionId,
          workspaceId: cur.workspaceId,
          agent: cur.agent,
          kind: 'approval',
          title,
          detail,
        })
        const { state: sWait } = reduceSessionEvent(cur.state, { type: 'REQUIRE_ACTION', kind: 'approval' })
        store.updateSessionState(sessionId, sWait, { liveStep: `等待审批：${title.slice(0, 50)}` })
        broadcast('approval.created', { sessionId, approval: ap, t3Request })
        broadcast('session.approvalRequested', { sessionId, approval: ap, t3Request })
        broadcast('session.stateChanged', { sessionId, state: sWait, capabilities: capabilitiesFor(sWait) })
        if (gateway) {
          gateway.notify('approval', {
            sessionId,
            workspaceId: cur.workspaceId,
            agent: cur.agent,
            approvalId: ap.id,
            title,
            detail,
          }).catch(() => {})
        }
        return new Promise((resolve) => {
          pendingPermissionWaiters.set(ap.id, { resolve, sessionId })
        })
      },
      onDone: ({ summary, externalSid, cliExternalSid, nativeChannel, steps, touchedFiles = [], readonlyViolation = [], durationMs }) => {
        rejectSessionPermissionWaiters(sessionId, 'turn_completed')
        store.clearActiveProcess(sessionId)
        const cur = store.getSession(sessionId)
        if (!cur) return
        const { state: sIdle } = reduceSessionEvent(cur.state, { type: 'TURN_COMPLETED', dispatchId })
        const suffix =
          readonlyViolation.length > 0
            ? `\n\n> ⚠️ **只读越界修改告警**：检测到 ${readonlyViolation.length} 个文件变更（\`${readonlyViolation.slice(0, 6).join('`, `')}\`），已生成复核审批卡。`
            : touchedFiles.length > 0
              ? `\n\n> 📦 本轮变更文件（${touchedFiles.length}）：\`${touchedFiles.slice(0, 6).join('`, `')}\``
              : ''
        store.updateMessage(msgId, {
          content: `${summary}${suffix}`,
          traceMeta: `${steps.length} 步工具调用 · 耗时 ${durationMs}ms`,
          steps,
        })
        const nextExternalSid = externalSid || cur.externalSid
        const nextCliExternalSid = cliExternalSid || cur.cliExternalSid
        const nextNativeChannel = nativeChannel || cur.nativeChannel
        const newlyBoundCli = Boolean(
          cliExternalSid &&
          cliExternalSid !== cur.cliExternalSid &&
          cur.agent === 'Antigravity' &&
          cur.origin === 'imported' &&
          cur.nativeChannel !== 'agv-cli',
        )
        const liveStep = readonlyViolation.length
          ? `已完成（⚠️ 检测到 ${readonlyViolation.length} 个只读越界变更）`
          : newlyBoundCli
            ? `已绑定 AGV CLI 续聊通道 ${String(cliExternalSid).slice(0, 8)}（AGV 桌面端可见可续聊）`
            : `已完成 · 耗时 ${durationMs}ms（空闲）`
        store.updateSessionState(sessionId, sIdle, {
          liveStep,
          externalSid: nextExternalSid,
          cliExternalSid: nextCliExternalSid,
          nativeChannel: nextNativeChannel,
        })
        try {
          orchEngine.settleChildSessionExit(sessionId, { failed: false, reason: 'exited_without_receipt' })
        } catch { /* ignore */ }
        settleControlTowerTurn(sessionId, {
          type: 'delivered',
          summary: summary || `${cur.agent} 执行完成`,
          artifacts: touchedFiles,
        })
        if (readonlyViolation.length > 0) {
          const ap = store.createApproval({
            sessionId,
            workspaceId: cur.workspaceId,
            agent: cur.agent,
            kind: 'approval',
            title: `只读越界修改复核（${readonlyViolation.length} 个文件）`,
            detail: `只读会话检测到文件变更：${readonlyViolation.join(', ')}。请确认是否采纳或回滚。`,
          })
          broadcast('approval.created', { sessionId, approval: ap })
        }
        const turnDonePayload = {
          sessionId,
          dispatchId,
          durationMs,
          touchedFiles,
          readonlyViolation,
          state: sIdle,
          externalSid: nextExternalSid,
          cliExternalSid: nextCliExternalSid,
          nativeChannel: nextNativeChannel,
        }
        broadcast('conversation.turnCompleted', turnDonePayload)
        broadcast('session.turnCompleted', turnDonePayload)
        if (pipelineRunner) {
          pipelineRunner.onSessionCompleted({ sessionId, summary, touchedFiles }).catch(() => {})
        }
        if (gateway) {
          gateway.notify('completed', {
            sessionId,
            workspaceId: cur.workspaceId,
            agent: cur.agent,
            summary,
            touchedFiles,
            durationMs,
          }).catch(() => {})
        }

        // 事件驱动排空队列（AionUi 核心模式：不轮询，turnCompleted 立刻消费下一条）
        const nextQueued = store.dequeueNext(sessionId)
        if (nextQueued) {
          store.addMessage({
            sessionId,
            role: 'system',
            who: 'Queue Dispatcher',
            content: `▶ 自动消费排队指令：${nextQueued.text.slice(0, 80)}`,
          })
          setImmediate(() => startTurn(sessionId, nextQueued.text, { mode: 'queued-drain' }))
        } else {
          setImmediate(() => drainParentOrchInbox(sessionId))
        }
      },
      onError: (reason) => {
        rejectSessionPermissionWaiters(sessionId, 'turn_failed')
        store.clearActiveProcess(sessionId)
        const cur = store.getSession(sessionId)
        if (!cur) return
        const { state: sErr } = reduceSessionEvent(cur.state, { type: 'TURN_FAILED', reason })
        store.updateMessage(msgId, { content: `执行中断：${reason}`, traceMeta: '执行失败' })
        store.updateSessionState(sessionId, sErr, { liveStep: `异常：${String(reason).slice(0, 60)}` })
        try {
          orchEngine.settleChildSessionExit(sessionId, { failed: true, reason })
        } catch { /* ignore */ }
        settleControlTowerTurn(sessionId, {
          type: 'failed',
          summary: String(reason || '任务执行异常退出'),
        })
        broadcast('session.stateChanged', { sessionId, state: sErr })
        if (gateway) {
          gateway.notify('alert', {
            sessionId,
            workspaceId: cur.workspaceId,
            agent: cur.agent,
            reason,
          }).catch(() => {})
        }
      },
    })
  }

  const findManualWriteConflict = (workspaceId, excludeSessionId = null) => {
    const holder = store.getWorkspaceWriteHolder(workspaceId, excludeSessionId)
    if (holder) return holder
    const leases = typeof store.listActiveWriteLeases === 'function'
      ? store.listActiveWriteLeases(workspaceId)
      : [store.findActiveWriteLease(workspaceId)].filter(Boolean)
    const conflictLease = leases.find((l) => l && (!excludeSessionId || l.toSessionId !== excludeSessionId))
    if (conflictLease) {
      return {
        id: conflictLease.toSessionId || conflictLease.id,
        agent: conflictLease.toAgent || 'Orch',
        dispatchId: conflictLease.id,
      }
    }
    return null
  }

  // 内部共享动作（供 HTTP API 与 ChannelGateway/飞书 复用）
  const dispatchNewSessionInternal = async ({
    workspaceId = '02',
    agent = 'DSH',
    accessMode = 'read',
    engine = null,
    runtimeMode = null,
    title,
    prompt,
  }) => {
    const mode = accessMode === 'write' ? 'write' : 'read'
    if (mode === 'write' && prompt && String(prompt).trim()) {
      const holder = findManualWriteConflict(workspaceId)
      if (holder) {
        return {
          ok: false,
          status: 409,
          code: 'workspace_write_locked',
          holderSessionId: holder.id,
          error: `工作区 ${workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中；请等待结束、改用只读会话或走 worktree`,
        }
      }
    }
    const id = `sess-${workspaceId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    store.createSession({
      id,
      workspaceId,
      agent,
      title: String(title || `#S-新任务 (${agent})`).slice(0, 80),
      accessMode: mode,
      engine: engine === 't3' ? 't3' : 'native',
      state: createInitialSessionState(),
    })
    broadcast('conversation.listChanged', { workspaceId, sessionId: id })
    if (prompt && String(prompt).trim()) {
      store.addMessage({ sessionId: id, role: 'user', who: 'Owner', content: String(prompt).trim() })
      startTurn(id, String(prompt).trim(), { mode: 'new-session', engine, runtimeMode })
    }
    return { ok: true, status: 200, session: store.getSession(id) }
  }

  const sendToSessionInternal = async (sessionId, { text, mode = 'queue' }) => {
    const sess = store.getSession(sessionId)
    if (!sess) return { ok: false, status: 404, error: '会话不存在' }
    const v = validateQueueItem(text, store.listQueued(sessionId))
    if (!v.ok) return { ...v, status: v.code === 'queueFull' || v.code === 'queueTooLarge' ? 409 : 400 }

    const prof = runtime.getAgentCatalog().find((a) => a.id === sess.agent) || {
      acceptsProactiveInput: true,
      nativeSteer: false,
    }
    const receipt = computeCommandAdmission(sess.state, {
      mode: mode === 'steer' ? 'steer' : 'queue',
      acceptsProactiveInput: prof.acceptsProactiveInput,
      nativeSteer: prof.nativeSteer,
    })
    if (!receipt.accepted) return { ok: false, status: 409, ...receipt }

    if (receipt.admission === ADMISSION.STARTED) {
      if (sess.accessMode === 'write') {
        const holder = findManualWriteConflict(sess.workspaceId, sessionId)
        if (holder) {
          return {
            ok: false,
            status: 409,
            code: 'workspace_write_locked',
            holderSessionId: holder.id,
            error: `工作区 ${sess.workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中`,
          }
        }
      }
      store.addMessage({ sessionId, role: 'user', who: 'Owner（直接下发）', content: v.text })
      startTurn(sessionId, v.text, { mode: 'direct' })
    } else if (receipt.admission === ADMISSION.QUEUED) {
      store.enqueue({ sessionId, text: v.text, mode: 'queue' })
      store.addMessage({ sessionId, role: 'user', who: 'Owner（已入队 · 等本回合结束自动执行）', content: v.text })
      broadcast('session.queueChanged', { sessionId, queue: store.listQueued(sessionId) })
    } else if (receipt.admission === ADMISSION.NO_TURN) {
      if (receipt.steerStrategy === 'native_steer') {
        const steered = await runtime.nativeSteer(sessionId, v.text)
        if (steered && steered.ok && steered.steered) {
          store.addMessage({ sessionId, role: 'user', who: 'Owner（原生 Steer 插话 · 未中断当前轮）', content: v.text })
          return { ok: true, status: 200, receipt: { ...receipt, steered: true } }
        }
      }
      await runtime.abort(sessionId)
      store.clearActiveProcess(sessionId)
      store.addMessage({ sessionId, role: 'user', who: 'Owner（中止当前轮并重派）', content: v.text })
      startTurn(sessionId, v.text, { mode: 'steer' })
    }
    return { ok: true, status: 200, receipt }
  }

  const decideApprovalInternal = async (apId, { decision, reason }) => {
    const ap = store.getApproval(apId)
    if (!ap) return { ok: false, status: 404, error: '审批单不存在' }
    const check = validateApprovalDecision({ decision, reason })
    if (!check.ok) return { ...check, status: 400 }

    // Step 1: decision_gate 统一交给协同引擎（含首次决议锁定与任务联动）
    if (ap.kind === 'decision_gate') {
      try {
        const result = await orchEngine.resolveGate({
          approvalId: apId,
          decision: check.decision,
          reason: check.reason,
        })
        return {
          ok: true,
          status: 200,
          orch: true,
          approval: result.approval,
          task: result.task,
          dispatch: result.dispatch,
        }
      } catch (err) {
        return {
          ok: false,
          status: (err && err.status) || 400,
          code: err && err.code,
          error: String((err && err.message) || err),
        }
      }
    }

    const decided = store.decideApproval(apId, { decision: check.decision, reason: check.reason })
    const waiter = pendingPermissionWaiters.get(apId)
    const sess = store.getSession(ap.session_id)
    if (waiter) {
      pendingPermissionWaiters.delete(apId)
      if (sess) {
        const { state: sResumed } = reduceSessionEvent(sess.state, { type: 'RESOLVE_ACTION', kind: ap.kind })
        store.updateSessionState(sess.id, sResumed, {
          liveStep: check.decision === 'approve' ? '审批已通过 · 继续执行工具调用...' : `审批已拒绝（${check.reason}）· 已通知 Agent`,
        })
        store.addMessage({
          sessionId: sess.id,
          role: 'system',
          who: 'Decision Gate · L1 实时拦截',
          content:
            check.decision === 'approve'
              ? `✅ 人工已批准（恢复挂起工具）：${ap.title}`
              : `⛔ 人工已拒绝（理由：${check.reason}），已向 ACP 返回拒绝并落盘 decisions.jsonl。`,
        })
        broadcast('session.stateChanged', { sessionId: sess.id, state: sResumed })
      }
      waiter.resolve({ approved: check.decision === 'approve', reason: check.reason })
    } else if (sess) {
      const { state: s1 } = reduceSessionEvent(sess.state, { type: 'RESOLVE_ACTION', kind: ap.kind })
      const { state: s2 } = reduceSessionEvent(s1, { type: 'RESET_TO_IDLE' })
      store.updateSessionState(sess.id, s2, {
        liveStep: check.decision === 'approve' ? '审批已通过 · 空闲' : `审批已拒绝（${check.reason}）`,
      })
      store.addMessage({
        sessionId: sess.id,
        role: 'system',
        who: 'Decision Gate · decisions.jsonl',
        content: check.decision === 'approve' ? `✅ 人工已批准：${ap.title}` : `⛔ 人工已拒绝（理由：${check.reason}），已落盘 decisions.jsonl。`,
      })
      broadcast('session.stateChanged', { sessionId: sess.id, state: s2 })
    }
    return { ok: true, status: 200, approval: decided, resumedLiveTurn: Boolean(waiter) }
  }

  const sessionImporter = new SessionImporter({
    store,
    registry,
    paths: importerPaths,
  })

  const rayaBrain =
    customRayaBrain ||
    new RayaBrain({
      store,
      registry,
      agentRegistry: runtime.agentRegistry,
      disableLocalCli: disableBrainLocalCli,
    })

  pipelineRunner = new PipelineRunner({
    store,
    registry,
    dispatchTurn: dispatchNewSessionInternal,
    broadcast,
    onYellowEscalate: async ({ pipeline, escalation }) => {
      const alertPayload = {
        pipelineId: pipeline.id,
        workspaceId: pipeline.workspaceId,
        title: pipeline.title,
        summary: escalation.decisionPrompt || escalation.reason,
        reason: escalation.reason,
        options: escalation.options,
        escalatedAt: escalation.escalatedAt,
      }
      if (homeSteward && typeof homeSteward.pushYellowAlert === 'function') {
        homeSteward.pushYellowAlert(alertPayload)
      }
      broadcast('home.yellowAlert', alertPayload)
      if (gateway) {
        await gateway.notify('yellow_escalate', alertPayload).catch(() => {})
      }
    },
  })

  function drainParentOrchInbox(sessionId) {
    if (disableOrchAutoWake || !sessionId) return null
    const sess = store.getSession(sessionId)
    if (!sess || !sess.state || sess.state.phase !== 'idle') return null
    const unread = store
      .listOrchInbox(sessionId, { unreadOnly: true })
      .filter((m) => m && m.kind === 'worker_done')
    if (unread.length === 0) return null
    store.markOrchMessagesRead(unread.map((m) => m.id))
    const sections = unread.map((m) => {
      const p = m && m.payload && typeof m.payload === 'object' ? m.payload : {}
      const toAgent = p.toAgent || '子 Agent'
      const tId = m.taskId || p.taskId || '(unknown)'
      const dId = m.dispatchId || p.dispatchId || '(unknown)'
      const files = Array.isArray(p.files) ? p.files : []
      if (p.status === 'failed') {
        return [
          `[Raya 跨 Agent 失败回执] ${toAgent} 执行失败`,
          `任务：${tId} · 派单：${dId}`,
          `失败说明：${String(p.summary || p.reason || '').slice(0, 1600) || '(无失败说明)'}`,
          `相关文件：${files.length ? files.slice(0, 20).join(', ') : '(无)'}`,
          '请检查失败原因并决定是否返工、改派或人工介入。',
        ].join('\n')
      }
      return [
        `[Raya 跨 Agent 验收唤醒] ${toAgent} 已完工`,
        `任务：${tId} · 派单：${dId}`,
        `结论：${String(p.summary || '').slice(0, 1600) || '(无结论)'}`,
        `变更文件：${files.length ? files.slice(0, 20).join(', ') : '(无)'}`,
        '请核对交付物并完成本轮验收；如需返工请走 raya_orch_done 的失败回执或返工指令。',
      ].join('\n')
    })
    const wakePrompt = sections.join('\n\n')
    const last = unread[unread.length - 1]
    const lastPayload = last && last.payload && typeof last.payload === 'object' ? last.payload : {}
    store.addMessage({
      sessionId,
      role: 'user',
      who: 'Orch Dispatcher',
      content: wakePrompt,
      traceMeta: `orch.auto_wake · count=${unread.length} · run=${last.runId || ''} · task=${last.taskId || ''} · dispatch=${last.dispatchId || ''} · agent=${lastPayload.toAgent || '子 Agent'}`,
    })
    try {
      startTurn(sessionId, wakePrompt, { mode: 'orch-wake' })
    } catch { /* 自动唤醒失败由 inbox 回执兜底，绝不打断主会话状态机 */ }
    return { ok: true, sessionId, drained: unread.length }
  }

  // Step 1: 跨 Agent 互派闭环内核（邮箱 / 写租约 / 权限红线 / DecisionGate / 级联停止）
  const orchEngine = new OrchestrationEngine({
    store,
    runtime,
    onEvent: (name, payload) => {
      const p = payload && typeof payload === 'object' ? payload : {}
      let workspaceId = p.workspaceId || ''
      let agent = p.agent || p.toAgent || null
      try {
        const dispatch = p.dispatchId ? store.getOrchDispatch(p.dispatchId) : null
        const run = p.runId ? store.getOrchRun(p.runId) : null
        workspaceId = workspaceId || dispatch?.workspaceId || run?.workspaceId || ''
        agent = agent || dispatch?.toAgent || null
        ontothinkBridge.recordOrchEvent(name, { ...p, workspaceId, agent })
      } catch { /* 知识衔接层落盘异常绝不阻断协同主链路 */ }
      broadcast(name, payload)
      if (name === 'orch.worker_done' || name === 'orch.gate_resolved' || name === 'orch.escalation' || name === 'orch.gate_requested') {
        const titleMap = {
          'orch.worker_done': `${agent || '子 Agent'} 已完工回执`,
          'orch.gate_resolved': `决策门禁已决议（${p.decision || 'decided'}）`,
          'orch.escalation': `${agent || '子 Agent'} 触发熔断升级，等待人工介入`,
          'orch.gate_requested': `${agent || '子 Agent'} 请求人工拍板`,
        }
        pushOrchNotice({
          kind: name === 'orch.gate_requested' ? 'approval.created' : name,
          level: name === 'orch.escalation' || name === 'orch.gate_requested' ? 'action' : 'info',
          workspaceId,
          runId: p.runId || null,
          taskId: p.taskId || null,
          dispatchId: p.dispatchId || null,
          approvalId: p.approvalId || null,
          agent,
          title: titleMap[name] || name,
          summary: p.summary || p.question || p.reason || p.message || '',
        })
      }
    },
    onWakeSession: ({ sessionId, runId, taskId, dispatchId, message, dispatch }) => {
      const sess = store.getSession(sessionId)
      if (!sess) return null
      const shouldAutoStart =
        !disableOrchAutoWake &&
        message &&
        message.kind === 'worker_done' &&
        sess.state &&
        sess.state.phase === 'idle'
      const liveStep =
        message && message.kind === 'gate_resolved'
          ? '协同决策门禁已决议 · 等待子 Agent 继续'
          : message && message.kind === 'question'
            ? '协同子 Agent 提问 · 等待你回复'
            : message && message.status === 'failed'
              ? '协同子任务失败 · 等待返工决策'
              : shouldAutoStart
                ? '协同子任务已回执 · 正在自动唤醒主会话验收'
                : '协同子任务已回执 · 空闲'
      store.updateSessionState(sessionId, sess.state, { liveStep })
      broadcast('orch.wake', { sessionId, runId, taskId, dispatchId, message })
      broadcast('conversation.listChanged', { workspaceId: sess.workspaceId, sessionId })
      if (message && message.kind === 'worker_done') {
        drainParentOrchInbox(sessionId)
      } else if (
        !disableOrchAutoWake &&
        message &&
        message.kind === 'gate_resolved' &&
        message.decision === 'approved' &&
        sess.state &&
        sess.state.phase !== 'starting' &&
        sess.state.phase !== 'running'
      ) {
        const resumePrompt = [
          '[Raya 决策门禁已批准] 人工已批准你的决策请求，请继续执行当前任务。',
          `任务：${taskId} · 派单：${dispatchId}`,
          message.reason ? `审批意见：${String(message.reason).slice(0, 800)}` : null,
          '完成后请调用 raya-orch done 回执结果。',
        ]
          .filter(Boolean)
          .join('\n')
        store.addMessage({
          sessionId,
          role: 'user',
          who: 'Decision Gate',
          content: resumePrompt,
          traceMeta: `orch.gate_resume · run=${runId} · task=${taskId} · dispatch=${dispatchId}`,
        })
        try {
          startTurn(sessionId, resumePrompt, { mode: 'orch-gate-resume', model: dispatch?.toModel || null })
        } catch { /* 门禁恢复启动失败由 inbox 兜底 */ }
      }
      return { ok: true, sessionId }
    },
    dispatchChild: async ({
      runId,
      taskId,
      dispatchId,
      workspaceId,
      fromSessionId,
      toAgent,
      toModel,
      title,
      prompt,
      spec,
      writeScope,
      reuseSessionId = null,
      rework = false,
    }) => {
      const existingSess = reuseSessionId ? store.getSession(reuseSessionId) : null
      const id = existingSess
        ? existingSess.id
        : `sess-orch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
      const accessMode = writeScope === 'read-only' ? 'read' : 'write'
      const ws = registry.getWorkspaceContext(workspaceId)
      const sourceCwd = ws && ws.path ? ws.path : null

      // 跨 Agent 对话无缝衔接：注入 OntoThink 上下文包 + 父会话最近 4 条有效对话摘要
      let contextPack = null
      try {
        contextPack = ontothinkBridge.buildContextPack({
          workspaceId,
          query: title || spec || '',
          maxChars: 2400,
        })
      } catch { /* 上下文包构建失败不阻断派单 */ }
      const parentSess = fromSessionId ? store.getSession(fromSessionId) : null
      const rawParentMsgs = Array.isArray(parentSess?.messages) ? parentSess.messages : []
      const dialogMsgs = rawParentMsgs.filter(
        (m) => m && ['user', 'agent', 'assistant'].includes(m.role) && String(m.content || '').trim(),
      )
      const recentParentMessages = (dialogMsgs.length > 0 ? dialogMsgs : rawParentMsgs)
        .filter((m) => m && String(m.content || '').trim())
        .slice(-4)
        .map((m) => ({
          role: m.role,
          who: m.who || m.role,
          content: String(m.content || '').trim().slice(0, 300),
        }))
      const enrichedPrompt = composeChildHandoffPrompt({
        contextPack,
        recentParentMessages,
        preamble: prompt,
        spec,
      })

      if (existingSess) {
        store.updateSessionState(id, existingSess.state, {
          liveStep: `跨 Agent 返工 · ${toAgent} 执行中`,
        })
      } else {
        store.createSession({
          id,
          workspaceId,
          agent: toAgent,
          accessMode,
          sourceCwd,
          title: `#Orch ${String(title || '跨 Agent 派单').slice(0, 60)}`,
          state: createInitialSessionState(),
          liveStep: `跨 Agent 派单 · ${toAgent} 执行中`,
        })
      }
      store.addMessage({
        sessionId: id,
        role: 'system',
        who: 'Orch Dispatcher',
        content: enrichedPrompt,
        traceMeta: `orch.${rework ? 'rework' : 'dispatch'} · run=${runId} · task=${taskId} · dispatch=${dispatchId}${toModel ? ` · model=${toModel}` : ''}`,
      })
      broadcast('conversation.listChanged', { workspaceId, sessionId: id })
      // 落库完成后异步启动子回合，避免派单事务被回合事件重入；启动前二次确认派单与运行未取消
      setImmediate(() => {
        try {
          const curDispatch = store.getOrchDispatch(dispatchId)
          const curRun = store.getOrchRun(runId)
          if (!curDispatch || curDispatch.status !== 'running' || !curRun || curRun.status === 'cancelled') return
          startTurn(id, enrichedPrompt, { mode: rework ? 'orch-rework' : 'orch-dispatch', model: toModel || null })
        } catch { /* 子回合失败由 dispatch 状态与回执兜底 */ }
      })
      return { ok: true, sessionId: id, prompt: enrichedPrompt }
    },
  })

  gateway = new ChannelGateway({
    store,
    runtime,
    rayaBrain,
    pipelineRunner,
    dispatchNewSession: dispatchNewSessionInternal,
    sendToSession: sendToSessionInternal,
    decideApproval: decideApprovalInternal,
  })
  const feishu = customFeishuChannel || new FeishuWsChannel({ gateway })
  gateway.registerChannel('feishu', feishu)

  homeSteward = new HomeSteward({
    store,
    registry,
    runtime,
    rayaBrain,
    externalBridgeInboxPath,
    calendarCachePath,
  })

  const watcher = new WorkspaceWatcher({
    registry,
    onChange: (ev) => {
      broadcast('workspace.deliverablesChanged', ev)
    },
  })

  taskGraph = new TaskGraph({ db: store.db, broadcast })

  // Startup Reconcile：收敛上次崩溃/重启时仍停留在 running 的控制塔直派 run，防止僵尸进行中小票
  if (Array.isArray(recoveredSessions) && recoveredSessions.length > 0 && store.db) {
    try {
      const recoveredSet = new Set(recoveredSessions)
      const staleCtRuns = store.db
        .prepare("SELECT id, task_id, session_ref FROM ct_runs WHERE status = 'running'")
        .all()
      for (const row of staleCtRuns) {
        if (row.session_ref && recoveredSet.has(row.session_ref)) {
          taskGraph.recordEvent({
            runId: row.id,
            taskId: row.task_id,
            type: 'failed',
            summary: '进程重启中断，已自动收敛',
            source: 'startup-reconcile',
          })
        }
      }
    } catch {
      // ignore startup reconcile errors
    }
  }

  const effectiveGeminiTasksDir =
    controlTowerGeminiTasksDir !== undefined
      ? controlTowerGeminiTasksDir
      : process.env.GEMINI_APP_RUN_STATE_DIR
        ? path.join(process.env.GEMINI_APP_RUN_STATE_DIR, 'tasks')
        : '/tmp/gemini-app-run-state/tasks'

  const geminiManualWatcher = new GeminiManualWatcher({
    stateFilePath: path.join(store.dataDir || dataDir, 'gemini-manual-sessions.json'),
    getExcludedConvIds: () => {
      const ids = new Set()
      if (effectiveGeminiTasksDir && existsSync(effectiveGeminiTasksDir)) {
        try {
          for (const name of readdirSync(effectiveGeminiTasksDir)) {
            if (!name.endsWith('.json')) continue
            try {
              const raw = JSON.parse(readFileSync(path.join(effectiveGeminiTasksDir, name), 'utf8'))
              const cid = raw?.conv_id || raw?.external_sid || raw?.externalSid
              if (cid && String(cid).trim()) ids.add(String(cid).trim())
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
      if (store.db) {
        try {
          for (const row of store.db.prepare("SELECT external_sid FROM sessions WHERE external_sid IS NOT NULL AND external_sid != ''").all()) {
            if (row?.external_sid) ids.add(String(row.external_sid).trim())
          }
        } catch { /* ignore */ }
        try {
          for (const row of store.db.prepare("SELECT session_ref FROM ct_runs WHERE session_ref IS NOT NULL AND session_ref != ''").all()) {
            if (row?.session_ref) ids.add(String(row.session_ref).trim())
          }
        } catch { /* ignore */ }
      }
      return ids
    },
    onChanged: () => {
      broadcast('controlTower.updated', { reason: 'gemini_manual_updated', at: new Date().toISOString() })
    },
  })

  const controlTower = new ControlTower({
    store,
    registry,
    taskGraph,
    broadcast,
    geminiManualWatcher,
    ...(controlTowerGeminiTasksDir !== undefined ? { geminiTasksDir: controlTowerGeminiTasksDir } : {}),
    ...(controlTowerStateFilePath !== undefined ? { stateFilePath: controlTowerStateFilePath } : {}),
  })

  const scheduler = new RayaScheduler({
    dispatchJob: dispatchNewSessionInternal,
    notify: (kind, payload) => gateway.notify(kind, payload),
  })
  scheduler.addJob({
    id: 'wiki-ingest-precheck',
    name: 'local-wiki 待入库巡检（--precheck）',
    intervalMs: 60 * 60 * 1000,
    workspaceId: '02',
    agent: 'DSH',
    accessMode: 'read',
    prompt: '扫描 local-wiki/kb/raw/提炼md/ 中待处理文档，生成 propose-only 知识提案摘要。',
    precheck: () => {
      const q = registry.precheckWikiQueue()
      return {
        shouldRun: Boolean(q.shouldWakeDsh),
        reason: q.reachable ? `pending=${q.pendingCount}` : 'wiki_raw_not_mounted',
      }
    },
  })

  const allowedOrigin = (req) => {
    const origin = req.headers.origin
    if (!origin) return null
    const reqHost = req.headers.host || `${host}:${port}`
    const allowed = new Set([
      `http://${reqHost}`,
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      ...(process.env.RAYA_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    ])
    return allowed.has(origin) ? origin : false
  }

  const hasValidBearer = (req) => {
    const auth = String(req.headers.authorization || '')
    if (!auth.startsWith('Bearer ')) return false
    const provided = auth.slice(7).trim()
    if (provided.length !== apiToken.length) return false
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(apiToken))
  }

  const hasValidCookie = (req) => {
    const raw = String(req.headers.cookie || '')
    if (!raw) return false
    for (const part of raw.split(';')) {
      const [k, ...rest] = part.trim().split('=')
      if (k === 'raya_session') {
        const provided = rest.join('=').trim()
        if (provided.length === apiToken.length && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(apiToken))) {
          return true
        }
      }
    }
    return false
  }

  const isLoopbackRemote = (req) => {
    const addr = String(req.socket?.remoteAddress || '')
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
  }

  const json = (res, status, body, req = null) => {
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }
    const okOrigin = req ? allowedOrigin(req) : null
    if (okOrigin) {
      headers['access-control-allow-origin'] = okOrigin
      headers.vary = 'Origin'
    }
    res.writeHead(status, headers)
    res.end(JSON.stringify(body))
  }

  const readJsonBody = async (req) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw ? JSON.parse(raw) : {}
  }

  // Step 1: orch_* 统一错误映射（{ ok:false, code, error }，code 与 engine/CLI/MCP 完全一致）
  const orchErrorResponse = (res, err, req = null) => {
    if (err instanceof OrchestrationError) {
      return json(res, err.status || 400, { ok: false, code: err.code, error: err.message }, req)
    }
    return json(res, 500, { ok: false, code: 'orch_internal_error', error: String((err && err.message) || err) }, req)
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    const pathname = url.pathname

    try {
      const originCheck = allowedOrigin(req)
      const authed = hasValidBearer(req) || hasValidCookie(req)
      if (originCheck === false && !authed) {
        return json(res, 403, { ok: false, code: 'forbidden_origin', error: '拒绝未授权的跨站 Origin 请求' })
      }
      // 非回环网卡访问（如 Tailscale/LAN 打开 /m）访问 /api/v6/*（除 /auth/session）必须带 Cookie 或 Bearer
      if (pathname.startsWith('/api/v6/') && pathname !== '/api/v6/auth/session' && !isLoopbackRemote(req) && !authed) {
        return json(res, 401, { ok: false, code: 'auth_required', error: '远程访问必须先通过 /api/v6/auth/session 解锁或携带 Bearer Token' }, req)
      }

      if (req.method === 'OPTIONS') {
        const headers = {
          'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
          'access-control-allow-headers': 'content-type,authorization',
        }
        if (originCheck) {
          headers['access-control-allow-origin'] = originCheck
          headers.vary = 'Origin'
        }
        res.writeHead(204, headers)
        return res.end()
      }

      // 首页 UI（桌面四栏，与 /m 物理隔离）
      if (req.method === 'GET' && (pathname === '/' || pathname === '/v6' || pathname === '/index.html')) {
        const htmlPath = path.join(ROOT, 'public', 'index.html')
        if (!existsSync(htmlPath)) return json(res, 404, { error: 'public/index.html missing' }, req)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(readFileSync(htmlPath, 'utf8'))
      }

      // 静态资源路由（支持子目录如 /assets/icons/antigravity.png，严格防路径穿越）
      if (req.method === 'GET' && pathname.startsWith('/assets/')) {
        const relAsset = pathname.slice('/assets/'.length)
        const assetsRoot = path.join(ROOT, 'public', 'assets')
        const assetPath = resolveWithin(assetsRoot, relAsset)
        if (!assetPath || !existsSync(assetPath)) return json(res, 404, { ok: false, error: 'asset not found' }, req)
        const ext = path.extname(assetPath).toLowerCase()
        const mime =
          ext === '.webp' ? 'image/webp'
            : ext === '.png' ? 'image/png'
              : ext === '.svg' ? 'image/svg+xml'
                : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
                  : 'application/octet-stream'
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=3600' })
        return res.end(readFileSync(assetPath))
      }

      // 移动轻页 /m（Tailscale / LAN 兜底，首屏换 HttpOnly Cookie，绝不长期把 Token 放 URL query）
      if (req.method === 'GET' && (pathname === '/m' || pathname === '/mobile' || pathname === '/mobile.html')) {
        const htmlPath = path.join(ROOT, 'public', 'mobile.html')
        if (!existsSync(htmlPath)) return json(res, 404, { error: 'public/mobile.html missing' }, req)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(readFileSync(htmlPath, 'utf8'))
      }

      // 移动端 Token 换取 HttpOnly; SameSite=Strict Cookie
      if (req.method === 'POST' && pathname === '/api/v6/auth/session') {
        const body = await readJsonBody(req)
        const provided = String(body.token || '').trim()
        if (provided.length !== apiToken.length || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(apiToken))) {
          return json(res, 401, { ok: false, code: 'invalid_token', error: 'Token 校验失败' }, req)
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'set-cookie': `raya_session=${apiToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`,
        })
        return res.end(JSON.stringify({ ok: true }))
      }

      // 外部通道状态（飞书长连接 + /m 轻页绑定信息）
      if (req.method === 'GET' && pathname === '/api/v6/channels/status') {
        return json(
          res,
          200,
          {
            ok: true,
            feishu: feishu.status,
            mobile: { path: '/m', bindHost: host, port, remoteEnabled: host !== '127.0.0.1' && host !== 'localhost' },
          },
          req,
        )
      }

      // SSE 实时事件流
      if (req.method === 'GET' && pathname === '/api/v6/events') {
        const headers = {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        }
        if (originCheck) {
          headers['access-control-allow-origin'] = originCheck
          headers.vary = 'Origin'
        }
        res.writeHead(200, headers)
        res.write(`event: realtime.connected\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      // 健康检查与能力探测
      if (req.method === 'GET' && pathname === '/api/v6/health') {
        return json(
          res,
          200,
          {
            ok: true,
            name: 'Raya',
            version: '1.1.0',
            port,
            sqlite: store.dbPath,
            recoveredSessions,
            recoveredOrchDispatches,
            agents: runtime.getAgentCatalog(),
            securityContract: SECURITY_CONTRACT,
          },
          req,
        )
      }

      // 实时 Agent 探活与能力位（Phase 1a + 1b，含 WorkBuddy 桌面 sidecar 实时探测）
      if (req.method === 'GET' && pathname === '/api/v6/agents/probe') {
        const agents = await runtime.probeAgentsAsync()
        return json(res, 200, { ok: true, at: new Date().toISOString(), agents }, req)
      }

      // Raya 3.0 三栏前端只读配套接口（零外部依赖）
      // 主力席位模型清单：只读本机配置，失败降级，绝不外呼网络
      if (req.method === 'GET' && pathname === '/api/v6/agents/models') {
        return json(res, 200, collectAgentModels(), req)
      }

      // workspace 安全浅层目录树（最多 2 层）+ 近期交付物 + folders 数组
      const filesMatch = /^\/api\/v6\/workspaces\/([^/]+)\/files$/.exec(pathname)
      if (req.method === 'GET' && filesMatch) {
        const wsId = decodeURIComponent(filesMatch[1])
        const ws = registry.listWorkspaces().find((w) => w.id === wsId)
        if (!ws) return json(res, 404, { ok: false, error: '工作区不存在' }, req)
        const root = path.resolve(ws.path)
        if (!existsSync(root) || !statSync(root).isDirectory()) {
          return json(res, 404, { ok: false, error: '工作区目录未挂载' }, req)
        }
        const tree = buildWorkspaceTree(root)
        const deliverablesDir = path.join(root, '03-deliverables')
        const deliverables = listDirSafe(deliverablesDir, 30)
          .filter((e) => !e.isDir)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 12)
          .map((e) => ({ name: e.name, path: `03-deliverables/${e.name}`, size: e.size, mtimeMs: e.mtimeMs }))
        const folders = tree.filter((e) => e.type === 'dir').map((e) => e.name)
        const rootDocs = tree.filter((e) => e.type === 'file' && ['BRIEF.md', 'WORKORDERS.md'].includes(e.name))
        return json(res, 200, {
          ok: true,
          workspaceId: wsId,
          root,
          tree,
          folders,
          rootDocs,
          deliverables,
        }, req)
      }

      // workspace 内文本文件只读预览（8KB 上限，严格防逃逸，二进制/超大优雅降级）
      const previewMatch = /^\/api\/v6\/workspaces\/([^/]+)\/file-preview$/.exec(pathname)
      if (req.method === 'GET' && previewMatch) {
        const wsId = decodeURIComponent(previewMatch[1])
        const ws = registry.listWorkspaces().find((w) => w.id === wsId)
        if (!ws) return json(res, 404, { ok: false, error: '工作区不存在' }, req)
        // 防御：绝对路径与 .. 段落统一视为逃逸；resolveWithin 再做前缀校验兜底
        const rel = String(url.searchParams.get('path') || '')
        if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
          return json(res, 403, { ok: false, code: 'path_escape', error: '路径不可逃逸工作区' }, req)
        }
        const result = workspaceFilePreview(path.resolve(ws.path), rel)
        return json(res, result.status, result.body, req)
      }

      // 纯本地 T3 执行底座健康与映射席位状态
      if (req.method === 'GET' && pathname === '/api/v6/engine/t3/status') {
        const status = await runtime.getT3Status()
        return json(res, 200, { ok: true, at: new Date().toISOString(), ...status }, req)
      }

      // 纯本地 T3 作战室免密配对直达 URL（仅限 127.0.0.1:3773，供 Raya.app 原生双视图使用）
      if (req.method === 'GET' && pathname === '/api/v6/engine/t3/embed-url') {
        const status = await runtime.getT3Status()
        if (!status?.online) {
          return json(res, 200, { ok: true, online: false, url: null }, req)
        }
        try {
          const t3Bin = runtime.t3Bridge?.resolveT3Binary?.()
            || path.resolve(ROOT, '../20261211_t3_raya_bridge/node_modules/.bin/t3')
          const raw = execFileSync(t3Bin, ['auth', 'pairing', 'create', '--ttl', '24h', '--label', 'Raya.app local view', '--json'], {
            encoding: 'utf8',
            timeout: 6000,
          })
          const parsed = JSON.parse(raw)
          const cred = parsed?.credential
          const origin = status.origin || 'http://127.0.0.1:3773'
          const url = cred ? `${origin}/pair#token=${encodeURIComponent(cred)}` : `${origin}/`
          return json(res, 200, { ok: true, online: true, origin, url, expiresAt: parsed?.expiresAt || null }, req)
        } catch (err) {
          return json(res, 200, { ok: true, online: true, origin: status.origin || 'http://127.0.0.1:3773', url: `${status.origin || 'http://127.0.0.1:3773'}/`, warning: err.message }, req)
        }
      }

      // 截图/图片附件安全上传与回显（供 Raya 对话框 ⌘V 粘贴截图与所有 Agent 读取绝对路径）
      if (req.method === 'POST' && pathname === '/api/v6/attachments/upload') {
        const body = await readJsonBody(req)
        const dataUrl = String(body.dataUrl || '').trim()
        const m = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
        if (!m) return json(res, 400, { ok: false, error: '仅支持 PNG/JPEG/WEBP/GIF 图片' }, req)
        const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
        const buf = Buffer.from(m[2], 'base64')
        if (buf.length > 10 * 1024 * 1024) return json(res, 413, { ok: false, error: '单张截图不能超过 10MB' }, req)
        const attachDir = path.join(store.dataDir, 'attachments')
        mkdirSync(attachDir, { recursive: true })
        const name = `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`
        const absPath = path.join(attachDir, name)
        writeFileSync(absPath, buf)
        return json(res, 200, { ok: true, name, path: absPath, url: `/api/v6/attachments/${name}`, size: buf.length }, req)
      }
      const attachGet = /^\/api\/v6\/attachments\/([a-zA-Z0-9._-]+)$/.exec(pathname)
      if (req.method === 'GET' && attachGet) {
        const safeName = attachGet[1]
        const attachDir = path.join(store.dataDir, 'attachments')
        const absPath = resolveWithin(attachDir, safeName)
        if (!absPath || !existsSync(absPath)) return json(res, 404, { ok: false, error: '附件不存在' }, req)
        const ext = path.extname(safeName).toLowerCase()
        const mime = ext === '.jpg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png'
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=3600' })
        res.end(readFileSync(absPath))
        return
      }

      // 本机交付物安全直达：打开预览（open）或在 Finder 中高亮定位（open -R）
      if (req.method === 'POST' && (pathname === '/api/v6/fs/open' || pathname === '/api/v6/fs/reveal')) {
        const body = await readJsonBody(req)
        const docsRoot = path.resolve(registry.docsRoot || path.join(os.homedir(), 'Documents'))
        let rawPath = String(body.path || '').trim()
        if (rawPath.startsWith('file://')) {
          try {
            rawPath = decodeURIComponent(new URL(rawPath).pathname)
          } catch {
            rawPath = rawPath.replace(/^file:\/\//, '')
          }
        }
        rawPath = rawPath.replace(/#.*$/, '')
        let resolved = ''
        if (rawPath && path.isAbsolute(rawPath)) {
          resolved = path.resolve(rawPath)
        } else if (body.workspaceId && (body.relativePath || rawPath)) {
          const ws = registry.listWorkspaces().find((w) => w.id === String(body.workspaceId))
          if (ws && ws.path) {
            resolved = path.resolve(ws.path, String(body.relativePath || rawPath))
          }
        }
        const allowedLessonsMd = path.resolve(store.dataDir || dataDir, 'wall-lessons.md')
        const isInsideDocsRoot = resolved && (resolved.startsWith(`${docsRoot}${path.sep}`) || resolved === docsRoot)
        const isAllowedLessonsMd = resolved && resolved === allowedLessonsMd
        if (!resolved || (!isInsideDocsRoot && !isAllowedLessonsMd)) {
          return json(res, 403, { ok: false, error: '仅允许打开工作区根目录内的本地文件' }, req)
        }
        if (!existsSync(resolved)) {
          return json(res, 404, { ok: false, error: `文件不存在：${path.basename(resolved)}` }, req)
        }
        const openArgs = pathname.endsWith('/reveal') ? ['-R', resolved] : [resolved]
        const child = spawn('open', openArgs, { detached: true, stdio: 'ignore' })
        child.unref()
        return json(res, 200, { ok: true, action: pathname.endsWith('/reveal') ? 'reveal' : 'open', path: resolved }, req)
      }

      // 1. 列出 02~11 工作区（使用轻量 listSessionsSummary，彻底消除 N+1 查询）
      if (req.method === 'GET' && pathname === '/api/v6/workspaces') {
        const allSessions = store.listSessionsSummary()
        const pendingApprovals = store.listPendingApprovals()
        const workspaces = registry.listWorkspaces().map((w) => {
          const wsSessions = allSessions.filter((s) => s.workspaceId === w.id)
          const needsYouCount = pendingApprovals.filter((a) => a.workspace_id === w.id).length
          const runningCount = wsSessions.filter((s) => s.state.phase === 'running' || s.state.phase === 'starting').length
          const writeHolder = wsSessions.find(
            (s) => s.accessMode === 'write' && (s.state.phase === 'running' || s.state.phase === 'starting'),
          )
          return {
            ...w,
            sessionCount: wsSessions.length,
            runningCount,
            needsYouCount,
            writeLockedBy: writeHolder ? writeHolder.id : null,
          }
        })
        return json(res, 200, { ok: true, workspaces, agents: runtime.getAgentCatalog() }, req)
      }

      // 2. 获取单个工作区完整上下文 + 其名下所有会话
      const wsMatch = /^\/api\/v6\/workspaces\/([^/]+)\/context$/.exec(pathname)
      if (req.method === 'GET' && wsMatch) {
        const wsId = decodeURIComponent(wsMatch[1])
        const context = registry.getWorkspaceContext(wsId)
        if (!context) return json(res, 404, { ok: false, error: '工作区不存在' }, req)
        const catalog = new Map(runtime.getAgentCatalog().map((a) => [a.id, a]))
        const sessions = store.listSessions(wsId).map((s) => {
          const prof = catalog.get(s.agent) || { acceptsProactiveInput: true }
          return { ...s, capabilities: capabilitiesFor(s.state, prof) }
        })
        return json(res, 200, { ok: true, workspace: context, sessions }, req)
      }

      // 3. 在指定工作区内创建新并行会话（支持 read/write 租约校验 + 可选 T3 引擎与受控 runtimeMode）
      if (req.method === 'POST' && pathname === '/api/v6/sessions') {
        const body = await readJsonBody(req)
        const workspaceId = String(body.workspaceId || '02')
        const agent = String(body.agent || 'DSH')
        const accessMode = body.accessMode === 'write' ? 'write' : 'read'
        const engine = body.engine === 't3' ? 't3' : 'native'
        const runtimeMode = body.runtimeMode ? String(body.runtimeMode) : null
        const title = String(body.title || `#S-新任务 (${agent})`).slice(0, 80)
        if (accessMode === 'write' && body.prompt && String(body.prompt).trim()) {
          const holder = findManualWriteConflict(workspaceId)
          if (holder) {
            return json(
              res,
              409,
              {
                ok: false,
                code: 'workspace_write_locked',
                holderSessionId: holder.id,
                error: `工作区 ${workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中；请等待结束、改用只读会话或走 worktree`,
              },
              req,
            )
          }
        }
        const id = `sess-${workspaceId}-${Date.now().toString(36)}`
        const wsMeta = registry.getWorkspaceContext(workspaceId)
        const model = body.model ? String(body.model).trim() : null
        store.createSession({
          id,
          workspaceId,
          agent,
          title,
          accessMode,
          engine,
          sourceCwd: wsMeta && wsMeta.path ? wsMeta.path : '',
          state: createInitialSessionState(),
        })
        broadcast('conversation.listChanged', { workspaceId, sessionId: id })
        if (body.prompt && String(body.prompt).trim()) {
          store.addMessage({ sessionId: id, role: 'user', who: 'Owner', content: String(body.prompt).trim() })
          startTurn(id, String(body.prompt).trim(), { mode: 'new-session', engine, runtimeMode, model })
        }
        return json(res, 200, { ok: true, session: store.getSession(id) }, req)
      }

      // 4. 向会话发送消息（严格返回三态准入回执：started | queued | noturn）
      const sendMatch = /^\/api\/v6\/sessions\/([^/]+)\/send$/.exec(pathname)
      if (req.method === 'POST' && sendMatch) {
        const sessionId = decodeURIComponent(sendMatch[1])
        const sess = store.getSession(sessionId)
        if (!sess) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        const body = await readJsonBody(req)
        const mode = body.mode === 'steer' ? 'steer' : 'queue'
        const v = validateQueueItem(body.text, store.listQueued(sessionId))
        if (!v.ok) return json(res, v.code === 'queueFull' || v.code === 'queueTooLarge' ? 409 : 400, v, req)

        const prof = runtime.getAgentCatalog().find((a) => a.id === sess.agent) || {
          acceptsProactiveInput: true,
          nativeSteer: false,
        }
        const receipt = computeCommandAdmission(sess.state, {
          mode,
          acceptsProactiveInput: prof.acceptsProactiveInput,
          nativeSteer: prof.nativeSteer,
        })
        if (!receipt.accepted) return json(res, 409, { ok: false, ...receipt }, req)

        if (receipt.admission === ADMISSION.STARTED) {
          if (sess.accessMode === 'write') {
            const holder = findManualWriteConflict(sess.workspaceId, sessionId)
            if (holder) {
              return json(
                res,
                409,
                {
                  ok: false,
                  code: 'workspace_write_locked',
                  holderSessionId: holder.id,
                  error: `工作区 ${sess.workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中`,
                },
                req,
              )
            }
          }
          const model = body.model ? String(body.model).trim() : null
          store.addMessage({ sessionId, role: 'user', who: 'Owner（直接下发）', content: v.text })
          startTurn(sessionId, v.text, { mode: 'direct', model })
        } else if (receipt.admission === ADMISSION.QUEUED) {
          store.enqueue({ sessionId, text: v.text, mode: 'queue' })
          store.addMessage({ sessionId, role: 'user', who: 'Owner（已入队 · 等本回合结束自动执行）', content: v.text })
          broadcast('session.queueChanged', { sessionId, queue: store.listQueued(sessionId) })
        } else if (receipt.admission === ADMISSION.NO_TURN) {
          if (receipt.steerStrategy === 'native_steer') {
            const steered = await runtime.nativeSteer(sessionId, v.text)
            if (steered && steered.ok && steered.steered) {
              store.addMessage({ sessionId, role: 'user', who: 'Owner（原生 Steer 插话 · 未中断当前轮）', content: v.text })
              return json(res, 200, { ok: true, receipt: { ...receipt, steered: true } }, req)
            }
          }
          await runtime.abort(sessionId)
          store.clearActiveProcess(sessionId)
          store.addMessage({
            sessionId,
            role: 'user',
            who: 'Owner（中止当前轮并重派）',
            content: v.text,
          })
          const steerModel = body.model ? String(body.model).trim() : null
          startTurn(sessionId, v.text, { mode: 'steer', model: steerModel })
        }
        return json(res, 200, { ok: true, receipt }, req)
      }

      // 5. 取消正在运行的会话
      const cancelMatch = /^\/api\/v6\/sessions\/([^/]+)\/cancel$/.exec(pathname)
      if (req.method === 'POST' && cancelMatch) {
        const sessionId = decodeURIComponent(cancelMatch[1])
        const sess = store.getSession(sessionId)
        if (!sess) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        rejectSessionPermissionWaiters(sessionId, 'cancelled_by_user')
        await runtime.abort(sessionId)
        store.clearActiveProcess(sessionId)
        const { state: sIdle, ignored } = reduceSessionEvent(sess.state, { type: 'TURN_CANCELLED' })
        if (ignored) return json(res, 409, { ok: false, error: '当前会话未在运行中，无需取消' }, req)
        store.updateSessionState(sessionId, sIdle, { liveStep: '已被人工取消（空闲）' })
        settleControlTowerTurn(sessionId, { type: 'cancelled', summary: '已被人工取消' })
        store.addMessage({ sessionId, role: 'system', who: 'System', content: '⏹ 已按你的指令中止当前回合。' })
        broadcast('session.stateChanged', { sessionId, state: sIdle })
        return json(res, 200, { ok: true, state: sIdle }, req)
      }

      // 5.5 Checkpoint 回退钩子（通过 T3 纯本地底座回退指定检查点）
      const revertMatch = /^\/api\/v6\/sessions\/([^/]+)\/revert$/.exec(pathname)
      if (req.method === 'POST' && revertMatch) {
        const sessionId = decodeURIComponent(revertMatch[1])
        const sess = store.getSession(sessionId)
        if (!sess) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        if (!sess.t3ThreadId) {
          return json(res, 409, { ok: false, code: 'not_t3_session', error: '该会话未绑定 T3 线程，不支持 Checkpoint 回退' }, req)
        }
        const body = await readJsonBody(req)
        const checkpointId = String(body.checkpointId || '').trim()
        if (!checkpointId) {
          return json(res, 400, { ok: false, error: '缺少 checkpointId 参数' }, req)
        }
        const result = await runtime.revertCheckpoint({
          threadId: sess.t3ThreadId,
          checkpointId,
          scopeId: body.scopeId || null,
          restoreFiles: body.restoreFiles !== false,
        })
        store.addMessage({
          sessionId,
          role: 'system',
          who: 'T3 Checkpoint',
          content: `⏪ 已回退至检查点 \`${checkpointId}\`（thread: \`${sess.t3ThreadId}\`）。`,
        })
        broadcast('session.reverted', { sessionId, threadId: sess.t3ThreadId, checkpointId })
        return json(res, 200, { ok: true, sessionId, threadId: sess.t3ThreadId, checkpointId, result }, req)
      }

      // 6. 指向式交接（写租约安全转移 + 打包源会话结论 + 原子落盘 WORKORDERS.md 第 1 行 + 拉起目标新线程）
      const handoffMatch = /^\/api\/v6\/sessions\/([^/]+)\/handoff$/.exec(pathname)
      if (req.method === 'POST' && handoffMatch) {
        const srcId = decodeURIComponent(handoffMatch[1])
        const src = store.getSession(srcId)
        if (!src) return json(res, 404, { ok: false, error: '源会话不存在' }, req)
        const body = await readJsonBody(req)
        const targetAgent = String(body.targetAgent || '').trim()
        if (!targetAgent) return json(res, 400, { ok: false, error: '必须明确指定目标 targetAgent' }, req)
        const targetAccessMode = body.accessMode === 'write' ? 'write' : 'read'
        const instruction = String(body.instruction || '').trim() || `请承接 ${src.agent}（${src.title}）的产出继续推进。`
        const keepSourceRunning = body.keepSourceRunning !== false
        const writeWorkorder = body.writeWorkorder !== false

        // 写租约检查：若目标需要写权限，且保活源会话或其他会话占用写租约，则显式 409 拒收
        if (targetAccessMode === 'write') {
          const holder = findManualWriteConflict(src.workspaceId, keepSourceRunning ? null : srcId)
          if (holder) {
            return json(
              res,
              409,
              {
                ok: false,
                code: 'workspace_write_locked',
                holderSessionId: holder.id,
                error: `工作区 ${src.workspaceId} 写租约正被 ${holder.id}（${holder.agent}）占用；请设 keepSourceRunning:false 移交写租约或降级只读`,
              },
              req,
            )
          }
        }

        let woResult = null
        if (writeWorkorder) {
          woResult = registry.prependWorkorder(src.workspaceId, {
            agent: `${src.agent}→${targetAgent}`,
            status: 'DOING',
            task: `指向式交接：${instruction.slice(0, 70)}`,
            outputPath: `session:${srcId}`,
            openLoop: `等待 ${targetAgent} 承接闭环`,
          })
        }

        if (!keepSourceRunning) {
          rejectSessionPermissionWaiters(srcId, 'handed_off')
          await runtime.abort(srcId)
          store.clearActiveProcess(srcId)
          const { state: sIdle } = reduceSessionEvent(src.state, { type: 'RESET_TO_IDLE' })
          store.updateSessionState(srcId, sIdle, { liveStep: `已交接给 ${targetAgent} 并释放租约` })
          settleControlTowerTurn(srcId, { type: 'cancelled', summary: `已交接给 ${targetAgent}` })
        }

        const lastAgentMsg = [...(src.messages || [])].reverse().find((m) => m.role === 'agent')
        const handoffPrompt = [
          `【跨 Agent 定向交接：${src.agent} → ${targetAgent}】`,
          `交接指令：${instruction}`,
          lastAgentMsg ? `上一棒结论摘要：\n${String(lastAgentMsg.content || '').slice(0, 800)}` : null,
          `约束：工作区 ${src.workspaceId}，本次权限 ${targetAccessMode}，知识写回仅限 propose-only。`,
        ]
          .filter(Boolean)
          .join('\n\n')

        const targetId = `sess-${src.workspaceId}-ho-${Date.now().toString(36)}`
        const targetSess = store.createSession({
          id: targetId,
          workspaceId: src.workspaceId,
          agent: targetAgent,
          accessMode: targetAccessMode,
          title: `#Handoff 承接 ${src.agent} 交接`,
          state: createInitialSessionState(),
        })
        store.addMessage({
          sessionId: targetId,
          role: 'system',
          who: `指向式交接 (${src.agent} → ${targetAgent})`,
          content: `📦 交接指令：${instruction}\n🔐 目标权限：${targetAccessMode}\n${woResult && woResult.ok ? '✅ 已自动原子写入 WORKORDERS.md 第 1 行' : 'ℹ️ 当前未写入磁盘工单（工作区未挂载或已关闭写入）'}`,
        })
        broadcast('conversation.listChanged', { workspaceId: src.workspaceId, sessionId: targetId })
        startTurn(targetId, handoffPrompt, { mode: `handoff-from-${src.agent}` })
        return json(res, 200, { ok: true, targetSession: targetSess, workorder: woResult }, req)
      }

      // 7. Decision Gate 审批决策（强制走 trust.mjs ≥4 字理由校验）
      const apMatch = /^\/api\/v6\/approvals\/([^/]+)\/decide$/.exec(pathname)
      if (req.method === 'POST' && apMatch) {
        const apId = decodeURIComponent(apMatch[1])
        const ap = store.getApproval(apId)
        if (!ap) return json(res, 404, { ok: false, error: '审批单不存在' })
        const body = await readJsonBody(req)
        const check = validateApprovalDecision(body)
        if (!check.ok) return json(res, 400, check)

        // Step 1: decision_gate 走协同引擎（首次决议锁定 + 任务恢复/失败联动唤醒）
        if (ap.kind === 'decision_gate') {
          try {
            const result = await orchEngine.resolveGate({
              approvalId: apId,
              decision: check.decision,
              reason: check.reason,
            })
            return json(
              res,
              200,
              {
                ok: true,
                orch: true,
                approval: result.approval,
                task: result.task,
                dispatch: result.dispatch,
              },
              req,
            )
          } catch (err) {
            return orchErrorResponse(res, err, req)
          }
        }

        const decided = store.decideApproval(apId, { decision: check.decision, reason: check.reason })
        const waiter = pendingPermissionWaiters.get(apId)
        const sess = store.getSession(ap.session_id)
        if (waiter) {
          pendingPermissionWaiters.delete(apId)
          if (sess) {
            const { state: sResumed } = reduceSessionEvent(sess.state, { type: 'RESOLVE_ACTION', kind: ap.kind })
            store.updateSessionState(sess.id, sResumed, {
              liveStep: check.decision === 'approve' ? '审批已通过 · 继续执行工具调用...' : `审批已拒绝（${check.reason}）· 已通知 Agent`,
            })
            store.addMessage({
              sessionId: sess.id,
              role: 'system',
              who: 'Decision Gate · L1 实时拦截',
              content:
                check.decision === 'approve'
                  ? `✅ 人工已批准（恢复挂起工具）：${ap.title}`
                  : `⛔ 人工已拒绝（理由：${check.reason}），已向 ACP 返回拒绝并落盘 decisions.jsonl。`,
            })
            broadcast('session.stateChanged', { sessionId: sess.id, state: sResumed })
          }
          waiter.resolve({ approved: check.decision === 'approve', reason: check.reason })
        } else if (sess) {
          const { state: s1 } = reduceSessionEvent(sess.state, { type: 'RESOLVE_ACTION', kind: ap.kind })
          const { state: s2 } = reduceSessionEvent(s1, { type: 'RESET_TO_IDLE' })
          store.updateSessionState(sess.id, s2, {
            liveStep: check.decision === 'approve' ? '审批已通过 · 空闲' : `审批已拒绝（${check.reason}）`,
          })
          store.addMessage({
            sessionId: sess.id,
            role: 'system',
            who: 'Decision Gate · decisions.jsonl',
            content: check.decision === 'approve' ? `✅ 人工已批准：${ap.title}` : `⛔ 人工已拒绝（理由：${check.reason}），已落盘 decisions.jsonl。`,
          })
          broadcast('session.stateChanged', { sessionId: sess.id, state: s2 })
        }
        return json(res, 200, { ok: true, approval: decided, resumedLiveTurn: Boolean(waiter) }, req)
      }

      // 8. Orca --precheck 思路：先检查 local-wiki 待入库队列
      if (req.method === 'GET' && pathname === '/api/v6/wiki/precheck') {
        return json(res, 200, { ok: true, ...registry.precheckWikiQueue() }, req)
      }

      // 9. local-wiki 知识图谱（实时扫描 wiki/ 与 proposals/ 及 [[双链]]）、只读全文与 propose-only 提案写回
      if (req.method === 'GET' && pathname === '/api/v6/wiki/graph') {
        return json(res, 200, buildWikiGraph({ docsRoot: registry.docsRoot, wikiBaseDir }), req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/wiki/page') {
        const rel = String(url.searchParams.get('path') || '').trim()
        if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
          return json(res, 403, { ok: false, code: 'path_escape', error: '路径不可逃逸 Wiki 目录' }, req)
        }
        const effectiveWikiRoot = ontothinkBridge.wikiRoot || path.join(os.homedir(), 'Documents', 'local-wiki', 'kb', 'wiki')
        const target = resolveWithin(effectiveWikiRoot, rel)
        if (!target) {
          return json(res, 403, { ok: false, code: 'path_escape', error: '路径不可逃逸 Wiki 目录' }, req)
        }
        let st
        try {
          st = statSync(target)
        } catch {
          return json(res, 404, { ok: false, code: 'not_found', error: 'Wiki 页面不存在' }, req)
        }
        if (!st.isFile()) {
          return json(res, 400, { ok: false, code: 'not_a_file', error: '目标不是文件' }, req)
        }
        try {
          if (!isPathInside(realpathSync(path.resolve(effectiveWikiRoot)), realpathSync(target))) {
            return json(res, 403, { ok: false, code: 'path_escape', error: '符号链接指向 Wiki 目录之外' }, req)
          }
        } catch {
          return json(res, 404, { ok: false, code: 'not_found', error: 'Wiki 页面不可读' }, req)
        }
        const WIKI_PAGE_MAX_BYTES = 32 * 1024
        const readLen = Math.min(st.size, WIKI_PAGE_MAX_BYTES)
        const buf = Buffer.alloc(readLen)
        let fd
        try {
          fd = openSync(target, 'r')
          if (readLen > 0) readSync(fd, buf, 0, readLen, 0)
        } finally {
          if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
        }
        const content = buf.toString('utf8')
        const h1 = /^#\s+(.+)$/m.exec(content)
        const title = h1 ? h1[1].trim() : path.basename(target, path.extname(target))
        return json(res, 200, {
          ok: true,
          path: rel,
          title,
          content,
          size: st.size,
          truncated: st.size > WIKI_PAGE_MAX_BYTES,
        }, req)
      }

      if (req.method === 'POST' && pathname === '/api/v6/wiki/propose') {
        const body = await readJsonBody(req)
        const result = writeWikiProposal({
          docsRoot: registry.docsRoot,
          proposalsDir: body.proposalsDir || proposalsDir,
          workspaceId: String(body.workspaceId || '02'),
          sessionId: String(body.sessionId || ''),
          agent: String(body.agent || 'Raya'),
          title: body.title,
          summary: body.summary,
          evidence: body.evidence,
          targetPage: body.targetPage,
        })
        const status = result.ok ? 200 : result.code === 'propose_only_violation' ? 403 : 400
        return json(res, status, result, req)
      }

      // 10. 轻量定时巡检列表与手动触发（含 --precheck 零消耗跳过）
      if (req.method === 'GET' && pathname === '/api/v6/schedules') {
        return json(res, 200, { ok: true, jobs: scheduler.listJobs() }, req)
      }
      const schedRunMatch = /^\/api\/v6\/schedules\/([^/]+)\/run$/.exec(pathname)
      if (req.method === 'POST' && schedRunMatch) {
        const jobId = decodeURIComponent(schedRunMatch[1])
        const result = await scheduler.runJobNow(jobId)
        return json(res, result.ok ? 200 : 404, result, req)
      }

      // 11. 个人首页总管层（/api/v6/home/*：高信噪比总览、双闭环对话、日历原地重排、外部桥待办桥、已阅持久化）
      if (req.method === 'GET' && pathname === '/api/v6/home/overview') {
        return json(res, 200, await homeSteward.getOverview(), req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/chat') {
        const body = await readJsonBody(req)
        const result = await homeSteward.handleHomeChat({ text: body.text, targetAgent: body.targetAgent || null })
        return json(res, result.ok ? 200 : 400, result, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/read-ack') {
        const body = await readJsonBody(req)
        if (!body.workspaceId) return json(res, 400, { ok: false, error: '缺少 workspaceId' }, req)
        const ack = store.ackWorkspaceRead(body.workspaceId)
        return json(res, 200, { ok: true, ...ack }, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/home/calendar') {
        return json(res, 200, homeSteward.getCalendar(), req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/calendar/apply-plan') {
        const body = await readJsonBody(req)
        const result = homeSteward.applyCalendarPlan(body.changes)
        return json(res, result.ok ? 200 : 400, result, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/home/todos') {
        return json(res, 200, { ok: true, todos: store.listPersonalTodos() }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/todos') {
        const body = await readJsonBody(req)
        if (!body.title || !String(body.title).trim()) return json(res, 400, { ok: false, error: '待办 title 不能为空' }, req)
        const todo = store.upsertPersonalTodo(body)
        return json(res, 200, { ok: true, todo }, req)
      }
      const todoPatchMatch = /^\/api\/v6\/home\/todos\/([^/]+)$/.exec(pathname)
      if ((req.method === 'PATCH' || req.method === 'POST') && todoPatchMatch) {
        const todoId = decodeURIComponent(todoPatchMatch[1])
        const body = await readJsonBody(req)
        const todo = store.patchPersonalTodo(todoId, body)
        if (!todo) return json(res, 404, { ok: false, error: '待办不存在' }, req)
        return json(res, 200, { ok: true, todo }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/sync') {
        const syncRes = homeSteward.syncExternalBridgeBridge()
        const overview = await homeSteward.getOverview()
        return json(res, 200, { ok: true, sync: syncRes, overview }, req)
      }

      // 12. Step 1: 本机真实历史会话吸纳与手动归位
      if (req.method === 'POST' && pathname === '/api/v6/sessions/import') {
        const body = await readJsonBody(req)
        const result = sessionImporter.importAll({ limitPerSource: Number(body.limitPerSource || 30) })
        broadcast('conversation.listChanged', { imported: result.imported, updated: result.updated })
        return json(res, 200, result, req)
      }
      const assignWsMatch = /^\/api\/v6\/sessions\/([^/]+)\/assign-workspace$/.exec(pathname)
      if (req.method === 'POST' && assignWsMatch) {
        const sessionId = decodeURIComponent(assignWsMatch[1])
        const body = await readJsonBody(req)
        if (!body.workspaceId) return json(res, 400, { ok: false, error: '缺少 workspaceId' }, req)
        const updated = store.assignSessionWorkspace(sessionId, String(body.workspaceId))
        if (!updated) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        broadcast('conversation.listChanged', { workspaceId: updated.workspaceId, sessionId })
        return json(res, 200, { ok: true, session: updated }, req)
      }
      const timelineMatch = /^\/api\/v6\/sessions\/([^/]+)\/timeline$/.exec(pathname)
      if (req.method === 'GET' && timelineMatch) {
        const sessionId = decodeURIComponent(timelineMatch[1])
        const timeline = store.getSessionTimeline(sessionId)
        if (!timeline) return json(res, 404, { ok: false, error: '会话不存在' }, req)

        // 融合本机 gemini-app-run（反重力经 MCP 派发给 Gemini.app）的真实任务轨迹：按当前会话 transcript 精准归属，绝不跨会话串线
        const ws = registry.listWorkspaces().find((w) => w.id === timeline.workspaceId) || null
        const wsPathNorm = ws && ws.path ? String(ws.path).replace(/\/+$/, '') : ''
        const sessObj = store.getSession(sessionId)
        const geminiTasksStateDir = process.env.GEMINI_APP_RUN_STATE_DIR
          ? path.join(process.env.GEMINI_APP_RUN_STATE_DIR, 'tasks')
          : '/tmp/gemini-app-run-state/tasks'
        if (
          wsPathNorm &&
          String(timeline.agent || '').toLowerCase() === 'antigravity' &&
          sessObj &&
          (sessObj.externalSid || sessObj.cliExternalSid) &&
          existsSync(geminiTasksStateDir)
        ) {
          try {
            const candidateSids = Array.from(
              new Set([sessObj.externalSid, sessObj.cliExternalSid].map((v) => String(v || '').trim()).filter(Boolean)),
            )
            const transcriptPaths = []
            for (const sid of candidateSids) {
              transcriptPaths.push(
                path.join(os.homedir(), '.gemini', 'antigravity', 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl'),
                path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl'),
              )
            }
            const attributedTaskIds = new Set()
            const extractTaskIdsFromValue = (val) => {
              if (val === null || val === undefined) return
              if (typeof val === 'string') {
                for (const m of val.matchAll(/\.gemini-task\/([A-Za-z0-9._-]+)(?:\/|$|\s|"|')/g)) {
                  if (m[1]) attributedTaskIds.add(m[1])
                }
                for (const m of val.matchAll(/"(?:task_id|taskId)"\s*:\s*"([^"]+)"/g)) {
                  if (m[1]) attributedTaskIds.add(m[1].trim())
                }
                return
              }
              if (Array.isArray(val)) {
                for (const item of val) extractTaskIdsFromValue(item)
                return
              }
              if (typeof val === 'object') {
                for (const [k, v] of Object.entries(val)) {
                  if ((k === 'task_id' || k === 'taskId') && typeof v === 'string' && v.trim()) {
                    attributedTaskIds.add(v.trim())
                  } else {
                    extractTaskIdsFromValue(v)
                  }
                }
              }
            }
            for (const tPath of transcriptPaths) {
              if (!existsSync(tPath)) continue
              const rawLines = readFileSync(tPath, 'utf8').split(/\r?\n/)
              for (const line of rawLines) {
                const trimmed = line.trim()
                if (!trimmed) continue
                let entry = null
                try {
                  entry = JSON.parse(trimmed)
                } catch {
                  continue
                }
                if (!entry || typeof entry !== 'object') continue
                const entryType = String(entry.type || entry.kind || entry.event || '').toUpperCase()
                const role = String(entry.role || entry.author || '').toLowerCase()
                if (role === 'user' || role === 'human' || ['USER_INPUT', 'USER', 'USER_MESSAGE', 'HUMAN'].includes(entryType)) {
                  continue
                }
                const toolName = String(
                  entry.tool_name ||
                    entry.toolName ||
                    entry.name ||
                    entry.tool_call?.name ||
                    entry.toolCall?.name ||
                    entry.functionCall?.name ||
                    entry.functionResponse?.name ||
                    '',
                ).toLowerCase()
                const isToolEntry =
                  entryType.includes('TOOL') ||
                  entryType.includes('FUNCTION') ||
                  toolName.includes('gemini-app-run') ||
                  toolName.includes('gemini_app_run') ||
                  Boolean(
                    entry.tool_call ||
                      entry.toolCall ||
                      entry.tool_result ||
                      entry.toolResult ||
                      entry.functionCall ||
                      entry.functionResponse,
                  )
                if (!isToolEntry) continue
                extractTaskIdsFromValue(entry)
              }
            }
            const seenIds = new Set(timeline.events.map((e) => e.id))
            const files = readdirSync(geminiTasksStateDir)
              .filter((f) => f.endsWith('.json'))
              .sort()
              .reverse()
            const externalEvents = []
            for (const f of files) {
              try {
                const raw = JSON.parse(readFileSync(path.join(geminiTasksStateDir, f), 'utf8'))
                const taskDir = String(raw.dir || raw.mount_dir || '').replace(/\/+$/, '')
                if (!taskDir || (taskDir !== wsPathNorm && !taskDir.startsWith(`${wsPathNorm}/`))) continue
                const tid = String(raw.task_id || '').trim()
                // 精准归属：仅当本会话 transcript 的工具调用/结果条目中真实出现过该 task_id 或 .gemini-task/<id>/ 路径时才挂到本会话时间线
                if (!tid || !attributedTaskIds.has(tid)) continue
                const evId = `gemini-dock-${raw.task_id || f.replace(/\.json$/, '')}`
                if (seenIds.has(evId)) continue
                seenIds.add(evId)
                let title = String(raw.conv_title || '').trim()
                if (!title && raw.brief_copy && existsSync(raw.brief_copy)) {
                  const firstLine = readFileSync(raw.brief_copy, 'utf8')
                    .split('\n')
                    .find((l) => l.trim().startsWith('#'))
                  if (firstLine) {
                    title = firstLine
                      .replace(/^#+\s*/, '')
                      .replace(/^(深度调研)?任务书[：:]\s*/, '')
                      .trim()
                      .slice(0, 64)
                  }
                }
                if (!title) title = `Gemini 派单 · ${raw.task_id || f.slice(0, 15)}`
                const rawSt = String(raw.status || raw.app_state || 'running').toLowerCase()
                const status =
                  rawSt === 'done'
                    ? 'replied'
                    : rawSt === 'running' || rawSt === 'queued'
                      ? 'running'
                      : 'failed'
                let summary = ''
                if (status === 'replied' && raw.result_path && existsSync(raw.result_path)) {
                  summary = readFileSync(raw.result_path, 'utf8')
                    .replace(/^#+\s*/gm, '')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 220)
                } else if (status === 'failed') {
                  summary = String(raw.error || raw.reason || raw.exit_reason || '任务未送达或执行失败').slice(0, 220)
                } else {
                  summary = '正在 Gemini.app 后台执行中...'
                }
                const ts = raw.started_at || raw.created_at || raw.app_checked_at || new Date().toISOString()
                externalEvents.push({
                  id: evId,
                  taskId: raw.task_id || null,
                  dispatchId: evId,
                  kind: status === 'failed' ? 'error' : status === 'replied' ? 'reply' : 'dispatch',
                  direction: 'outgoing',
                  fromAgent: 'Antigravity',
                  toAgent: 'Gemini',
                  childSessionId: raw.conv_id || null,
                  status,
                  title,
                  spec: String(raw.prompt || '').slice(0, 260),
                  summary,
                  files: raw.result_path ? [raw.result_path] : [],
                  writeScope: 'write',
                  timestamp: ts,
                  finishedAt: raw.finished_at || raw.app_checked_at || null,
                  anchorMsgId: null,
                })
              } catch { /* ignore single bad json */ }
            }
            if (externalEvents.length > 0) {
              timeline.events = [...timeline.events, ...externalEvents.slice(0, 12)].sort((a, b) =>
                String(a.timestamp || '').localeCompare(String(b.timestamp || '')),
              )
              timeline.stats = {
                total: timeline.events.length,
                running: timeline.events.filter((e) => e.status === 'running').length,
                replied: timeline.events.filter((e) => e.status === 'replied' || e.status === 'delivered').length,
                failed: timeline.events.filter((e) => e.status === 'failed').length,
              }
            }
          } catch { /* ignore external timeline read errors */ }
        }

        return json(res, 200, { ok: true, ...timeline }, req)
      }
      const pinMatch = /^\/api\/v6\/sessions\/([^/]+)\/pin$/.exec(pathname)
      if (req.method === 'POST' && pinMatch) {
        const sessionId = decodeURIComponent(pinMatch[1])
        const body = await readJsonBody(req)
        const updated = store.pinSession(sessionId, body.pinned !== false)
        if (!updated) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        broadcast('conversation.listChanged', { workspaceId: updated.workspaceId, sessionId, pinned: updated.pinned })
        return json(res, 200, { ok: true, session: updated }, req)
      }
      const hideMatch = /^\/api\/v6\/sessions\/([^/]+)\/hide$/.exec(pathname)
      if (req.method === 'POST' && hideMatch) {
        const sessionId = decodeURIComponent(hideMatch[1])
        const body = await readJsonBody(req)
        const updated = store.hideSession(sessionId, {
          reason: body.reason === 'agent_noise' ? 'agent_noise' : 'hidden',
          learnPattern: Boolean(body.learnPattern),
        })
        if (!updated) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        broadcast('conversation.listChanged', { workspaceId: updated.workspaceId, sessionId, hidden: true })
        return json(res, 200, { ok: true, session: updated }, req)
      }
      const deleteSessMatch = /^\/api\/v6\/sessions\/([^/]+)$/.exec(pathname)
      if (req.method === 'DELETE' && deleteSessMatch) {
        const sessionId = decodeURIComponent(deleteSessMatch[1])
        const blockReimport = url.searchParams.get('blockReimport') !== '0'
        const removed = store.deleteSession(sessionId, { blockReimport })
        if (!removed) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        broadcast('conversation.listChanged', { sessionId, deleted: true })
        return json(res, 200, { ok: true, ...removed }, req)
      }

      // 13. Step 3: 项目多阶段接力流水线（pipelines）
      if (req.method === 'GET' && pathname === '/api/v6/pipelines') {
        const wsId = url.searchParams.get('workspaceId') || null
        return json(res, 200, { ok: true, pipelines: store.listPipelines(wsId) }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/pipelines') {
        const body = await readJsonBody(req)
        const result = await pipelineRunner.createPipeline(body)
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }
      const pipeAdvMatch = /^\/api\/v6\/pipelines\/([^/]+)\/advance$/.exec(pathname)
      if (req.method === 'POST' && pipeAdvMatch) {
        const pipeId = decodeURIComponent(pipeAdvMatch[1])
        const body = await readJsonBody(req)
        const result = await pipelineRunner.advancePipeline(pipeId, {
          overrideAgent: body.agent || body.overrideAgent || null,
          overrideGoal: body.goal || body.overrideGoal || null,
          accessMode: body.accessMode || null,
          permission: body.permission ?? null,
          runtimeMode: body.runtimeMode ?? null,
          parentPermission: body.parentPermission ?? null,
        })
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }
      const pipeDecideMatch = /^\/api\/v6\/pipelines\/([^/]+)\/decide$/.exec(pathname)
      if (req.method === 'POST' && pipeDecideMatch) {
        const pipeId = decodeURIComponent(pipeDecideMatch[1])
        const body = await readJsonBody(req)
        const result = await pipelineRunner.decidePipeline(pipeId, {
          option: body.option,
          note: body.note || '',
          actor: body.actor || 'Owner',
          permission: body.permission ?? null,
        })
        if (result.ok && homeSteward && typeof homeSteward.clearYellowAlert === 'function') {
          homeSteward.clearYellowAlert(pipeId)
        }
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }

      // 14. Step 4: 移动端三层粘性派单与归位确认
      if (req.method === 'GET' && pathname === '/api/v6/mobile/pending-dispatches') {
        return json(res, 200, { ok: true, items: store.listPendingDispatches('pending') }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/mobile/dispatch') {
        const body = await readJsonBody(req)
        const result = await gateway.handleIncomingMessage({
          channel: 'mobile',
          eventId: body.eventId || `mob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          text: body.text,
          defaultWorkspaceId: body.defaultWorkspaceId || '02',
          defaultAgent: body.defaultAgent || 'DSH',
        })
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/mobile/card-action') {
        const body = await readJsonBody(req)
        const result = await gateway.handleCardAction({
          channel: 'mobile',
          ...body,
        })
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }

      // 15. Step 1: 跨 Agent 互派闭环（orch_* 最小 API，同时作为 Step 2 前端契约）
      if (req.method === 'GET' && pathname === '/api/v6/orch/runs') {
        const wsId = url.searchParams.get('workspaceId') || null
        return json(res, 200, { ok: true, runs: orchEngine.listRuns(wsId) }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/dispatch') {
        const body = await readJsonBody(req)
        try {
          const writeScope = body.writeScope || body.write_scope || 'read-only'
          const rawPerm = body.permission
          const hasExplicitPerm = rawPerm !== undefined && rawPerm !== null && String(rawPerm).trim() !== ''
          const effectivePermission = hasExplicitPerm
            ? rawPerm
            : String(writeScope).trim().toLowerCase() !== 'read-only'
              ? 'auto-accept-edits'
              : null
          const result = await orchEngine.dispatchTask({
            runId: body.runId || null,
            workspaceId: body.workspaceId,
            fromSessionId: body.fromSessionId || body.from || body.sessionId,
            toAgent: body.toAgent || body.to || body.agent,
            toModel: body.toModel || body.model || null,
            title: body.title || null,
            spec: body.spec || body.task || body.prompt,
            dependsOn: Array.isArray(body.dependsOn) ? body.dependsOn : [],
            writeScope,
            permission: effectivePermission,
            parentTaskId: body.parentTaskId || null,
            parentPermission: body.parentPermission ?? null,
            runTitle: body.runTitle || null,
          })
          return json(res, 200, { ok: true, ...result }, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/done') {
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.completeDispatch({
            taskId: body.taskId,
            dispatchId: body.dispatchId,
            summary: body.summary || '',
            files: Array.isArray(body.files) ? body.files : String(body.files || '').split(','),
            status: body.status,
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/ask') {
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.requestQuestion({
            taskId: body.taskId,
            dispatchId: body.dispatchId,
            question: body.question,
            detail: body.detail || '',
            sessionId: body.sessionId || null,
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/gate') {
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.requestGate({
            taskId: body.taskId,
            dispatchId: body.dispatchId,
            sessionId: body.sessionId || null,
            workspaceId: body.workspaceId || null,
            agent: body.agent || null,
            question: body.question,
            detail: body.detail || '',
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      const orchGateMatch = /^\/api\/v6\/orch\/gate\/([^/]+)\/resolve$/.exec(pathname)
      if (req.method === 'POST' && orchGateMatch) {
        const approvalId = decodeURIComponent(orchGateMatch[1])
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.resolveGate({
            approvalId,
            decision: body.decision,
            reason: body.reason || '',
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/cancel') {
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.cancelRunOrTask({
            runId: body.runId || null,
            taskId: body.taskId || null,
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'GET' && pathname === '/api/v6/orch/inbox') {
        const sessionId = url.searchParams.get('sessionId') || ''
        const unreadOnly = ['1', 'true', 'yes'].includes(String(url.searchParams.get('unreadOnly') || '').toLowerCase())
        try {
          return json(res, 200, { ok: true, messages: orchEngine.getInbox(sessionId, { unreadOnly }) }, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'GET' && pathname === '/api/v6/orch/notices') {
        const workspaceId = String(url.searchParams.get('workspaceId') || '').trim()
        const limit = Math.max(1, Math.min(100, Math.floor(Number(url.searchParams.get('limit') || 20))))
        const merged = []
        const seenKey = new Set()
        const addItem = (item) => {
          if (workspaceId && item.workspaceId !== workspaceId) return
          const key = item.approvalId
            ? `ap:${item.kind}:${item.approvalId}`
            : item.dispatchId
              ? `dsp:${item.kind}:${item.dispatchId}`
              : item.id
          if (seenKey.has(key)) return
          seenKey.add(key)
          merged.push(item)
        }
        for (const n of orchNotices) addItem(n)
        for (const ap of store.listPendingApprovals(workspaceId || null)) {
          addItem({
            id: `ntc-ap-${ap.id}`,
            kind: 'approval.created',
            level: 'action',
            workspaceId: ap.workspace_id || '',
            approvalId: ap.id,
            agent: ap.agent || null,
            title: ap.title || '待人工拍板',
            summary: ap.detail || ap.title || '',
            createdAt: ap.created_at || new Date().toISOString(),
          })
        }
        for (const ev of ontothinkBridge.listEvents({ workspaceId, unackedOnly: true, limit })) {
          addItem({
            id: `ntc-ev-${ev.id}`,
            kind: ev.type,
            level: 'info',
            workspaceId: ev.workspaceId || '',
            runId: ev.runId || null,
            taskId: ev.taskId || null,
            dispatchId: ev.dispatchId || null,
            agent: ev.agent || null,
            title: `${ev.agent || '子 Agent'} ${ev.type === 'orch.worker_done' ? '已完工回执' : '流转更新'}`,
            summary: ev.summary || '',
            createdAt: ev.createdAt || new Date().toISOString(),
          })
        }
        merged.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        const notices = merged.slice(0, limit)
        return json(res, 200, { ok: true, notices, count: notices.length }, req)
      }

      // 16. 知识图谱桥（KnowledgeBridge）知识衔接层与跨 Agent 上下文包接口
      if (req.method === 'GET' && pathname === '/api/v6/ontothink/events') {
        const workspaceId = url.searchParams.get('workspaceId') || ''
        const sinceSeq = Number(url.searchParams.get('sinceSeq') || 0)
        const unackedOnly = ['1', 'true', 'yes'].includes(String(url.searchParams.get('unackedOnly') || '').toLowerCase())
        const limit = Number(url.searchParams.get('limit') || 50)
        const events = ontothinkBridge.listEvents({ workspaceId, sinceSeq, unackedOnly, limit })
        return json(res, 200, { ok: true, events }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/ontothink/events/ack') {
        const body = await readJsonBody(req)
        if (!Array.isArray(body.ids)) {
          return json(res, 400, { ok: false, error: 'ids 必须为数组' }, req)
        }
        return json(res, 200, ontothinkBridge.ackEvents(body.ids), req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/ontothink/context-pack') {
        const body = await readJsonBody(req)
        if (!body.workspaceId || !String(body.workspaceId).trim()) {
          return json(res, 400, { ok: false, error: '缺少 workspaceId' }, req)
        }
        const pack = ontothinkBridge.buildContextPack({
          workspaceId: String(body.workspaceId),
          query: body.query ? String(body.query) : '',
          maxChars: body.maxChars,
        })
        return json(res, 200, pack, req)
      }

      // 17. Raya 4.0 / 4.1: 控制塔飞行记录仪 + 确定性任务图 DAG API + 原生 Agent 直达跳转
      if (req.method === 'POST' && pathname === '/api/v6/control-tower/plans') {
        const body = await readJsonBody(req)
        try {
          const result = taskGraph.submitPlan(body)
          broadcast('controlTower.updated', { reason: 'plan_submitted', workspaceId: result.workspaceId, at: new Date().toISOString() })
          return json(res, 200, result, req)
        } catch (err) {
          const msg = String((err && err.message) || err)
          const status = msg === 'CYCLE_DETECTED' || msg.startsWith('MISSING_') || msg.startsWith('INVALID_') ? 400 : 500
          return json(res, status, { ok: false, code: msg, error: msg }, req)
        }
      }
      const ctTaskRunMatch = /^\/api\/v6\/control-tower\/tasks\/([^/]+)\/runs$/.exec(pathname)
      if (req.method === 'POST' && ctTaskRunMatch) {
        const taskId = decodeURIComponent(ctTaskRunMatch[1])
        const body = await readJsonBody(req)
        try {
          const result = taskGraph.startOrDispatchRun({ taskId, ...body })
          broadcast('controlTower.updated', { reason: 'task_run_started', taskId, runId: result.run?.id, at: new Date().toISOString() })
          return json(res, 200, result, req)
        } catch (err) {
          const msg = String((err && err.message) || err)
          const status = msg === 'TASK_NOT_FOUND' ? 404 : 400
          return json(res, status, { ok: false, code: msg, error: msg }, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/control-tower/events') {
        const body = await readJsonBody(req)
        try {
          const result = taskGraph.recordEvent(body)
          if (!result.ok) {
            return json(res, 400, result, req)
          }
          broadcast('controlTower.updated', { reason: 'task_event_recorded', eventId: result.eventId, taskId: result.task?.id || body.taskId || null, at: new Date().toISOString() })
          return json(res, 200, result, req)
        } catch (err) {
          const msg = String((err && err.message) || err)
          const status = msg === 'TASK_NOT_FOUND' ? 404 : 400
          return json(res, status, { ok: false, code: msg, error: msg }, req)
        }
      }
      const ctWsDagMatch = /^\/api\/v6\/control-tower\/workspaces\/([^/]+)\/dag$/.exec(pathname)
      if (req.method === 'GET' && ctWsDagMatch) {
        const wsId = decodeURIComponent(ctWsDagMatch[1])
        return json(res, 200, { ok: true, ...taskGraph.getWorkspaceDag(wsId) }, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/overview') {
        return json(res, 200, { ok: true, ...controlTower.getOverview() }, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/runs') {
        const workspaceId = url.searchParams.get('workspaceId') || null
        const includeArchived = ['1', 'true', 'yes'].includes(
          String(url.searchParams.get('includeArchived') || '').toLowerCase(),
        )
        return json(res, 200, { ok: true, ...controlTower.listRuns({ workspaceId, includeArchived }) }, req)
      }
      const wallLessonsPath = path.join(store.dataDir || dataDir, 'wall-lessons.json')
      const wallLessonsMdPath = path.join(store.dataDir || dataDir, 'wall-lessons.md')
      const resolveDeliverableLedgerPath = () => {
        const candidates = [
          path.join(registry.docsRoot || path.join(os.homedir(), 'Documents'), '02-raya-control-tower', '03-deliverables', '20261215_Raya吃一堑长一智复盘账本_v1.md'),
          path.resolve(ROOT, '../../03-deliverables/20261215_Raya吃一堑长一智复盘账本_v1.md'),
        ]
        for (const p of candidates) {
          if (existsSync(p)) return p
        }
        return null
      }
      const readWallLessons = () => {
        try {
          if (!existsSync(wallLessonsPath)) return {}
          const raw = JSON.parse(readFileSync(wallLessonsPath, 'utf8'))
          const src = raw && typeof raw === 'object' && raw.lessons && typeof raw.lessons === 'object' ? raw.lessons : raw
          if (!src || typeof src !== 'object' || Array.isArray(src)) return {}
          const out = {}
          for (const [k, v] of Object.entries(src)) {
            const id = String(k || '').trim()
            if (!id || !v || typeof v !== 'object') continue
            out[id] = {
              pit: String(v.pit || '').slice(0, 600),
              lesson: String(v.lesson || '').slice(0, 600),
              updatedAt: String(v.updatedAt || ''),
            }
          }
          return out
        } catch {
          return {}
        }
      }
      const classifyLessonFingerprint = (pitRaw, lessonRaw) => {
        const pit = String(pitRaw || '').trim()
        const lesson = String(lessonRaw || '').trim()
        const normText = (s) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
        const hay = `${pit} ${lesson}`
        if (pit || lesson) {
          const keyNorm = normText(`${pit}|${lesson}`)
          if (keyNorm.length >= 6) {
            let label = ''
            if (/退出码\s*13|exit\s*13|挂载未命中|父目录.*文稿|documents.*挂载/i.test(hay)) label = '退出码 13 挂载未命中'
            else if (/退出码\s*18|exit\s*18|tcc|辅助功能权限/i.test(hay)) label = '退出码 18 辅助功能权限'
            else if (/退出码\s*14|exit\s*14|axvalue/i.test(hay)) label = '退出码 14 AXValue 写入失败'
            else if (/信号\s*15|sigterm|服务重启|进程重启/i.test(hay)) label = '信号 15 与服务重启中断'
            else if (/主窗口未就绪|最小化|ax\s*句柄/i.test(hay)) label = '主窗口未就绪 / AX 句柄丢失'
            else if (/防串话|盲扫|旧槽位/i.test(hay)) label = '防串话与盲扫卡顿'
            else label = (pit || lesson).slice(0, 42)
            return { key: `txt:${keyNorm.slice(0, 120)}`, label }
          }
        }
        if (/退出码\s*13|exit\s*13|挂载未命中|父目录.*文稿|documents.*挂载/i.test(hay)) {
          return { key: 'err:exit13-mount', label: '退出码 13 挂载未命中' }
        }
        if (/退出码\s*18|exit\s*18|tcc|辅助功能权限/i.test(hay)) {
          return { key: 'err:exit18-tcc', label: '退出码 18 辅助功能权限' }
        }
        if (/退出码\s*14|exit\s*14|axvalue/i.test(hay)) {
          return { key: 'err:exit14-axvalue', label: '退出码 14 AXValue 写入失败' }
        }
        if (/信号\s*15|sigterm|服务重启|进程重启/i.test(hay)) {
          return { key: 'err:sigterm-restart', label: '信号 15 与服务重启中断' }
        }
        if (/主窗口未就绪|最小化|ax\s*句柄/i.test(hay)) {
          return { key: 'err:window-not-ready', label: '主窗口未就绪 / AX 句柄丢失' }
        }
        if (/防串话|盲扫|旧槽位/i.test(hay)) {
          return { key: 'err:crosstalk-scan', label: '防串话与盲扫卡顿' }
        }
        const fallback = normText(pit || lesson).slice(0, 32) || 'other'
        return { key: `err:${fallback}`, label: (pit || lesson || '其他异常复盘').slice(0, 42) }
      }
      const buildWallLessonsMarkdown = (lessonsObj) => {
        const entries = Object.entries(lessonsObj || {}).filter(([id, v]) => id && v && typeof v === 'object')
        const deliverablePath = resolveDeliverableLedgerPath()
        let deliverableMd = ''
        if (deliverablePath) {
          try {
            deliverableMd = readFileSync(deliverablePath, 'utf8').trim()
          } catch { /* ignore */ }
        }
        if (entries.length === 0) {
          if (deliverableMd) return deliverableMd
          return [
            '# Raya 4.0 · 吃一堑，长一智 复盘账本',
            '',
            '> 本账本由 Raya 控制塔自动归集同类报错小票并提炼根因与避坑经验，持续追加更新。',
            '',
            '当前暂无已保存的复盘经验。点击小票墙中的复盘卡片即可记录「⚠️ 踩过的堑」与「💡 长了一智」。',
          ].join('\n')
        }
        let runsById = new Map()
        try {
          const list = controlTower.listRuns({ includeArchived: true }).runs || []
          runsById = new Map(list.map((r) => [String(r.id), r]))
        } catch { /* ignore */ }

        const groupMap = new Map()
        const coveredCodes = new Set()
        for (const [runId, item] of entries) {
          const run = runsById.get(String(runId)) || null
          const pit = String(item.pit || '').trim()
          const lesson = String(item.lesson || '').trim()
          const fp = classifyLessonFingerprint(pit, lesson)
          let g = groupMap.get(fp.key)
          if (!g) {
            g = {
              key: fp.key,
              label: fp.label,
              pit,
              lesson,
              updatedAt: String(item.updatedAt || ''),
              projects: new Set(),
              codes: [],
              runIds: [],
            }
            groupMap.set(fp.key, g)
          }
          g.runIds.push(runId)
          const code = run?.code ? `#${String(run.code).replace(/^#/, '')}` : `#${runId}`
          if (!g.codes.includes(code)) g.codes.push(code)
          coveredCodes.add(code.toUpperCase())
          if (run?.workspaceName || run?.workspaceId) {
            g.projects.add(String(run.workspaceName || run.workspaceId))
          }
          if (pit && !g.pit) g.pit = pit
          if (lesson && !g.lesson) g.lesson = lesson
          if (String(item.updatedAt || '') > g.updatedAt) g.updatedAt = String(item.updatedAt || '')
        }

        const groups = Array.from(groupMap.values()).sort(
          (a, b) => b.runIds.length - a.runIds.length || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
        )
        const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 19)
        const lines = [
          '# Raya 4.0 · 吃一堑，长一智 复盘账本',
          '',
          `> 本账本由 Raya 控制塔自动归集同类报错小票并提炼根因与避坑经验，持续追加更新（最近同步：${nowStr} · 共归并 ${groups.length} 类根因 / ${entries.length} 张复盘小票）。`,
          '',
        ]
        groups.forEach((g, idx) => {
          lines.push('---', '')
          lines.push(`## ${idx + 1}. ${g.label} · 累计 \`×${g.runIds.length}\` 次`, '')
          if (g.projects.size > 0) {
            lines.push(`- **涉及项目**：${Array.from(g.projects).map((p) => `\`${p}\``).join('、')}`)
          }
          lines.push(`- **归并票号**：${g.codes.map((c) => `\`${c}\``).join('、')}`)
          lines.push('- **⚠️ 踩过的堑**：')
          lines.push(`  - ${g.pit || '（待补充根因说明）'}`)
          lines.push('- **💡 长了一智**：')
          lines.push(`  - ${g.lesson || '（待补充避坑经验）'}`)
          lines.push('')
        })

        if (deliverableMd) {
          const extraBlocks = deliverableMd
            .split(/\n(?=##\s+\d+\.)/)
            .slice(1)
            .filter((blk) => {
              const codesInBlk = Array.from(blk.matchAll(/#R-[A-Z0-9]+/gi)).map((m) => m[0].toUpperCase())
              if (codesInBlk.length === 0) return false
              return codesInBlk.some((c) => !coveredCodes.has(c))
            })
          if (extraBlocks.length > 0) {
            lines.push('---', '', '## 历史沉淀条目（来自 03-deliverables 账本）', '')
            for (const blk of extraBlocks) {
              lines.push(blk.trim(), '')
            }
          }
        }
        return lines.join('\n').trim() + '\n'
      }
      const syncWallLessonsMarkdown = (lessonsObj) => {
        const markdown = buildWallLessonsMarkdown(lessonsObj)
        try {
          mkdirSync(path.dirname(wallLessonsMdPath), { recursive: true })
          writeFileSync(wallLessonsMdPath, markdown, 'utf8')
        } catch { /* ignore */ }
        return markdown
      }
      const writeWallLessons = (lessonsObj) => {
        mkdirSync(path.dirname(wallLessonsPath), { recursive: true })
        writeFileSync(
          wallLessonsPath,
          JSON.stringify({ lessons: lessonsObj, updatedAt: new Date().toISOString() }, null, 2),
          'utf8',
        )
        syncWallLessonsMarkdown(lessonsObj)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/lessons') {
        return json(res, 200, { ok: true, lessons: readWallLessons() }, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/lessons-md') {
        const lessons = readWallLessons()
        const markdown = syncWallLessonsMarkdown(lessons)
        return json(res, 200, { ok: true, markdown, filePath: wallLessonsMdPath }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/control-tower/lessons') {
        const body = await readJsonBody(req)
        const lessons = readWallLessons()
        if (body && body.lessons && typeof body.lessons === 'object' && !Array.isArray(body.lessons)) {
          for (const [k, v] of Object.entries(body.lessons)) {
            const id = String(k || '').trim()
            if (!id || !v || typeof v !== 'object') continue
            const prev = lessons[id] || {}
            lessons[id] = {
              pit: String(v.pit !== undefined ? v.pit : prev.pit || '').trim().slice(0, 600),
              lesson: String(v.lesson !== undefined ? v.lesson : prev.lesson || '').trim().slice(0, 600),
              updatedAt: String(v.updatedAt || new Date().toISOString()),
            }
          }
          writeWallLessons(lessons)
          return json(res, 200, { ok: true, lessons }, req)
        }
        const runId = String(body?.runId || '').trim()
        if (!runId) {
          return json(res, 400, { ok: false, code: 'MISSING_RUN_ID', error: '缺少 runId' }, req)
        }
        const prev = lessons[runId] || {}
        lessons[runId] = {
          pit: String(body.pit !== undefined ? body.pit : prev.pit || '').trim().slice(0, 600),
          lesson: String(body.lesson !== undefined ? body.lesson : prev.lesson || '').trim().slice(0, 600),
          updatedAt: String(body.updatedAt || new Date().toISOString()),
        }
        writeWallLessons(lessons)
        return json(res, 200, { ok: true, lessons }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/control-tower/sweep-stale-errors') {
        const body = await readJsonBody(req)
        const wsFilter =
          body?.workspaceId != null && String(body.workspaceId).trim() !== ''
            ? String(body.workspaceId).trim()
            : null
        const parsedMinAge =
          body?.minAgeMinutes !== undefined && body?.minAgeMinutes !== null && body?.minAgeMinutes !== ''
            ? Number(body.minAgeMinutes)
            : 10
        const minAgeMinutes = Number.isFinite(parsedMinAge) && parsedMinAge >= 0 ? parsedMinAge : 10
        const minAgeMs = minAgeMinutes * 60 * 1000
        const nowMs = Date.now()
        const nowIso = new Date(nowMs).toISOString()

        const deriveAutoLesson = (pitText) => {
          const fp = classifyLessonFingerprint(pitText, '')
          const label = fp.label || ''
          if (fp.key === 'err:exit13-mount' || label.includes('退出码 13')) {
            return '派发前确认目标工作区已在 Gemini 槽位正确挂载并保留空闲可复用会话，避免退出码 13 挂载未命中。'
          }
          if (fp.key === 'err:exit18-tcc' || label.includes('退出码 18')) {
            return '检查 macOS 辅助功能（TCC）授权状态并保持前台控制权限有效，避免退出码 18 拦截。'
          }
          if (fp.key === 'err:exit14-axvalue' || label.includes('退出码 14')) {
            return '派发前确保目标输入框处于可编辑焦点状态，避免 AXValue 写入失败（退出码 14）。'
          }
          if (fp.key === 'err:sigterm-restart' || label.includes('信号 15')) {
            return '避免在长任务执行期间重启 Raya 或宿主进程；中断后优先通过控制塔复核并续发。'
          }
          if (fp.key === 'err:window-not-ready' || label.includes('主窗口未就绪')) {
            return '避免最小化或遮挡目标桌面应用主窗口，确保 AX 句柄就绪后再执行自动化派发。'
          }
          if (fp.key === 'err:crosstalk-scan' || label.includes('防串话')) {
            return '严格绑定目标槽位与工作区路径，禁止盲扫旧槽位以防跨会话串话与卡顿。'
          }
          return `自动归档归因（${label || '异常复盘'}）：已沉淀报错现场，后续同类任务派发前先核查运行环境、权限与工作区上下文状态。`
        }

        const activeRuns = controlTower.listRuns({ workspaceId: wsFilter, includeArchived: false }).runs || []
        const lessons = readWallLessons()
        const sweptIds = []

        for (const r of activeRuns) {
          if (!r || r.archived) continue
          if (r.tone !== 'err') continue
          const runNodes = Array.isArray(r.nodes) ? r.nodes : []
          if (runNodes.some((n) => n && n.status === 'running')) continue
          const refTs = Date.parse(r.updatedAt || r.createdAt || '')
          const ageMs = Number.isNaN(refTs) ? minAgeMs : nowMs - refTs
          if (ageMs < minAgeMs) continue

          const failedNode = [...runNodes].reverse().find((n) => n && n.status === 'failed') || null
          const extractedPit = String(
            failedNode?.errorReason || failedNode?.summary || r.summary || r.title || '任务执行异常失败',
          )
            .trim()
            .slice(0, 600)
          const autoLesson = deriveAutoLesson(extractedPit).slice(0, 600)

          const prev = lessons[r.id] || {}
          lessons[r.id] = {
            pit: String(prev.pit || extractedPit).trim().slice(0, 600),
            lesson: String(prev.lesson || autoLesson).trim().slice(0, 600),
            updatedAt: nowIso,
          }

          const tearRes = controlTower.tearRun(r.id)
          if (tearRes.ok) {
            sweptIds.push(r.id)
          }
        }

        if (sweptIds.length > 0) {
          writeWallLessons(lessons)
          broadcast('controlTower.updated', {
            reason: 'stale_errors_swept',
            workspaceId: wsFilter,
            sweptCount: sweptIds.length,
            sweptIds,
            at: nowIso,
          })
        }

        return json(res, 200, { ok: true, sweptCount: sweptIds.length, sweptIds }, req)
      }
      const ctTearMatch = /^\/api\/v6\/control-tower\/runs\/([^/]+)\/tear$/.exec(pathname)
      if (req.method === 'POST' && ctTearMatch) {
        const runId = decodeURIComponent(ctTearMatch[1])
        const result = controlTower.tearRun(runId)
        if (result.ok) {
          broadcast('controlTower.updated', { reason: 'run_torn', runId, at: new Date().toISOString() })
        }
        return json(res, result.ok ? 200 : 400, result, req)
      }
      const ctRestoreMatch = /^\/api\/v6\/control-tower\/runs\/([^/]+)\/restore$/.exec(pathname)
      if (req.method === 'POST' && ctRestoreMatch) {
        const runId = decodeURIComponent(ctRestoreMatch[1])
        const result = controlTower.restoreRun(runId)
        if (result.ok) {
          broadcast('controlTower.updated', { reason: 'run_restored', runId, at: new Date().toISOString() })
        }
        return json(res, result.ok ? 200 : 400, result, req)
      }
      const ctFollowupMatch = /^\/api\/v6\/control-tower\/runs\/([^/]+)\/followup$/.exec(pathname)
      if (req.method === 'POST' && ctFollowupMatch) {
        const runId = decodeURIComponent(ctFollowupMatch[1])
        const body = await readJsonBody(req)
        const cleanPrompt = String(body.prompt || '').trim()
        if (!cleanPrompt) {
          return json(res, 400, { ok: false, error: 'MISSING_PROMPT' }, req)
        }

        const allRuns = controlTower.listRuns({ includeArchived: true }).runs || []
        const existingRun = allRuns.find((r) => String(r.id) === runId)
        if (!existingRun) {
          return json(res, 404, { ok: false, error: 'RUN_NOT_FOUND' }, req)
        }
        if (existingRun.archived) {
          controlTower.restoreRun(runId)
        }

        const normalizeFollowupAgent = (raw) => {
          const s = String(raw || 'DSH').trim().toLowerCase()
          if (s.includes('antigravity') || s === 'ag' || s === 'chief') return 'Antigravity'
          if (s.includes('gemini')) return 'Gemini'
          if (s.includes('codex') || s.includes('openai')) return 'Codex'
          if (s.includes('workbuddy') || s === 'wb') return 'WorkBuddy'
          return 'DSH'
        }

        const nodes = Array.isArray(existingRun.nodes) ? existingRun.nodes : []
        const lastExecNode =
          [...nodes].reverse().find((n) => n && n.stepType !== 'origin' && n.stepType !== 'merge' && n.agent) ||
          [...nodes].reverse().find((n) => n && n.stepType !== 'origin' && n.agent) ||
          null

        const rawAgentInput =
          body.agent && String(body.agent).trim()
            ? body.agent
            : lastExecNode?.agent || existingRun.chiefAgent || 'DSH'
        const targetAgent = normalizeFollowupAgent(rawAgentInput)

        const workspaceId = String(existingRun.workspaceId || '').trim() || '02'
        const wsMatchObj = registry.listWorkspaces().find((w) => String(w.id) === workspaceId) || null
        const workspacePath =
          (wsMatchObj && wsMatchObj.path) ||
          nodes.find((n) => n && n.workspacePath)?.workspacePath ||
          ''

        const isInternalSessionRef = (val) => {
          const s = String(val || '').trim()
          return Boolean(s && (s.startsWith('sess-') || s.startsWith('imp-')))
        }

        const matchingAgentNodes = nodes.filter(
          (n) => n && n.agent && normalizeFollowupAgent(n.agent) === targetAgent,
        )

        let externalSid = ''
        for (let i = matchingAgentNodes.length - 1; i >= 0; i--) {
          const cand = String(matchingAgentNodes[i]?.externalSid || '').trim()
          if (!cand) continue
          if (isInternalSessionRef(cand)) {
            const refSess = store.getSession(cand)
            if (refSess?.externalSid) {
              externalSid = String(refSess.externalSid).trim()
              break
            }
          } else {
            externalSid = cand
            break
          }
        }
        if (!externalSid && existingRun.externalSid) {
          externalSid = String(existingRun.externalSid).trim()
        }
        if (
          !externalSid &&
          targetAgent === 'Gemini' &&
          String(existingRun.conversationId || '').includes('sidebar.conversation.')
        ) {
          externalSid = String(existingRun.conversationId).trim()
        }

        let existingSession = null
        const tryAdoptSession = (sid) => {
          if (existingSession || !sid) return
          const sess = store.getSession(String(sid).trim())
          if (
            sess &&
            String(sess.workspaceId) === workspaceId &&
            normalizeFollowupAgent(sess.agent) === targetAgent
          ) {
            existingSession = sess
          }
        }

        if (store.db) {
          try {
            const ctRunRow = store.db.prepare('SELECT session_ref FROM ct_runs WHERE id = ? LIMIT 1').get(runId)
            if (ctRunRow?.session_ref) tryAdoptSession(ctRunRow.session_ref)
          } catch { /* ignore */ }
          if (!existingSession && existingRun.taskId) {
            try {
              const ctTaskRun = store.db
                .prepare('SELECT session_ref FROM ct_runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
                .get(existingRun.taskId)
              if (ctTaskRun?.session_ref) tryAdoptSession(ctTaskRun.session_ref)
            } catch { /* ignore */ }
          }
          if (!existingSession) {
            try {
              const orchDsp = store.db
                .prepare('SELECT to_session_id FROM orch_dispatches WHERE run_id = ? AND to_session_id IS NOT NULL ORDER BY created_at DESC')
                .all(runId)
              for (const d of orchDsp) tryAdoptSession(d.to_session_id)
            } catch { /* ignore */ }
          }
          if (!existingSession) {
            try {
              const orchRun = store.db.prepare('SELECT root_session_id FROM orch_runs WHERE id = ? LIMIT 1').get(runId)
              if (orchRun?.root_session_id) tryAdoptSession(orchRun.root_session_id)
            } catch { /* ignore */ }
          }
          if (!existingSession && externalSid) {
            try {
              const sessByExt = store.db
                .prepare('SELECT id FROM sessions WHERE workspace_id = ? AND agent = ? AND external_sid = ? ORDER BY updated_at DESC LIMIT 1')
                .get(workspaceId, targetAgent, externalSid)
              if (sessByExt?.id) tryAdoptSession(sessByExt.id)
            } catch { /* ignore */ }
          }
        }
        if (!existingSession) {
          for (let i = matchingAgentNodes.length - 1; i >= 0; i--) {
            const cand = String(matchingAgentNodes[i]?.externalSid || '').trim()
            if (cand && isInternalSessionRef(cand)) tryAdoptSession(cand)
          }
        }

        if (!externalSid && existingSession) {
          externalSid = String(existingSession.externalSid || existingSession.cliExternalSid || '').trim()
        }

        const existingSessionId = existingSession ? existingSession.id : null

        const rawScope =
          body.writeScope !== undefined && body.writeScope !== null && String(body.writeScope).trim() !== ''
            ? String(body.writeScope).trim().toLowerCase()
            : existingSession?.accessMode === 'read'
              ? 'read-only'
              : 'workspace-write'
        const isWrite = rawScope === 'write' || rawScope === 'workspace-write' || rawScope.startsWith('path:')
        const effectiveWriteScope = isWrite ? 'workspace-write' : 'read-only'
        const accessMode = isWrite ? 'write' : 'read'

        if (isWrite) {
          const holder = findManualWriteConflict(workspaceId, existingSessionId)
          if (holder) {
            return json(
              res,
              409,
              {
                ok: false,
                code: 'workspace_write_locked',
                holderSessionId: holder.id,
                error: `工作区 ${workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中；请改用只读或等待释放`,
              },
              req,
            )
          }
        }

        const effectiveModel = body.model
          ? String(body.model).trim()
          : targetAgent === 'DSH'
            ? 'workbuddy/deepseek-v4.1-flash'
            : targetAgent === 'WorkBuddy'
              ? 'hy4flash-free'
              : null

        let sessionId = existingSessionId
        if (existingSession) {
          if (store.db && existingSession.accessMode !== accessMode) {
            try {
              store.db.prepare('UPDATE sessions SET access_mode = ? WHERE id = ?').run(accessMode, sessionId)
            } catch { /* ignore */ }
          }
          store.updateSessionState(sessionId, existingSession.state, {
            liveStep: `原地续发 · ${targetAgent} 启动中...`,
            ...(externalSid ? { externalSid } : {}),
          })
        } else {
          sessionId = `sess-${workspaceId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
          store.createSession({
            id: sessionId,
            workspaceId,
            agent: targetAgent,
            title: String(existingRun.title || cleanPrompt).slice(0, 80),
            accessMode,
            externalSid: externalSid || null,
            sourceCwd: workspacePath,
            state: createInitialSessionState(),
            liveStep: `原地续发 · ${targetAgent} 启动中...`,
          })
        }
        store.addMessage({ sessionId, role: 'user', who: 'Owner（小票续发）', content: cleanPrompt })

        const groupTarget = controlTower.findActiveGroupTarget({
          workspaceId,
          parentRunId: existingRun.parentRunId || runId,
          parentTaskId: existingRun.taskId || '',
          conversationId: existingRun.conversationId || '',
        })
        const effectiveParentRunId = groupTarget.parentRunId || existingRun.parentRunId || runId
        const effectiveParentTaskId = groupTarget.parentTaskId || existingRun.taskId || ''
        const effectiveConversationId = groupTarget.conversationId || existingRun.conversationId || ''

        const followupTaskId = `ct-fu-${workspaceId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
        taskGraph.submitPlan({
          workspaceId,
          tasks: [
            {
              id: followupTaskId,
              title: `续发 · ${cleanPrompt.slice(0, 48)}`,
              goal: cleanPrompt.slice(0, 400),
              assignee: targetAgent,
            },
          ],
        })
        const dispatched = taskGraph.startOrDispatchRun({
          taskId: followupTaskId,
          agent: targetAgent,
          sessionRef: externalSid || sessionId,
        })
        const followupRunId = dispatched.run.id
        controlTower.registerDispatchGroup({
          taskId: followupTaskId,
          runId: followupRunId,
          workspaceId,
          parentRunId: effectiveParentRunId,
          parentTaskId: effectiveParentTaskId,
          conversationId: effectiveConversationId,
        })
        taskGraph.recordEvent({
          runId: followupRunId,
          taskId: followupTaskId,
          type: 'started',
          summary: cleanPrompt.slice(0, 140),
          source: 'control-tower-followup',
        })

        controlTowerTurnBindings.set(sessionId, {
          runId: followupRunId,
          taskId: followupTaskId,
          workspaceId,
          agent: targetAgent,
          settled: false,
        })
        startTurn(sessionId, cleanPrompt, { mode: 'control-tower-followup', model: effectiveModel })
        broadcast('conversation.listChanged', { workspaceId, sessionId })
        broadcast('controlTower.updated', {
          reason: 'run_followup',
          runId,
          workspaceId,
          agent: targetAgent,
          at: new Date().toISOString(),
        })

        let nativeJump = null
        if (body.openNative === true) {
          try {
            nativeJump = await jumpToNativeAgent(
              {
                agent: targetAgent,
                workspacePath,
                externalSid: externalSid || '',
                title: existingRun.title || '',
              },
              { execFn: jumpExecFn },
            )
          } catch (jumpErr) {
            nativeJump = { ok: false, error: String((jumpErr && jumpErr.message) || jumpErr) }
          }
        }

        return json(
          res,
          200,
          {
            ok: true,
            runId,
            workspaceId,
            workspacePath,
            agent: targetAgent,
            sessionId,
            externalSid: externalSid || null,
            writeScope: effectiveWriteScope,
            nativeJump,
          },
          req,
        )
      }
      if (req.method === 'POST' && pathname === '/api/v6/control-tower/dispatch') {
        const body = await readJsonBody(req)
        const rawFolder = String(body.newFolderName || '').trim()
        let resolvedWsId = String(body.workspaceId || '').trim()
        let workspacePath = ''

        if (rawFolder) {
          if (rawFolder.includes('..') || rawFolder.includes('/') || rawFolder.includes('\\') || rawFolder.includes('\0')) {
            return json(res, 400, { ok: false, code: 'INVALID_FOLDER_NAME', error: '新项目文件夹名不可包含路径分隔符或 ..' }, req)
          }
          const baseDocsRoot = registry.docsRoot || path.join(os.homedir(), 'Documents')
          workspacePath = path.join(baseDocsRoot, rawFolder)
          mkdirSync(workspacePath, { recursive: true })
          for (const sub of ['01-inputs', '02-work', '03-deliverables', '99-archive']) {
            mkdirSync(path.join(workspacePath, sub), { recursive: true })
          }
          const numMatch = /^(0[2-9]|[1-8]\d)-(.+)$/.exec(rawFolder)
          resolvedWsId = numMatch ? numMatch[1] : rawFolder
          if (typeof registry.registerWorkspace === 'function') {
            registry.registerWorkspace({
              id: resolvedWsId,
              name: rawFolder,
              path: workspacePath,
              desc: 'Raya 控制塔新建项目工作区',
            })
          }
          registry.listWorkspaces()
        } else {
          if (!resolvedWsId) {
            return json(res, 400, { ok: false, code: 'MISSING_WORKSPACE_ID', error: '请选择项目工作区或输入新项目文件夹名' }, req)
          }
          const ws = registry.listWorkspaces().find((w) => String(w.id) === resolvedWsId)
          if (!ws) {
            return json(res, 404, { ok: false, code: 'WORKSPACE_NOT_FOUND', error: `未找到工作区：${resolvedWsId}` }, req)
          }
          resolvedWsId = String(ws.id)
          workspacePath = ws.path || ''
        }

        const rawAgent = String(body.agent || 'DSH').trim().toLowerCase()
        const normAgent =
          rawAgent.includes('antigravity') || rawAgent === 'ag' || rawAgent === 'chief'
            ? 'Antigravity'
            : rawAgent.includes('gemini')
              ? 'Gemini'
              : rawAgent.includes('codex') || rawAgent.includes('openai')
                ? 'Codex'
                : rawAgent.includes('workbuddy') || rawAgent === 'wb'
                  ? 'WorkBuddy'
                  : 'DSH'

        const cleanPrompt = String(body.prompt || '').trim()
        const cleanTitle = String(body.title || '').trim() || cleanPrompt.slice(0, 64)
        if (!cleanTitle && !cleanPrompt) {
          return json(res, 400, { ok: false, code: 'MISSING_REQUIRED_FIELD', error: '请填写任务标题或任务指令' }, req)
        }
        const effectivePrompt = cleanPrompt || cleanTitle

        const rawScope = String(body.writeScope || 'read-only').trim().toLowerCase()
        const isWrite = rawScope === 'write' || rawScope === 'workspace-write' || rawScope.startsWith('path:')
        const accessMode = isWrite ? 'write' : 'read'
        if (isWrite) {
          const holder = findManualWriteConflict(resolvedWsId)
          if (holder) {
            return json(
              res,
              409,
              {
                ok: false,
                code: 'workspace_write_locked',
                holderSessionId: holder.id,
                error: `工作区 ${resolvedWsId} 已有写会话 ${holder.id}（${holder.agent}）运行中；请改用只读或等待释放`,
              },
              req,
            )
          }
        }

        const effectiveModel = body.model
          ? String(body.model).trim()
          : normAgent === 'DSH'
            ? 'workbuddy/deepseek-v4.1-flash'
            : normAgent === 'WorkBuddy'
              ? 'hy4flash-free'
              : null

        const sessionId = `sess-${resolvedWsId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
        store.createSession({
          id: sessionId,
          workspaceId: resolvedWsId,
          agent: normAgent,
          title: cleanTitle.slice(0, 80),
          accessMode,
          sourceCwd: workspacePath,
          state: createInitialSessionState(),
          liveStep: `已派发 · ${normAgent} 启动中...`,
        })
        store.addMessage({ sessionId, role: 'user', who: 'Owner', content: effectivePrompt })

        const rawParentRunId = String(body.parentRunId || '').trim()
        const rawParentTaskId = String(body.parentTaskId || '').trim()
        const rawConversationId = String(body.conversationId || body.convId || body.parentConversationId || '').trim()
        const groupTarget = controlTower.findActiveGroupTarget({
          workspaceId: resolvedWsId,
          parentRunId: rawParentRunId,
          parentTaskId: rawParentTaskId,
          conversationId: rawConversationId,
        })

        const ctTaskId = `ct-${resolvedWsId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
        taskGraph.submitPlan({
          workspaceId: resolvedWsId,
          tasks: [
            {
              id: ctTaskId,
              title: cleanTitle.slice(0, 80),
              goal: effectivePrompt.slice(0, 400),
              assignee: normAgent,
            },
          ],
        })
        const dispatched = taskGraph.startOrDispatchRun({
          taskId: ctTaskId,
          agent: normAgent,
          sessionRef: sessionId,
        })
        const runId = dispatched.run.id
        controlTower.registerDispatchGroup({
          taskId: ctTaskId,
          runId,
          workspaceId: resolvedWsId,
          parentRunId: groupTarget.parentRunId,
          parentTaskId: groupTarget.parentTaskId,
          conversationId: groupTarget.conversationId,
        })
        taskGraph.recordEvent({
          runId,
          taskId: ctTaskId,
          type: 'started',
          summary: effectivePrompt.slice(0, 140),
          source: 'control-tower',
        })

        controlTowerTurnBindings.set(sessionId, {
          runId,
          taskId: ctTaskId,
          workspaceId: resolvedWsId,
          agent: normAgent,
          settled: false,
        })
        startTurn(sessionId, effectivePrompt, { mode: 'control-tower-dispatch', model: effectiveModel })
        broadcast('conversation.listChanged', { workspaceId: resolvedWsId, sessionId })
        broadcast('controlTower.updated', {
          reason: 'dispatched',
          workspaceId: resolvedWsId,
          sessionId,
          runId,
          taskId: ctTaskId,
          parentRunId: groupTarget.parentRunId || null,
          parentTaskId: groupTarget.parentTaskId || null,
          conversationId: groupTarget.conversationId || null,
          grouped: Boolean(groupTarget.matched),
          agent: normAgent,
          at: new Date().toISOString(),
        })

        let nativeJump = null
        if (body.openNative === true) {
          try {
            nativeJump = await jumpToNativeAgent(
              { agent: normAgent, workspacePath, externalSid: '', title: cleanTitle },
              { execFn: jumpExecFn },
            )
          } catch (jumpErr) {
            nativeJump = { ok: false, error: String((jumpErr && jumpErr.message) || jumpErr) }
          }
        }

        return json(
          res,
          200,
          {
            ok: true,
            workspaceId: resolvedWsId,
            workspacePath,
            agent: normAgent,
            model: effectiveModel,
            writeScope: isWrite ? 'workspace-write' : 'read-only',
            sessionId,
            runId,
            taskId: ctTaskId,
            parentRunId: groupTarget.parentRunId || null,
            parentTaskId: groupTarget.parentTaskId || null,
            conversationId: groupTarget.conversationId || null,
            grouped: Boolean(groupTarget.matched),
            nativeJump,
          },
          req,
        )
      }
      if (req.method === 'POST' && pathname === '/api/v6/jump') {
        const body = await readJsonBody(req)
        let workspacePath = body.workspacePath ? String(body.workspacePath).trim() : ''
        if (!workspacePath && body.workspaceId) {
          const ws = registry.listWorkspaces().find((w) => String(w.id) === String(body.workspaceId))
          if (ws && ws.path) workspacePath = ws.path
        }
        const result = await jumpToNativeAgent(
          {
            agent: body.agent,
            workspacePath,
            externalSid: body.externalSid || '',
            title: body.title || '',
          },
          { execFn: jumpExecFn },
        )
        return json(res, result.ok ? 200 : 400, result, req)
      }

      return json(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      return json(res, 500, { ok: false, error: String((err && err.message) || err) })
    }
  })

  return {
    server,
    store,
    registry,
    ontothinkBridge,
    runtime,
    t3Bridge: runtime.t3Bridge,
    gateway,
    feishu,
    sessionImporter,
    rayaBrain,
    pipelineRunner,
    orchEngine,
    homeSteward,
    watcher,
    taskGraph,
    controlTower,
    geminiManualWatcher,
    scheduler,
    apiToken,
    recoveredSessions,
    recoveredOrchDispatches,
    listen: () =>
      new Promise((resolve) => {
        server.listen(port, host, () => {
          if (enableWatcher && !disableWatchers) {
            watcher.start()
            controlTower.start()
            geminiManualWatcher.start()
          }
          resolve({ host, port: server.address().port })
        })
      }),
    close: async () => {
      scheduler.stop()
      watcher.stop()
      controlTower.stop()
      geminiManualWatcher.stop()
      await feishu.stop()
      for (const sid of [...runtime.activeChildren.keys()]) {
        rejectSessionPermissionWaiters(sid, 'server_closing')
        settleControlTowerTurn(sid, { type: 'cancelled', summary: '服务关闭中止任务' })
        await runtime.abort(sid, 300)
      }
      if (runtime.t3Bridge && typeof runtime.t3Bridge.close === 'function') {
        runtime.t3Bridge.close()
      }
      for (const res of sseClients) res.end()
      sseClients.clear()
      await new Promise((resolve) => server.close(() => resolve()))
      store.close()
    },
  }
}

// 直接运行 `node src/server.mjs` 时启动监听
// Legacy alias removed for open-source release

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const app = createRayaServer({ autoImportOnStart: true })
  app.listen().then(async ({ host, port }) => {
    try {
      const imp = app.sessionImporter.importAll({ limitPerSource: 40 })
      console.log(`[raya-core] auto-imported ${imp.imported || 0} real local sessions`)
    } catch { /* ignore */ }
    app.scheduler.start()
    const fsStatus = await app.feishu.start()
    console.log(
      `[raya-core] v1.1.0 listening on http://${host}:${port} (mobile: /m, feishu: ${fsStatus.connected ? 'connected' : fsStatus.reason})`,
    )
  })
  const stop = () => app.close().then(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
