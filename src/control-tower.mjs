import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const KNOWN_AGENTS = ['Antigravity', 'Gemini', 'DSH', 'Codex', 'WorkBuddy']

function normalizeAgentName(raw) {
  if (!raw) return 'Antigravity'
  const lower = String(raw).trim().toLowerCase()
  if (lower.includes('antigravity') || lower === 'ag' || lower === 'chief') return 'Antigravity'
  if (lower.includes('gemini')) return 'Gemini'
  if (lower.includes('dsh') || lower.includes('claude')) return 'DSH'
  if (lower.includes('codex') || lower.includes('openai')) return 'Codex'
  if (lower.includes('workbuddy') || lower.includes('wb')) return 'WorkBuddy'
  return String(raw).trim()
}

function safeJsonParse(raw, fallback = null) {
  if (raw == null) return fallback
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function toIsoString(value, fallbackIso) {
  if (!value) return fallbackIso
  if (typeof value === 'number') {
    const d = new Date(value > 1e12 ? value : value * 1000)
    return Number.isNaN(d.getTime()) ? fallbackIso : d.toISOString()
  }
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? fallbackIso : d.toISOString()
}

function toTimestamp(value) {
  const t = Date.parse(value || '')
  return Number.isNaN(t) ? 0 : t
}

function truncateText(text, maxLen = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

function isQuietCronNoise(...fields) {
  return fields.some((field) =>
    typeof field === 'string' && field.toLowerCase().includes('wiki-ingest-precheck')
  )
}

function getLocalDateKey(isoOrDate = new Date()) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate)
  if (Number.isNaN(d.getTime())) return ''
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function isPathOrNoiseLine(line) {
  const s = String(line || '').trim()
  if (!s) return true
  if (/^(-{3,}|\*{3,}|_{3,}|`{3,})$/.test(s)) return true
  if (/^(\/Users\/|\/Volumes\/|\/tmp\/|\/var\/|\/opt\/|~\/|\.\/|\.\.\/|file:\/\/|\.gemini-task\/)/i.test(s)) {
    return true
  }
  if (!/\s/.test(s) && /^[~/.]?[\w.-]+(\/[\w.\u4e00-\u9fa5-]+)+\/?$/.test(s)) {
    return true
  }
  if (/^[a-zA-Z0-9_-]+:\s*\S*/.test(s) && !/[\u4e00-\u9fa5]/.test(s)) {
    return true
  }
  return false
}

function cleanDisplayTitle(raw) {
  const s = String(raw || '').replace(/[*`#]/g, '').replace(/\s+/g, ' ').trim()
  if (!s || isPathOrNoiseLine(s)) return ''
  const stripped = s
    .replace(/^(?:深度调研)?(?:任务书|任务|Task)[：:]\s*/i, '')
    .replace(/^读\s+\.gemini-task\/[^\s]+\s*照做.*$/, '')
    .trim()
  if (!stripped || isPathOrNoiseLine(stripped)) return ''
  return truncateText(stripped, 90)
}

function extractTitleFromBrief(briefCopy) {
  if (!briefCopy || typeof briefCopy !== 'string') return ''
  let content = briefCopy
  const trimmed = briefCopy.trim()
  const looksLikeFilePath =
    trimmed.length < 512 &&
    !trimmed.includes('\n') &&
    (trimmed.startsWith('/') || trimmed.startsWith('~/') || trimmed.endsWith('.md'))
  if (looksLikeFilePath) {
    const resolved = trimmed.startsWith('~/') ? path.join(os.homedir(), trimmed.slice(2)) : trimmed
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        content = fs.readFileSync(resolved, 'utf8').slice(0, 4096)
      } else {
        return ''
      }
    } catch {
      return ''
    }
  }

  // 剥离 YAML frontmatter（--- ... ---）
  content = content.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, '')

  // 优先提取 # 任务：... 或一级标题 # ...
  const h1Lines = content.match(/^#\s+(.+)$/gm) || []
  for (const h1 of h1Lines) {
    const cleaned = cleanDisplayTitle(h1.replace(/^#\s+/, ''))
    if (cleaned) return cleaned
  }

  // 其次提取二级及以下标题
  const subHeadings = content.match(/^#{2,6}\s+(.+)$/gm) || []
  for (const sh of subHeadings) {
    const cleaned = cleanDisplayTitle(sh.replace(/^#{2,6}\s+/, ''))
    if (cleaned) return cleaned
  }

  // 最后跳过路径 / frontmatter / 分隔线，优先取首条有意义的中文摘要行
  const candidates = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*>\s]+/, '').trim())
    .filter((line) => !isPathOrNoiseLine(line))
  const chineseLine = candidates.find((line) => /[\u4e00-\u9fa5]/.test(line))
  const chosen = chineseLine || candidates[0] || ''
  return chosen ? cleanDisplayTitle(chosen) || truncateText(chosen, 90) : ''
}

function extractSummaryFromResultPath(resultPath) {
  if (!resultPath || typeof resultPath !== 'string') return ''
  try {
    if (!fs.existsSync(resultPath) || !fs.statSync(resultPath).isFile()) {
      return `已产出 ${path.basename(resultPath)}`
    }
    const text = fs.readFileSync(resultPath, 'utf8').slice(0, 4096)
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*#>\s]+/, '').trim())
      .filter((line) => line && line.toUpperCase() !== 'DONE')
    if (lines.length === 0) return `已产出 ${path.basename(resultPath)}`
    return truncateText(lines.slice(0, 2).join('；'), 140)
  } catch {
    return `已产出 ${path.basename(resultPath)}`
  }
}

function makeShortCode(id) {
  const clean = String(id || '')
    .replace(/^ext-gemini-/, '')
    .replace(/^ext-group-/, '')
    .replace(/^ctrun[-_]?/i, '')
    .replace(/^run[-_]?/i, '')
    .replace(/[^a-zA-Z0-9]/g, '')
  if (!clean) return '#R-0000'
  return `#R-${clean.slice(-6).toUpperCase()}`
}

const SOURCE_B_THEME_BUCKETS = [
  {
    key: 'raya4-dev',
    label: 'Raya 4.x 控制塔开发与迭代',
    pattern: /raya\s*4(?:\.\d+)?|wave\s*\d+|控制塔|control[\s_-]?tower|task[\s_-]?graph|任务图/i,
  },
  {
    key: 'raya4-demo',
    label: 'Raya 原型与小票交互打磨',
    pattern: /\bdemo\b|原型|小票|receipt|可视化|界面|ui\s*走查/i,
  },
  {
    key: 'raya-v3',
    label: 'Raya v3 会话导入与时间线调研',
    pattern: /方案\s*b|时间线调研|session[\s_-]?importer|会话导入|raya\s*3/i,
  },
  {
    key: 'wiki-graph',
    label: 'LLMWiki 知识星图与词条治理',
    pattern: /星图|llm[\s_-]?wiki|\bwiki\b|1089|知识图谱/i,
  },
]

function matchSourceBTheme(...fields) {
  const combined = fields.filter((f) => typeof f === 'string' && f.trim()).join(' ')
  if (!combined) return null
  for (const bucket of SOURCE_B_THEME_BUCKETS) {
    if (bucket.pattern.test(combined)) return bucket
  }
  return null
}

export function computeJumpLabel(agent, externalSid) {
  const norm = normalizeAgentName(agent)
  const sid = String(externalSid || '').trim()
  if (norm === 'Gemini' && sid.includes('sidebar.conversation.')) return '打开原会话'
  if (norm === 'DSH') return '打开 DSH 终端'
  if (norm === 'Codex') return sid ? '打开 Codex 终端' : '打开应用'
  return '打开应用'
}

export class ControlTower {
  constructor({
    store,
    registry,
    taskGraph = null,
    broadcast = () => {},
    geminiTasksDir = process.env.GEMINI_APP_RUN_STATE_DIR
      ? path.join(process.env.GEMINI_APP_RUN_STATE_DIR, 'tasks')
      : '/tmp/gemini-app-run-state/tasks',
    stateFilePath = path.join(os.homedir(), '.config', 'raya', 'data', 'control-tower-archived.json'),
    qaNodesFilePath = stateFilePath
      ? path.join(path.dirname(stateFilePath), 'control-tower-qa-nodes.jsonl')
      : path.join(os.homedir(), '.config', 'raya', 'data', 'control-tower-qa-nodes.jsonl'),
  } = {}) {
    this.store = store
    this.registry = registry
    this.taskGraph = taskGraph
    this.broadcast = typeof broadcast === 'function' ? broadcast : () => {}
    this.geminiTasksDir = geminiTasksDir
    this.stateFilePath = stateFilePath
    this.qaNodesFilePath = qaNodesFilePath
    this.archivedIds = new Set()
    this._watcher = null
    this._qaWatcher = null
    this._debounceTimer = null
    this._loadArchived()
  }

  _loadArchived() {
    this.archivedIds = new Set()
    if (!this.stateFilePath) return
    try {
      if (!fs.existsSync(this.stateFilePath)) return
      const raw = fs.readFileSync(this.stateFilePath, 'utf8')
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.archivedIds)
          ? parsed.archivedIds
          : []
      for (const id of list) {
        if (id != null && String(id).trim()) {
          this.archivedIds.add(String(id).trim())
        }
      }
    } catch {
      // Ignore corrupt or missing archive state file
    }
  }

  _saveArchived() {
    if (!this.stateFilePath) return
    const dir = path.dirname(this.stateFilePath)
    fs.mkdirSync(dir, { recursive: true })
    const payload = {
      archivedIds: [...this.archivedIds],
      updatedAt: new Date().toISOString(),
    }
    fs.writeFileSync(this.stateFilePath, JSON.stringify(payload, null, 2), 'utf8')
  }

  tearRun(runId) {
    const id = String(runId || '').trim()
    if (!id) {
      return { ok: false, error: 'missing_run_id', archivedCount: this.archivedIds.size }
    }
    this.archivedIds.add(id)
    this._saveArchived()
    return {
      ok: true,
      runId: id,
      archived: true,
      archivedCount: this.archivedIds.size,
    }
  }

  restoreRun(runId) {
    const id = String(runId || '').trim()
    if (!id) {
      return { ok: false, error: 'missing_run_id', archivedCount: this.archivedIds.size }
    }
    this.archivedIds.delete(id)
    this._saveArchived()
    return {
      ok: true,
      runId: id,
      archived: false,
      archivedCount: this.archivedIds.size,
    }
  }

  _scheduleBroadcast(reason, filename) {
    if (this._debounceTimer) clearTimeout(this._debounceTimer)
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null
      this.broadcast('controlTower.updated', {
        reason,
        filename: filename ? String(filename) : null,
        at: new Date().toISOString(),
      })
    }, 120)
    if (typeof this._debounceTimer.unref === 'function') {
      this._debounceTimer.unref()
    }
  }

  start() {
    if (!this._watcher && this.geminiTasksDir) {
      try {
        if (fs.existsSync(this.geminiTasksDir)) {
          this._watcher = fs.watch(this.geminiTasksDir, { persistent: false }, (_eventType, filename) => {
            this._scheduleBroadcast('external_task_changed', filename)
          })
          if (typeof this._watcher.on === 'function') {
            this._watcher.on('error', () => {})
          }
        }
      } catch {
        this._watcher = null
      }
    }

    if (!this._qaWatcher && this.qaNodesFilePath) {
      try {
        const qaDir = path.dirname(this.qaNodesFilePath)
        const qaBase = path.basename(this.qaNodesFilePath)
        if (fs.existsSync(qaDir)) {
          this._qaWatcher = fs.watch(qaDir, { persistent: false }, (_eventType, filename) => {
            if (filename && String(filename) !== qaBase) return
            this._scheduleBroadcast('qa_node_changed', filename || qaBase)
          })
          if (typeof this._qaWatcher.on === 'function') {
            this._qaWatcher.on('error', () => {})
          }
        }
      } catch {
        this._qaWatcher = null
      }
    }
  }

  stop() {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer)
      this._debounceTimer = null
    }
    if (this._watcher) {
      try {
        this._watcher.close()
      } catch {
        // ignore close error
      }
      this._watcher = null
    }
    if (this._qaWatcher) {
      try {
        this._qaWatcher.close()
      } catch {
        // ignore close error
      }
      this._qaWatcher = null
    }
  }

  _readQaNodes() {
    if (!this.qaNodesFilePath) return []
    try {
      if (!fs.existsSync(this.qaNodesFilePath)) return []
      const raw = fs.readFileSync(this.qaNodesFilePath, 'utf8')
      const out = []
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          if (parsed && typeof parsed === 'object') out.push(parsed)
        } catch {
          // ignore malformed jsonl line
        }
      }
      return out
    } catch {
      return []
    }
  }

  _getWorkspaces() {
    try {
      return this.registry?.listWorkspaces?.() || []
    } catch {
      return []
    }
  }

  _matchWorkspaceById(workspaceId, workspaces) {
    const target = String(workspaceId || '').trim()
    const found = workspaces.find((ws) => String(ws.id) === target)
    if (found) return found
    return {
      id: target || '00',
      name: target ? `工作区 ${target}` : '系统根区',
      path: '',
    }
  }

  _matchWorkspaceByPath(dirPath, workspaces) {
    const normalizedTarget = String(dirPath || '').replace(/\/+$/, '')
    if (!normalizedTarget) {
      return { id: '00', name: '系统根区', path: '' }
    }
    let best = null
    let bestLen = -1
    for (const ws of workspaces) {
      const wsPath = String(ws.path || '').replace(/\/+$/, '')
      if (!wsPath) continue
      if (
        normalizedTarget === wsPath ||
        normalizedTarget.startsWith(`${wsPath}/`)
      ) {
        if (wsPath.length > bestLen) {
          best = ws
          bestLen = wsPath.length
        }
      }
    }
    if (best) return best

    // Fallback: match leading folder number like /02-work/
    const folderMatch = normalizedTarget.match(/\/(\d{2})-[^/]+/)
    if (folderMatch?.[1]) {
      const byNum = workspaces.find((ws) => String(ws.id) === folderMatch[1])
      if (byNum) return byNum
    }
    return {
      id: '00',
      name: path.basename(normalizedTarget) || '系统根区',
      path: normalizedTarget,
    }
  }

  _getWriteHolder(workspaceId) {
    if (!this.store || !workspaceId) return null
    try {
      if (typeof this.store.getWorkspaceWriteHolder === 'function') {
        const holder = this.store.getWorkspaceWriteHolder(workspaceId)
        if (!holder) return null
        if (typeof holder === 'string') return holder
        return holder.agent || holder.sessionId || holder.session_id || null
      }
      if (typeof this.store.findActiveWriteLease === 'function') {
        const lease = this.store.findActiveWriteLease(workspaceId)
        if (!lease) return null
        return lease.agent || lease.session_id || lease.sessionId || null
      }
    } catch {
      // ignore
    }
    return null
  }

  _getSession(sessionId) {
    if (!sessionId || !this.store) return null
    try {
      if (typeof this.store.getSession === 'function') {
        return this.store.getSession(sessionId)
      }
      if (this.store.db) {
        return this.store.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) || null
      }
    } catch {
      return null
    }
    return null
  }

  _queryTable(sql, params = []) {
    if (!this.store?.db) return []
    try {
      return this.store.db.prepare(sql).all(...params) || []
    } catch {
      return []
    }
  }

  _finalizeRun(raw) {
    const nodes = [...(raw.nodes || [])]
      .sort((a, b) => {
        if (a.stepType === 'origin' && b.stepType !== 'origin') return -1
        if (b.stepType === 'origin' && a.stepType !== 'origin') return 1
        return toTimestamp(a.time) - toTimestamp(b.time)
      })
      .map((n) => ({
        ...n,
        jumpLabel: n.jumpLabel || computeJumpLabel(n.agent, n.externalSid),
      }))

    const execNodes = nodes.filter((n) => n.stepType !== 'origin')
    let activeErrorCount = 0
    for (let i = 0; i < execNodes.length; i++) {
      const n = execNodes[i]
      if (n.status !== 'failed') continue
      const recoveryNode = execNodes.slice(i + 1).find(
        (later) =>
          (later.status === 'done' || later.status === 'running') &&
          (later.stepType === 'merge' || normalizeAgentName(later.agent) === normalizeAgentName(n.agent))
      )
      if (recoveryNode) {
        n.recovered = true
        n.recoveredAt = recoveryNode.time
        n.recoveredBy = recoveryNode.agent
        n.recoveryNote = '已由后续节点自动恢复'
      } else {
        n.recovered = false
        activeErrorCount += 1
      }
    }
    const approvalCount = nodes.filter((n) => n.status === 'pending_approval').length
    const runningCount = nodes.filter((n) => n.status === 'running').length
    const archived = this.archivedIds.has(raw.id)
    const needsReview = Boolean(raw.needsReview)
    const supersededByRunId = raw.supersededByRunId || null

    let priority = 'P1'
    let tone = 'ok'
    let statusLabel = archived ? '已验收' : '待验收'

    if (supersededByRunId) {
      priority = 'P1'
      tone = 'ok'
      statusLabel = '已被接替'
    } else if (activeErrorCount > 0) {
      priority = 'P0'
      tone = 'err'
      statusLabel = `${activeErrorCount} 报错`
    } else if (needsReview) {
      priority = 'P0'
      tone = 'warn'
      statusLabel = '需复核'
    } else if (approvalCount > 0) {
      priority = 'P0'
      tone = 'warn'
      statusLabel = `${approvalCount} 待审批`
    } else if (runningCount > 0) {
      priority = 'P2'
      tone = 'run'
      statusLabel = `${runningCount} 进行中`
    }

    const latestNonOrigin = [...nodes].reverse().find((n) => n.stepType !== 'origin') || nodes[nodes.length - 1]
    const summary = truncateText(
      raw.summary ||
        latestNonOrigin?.errorReason ||
        latestNonOrigin?.summary ||
        latestNonOrigin?.title ||
        raw.title,
      120
    )

    return {
      id: raw.id,
      code: raw.code || makeShortCode(raw.id),
      workspaceId: raw.workspaceId,
      workspaceName: raw.workspaceName,
      title: raw.title,
      chiefAgent: raw.chiefAgent,
      priority,
      tone,
      statusLabel,
      summary,
      archived,
      writeHolder: raw.writeHolder ?? null,
      taskId: raw.taskId ?? null,
      supersededByRunId,
      decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
      outputVersion: raw.outputVersion || '',
      needsReview,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      nodes,
    }
  }

  _collectSourceARuns(workspaces) {
    const runs = []
    const coveredTaskIds = new Set()
    let quietCronCount = 0

    const dbRuns = this._queryTable(
      'SELECT * FROM orch_runs ORDER BY updated_at DESC, created_at DESC'
    )
    const pendingApprovals = this._queryTable(
      "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC"
    )

    for (const r of dbRuns) {
      const tasks = this._queryTable(
        'SELECT * FROM orch_tasks WHERE run_id = ? ORDER BY created_at ASC',
        [r.id]
      )
      const dispatches = this._queryTable(
        'SELECT * FROM orch_dispatches WHERE run_id = ? ORDER BY created_at ASC',
        [r.id]
      )
      const messages = this._queryTable(
        'SELECT * FROM orch_messages WHERE run_id = ? ORDER BY created_at ASC',
        [r.id]
      )
      const rootSession = this._getSession(r.root_session_id)

      const noiseFields = [
        r.id,
        r.title,
        rootSession?.title,
        ...tasks.flatMap((t) => [t.title, t.spec, t.result_summary]),
      ]
      if (isQuietCronNoise(...noiseFields)) {
        quietCronCount += 1
        continue
      }

      coveredTaskIds.add(String(r.id))
      for (const t of tasks) {
        coveredTaskIds.add(String(t.id))
        const specText = `${t.spec || ''} ${t.result_summary || ''} ${t.result_files_json || ''}`
        const extMatches = specText.match(/\b\d{8}-[a-zA-Z0-9]{6}(?:-[a-zA-Z0-9_-]+)?\b/g) || []
        for (const m of extMatches) coveredTaskIds.add(m)
      }
      for (const d of dispatches) {
        coveredTaskIds.add(String(d.id))
        if (d.to_session_id) coveredTaskIds.add(String(d.to_session_id))
      }
      for (const m of messages) {
        const pText = String(m.payload_json || '')
        const extMatches = pText.match(/\b\d{8}-[a-zA-Z0-9]{6}(?:-[a-zA-Z0-9_-]+)?\b/g) || []
        for (const match of extMatches) coveredTaskIds.add(match)
      }

      const ws = this._matchWorkspaceById(r.workspace_id, workspaces)
      const chiefAgent = normalizeAgentName(rootSession?.agent || 'Antigravity')
      const nowIso = new Date().toISOString()
      const createdAt = toIsoString(r.created_at, nowIso)
      let latestTime = toIsoString(r.updated_at, createdAt)

      const nodes = [
        {
          id: `${r.id}:origin`,
          stepType: 'origin',
          agent: chiefAgent,
          status: 'done',
          time: createdAt,
          title: r.title || '发起任务协作',
          summary: `由 ${chiefAgent} 在 ${ws.name} 发起协作`,
          files: [],
          errorReason: null,
          approvalId: null,
          externalSid: rootSession?.externalSid || rootSession?.external_sid || rootSession?.cliExternalSid || rootSession?.cli_external_sid || null,
          workspacePath: ws.path || null,
        },
      ]

      const dispatchesByTask = new Map()
      for (const d of dispatches) {
        if (!d.task_id) continue
        const list = dispatchesByTask.get(d.task_id) || []
        list.push(d)
        dispatchesByTask.set(d.task_id, list)
      }

      const runSessionIds = new Set([r.root_session_id].filter(Boolean))
      for (const d of dispatches) {
        if (d.from_session_id) runSessionIds.add(d.from_session_id)
        if (d.to_session_id) runSessionIds.add(d.to_session_id)
      }

      const allDeliveredFiles = []

      for (const t of tasks) {
        const taskDispatches = dispatchesByTask.get(t.id) || []
        const latestDispatch = taskDispatches[taskDispatches.length - 1] || null
        const targetSession = latestDispatch?.to_session_id
          ? this._getSession(latestDispatch.to_session_id)
          : null

        const rawStatus = String(t.status || latestDispatch?.status || 'running').toLowerCase()
        let status = 'running'
        let stepType = 'branch'
        if (['failed', 'error', 'cancelled', 'timeout'].includes(rawStatus)) {
          status = 'failed'
          stepType = 'error'
        } else if (['done', 'completed', 'merged', 'succeeded'].includes(rawStatus)) {
          status = 'done'
          stepType = 'branch'
        } else if (['pending_approval', 'waiting_approval'].includes(rawStatus)) {
          status = 'pending_approval'
          stepType = 'approval'
        }

        const parsedFiles = safeJsonParse(t.result_files_json, [])
        const files = Array.isArray(parsedFiles) ? parsedFiles.map(String).filter(Boolean) : []
        for (const f of files) {
          if (!allDeliveredFiles.includes(f)) allDeliveredFiles.push(f)
        }

        const nodeTime = toIsoString(
          t.updated_at || latestDispatch?.finished_at || latestDispatch?.created_at || t.created_at,
          createdAt
        )
        if (toTimestamp(nodeTime) > toTimestamp(latestTime)) latestTime = nodeTime

        const agent = normalizeAgentName(
          latestDispatch?.to_agent || targetSession?.agent || 'Gemini'
        )
        const errorReason =
          status === 'failed' ? truncateText(t.result_summary || '任务执行失败', 140) : null

        nodes.push({
          id: `task:${t.id}`,
          stepType,
          agent,
          status,
          time: nodeTime,
          title: t.title || '子任务执行',
          summary: truncateText(
            t.result_summary || t.spec || (status === 'running' ? `${agent} 执行中` : `${agent} 已完成`),
            140
          ),
          files,
          errorReason,
          approvalId: null,
          externalSid:
            targetSession?.externalSid || targetSession?.external_sid || targetSession?.cliExternalSid || targetSession?.cli_external_sid || null,
          workspacePath: ws.path || null,
        })
      }

      // Attach matching pending approvals
      const runApprovals = pendingApprovals.filter(
        (a) =>
          (a.session_id && runSessionIds.has(a.session_id)) ||
          (!a.session_id && a.workspace_id && String(a.workspace_id) === String(r.workspace_id))
      )
      for (const appr of runApprovals) {
        const apprTime = toIsoString(appr.created_at, latestTime)
        if (toTimestamp(apprTime) > toTimestamp(latestTime)) latestTime = apprTime
        nodes.push({
          id: `approval:${appr.id}`,
          stepType: 'approval',
          agent: normalizeAgentName(appr.agent || chiefAgent),
          status: 'pending_approval',
          time: apprTime,
          title: appr.title || '等待审批确认',
          summary: truncateText(appr.detail || appr.kind || '需人工审批后继续', 140),
          files: [],
          errorReason: null,
          approvalId: appr.id,
          externalSid: null,
          workspacePath: ws.path || null,
        })
      }

      // Add merge node when run is completed cleanly
      const runStatusLower = String(r.status || '').toLowerCase()
      const hasBlockingNode = nodes.some(
        (n) => n.status === 'failed' || n.status === 'running' || n.status === 'pending_approval'
      )
      if (
        ['done', 'completed', 'merged'].includes(runStatusLower) &&
        !hasBlockingNode &&
        tasks.length > 0
      ) {
        const mergeTime = toIsoString(r.updated_at, latestTime)
        nodes.push({
          id: `${r.id}:merge`,
          stepType: 'merge',
          agent: chiefAgent,
          status: 'done',
          time: mergeTime,
          title: '合拢交付验收',
          summary:
            allDeliveredFiles.length > 0
              ? `共合拢 ${allDeliveredFiles.length} 个交付文件`
              : `共完成 ${tasks.length} 项子任务`,
          files: allDeliveredFiles,
          errorReason: null,
          approvalId: null,
          externalSid: rootSession?.externalSid || rootSession?.external_sid || rootSession?.cliExternalSid || rootSession?.cli_external_sid || null,
          workspacePath: ws.path || null,
        })
      }

      runs.push(
        this._finalizeRun({
          id: String(r.id),
          workspaceId: String(ws.id),
          workspaceName: ws.name,
          title: r.title || '未命名协作任务',
          chiefAgent,
          writeHolder: this._getWriteHolder(ws.id),
          createdAt,
          updatedAt: latestTime,
          nodes,
        })
      )
    }

    return { runs, coveredTaskIds, quietCronCount }
  }

  _collectSourceBRuns(workspaces, coveredTaskIds) {
    const runs = []
    let quietCronCount = 0

    if (!this.geminiTasksDir) return { runs, quietCronCount }
    let entries = []
    try {
      if (!fs.existsSync(this.geminiTasksDir)) return { runs, quietCronCount }
      entries = fs
        .readdirSync(this.geminiTasksDir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          const fullPath = path.join(this.geminiTasksDir, name)
          try {
            const stat = fs.statSync(fullPath)
            return { name, fullPath, mtimeMs: stat.mtimeMs }
          } catch {
            return null
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 60)
    } catch {
      return { runs, quietCronCount }
    }

    const parsedItems = []
    for (const entry of entries) {
      let data = null
      try {
        data = JSON.parse(fs.readFileSync(entry.fullPath, 'utf8'))
      } catch {
        continue
      }
      if (!data || typeof data !== 'object') continue

      const taskId = String(data.task_id || data.id || path.basename(entry.name, '.json')).trim()
      if (!taskId) continue

      const runId = `ext-gemini-${taskId}`
      if (coveredTaskIds.has(taskId) || coveredTaskIds.has(runId)) continue

      if (
        isQuietCronNoise(
          taskId,
          data.conv_title,
          data.title,
          data.brief_copy,
          data.brief_path,
          data.result_path
        )
      ) {
        quietCronCount += 1
        continue
      }

      const dirPath = data.dir || data.mount_dir || data.cwd || ''
      const ws = this._matchWorkspaceByPath(dirPath, workspaces)

      const title =
        extractTitleFromBrief(data.brief_copy) ||
        extractTitleFromBrief(data.brief_path) ||
        cleanDisplayTitle(data.conv_title) ||
        cleanDisplayTitle(data.title) ||
        `Gemini 协同任务 ${makeShortCode(taskId)}`

      const rawStatus = String(data.status || 'running').toLowerCase()
      let status = 'running'
      if (['done', 'completed', 'success', 'succeeded'].includes(rawStatus)) {
        status = 'done'
      } else if (['pending_approval', 'waiting_approval', 'needs_review'].includes(rawStatus)) {
        status = 'pending_approval'
      } else if (['failed', 'error', 'timeout', 'cancelled', 'aborted'].includes(rawStatus)) {
        status = 'failed'
      }

      const fallbackIso = new Date(entry.mtimeMs || Date.now()).toISOString()
      const createdAt = toIsoString(data.created_at || data.started_at || data.createdAt, fallbackIso)
      const updatedAt = toIsoString(
        data.finished_at || data.updated_at || data.updatedAt || entry.mtimeMs,
        createdAt
      )

      const resultPath = data.result_path || data.resultPath || ''
      const files = resultPath ? [String(resultPath)] : []

      let deliverySummary = ''
      let errorReason = null
      if (status === 'done') {
        deliverySummary =
          truncateText(data.summary, 140) ||
          extractSummaryFromResultPath(resultPath) ||
          'Gemini 已完成任务'
      } else if (status === 'failed') {
        errorReason = truncateText(
          data.error || data.reason || data.error_reason || 'Gemini 任务执行失败',
          140
        )
        deliverySummary = errorReason
      } else {
        deliverySummary = truncateText(
          data.step || data.status_detail || 'Gemini 正在后台执行中',
          140
        )
      }

      const externalSid = data.conv_id || data.external_sid || data.externalSid || null
      const workspacePath = ws.path || dirPath || null
      const dateKey = getLocalDateKey(createdAt) || getLocalDateKey(updatedAt) || 'unknown'
      const relDir =
        ws.path && dirPath && dirPath.startsWith(ws.path) ? path.relative(ws.path, dirPath) : ''
      const theme = matchSourceBTheme(
        title,
        data.conv_title,
        data.title,
        typeof data.brief_copy === 'string' ? data.brief_copy.slice(0, 300) : '',
        data.result_path ? path.basename(String(data.result_path)) : '',
        relDir
      )

      parsedItems.push({
        taskId,
        runId,
        ws,
        title,
        status,
        createdAt,
        updatedAt,
        files,
        deliverySummary,
        errorReason,
        externalSid,
        workspacePath,
        dateKey,
        theme,
      })
    }

    const qaNodesByBucket = new Map()
    for (const qa of this._readQaNodes()) {
      const wsKey = String(qa.workspaceId || '').trim()
      const dateKey = String(qa.dateKey || '').trim()
      const themeKey = String(qa.themeKey || '').trim()
      if (!wsKey || !dateKey || !themeKey) continue
      const key = `${wsKey}::${dateKey}::${themeKey}`
      const list = qaNodesByBucket.get(key) || []
      list.push(qa)
      qaNodesByBucket.set(key, list)
    }

    const toQaTimelineNode = (qa, idx, fallbackTime, workspacePath) => {
      const qaStatus = qa.status === 'failed' ? 'failed' : 'done'
      const qaTime = toIsoString(qa.time, fallbackTime)
      const qaFiles = Array.isArray(qa.files) ? qa.files.map((f) => String(f)).filter(Boolean) : []
      return {
        id: String(qa.id || `dsh-qa-${idx}`),
        stepType: qaStatus === 'failed' ? 'error' : 'branch',
        agent: normalizeAgentName(qa.agent || 'DSH'),
        status: qaStatus,
        time: qaTime,
        title: String(qa.title || 'DSH 独立 QA 签收'),
        summary: String(qa.summary || 'DSH QA 签收完成'),
        files: qaFiles,
        errorReason: qaStatus === 'failed' ? truncateText(qa.summary || 'DSH QA 签收未通过', 140) : null,
        approvalId: null,
        externalSid: qa.externalSid || null,
        workspacePath,
      }
    }

    // 同源聚合：同工作区 + 同日 + 命中同一显式主题桶（或同一 conv_id）且 >= 2 条时合并为一张长小票；单条保持原 ext-gemini-${taskId}
    const groupMap = new Map()
    for (const item of parsedItems) {
      let groupKey = `single::${item.runId}`
      if (item.theme) {
        groupKey = `theme::${item.ws.id}::${item.dateKey}::${item.theme.key}`
      } else if (item.externalSid) {
        groupKey = `conv::${item.ws.id}::${item.dateKey}::${item.externalSid}`
      }
      const list = groupMap.get(groupKey) || []
      list.push(item)
      groupMap.set(groupKey, list)
    }

    for (const items of groupMap.values()) {
      if (items.length === 1) {
        const item = items[0]
        let singleUpdatedAt = item.updatedAt
        const nodes = [
          {
            id: `${item.runId}:origin`,
            stepType: 'origin',
            agent: 'Antigravity',
            status: 'done',
            time: item.createdAt,
            title: '派发 Gemini 任务',
            summary: `向 Gemini 派发：${item.title}`,
            files: [],
            errorReason: null,
            approvalId: null,
            externalSid: null,
            workspacePath: item.workspacePath,
          },
          {
            id: `${item.runId}:gemini`,
            stepType: item.status === 'failed' ? 'error' : 'branch',
            agent: 'Gemini',
            status: item.status,
            time: item.updatedAt,
            title: item.title,
            summary: item.deliverySummary,
            files: item.files,
            errorReason: item.errorReason,
            approvalId: null,
            externalSid: item.externalSid,
            workspacePath: item.workspacePath,
          },
        ]

        if (item.theme?.key) {
          const matchedQa = qaNodesByBucket.get(`${item.ws.id}::${item.dateKey}::${item.theme.key}`) || []
          matchedQa.forEach((qa, idx) => {
            const qaNode = toQaTimelineNode(qa, idx, singleUpdatedAt, item.workspacePath)
            nodes.push(qaNode)
            if (toTimestamp(qaNode.time) > toTimestamp(singleUpdatedAt)) {
              singleUpdatedAt = qaNode.time
            }
          })
        }

        runs.push(
          this._finalizeRun({
            id: item.runId,
            workspaceId: String(item.ws.id),
            workspaceName: item.ws.name,
            title: item.title,
            chiefAgent: 'Antigravity',
            writeHolder: this._getWriteHolder(item.ws.id),
            createdAt: item.createdAt,
            updatedAt: singleUpdatedAt,
            nodes,
          })
        )
        continue
      }

      items.sort((a, b) => {
        const ca = toTimestamp(a.createdAt)
        const cb = toTimestamp(b.createdAt)
        if (ca !== cb) return ca - cb
        return toTimestamp(a.updatedAt) - toTimestamp(b.updatedAt)
      })

      const first = items[0]
      const earliestCreatedAt = items.reduce(
        (min, it) => (toTimestamp(it.createdAt) < toTimestamp(min) ? it.createdAt : min),
        first.createdAt
      )
      let latestUpdatedAt = items.reduce(
        (max, it) => (toTimestamp(it.updatedAt) > toTimestamp(max) ? it.updatedAt : max),
        first.updatedAt
      )

      const bucketSlug = first.theme
        ? first.theme.key
        : String(first.externalSid || 'conv').replace(/[^a-zA-Z0-9_-]/g, '').slice(-12)
      const groupId = `ext-group-${first.ws.id}-${first.dateKey}-${bucketSlug}`
      const groupTitle = first.theme
        ? `${first.theme.label}（${items.length} 轮）`
        : `${first.title}（${items.length} 轮）`

      const allFiles = []
      const nodes = [
        {
          id: `${groupId}:origin`,
          stepType: 'origin',
          agent: 'Antigravity',
          status: 'done',
          time: earliestCreatedAt,
          title: '同源任务聚合起点',
          summary: `同日同主题聚合 ${items.length} 轮 Gemini 协同任务`,
          files: [],
          errorReason: null,
          approvalId: null,
          externalSid: null,
          workspacePath: first.workspacePath,
        },
      ]

      for (const it of items) {
        for (const f of it.files) {
          if (!allFiles.includes(f)) allFiles.push(f)
        }
        nodes.push({
          id: `${it.runId}:gemini`,
          stepType: it.status === 'failed' ? 'error' : 'branch',
          agent: 'Gemini',
          status: it.status,
          time: it.updatedAt,
          title: it.title,
          summary: `${it.title} · ${it.deliverySummary}`,
          files: it.files,
          errorReason: it.errorReason,
          approvalId: null,
          externalSid: it.externalSid,
          workspacePath: it.workspacePath,
        })
      }

      if (first.theme?.key) {
        const matchedQa = qaNodesByBucket.get(`${first.ws.id}::${first.dateKey}::${first.theme.key}`) || []
        matchedQa.forEach((qa, idx) => {
          const qaNode = toQaTimelineNode(qa, idx, latestUpdatedAt, first.workspacePath)
          for (const f of qaNode.files) {
            if (!allFiles.includes(f)) allFiles.push(f)
          }
          nodes.push(qaNode)
          if (toTimestamp(qaNode.time) > toTimestamp(latestUpdatedAt)) {
            latestUpdatedAt = qaNode.time
          }
        })
      }

      const matchedQaList = first.theme?.key
        ? qaNodesByBucket.get(`${first.ws.id}::${first.dateKey}::${first.theme.key}`) || []
        : []
      const hasRunningNode = nodes.some((n) => n.status === 'running')
      const latestItem = items[items.length - 1]
      const latestQa = matchedQaList[matchedQaList.length - 1] || null
      const allSettled =
        !hasRunningNode &&
        latestItem?.status === 'done' &&
        (!latestQa || latestQa.status === 'done')
      if (allSettled) {
        const mergeTime = new Date(toTimestamp(latestUpdatedAt) + 1000).toISOString()
        latestUpdatedAt = mergeTime
        nodes.push({
          id: `${groupId}:merge`,
          stepType: 'merge',
          agent: 'Antigravity',
          status: 'done',
          time: mergeTime,
          title: '总师合拢交付',
          summary:
            allFiles.length > 0
              ? `总师收口：共合拢 ${items.length} 轮施工${matchedQaList.length ? ` + ${matchedQaList.length} 次 DSH QA 签收` : ''} · ${allFiles.length} 个交付文件，点此回主任务端验收成果`
              : `总师收口：共完成 ${items.length} 轮同源协同任务`,
          files: allFiles.slice(-3),
          errorReason: null,
          approvalId: null,
          externalSid: null,
          workspacePath: first.workspacePath,
        })
      }

      runs.push(
        this._finalizeRun({
          id: groupId,
          workspaceId: String(first.ws.id),
          workspaceName: first.ws.name,
          title: groupTitle,
          chiefAgent: 'Antigravity',
          writeHolder: this._getWriteHolder(first.ws.id),
          createdAt: earliestCreatedAt,
          updatedAt: latestUpdatedAt,
          nodes,
        })
      )
    }

    return { runs, quietCronCount }
  }

  _buildTaskGraphNodes({ task, run, events, ws, includeOrigin = true, allowMerge = true }) {
    const agentName = normalizeAgentName(run.agent || task.assignee)
    const externalSid = run.sessionRef || null
    const createdAt = toIsoString(run.createdAt || task.createdAt, new Date().toISOString())
    let latestTime = toIsoString(run.lastEventAt || task.updatedAt || createdAt, createdAt)
    const isRunDone = run.status === 'delivered' || run.status === 'superseded' || task.status === 'accepted'
    const isRunBlocking = run.status === 'blocked' || run.status === 'failed'
    const nodes = []

    if (includeOrigin) {
      nodes.push({
        id: `${run.id}:origin`,
        stepType: 'origin',
        agent: 'Antigravity',
        status: 'done',
        time: createdAt,
        title: `派发任务 · ${task.title}`,
        summary: truncateText(task.goal || `由 ${agentName} 承接执行`, 140),
        files: [],
        errorReason: null,
        approvalId: null,
        externalSid: null,
        taskId: task.id,
        workspacePath: ws.path || null,
      })
    }

    if (events.length === 0) {
      const st = run.status === 'blocked' || run.status === 'failed'
        ? 'failed'
        : run.status === 'delivered' || run.status === 'superseded'
          ? 'done'
          : 'running'
      nodes.push({
        id: `${run.id}:exec`,
        stepType: st === 'failed' ? 'error' : 'branch',
        agent: agentName,
        status: st,
        time: latestTime,
        title: task.title,
        summary: truncateText(
          run.supersededByRunId
            ? `已由新执行 ${run.supersededByRunId} 接替`
            : run.blockReason || run.summary || `${agentName} 执行中`,
          140
        ),
        files: run.artifacts || [],
        errorReason: st === 'failed' ? truncateText(run.blockReason || run.summary || '任务阻塞', 140) : null,
        approvalId: null,
        externalSid,
        taskId: task.id,
        outputVersion: task.outputVersion || '',
        decisions: task.decisions || [],
        workspacePath: ws.path || null,
      })
    } else {
      events.forEach((ev, idx) => {
        const isLast = idx === events.length - 1
        const evTime = toIsoString(ev.createdAt, latestTime)
        if (toTimestamp(evTime) > toTimestamp(latestTime)) latestTime = evTime

        let status = 'done'
        let stepType = 'branch'
        let errorReason = null
        if (ev.type === 'blocked' || ev.type === 'failed') {
          if (isLast && isRunBlocking && !run.supersededByRunId) {
            status = 'failed'
            stepType = 'error'
            errorReason = truncateText(ev.summary || run.blockReason || '任务阻塞/失败', 140)
          } else {
            status = 'done'
            stepType = 'branch'
          }
        } else if (ev.type === 'started' || ev.type === 'resumed' || ev.type === 'reopened') {
          status = isLast && !isRunDone && !isRunBlocking ? 'running' : 'done'
        } else if (ev.type === 'accepted') {
          status = 'done'
          stepType = allowMerge ? 'merge' : 'branch'
        }

        const summaryText =
          ev.type === 'resumed' && ev.decisionText
            ? `已恢复执行（决定：${ev.decisionText}）`
            : ev.type === 'accepted'
              ? `验收通过${task.outputVersion ? ` (${task.outputVersion})` : ''}${ev.summary ? ` · ${ev.summary}` : ''}`
              : ev.summary || ev.decisionText || `${agentName} ${ev.type}`

        nodes.push({
          id: `ctev:${ev.eventId}`,
          stepType,
          agent: agentName,
          status,
          time: evTime,
          title: `${task.title} · ${ev.type}`,
          summary: truncateText(summaryText, 140),
          files: ev.artifacts || [],
          errorReason,
          approvalId: null,
          externalSid,
          taskId: task.id,
          outputVersion: ev.type === 'accepted' ? (task.outputVersion || '') : '',
          decisions: ev.type === 'resumed' && ev.decisionText ? [ev.decisionText] : [],
          workspacePath: ws.path || null,
        })
      })
    }

    return { nodes, createdAt, latestTime, agentName }
  }

  _collectTaskGraphRuns(workspaces) {
    if (!this.taskGraph || typeof this.taskGraph.listAllTaskReceipts !== 'function') {
      return { runs: [] }
    }
    const receipts = this.taskGraph.listAllTaskReceipts()
    if (receipts.length === 0) return { runs: [] }

    const runs = []
    const currentReceiptsByWs = new Map()

    for (const item of receipts) {
      const { task, run, events } = item
      const ws = this._matchWorkspaceById(task.workspaceId, workspaces)
      if (run.supersededByRunId) {
        const built = this._buildTaskGraphNodes({ task, run, events, ws, includeOrigin: true, allowMerge: true })
        runs.push(
          this._finalizeRun({
            id: run.id,
            workspaceId: String(ws.id),
            workspaceName: ws.name,
            title: task.title,
            chiefAgent: built.agentName,
            writeHolder: this._getWriteHolder(ws.id),
            taskId: task.id,
            supersededByRunId: run.supersededByRunId,
            decisions: task.decisions,
            outputVersion: task.outputVersion,
            needsReview: false,
            createdAt: built.createdAt,
            updatedAt: built.latestTime,
            nodes: built.nodes,
          })
        )
        continue
      }
      const wsKey = String(ws.id)
      const list = currentReceiptsByWs.get(wsKey) || []
      list.push({ ...item, ws })
      currentReceiptsByWs.set(wsKey, list)
    }

    // 按同一工作区内的 ct_dependencies 连通分量将多阶段协同任务聚合为一张长小票
    for (const [wsId, wsItems] of currentReceiptsByWs.entries()) {
      const dag = typeof this.taskGraph.getWorkspaceDag === 'function'
        ? this.taskGraph.getWorkspaceDag(wsId)
        : null
      const adj = new Map()
      for (const it of wsItems) {
        if (!adj.has(it.task.id)) adj.set(it.task.id, new Set())
      }
      for (const dep of dag?.dependencies || []) {
        if (!adj.has(dep.taskId)) adj.set(dep.taskId, new Set())
        if (!adj.has(dep.dependsOnTaskId)) adj.set(dep.dependsOnTaskId, new Set())
        adj.get(dep.taskId).add(dep.dependsOnTaskId)
        adj.get(dep.dependsOnTaskId).add(dep.taskId)
      }

      const visited = new Set()
      const compIdByTask = new Map()
      let compSeq = 0
      for (const it of wsItems) {
        const tid = it.task.id
        if (visited.has(tid)) continue
        compSeq += 1
        const queue = [tid]
        visited.add(tid)
        while (queue.length > 0) {
          const cur = queue.shift()
          compIdByTask.set(cur, compSeq)
          for (const nxt of adj.get(cur) || []) {
            if (!visited.has(nxt)) {
              visited.add(nxt)
              queue.push(nxt)
            }
          }
        }
      }

      const compGroups = new Map()
      for (const it of wsItems) {
        const cid = compIdByTask.get(it.task.id) || it.task.id
        const list = compGroups.get(cid) || []
        list.push(it)
        compGroups.set(cid, list)
      }

      for (const group of compGroups.values()) {
        if (group.length === 1) {
          const { task, run, events, ws } = group[0]
          const isCurrentRun = task.currentRunId === run.id
          const built = this._buildTaskGraphNodes({ task, run, events, ws, includeOrigin: true, allowMerge: true })
          runs.push(
            this._finalizeRun({
              id: run.id,
              workspaceId: String(ws.id),
              workspaceName: ws.name,
              title: task.title,
              chiefAgent: built.agentName,
              writeHolder: this._getWriteHolder(ws.id),
              taskId: task.id,
              supersededByRunId: run.supersededByRunId,
              decisions: task.decisions,
              outputVersion: task.outputVersion,
              needsReview: isCurrentRun && task.status === 'needs_review',
              createdAt: built.createdAt,
              updatedAt: built.latestTime,
              nodes: built.nodes,
            })
          )
          continue
        }

        const ws = group[0].ws
        const builtItems = group.map((it, idx) => ({
          ...it,
          idx,
          isCurrentRun: it.task.currentRunId === it.run.id,
          built: this._buildTaskGraphNodes({
            task: it.task,
            run: it.run,
            events: it.events,
            ws,
            includeOrigin: false,
            allowMerge: false,
          }),
        }))

        // 选择主代表 run（优先 needs_review > blocked/failed > running > 最新 updatedAt）
        const rankItem = (x) => {
          if (x.isCurrentRun && x.task.status === 'needs_review') return 0
          if (x.run.status === 'blocked' || x.run.status === 'failed') return 1
          if (x.run.status === 'running' || x.run.status === 'dispatched') return 2
          return 3
        }
        const primary = [...builtItems].sort((a, b) => {
          const ra = rankItem(a)
          const rb = rankItem(b)
          if (ra !== rb) return ra - rb
          const dt = toTimestamp(b.built.latestTime) - toTimestamp(a.built.latestTime)
          if (dt !== 0) return dt
          return b.idx - a.idx
        })[0]

        const earliestCreatedAt = builtItems.reduce(
          (min, x) => (toTimestamp(x.built.createdAt) < toTimestamp(min) ? x.built.createdAt : min),
          builtItems[0].built.createdAt
        )
        const latestUpdatedAt = builtItems.reduce(
          (max, x) => (toTimestamp(x.built.latestTime) > toTimestamp(max) ? x.built.latestTime : max),
          builtItems[0].built.latestTime
        )

        const anyNeedsReview = builtItems.some((x) => x.isCurrentRun && x.task.status === 'needs_review')
        const allAccepted = builtItems.every((x) => x.task.status === 'accepted')
        const mergedDecisions = []
        for (const x of builtItems) {
          for (const d of x.task.decisions || []) mergedDecisions.push(d)
        }

        const firstTask = builtItems[0].task
        const planTitle = `${firstTask.title}（${builtItems.length} 阶段协同）`
        const allNodes = [
          {
            id: `${primary.run.id}:origin`,
            stepType: 'origin',
            agent: 'Antigravity',
            status: 'done',
            time: earliestCreatedAt,
            title: `协同任务图 · ${firstTask.title}`,
            summary: truncateText(
              `同图聚合 ${builtItems.length} 阶段：${builtItems.map((x) => x.task.title).join(' → ')}`,
              140
            ),
            files: [],
            errorReason: null,
            approvalId: null,
            externalSid: null,
            taskId: firstTask.id,
            workspacePath: ws.path || null,
          },
        ]

        for (const x of builtItems) {
          for (const n of x.built.nodes) allNodes.push(n)
        }

        if (allAccepted && !anyNeedsReview && allNodes.length > 1) {
          const lastNode = allNodes[allNodes.length - 1]
          if (lastNode.status === 'done') lastNode.stepType = 'merge'
        }

        runs.push(
          this._finalizeRun({
            id: primary.run.id,
            workspaceId: String(ws.id),
            workspaceName: ws.name,
            title: planTitle,
            chiefAgent: 'Antigravity',
            writeHolder: this._getWriteHolder(ws.id),
            taskId: primary.task.id,
            supersededByRunId: null,
            decisions: mergedDecisions,
            outputVersion: primary.task.outputVersion || '',
            needsReview: anyNeedsReview,
            createdAt: earliestCreatedAt,
            updatedAt: latestUpdatedAt,
            nodes: allNodes,
          })
        )
      }
    }

    return { runs }
  }

  _collectAllRuns() {
    const workspaces = this._getWorkspaces()
    const sourceA = this._collectSourceARuns(workspaces)
    const sourceB = this._collectSourceBRuns(workspaces, sourceA.coveredTaskIds)
    const sourceTaskGraph = this._collectTaskGraphRuns(workspaces)
    const allRuns = [...sourceTaskGraph.runs, ...sourceA.runs, ...sourceB.runs]
    const quietCronCount = sourceA.quietCronCount + sourceB.quietCronCount
    return { allRuns, quietCronCount, workspaces }
  }

  listRuns({ workspaceId = null, includeArchived = false } = {}) {
    const { allRuns, quietCronCount } = this._collectAllRuns()
    const wsFilter = workspaceId != null && String(workspaceId).trim() !== ''
      ? String(workspaceId).trim()
      : null

    const scoped = wsFilter ? allRuns.filter((r) => String(r.workspaceId) === wsFilter) : allRuns
    const archivedCount = scoped.filter((r) => r.archived).length
    const visible = includeArchived ? scoped : scoped.filter((r) => !r.archived)

    // 就近原则：最新活跃任务严格排最左（updatedAt 降序），不因昨日旧报错挤压今天的新任务
    visible.sort((a, b) => toTimestamp(b.updatedAt) - toTimestamp(a.updatedAt))

    // 窄轨 HUD 队列仍保持 P0 → P1 → P2 分桶，桶内同样按 updatedAt 降序
    const queues = {
      p0: visible.filter((r) => r.priority === 'P0'),
      p1: visible.filter((r) => r.priority === 'P1'),
      p2: visible.filter((r) => r.priority === 'P2'),
    }

    const dag = wsFilter && this.taskGraph ? this.taskGraph.getWorkspaceDag(wsFilter) : null

    return {
      runs: visible,
      queues,
      archivedCount,
      quietCronCount,
      dag,
      dagSummary: dag ? dag.progress : null,
    }
  }

  getOverview() {
    const { allRuns, workspaces } = this._collectAllRuns()
    const todayKey = getLocalDateKey(new Date())

    const activeRunsList = allRuns.filter((r) => !r.archived)
    const p0Count = activeRunsList.filter((r) => r.priority === 'P0').length
    const p1Count = activeRunsList.filter((r) => r.priority === 'P1').length

    const deliveredFilesSet = new Set()
    const agentStats = new Map()
    for (const name of KNOWN_AGENTS) {
      agentStats.set(name, { agent: name, running: 0, doneToday: 0 })
    }

    const ensureAgent = (name) => {
      const normalized = normalizeAgentName(name)
      if (!agentStats.has(normalized)) {
        agentStats.set(normalized, { agent: normalized, running: 0, doneToday: 0 })
      }
      return agentStats.get(normalized)
    }

    for (const run of allRuns) {
      for (const node of run.nodes) {
        const stat = ensureAgent(node.agent)
        if (!run.archived && node.status === 'running') {
          stat.running += 1
        }
        const nodeDay = getLocalDateKey(node.time || run.updatedAt)
        if (nodeDay === todayKey) {
          if (node.status === 'done' && node.stepType !== 'origin') {
            stat.doneToday += 1
          }
          for (const f of node.files || []) {
            deliveredFilesSet.add(`${run.workspaceId}:${f}`)
          }
        }
      }
    }

    const agentLoads = [...agentStats.values()].map((item) => {
      const loadPct = Math.min(100, item.running * 35 + item.doneToday * 10)
      return {
        agent: item.agent,
        running: item.running,
        doneToday: item.doneToday,
        loadPct,
      }
    })

    const workspaceSummaries = workspaces.map((ws) => {
      const wsAllRuns = allRuns.filter((r) => String(r.workspaceId) === String(ws.id))
      const wsActiveRuns = wsAllRuns.filter((r) => !r.archived)
      const wsP0 = wsActiveRuns.filter((r) => r.priority === 'P0').length
      const wsP1 = wsActiveRuns.filter((r) => r.priority === 'P1').length

      const agentSet = new Set()
      const wsFilesToday = new Set()
      let totalNodes = 0
      let doneNodes = 0

      for (const run of wsAllRuns) {
        const runIsToday = getLocalDateKey(run.updatedAt) === todayKey
        for (const node of run.nodes) {
          if (node.stepType !== 'origin') {
            totalNodes += 1
            if (node.status === 'done') doneNodes += 1
          }
          if (!run.archived) {
            agentSet.add(node.agent)
          }
          if (runIsToday || getLocalDateKey(node.time) === todayKey) {
            for (const f of node.files || []) wsFilesToday.add(f)
          }
        }
      }

      const sortedWsRuns = [...wsAllRuns].sort(
        (a, b) => toTimestamp(b.updatedAt) - toTimestamp(a.updatedAt)
      )
      const latestRun = sortedWsRuns[0] || null
      const fallbackPct = totalNodes > 0 ? Math.round((doneNodes / totalNodes) * 100) : 0
      const wsDag = this.taskGraph ? this.taskGraph.getWorkspaceDag(ws.id) : null
      const hasDagTasks = Boolean(wsDag && wsDag.progress && wsDag.progress.total > 0)
      const progressPct = hasDagTasks ? wsDag.progress.pct : fallbackPct
      const progressRatio = hasDagTasks ? wsDag.progress.label : null
      const dagSummary = hasDagTasks ? wsDag.progress : null

      return {
        id: String(ws.id),
        name: ws.name,
        progressPct,
        progressRatio,
        dagSummary,
        activeCount: wsActiveRuns.length,
        p0Count: wsP0,
        p1Count: wsP1,
        agents: [...agentSet],
        latestSummary: latestRun ? latestRun.summary : '',
        deliveredFilesToday: wsFilesToday.size,
      }
    })

    const recentActivity = [...allRuns]
      .sort((a, b) => toTimestamp(b.updatedAt) - toTimestamp(a.updatedAt))
      .slice(0, 10)
      .map((run) => ({
        runId: run.id,
        workspaceId: run.workspaceId,
        workspaceName: run.workspaceName,
        agent: run.chiefAgent,
        priority: run.priority,
        statusLabel: run.statusLabel,
        title: run.title,
        summary: run.summary,
        time: run.updatedAt,
      }))

    return {
      pulse: {
        activeRuns: activeRunsList.length,
        p0Count,
        p1Count,
        deliveredFilesToday: deliveredFilesSet.size,
      },
      agentLoads,
      workspaces: workspaceSummaries,
      recentActivity,
    }
  }
}
