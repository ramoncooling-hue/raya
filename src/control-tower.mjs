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

// Strict historic standalone IDs only; the encoded time is the original task
// identifier time, not a claim about when this receipt was torn.
function standaloneArchiveIdentity(id) {
  const m = /^ext-gemini-((\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-[a-z0-9_-]+)?)$/i.exec(id)
  if (!m) return null
  const parts = m.slice(2).map(Number)
  const [y, mo, d, h, min, sec] = parts
  const dt = new Date(y, mo - 1, d, h, min, sec)
  const valid = [dt.getFullYear(), dt.getMonth() + 1, dt.getDate(),
    dt.getHours(), dt.getMinutes(), dt.getSeconds()].every((v, i) => v === parts[i])
  return { taskId: m[1], idTime: valid ? dt.toISOString() : '' }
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

// ── TaskGraph ↔ Source B 同源去重辅助（1 次下发不得裂成 2 张小票） ──
const CROSS_SOURCE_MERGE_WINDOW_MS = 90 * 1000
const CROSS_SOURCE_TEXT_OVERLAP_THRESHOLD = 0.6
const CROSS_SOURCE_GEMINI_OVERLAP_THRESHOLD = 0.35

function pickLongerText(a, b) {
  const sa = String(a || '').trim()
  const sb = String(b || '').trim()
  if (!sa) return sb
  if (!sb) return sa
  return sb.length > sa.length ? sb : sa
}

function mergeNodeStatus(a, b) {
  const rank = (s) => {
    if (s === 'failed') return 4
    if (s === 'pending_approval') return 3
    if (s === 'running') return 2
    return 1
  }
  return rank(a) >= rank(b) ? a : b
}

function isFollowupBranchNode(node) {
  if (!node || node.stepType === 'origin') return false
  const title = String(node.title || '').trim()
  if (title.startsWith('续发') || title.includes('续发 ·')) return true
  if (String(node.taskId || '').trim().startsWith('ct-fu-')) return true
  if (/^【(?:追问|交回自检未过)/.test(title)) return true
  return false
}

function nodeTextBlob(node) {
  if (!node) return ''
  return [node.title, node.summary, node.errorReason]
    .filter((s) => typeof s === 'string' && s.trim())
    .join(' ')
}

function collectConvIdsForRun(run) {
  const out = new Set()
  if (!run) return out
  const add = (val) => {
    const s = String(val || '').trim()
    if (s) out.add(s)
  }
  add(run.conversationId)
  for (const n of run.nodes || []) {
    if (n?.externalSid) add(n.externalSid)
  }
  return out
}

function runHasGeminiAgent(run) {
  if (!run) return false
  if (normalizeAgentName(run.chiefAgent) === 'Gemini') return true
  return (run.nodes || []).some(
    (n) => n && n.stepType !== 'origin' && normalizeAgentName(n.agent) === 'Gemini'
  )
}

function runTextBlob(run) {
  if (!run) return ''
  const parts = [run.title, run.summary]
  for (const n of run.nodes || []) {
    if (!n || n.stepType === 'origin') continue
    if (n.title) parts.push(n.title)
    if (n.summary) parts.push(n.summary)
    if (n.errorReason) parts.push(n.errorReason)
  }
  return parts.filter((s) => typeof s === 'string' && s.trim()).join(' ')
}

function textTokenSet(text) {
  const s = String(text || '').toLowerCase()
  const set = new Set()
  for (const w of s.match(/[a-z0-9]{2,}/g) || []) {
    if (w === 'gemini' || w === 'antigravity' || w === 'failed') continue
    set.add(`w:${w}`)
  }
  for (const seg of s.match(/[\u4e00-\u9fa5]+/g) || []) {
    if (seg.length === 1) set.add(`c:${seg}`)
    for (let i = 0; i < seg.length - 1; i++) set.add(`c:${seg.slice(i, i + 2)}`)
  }
  return set
}

function textContainmentOverlap(blobA, blobB) {
  const a = textTokenSet(blobA)
  const b = textTokenSet(blobB)
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const t of a) {
    if (b.has(t)) shared += 1
  }
  return shared / Math.min(a.size, b.size)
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
    geminiManualWatcher = null,
    geminiTasksDir = process.env.GEMINI_APP_RUN_STATE_DIR
      ? path.join(process.env.GEMINI_APP_RUN_STATE_DIR, 'tasks')
      : '/tmp/gemini-app-run-state/tasks',
    stateFilePath = path.join(os.homedir(), '.config', 'raya', 'data', 'control-tower-archived.json'),
    qaNodesFilePath = stateFilePath
      ? path.join(path.dirname(stateFilePath), 'control-tower-qa-nodes.jsonl')
      : path.join(os.homedir(), '.config', 'raya', 'data', 'control-tower-qa-nodes.jsonl'),
    antigravityBrainDirs = [
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
    ],
  } = {}) {
    this.store = store
    this.registry = registry
    this.taskGraph = taskGraph
    this.broadcast = typeof broadcast === 'function' ? broadcast : () => {}
    this.geminiManualWatcher = geminiManualWatcher
    this.geminiTasksDir = geminiTasksDir
    this.stateFilePath = stateFilePath
    this.qaNodesFilePath = qaNodesFilePath
    this.antigravityBrainDirs = Array.isArray(antigravityBrainDirs) ? antigravityBrainDirs.filter(Boolean) : []
    this.archivedIds = new Set()
    this._watcher = null
    this._qaWatcher = null
    this._debounceTimer = null
    this._loadArchived()
    this._ensureReceiptGroupsTable()
  }

  _ensureReceiptGroupsTable() {
    if (!this.store?.db) return
    try {
      this.store.db.exec(`
        CREATE TABLE IF NOT EXISTS ct_receipt_groups (
          task_id TEXT PRIMARY KEY,
          run_id TEXT DEFAULT '',
          workspace_id TEXT NOT NULL,
          parent_run_id TEXT DEFAULT '',
          parent_task_id TEXT DEFAULT '',
          conversation_id TEXT DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ct_rg_ws_conv ON ct_receipt_groups(workspace_id, conversation_id);
        CREATE INDEX IF NOT EXISTS idx_ct_rg_parent ON ct_receipt_groups(parent_run_id);
      `)
    } catch {
      // ignore schema init errors on mock stores
    }
  }

  registerDispatchGroup({
    taskId,
    runId = '',
    workspaceId,
    parentRunId = '',
    parentTaskId = '',
    conversationId = '',
  } = {}) {
    const tid = String(taskId || '').trim()
    const wsId = String(workspaceId || '').trim()
    if (!tid || !wsId || !this.store?.db) return null
    this._ensureReceiptGroupsTable()
    const now = new Date().toISOString()
    const record = {
      taskId: tid,
      runId: String(runId || '').trim(),
      workspaceId: wsId,
      parentRunId: String(parentRunId || '').trim(),
      parentTaskId: String(parentTaskId || '').trim(),
      conversationId: String(conversationId || '').trim(),
      createdAt: now,
    }
    try {
      this.store.db
        .prepare(
          `INSERT INTO ct_receipt_groups (
            task_id, run_id, workspace_id, parent_run_id, parent_task_id, conversation_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET
            run_id = excluded.run_id,
            workspace_id = excluded.workspace_id,
            parent_run_id = excluded.parent_run_id,
            parent_task_id = excluded.parent_task_id,
            conversation_id = excluded.conversation_id`,
        )
        .run(
          record.taskId,
          record.runId,
          record.workspaceId,
          record.parentRunId,
          record.parentTaskId,
          record.conversationId,
          record.createdAt,
        )
      return record
    } catch {
      return null
    }
  }

  _listReceiptGroups(workspaceId) {
    if (!this.store?.db) return []
    this._ensureReceiptGroupsTable()
    try {
      return (
        this.store.db
          .prepare('SELECT * FROM ct_receipt_groups WHERE workspace_id = ? ORDER BY created_at ASC')
          .all(String(workspaceId || '').trim()) || []
      )
    } catch {
      return []
    }
  }

  findActiveGroupTarget({ workspaceId, parentRunId = '', parentTaskId = '', conversationId = '' } = {}) {
    const wsId = String(workspaceId || '').trim()
    let pRunId = String(parentRunId || '').trim()
    let pTaskId = String(parentTaskId || '').trim()
    let convId = String(conversationId || '').trim()

    if (!wsId || !this.store?.db) {
      return { parentRunId: pRunId, parentTaskId: pTaskId, conversationId: convId, matched: false }
    }
    this._ensureReceiptGroupsTable()

    if (pRunId) {
      if (!this.archivedIds.has(pRunId)) {
        const runRow = this._queryTable('SELECT id, task_id, status FROM ct_runs WHERE id = ? LIMIT 1', [pRunId])[0]
        if (runRow && runRow.status !== 'cancelled') {
          const meta = this._queryTable('SELECT * FROM ct_receipt_groups WHERE task_id = ? LIMIT 1', [runRow.task_id])[0]
          return {
            parentRunId: meta?.parent_run_id || runRow.id,
            parentTaskId: meta?.parent_task_id || runRow.task_id,
            conversationId: convId || meta?.conversation_id || '',
            matched: true,
          }
        }
        const groupRow = this._queryTable(
          'SELECT * FROM ct_receipt_groups WHERE workspace_id = ? AND (run_id = ? OR parent_run_id = ?) ORDER BY created_at ASC LIMIT 1',
          [wsId, pRunId, pRunId],
        )[0]
        if (groupRow) {
          return {
            parentRunId: groupRow.parent_run_id || groupRow.run_id || pRunId,
            parentTaskId: groupRow.parent_task_id || groupRow.task_id || pTaskId,
            conversationId: convId || groupRow.conversation_id || '',
            matched: true,
          }
        }
        if (pRunId.startsWith('ext-gemini-') || pRunId.startsWith('ext-group-')) {
          return { parentRunId: pRunId, parentTaskId: pTaskId, conversationId: convId, matched: true }
        }
      }
    }

    if (pTaskId) {
      const taskRow = this._queryTable(
        'SELECT id, current_run_id, status FROM ct_tasks WHERE id = ? AND workspace_id = ? LIMIT 1',
        [pTaskId, wsId],
      )[0]
      if (taskRow && taskRow.status !== 'cancelled') {
        const runId = taskRow.current_run_id || ''
        if (!runId || !this.archivedIds.has(runId)) {
          const meta = this._queryTable('SELECT * FROM ct_receipt_groups WHERE task_id = ? LIMIT 1', [taskRow.id])[0]
          return {
            parentRunId: meta?.parent_run_id || runId || pRunId,
            parentTaskId: meta?.parent_task_id || taskRow.id,
            conversationId: convId || meta?.conversation_id || '',
            matched: true,
          }
        }
      }
    }

    if (convId) {
      const rows = this._queryTable(
        `SELECT g.*, t.status AS task_status, t.current_run_id
         FROM ct_receipt_groups g
         LEFT JOIN ct_tasks t ON t.id = g.task_id
         WHERE g.workspace_id = ? AND g.conversation_id = ?
         ORDER BY g.created_at ASC`,
        [wsId, convId],
      )
      for (const row of rows) {
        if (row.task_status === 'cancelled') continue
        const candidateRunId = row.parent_run_id || row.run_id || row.current_run_id || ''
        if (candidateRunId && this.archivedIds.has(candidateRunId)) continue
        return {
          parentRunId: candidateRunId,
          parentTaskId: row.parent_task_id || row.task_id || '',
          conversationId: convId,
          matched: true,
        }
      }
    }

    return { parentRunId: pRunId, parentTaskId: pTaskId, conversationId: convId, matched: false }
  }

  _buildTranscriptTaskAttribution(taskIdsNeeded) {
    const map = new Map()
    if (!taskIdsNeeded || taskIdsNeeded.size === 0 || !this.antigravityBrainDirs.length) return map

    const candidates = []
    for (const brainDir of this.antigravityBrainDirs) {
      try {
        if (!fs.existsSync(brainDir)) continue
        for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const tPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
          try {
            const st = fs.statSync(tPath)
            if (st.isFile()) {
              candidates.push({ convId: entry.name, tPath, mtimeMs: st.mtimeMs })
            }
          } catch {
            // ignore missing transcript
          }
        }
      } catch {
        // ignore unreadable brainDir
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const extractFromVal = (val, out) => {
      if (val === null || val === undefined) return
      if (typeof val === 'string') {
        for (const m of val.matchAll(/\.gemini-task\/([A-Za-z0-9._-]+)(?:\/|$|\s|"|')/g)) {
          if (m[1]) out.add(m[1])
        }
        for (const m of val.matchAll(/"(?:task_id|taskId)"\s*:\s*"([^"]+)"/g)) {
          if (m[1]) out.add(m[1].trim())
        }
        return
      }
      if (Array.isArray(val)) {
        for (const item of val) extractFromVal(item, out)
        return
      }
      if (typeof val === 'object') {
        for (const [k, v] of Object.entries(val)) {
          if ((k === 'task_id' || k === 'taskId') && typeof v === 'string' && v.trim()) {
            out.add(v.trim())
          } else {
            extractFromVal(v, out)
          }
        }
      }
    }

    for (const cand of candidates.slice(0, 40)) {
      if (map.size >= taskIdsNeeded.size) break
      let raw = ''
      try {
        raw = fs.readFileSync(cand.tPath, 'utf8')
      } catch {
        continue
      }
      let maybeHit = false
      for (const tid of taskIdsNeeded) {
        if (!map.has(tid) && raw.includes(tid)) {
          maybeHit = true
          break
        }
      }
      if (!maybeHit) continue

      const foundIds = new Set()
      for (const line of raw.split(/\r?\n/)) {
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
        extractFromVal(entry, foundIds)
      }

      for (const tid of foundIds) {
        if (taskIdsNeeded.has(tid) && !map.has(tid)) {
          map.set(tid, cand.convId)
        }
      }
    }

    return map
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

  _appendCommanderCloseNode({
    runId,
    nodes,
    originAgent = 'Antigravity',
    fallbackTime = '',
    externalSid = null,
    workspacePath = null,
  } = {}) {
    if (!Array.isArray(nodes) || nodes.length === 0) return nodes
    const resolvedOriginAgent = normalizeAgentName(originAgent || 'Antigravity')
    for (const n of nodes) {
      if (n && n.stepType === 'merge' && normalizeAgentName(n.agent) !== resolvedOriginAgent) {
        n.stepType = 'branch'
      }
    }
    const hasOriginMerge = nodes.some(
      (n) => n && n.stepType === 'merge' && normalizeAgentName(n.agent) === resolvedOriginAgent,
    )
    if (hasOriginMerge) return nodes

    const branchNodes = nodes.filter((n) => n && n.stepType !== 'origin' && n.stepType !== 'merge')
    if (branchNodes.length < 1) return nodes
    const isTerminal = (st) => st === 'done' || st === 'failed'
    if (!branchNodes.every((n) => isTerminal(n.status))) return nodes

    const hasAnyErr = branchNodes.some((n) => n.status === 'failed')
    const aggregatedFiles = []
    let latestBranchTime = fallbackTime || new Date().toISOString()
    let latestTs = 0
    for (const n of branchNodes) {
      for (const f of n.files || []) {
        if (f && !aggregatedFiles.includes(String(f))) aggregatedFiles.push(String(f))
      }
      const ts = toTimestamp(n.time)
      if (ts >= latestTs && n.time) {
        latestTs = ts
        latestBranchTime = n.time
      }
    }

    nodes.push({
      id: `${runId}:commander-close`,
      stepType: 'merge',
      agent: resolvedOriginAgent,
      status: hasAnyErr ? 'warn' : 'done',
      title: '指挥官收口 · 全景合拢交付',
      summary: `共完成 ${branchNodes.length} 个跨 Agent 节点，全部汇回发起人闭环`,
      files: aggregatedFiles,
      time: latestBranchTime,
      errorReason: null,
      approvalId: null,
      externalSid: externalSid || null,
      workspacePath: workspacePath || null,
    })
    return nodes
  }

  _finalizeRun(raw) {
    const nodes = [...(raw.nodes || [])]
      .sort((a, b) => {
        if (a.stepType === 'origin' && b.stepType !== 'origin') return -1
        if (b.stepType === 'origin' && a.stepType !== 'origin') return 1
        if (a.stepType === 'merge' && b.stepType !== 'merge') return 1
        if (b.stepType === 'merge' && a.stepType !== 'merge') return -1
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
    } else if (runningCount > 0 && !archived) {
      priority = 'P2'
      tone = 'run'
      statusLabel = `${runningCount} 进行中`
    }

    if (!archived) {
      if (raw.priorityOverride) priority = raw.priorityOverride
      if (raw.toneOverride) tone = raw.toneOverride
      if (raw.statusLabelOverride) statusLabel = raw.statusLabelOverride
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
      source: raw.source || null,
      priority,
      tone,
      statusLabel,
      summary,
      archived,
      writeHolder: raw.writeHolder ?? null,
      taskId: raw.taskId ?? null,
      parentRunId: raw.parentRunId || null,
      conversationId: raw.conversationId || '',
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
      const explicitParentConv = String(
        data.conversation_id ||
          data.conversationId ||
          data.parent_conv_id ||
          data.parentConvId ||
          data.origin_conv_id ||
          data.originConvId ||
          data.ag_conversation_id ||
          '',
      ).trim()
      const isFollowupTask =
        Boolean(data.followup || data.is_followup || data.isFollowup) ||
        /^【(?:追问|交回自检未过)/.test(String(data.prompt || '').trim())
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
        parentConversationId: explicitParentConv,
        isFollowupTask,
        workspacePath,
        dateKey,
        theme,
      })
    }

    const needTranscriptAttr = new Set(
      parsedItems.filter((it) => !it.parentConversationId).map((it) => it.taskId),
    )
    if (needTranscriptAttr.size > 0) {
      const attrMap = this._buildTranscriptTaskAttribution(needTranscriptAttr)
      for (const it of parsedItems) {
        if (!it.parentConversationId && attrMap.has(it.taskId)) {
          it.parentConversationId = attrMap.get(it.taskId)
        }
      }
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

    // 同源聚合：同工作区 + 同日 + 同一主会话（Antigravity conversationId/transcript）或同一主题桶/conv_id 且未归档时聚合为一张多分支长小票
    const groupMap = new Map()
    for (const item of parsedItems) {
      let groupKey = `single::${item.runId}`
      if (this.archivedIds.has(item.runId)) {
        groupKey = `archived::${item.runId}`
      } else if (item.parentConversationId) {
        groupKey = `agconv::${item.ws.id}::${item.dateKey}::${item.parentConversationId}`
      } else if (item.theme) {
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
            externalSid: item.parentConversationId || null,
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
            ...(item.isFollowupTask ? { followup: true } : {}),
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
            conversationId: item.parentConversationId || '',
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

      const bucketSlug = first.parentConversationId
        ? `ag-${String(first.parentConversationId).replace(/[^a-zA-Z0-9_-]/g, '').slice(-12)}`
        : first.theme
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
          title: first.parentConversationId ? '同会话多分支派发起点' : '同源任务聚合起点',
          summary: first.parentConversationId
            ? `同一主会话聚合 ${items.length} 条分支任务`
            : `同日同主题聚合 ${items.length} 轮 Gemini 协同任务`,
          files: [],
          errorReason: null,
          approvalId: null,
          externalSid: first.parentConversationId || null,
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
          ...(it.isFollowupTask ? { followup: true } : {}),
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
          conversationId: first.parentConversationId || '',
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
      const hasPostStart = events.some((ev) => ev.type !== 'started')
      const effectiveEvents = hasPostStart
        ? events.filter((ev) => ev.type !== 'started')
        : events
      effectiveEvents.forEach((ev, idx) => {
        const isLast = idx === effectiveEvents.length - 1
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

    // 按同一工作区内的 ct_dependencies + ct_receipt_groups（同父单 / 同主会话）连通分量聚合为多分支长小票
    for (const [wsId, wsItems] of currentReceiptsByWs.entries()) {
      const dag = typeof this.taskGraph.getWorkspaceDag === 'function'
        ? this.taskGraph.getWorkspaceDag(wsId)
        : null
      const groupRows = this._listReceiptGroups(wsId)
      const metaByTask = new Map(groupRows.map((g) => [g.task_id, g]))
      const taskIdByRunId = new Map(wsItems.map((it) => [it.run.id, it.task.id]))
      const adj = new Map()
      const connect = (a, b) => {
        if (!a || !b || a === b) return
        if (!adj.has(a)) adj.set(a, new Set())
        if (!adj.has(b)) adj.set(b, new Set())
        adj.get(a).add(b)
        adj.get(b).add(a)
      }
      for (const it of wsItems) {
        if (!adj.has(it.task.id)) adj.set(it.task.id, new Set())
      }
      for (const dep of dag?.dependencies || []) {
        connect(dep.taskId, dep.dependsOnTaskId)
      }

      // 依据 parentTaskId / parentRunId / 同主会话 conversationId（未归档且同日）连接同源分支
      const byParentRun = new Map()
      const byConvDay = new Map()
      for (const it of wsItems) {
        const meta = metaByTask.get(it.task.id)
        if (!meta) continue
        if (meta.parent_task_id && adj.has(meta.parent_task_id)) {
          connect(it.task.id, meta.parent_task_id)
        }
        if (meta.parent_run_id) {
          const targetTid = taskIdByRunId.get(meta.parent_run_id)
          if (targetTid) connect(it.task.id, targetTid)
          const prevTid = byParentRun.get(meta.parent_run_id)
          if (prevTid) connect(it.task.id, prevTid)
          else byParentRun.set(meta.parent_run_id, it.task.id)
        }
        if (meta.conversation_id && !this.archivedIds.has(it.run.id)) {
          const dayKey = getLocalDateKey(it.run.createdAt || it.task.createdAt) || 'today'
          const convKey = `${meta.conversation_id}::${dayKey}`
          const prevTid = byConvDay.get(convKey)
          if (prevTid) connect(it.task.id, prevTid)
          else byConvDay.set(convKey, it.task.id)
        }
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
          const meta = metaByTask.get(task.id)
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
              parentRunId: meta?.parent_run_id || null,
              conversationId: meta?.conversation_id || '',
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
        const builtItems = group
          .map((it, idx) => ({
            ...it,
            idx,
            meta: metaByTask.get(it.task.id) || null,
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
          .sort((a, b) => toTimestamp(a.built.createdAt) - toTimestamp(b.built.createdAt))

        const explicitParentRunId =
          builtItems.map((x) => x.meta?.parent_run_id).find((v) => v && String(v).trim()) || null
        const sharedConvId =
          builtItems.map((x) => x.meta?.conversation_id).find((v) => v && String(v).trim()) || ''
        const hasReceiptGroupLink = Boolean(
          explicitParentRunId || sharedConvId || builtItems.some((x) => x.meta?.parent_task_id)
        )

        // 选择主代表 run（优先 needs_review；其次若显式指定了 parentRunId 且在组内则锚定主单 ID；否则按异常>运行>最新排序）
        const rankItem = (x) => {
          if (x.isCurrentRun && x.task.status === 'needs_review') return 0
          if (explicitParentRunId && x.run.id === explicitParentRunId) return 0.5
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
        const planTitle = hasReceiptGroupLink
          ? `${firstTask.title}（${builtItems.length} 分支协同）`
          : `${firstTask.title}（${builtItems.length} 阶段协同）`
        const allNodes = [
          {
            id: `${primary.run.id}:origin`,
            stepType: 'origin',
            agent: 'Antigravity',
            status: 'done',
            time: earliestCreatedAt,
            title: hasReceiptGroupLink ? `主任务多分支派发 · ${firstTask.title}` : `协同任务图 · ${firstTask.title}`,
            summary: truncateText(
              hasReceiptGroupLink
                ? `同会话/父单聚合 ${builtItems.length} 条分支：${builtItems.map((x) => `${x.built.agentName}(${x.task.title})`).join(' + ')}`
                : `同图聚合 ${builtItems.length} 阶段：${builtItems.map((x) => x.task.title).join(' → ')}`,
              140
            ),
            files: [],
            errorReason: null,
            approvalId: null,
            externalSid: sharedConvId || null,
            taskId: firstTask.id,
            workspacePath: ws.path || null,
          },
        ]

        for (const x of builtItems) {
          for (const n of x.built.nodes) allNodes.push(n)
        }

        this._appendCommanderCloseNode({
          runId: primary.run.id,
          nodes: allNodes,
          originAgent: allNodes[0]?.agent || 'Antigravity',
          fallbackTime: latestUpdatedAt,
          externalSid: sharedConvId || null,
          workspacePath: ws.path || null,
        })

        runs.push(
          this._finalizeRun({
            id: primary.run.id,
            workspaceId: String(ws.id),
            workspaceName: ws.name,
            title: planTitle,
            chiefAgent: 'Antigravity',
            writeHolder: this._getWriteHolder(ws.id),
            taskId: primary.task.id,
            parentRunId: explicitParentRunId,
            conversationId: sharedConvId,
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

  _fuseRunsByConversationOrParent(taskGraphRuns, sourceBRuns) {
    if (taskGraphRuns.length === 0 || sourceBRuns.length === 0) {
      // 即使没有 TaskGraph 小票，也要把 Source B 原票的原地续发追问子票并回父票
      if (sourceBRuns.length > 1) {
        const absorbed = this._fuseFollowupSourceBRuns(sourceBRuns, sourceBRuns)
        const childIds = absorbed.absorbedChildRunIds || new Set()
        const childrenByParentId = absorbed.childrenByParentId || new Map()
        const mergedSourceB = []
        for (const run of sourceBRuns) {
          if (childIds.has(run.id)) continue
          let merged = run
          for (const child of childrenByParentId.get(run.id) || []) {
            merged = this._mergeFollowupSourceBRun(merged, child)
          }
          mergedSourceB.push(merged)
        }
        return { taskGraphRuns, sourceBRuns: mergedSourceB }
      }
      return { taskGraphRuns, sourceBRuns }
    }

    const sourceBRunsForFuse = sourceBRuns
    const consumedSourceB = new Set()
    const matchInfoByTgIndex = new Map()

    // 第一遍：显式归并（parentRunId / 同 conversationId 同日）优先级最高，绝不被跨源兜底抢占
    taskGraphRuns.forEach((tgRun, tgIdx) => {
      if (tgRun.archived) return
      const tgDay = getLocalDateKey(tgRun.createdAt || tgRun.updatedAt)
      const matchedIdx = []
      sourceBRunsForFuse.forEach((bRun, idx) => {
        if (consumedSourceB.has(idx) || bRun.archived) return
        if (String(bRun.workspaceId) !== String(tgRun.workspaceId)) return
        const parentRunId = String(tgRun.parentRunId || '').trim()
        const parentInGroup =
          Boolean(parentRunId) &&
          (bRun.nodes || []).some((n) => String(n && n.id || '').startsWith(`${parentRunId}:`))
        if (parentRunId && (parentRunId === bRun.id || parentInGroup)) {
          matchedIdx.push(idx)
          return
        }
        if (tgRun.conversationId && bRun.conversationId && tgRun.conversationId === bRun.conversationId) {
          const bDay = getLocalDateKey(bRun.createdAt || bRun.updatedAt)
          if (!tgDay || !bDay || tgDay === bDay) matchedIdx.push(idx)
        }
      })
      if (matchedIdx.length > 0) {
        for (const idx of matchedIdx) consumedSourceB.add(idx)
        matchInfoByTgIndex.set(tgIdx, { indices: matchedIdx, fallback: false })
      }
    })

    // 第二遍：确定性跨源兜底归并
    // 条件：同 workspaceId + 双方均未归档 + createdAt 相差 ≤90s
    //       +（双端均含 Gemini 执行节点且文本有重叠 或 文本高度重叠）
    // 护栏：Source B 若已显式归属其它 conversationId，绝不跨主会话串抢。
    taskGraphRuns.forEach((tgRun, tgIdx) => {
      if (tgRun.archived || matchInfoByTgIndex.has(tgIdx)) return
      const tgTs = toTimestamp(tgRun.createdAt || tgRun.updatedAt)
      if (!tgTs) return
      const tgBlob = runTextBlob(tgRun)
      const candidates = []
      sourceBRunsForFuse.forEach((bRun, idx) => {
        if (consumedSourceB.has(idx) || bRun.archived) return
        if (String(bRun.workspaceId) !== String(tgRun.workspaceId)) return
        if (tgRun.conversationId && bRun.conversationId && tgRun.conversationId !== bRun.conversationId) return
        const bTs = toTimestamp(bRun.createdAt || bRun.updatedAt)
        if (!bTs) return
        const dt = Math.abs(tgTs - bTs)
        if (dt > CROSS_SOURCE_MERGE_WINDOW_MS) return
        const geminiPair = runHasGeminiAgent(tgRun) && runHasGeminiAgent(bRun)
        const overlap = textContainmentOverlap(tgBlob, runTextBlob(bRun))
        const matched = geminiPair
          ? overlap >= CROSS_SOURCE_GEMINI_OVERLAP_THRESHOLD
          : overlap >= CROSS_SOURCE_TEXT_OVERLAP_THRESHOLD
        if (!matched) return
        candidates.push({ idx, dt, overlap })
      })
      if (candidates.length === 0) return
      // 确定性择一：文本重叠最高 → 时间最近 → 索引最小
      candidates.sort((a, b) => {
        if (b.overlap !== a.overlap) return b.overlap - a.overlap
        if (a.dt !== b.dt) return a.dt - b.dt
        return a.idx - b.idx
      })
      const best = candidates[0]
      consumedSourceB.add(best.idx)
      matchInfoByTgIndex.set(tgIdx, { indices: [best.idx], fallback: true })
    })

    const fusedTaskGraphRuns = taskGraphRuns.map((tgRun, tgIdx) => {
      const info = matchInfoByTgIndex.get(tgIdx)
      if (!info) return tgRun
      const matchedB = info.indices.map((idx) => sourceBRunsForFuse[idx]).filter(Boolean)
      if (matchedB.length === 0) return tgRun

      // 兜底同源重复票：保留 TaskGraph 这 1 张小票，把 Source B 的
      // externalSid / resultPath(files) / 错误详情 / 摘要并入该张，不新增重复分支节点。
      if (info.fallback) {
        return this._mergeDuplicateSourceBRun(tgRun, matchedB[0])
      }

      for (const bRun of matchedB) {
        const idx = sourceBRunsForFuse.indexOf(bRun)
        if (idx >= 0) consumedSourceB.add(idx)
      }

      const parentRunId = String(tgRun.parentRunId || '').trim()
      const matchedParentB = parentRunId
        ? matchedB.find(
            (b) =>
              b.id === parentRunId ||
              (b.nodes || []).some((n) => String((n && n.id) || '').startsWith(`${parentRunId}:`)),
          )
        : null
      const anchorId = matchedParentB ? matchedParentB.id : tgRun.id
      const originNode =
        matchedB[0].nodes.find((n) => n.stepType === 'origin') ||
        tgRun.nodes.find((n) => n.stepType === 'origin') || {
          id: `${anchorId}:origin`,
          stepType: 'origin',
          agent: 'Antigravity',
          status: 'done',
          time: tgRun.createdAt,
          title: tgRun.title,
          summary: '同会话跨端多分支协同',
          files: [],
          errorReason: null,
          approvalId: null,
          externalSid: tgRun.conversationId || null,
          workspacePath: null,
        }

      const seenNodeIds = new Set([originNode.id])
      const mergedNodes = [originNode]
      for (const r of [...matchedB, tgRun]) {
        for (const n of r.nodes || []) {
          if (n.stepType === 'origin' || seenNodeIds.has(n.id)) continue
          seenNodeIds.add(n.id)
          mergedNodes.push(n)
        }
      }

      const allTimestamps = [tgRun, ...matchedB]
      const createdAt = allTimestamps.reduce(
        (min, r) => (toTimestamp(r.createdAt) < toTimestamp(min) ? r.createdAt : min),
        tgRun.createdAt,
      )
      const updatedAt = allTimestamps.reduce(
        (max, r) => (toTimestamp(r.updatedAt) > toTimestamp(max) ? r.updatedAt : max),
        tgRun.updatedAt,
      )

      const branchCount = mergedNodes.filter((n) => n.stepType !== 'origin' && n.stepType !== 'merge').length
      this._appendCommanderCloseNode({
        runId: anchorId,
        nodes: mergedNodes,
        originAgent: originNode?.agent || 'Antigravity',
        fallbackTime: updatedAt,
        externalSid: tgRun.conversationId || matchedB[0].conversationId || null,
        workspacePath: originNode?.workspacePath || null,
      })
      const baseTitle = String(matchedB[0].title || tgRun.title).replace(/（\d+\s*(?:轮|分支协同|阶段协同)）$/, '')
      return this._finalizeRun({
        id: anchorId,
        workspaceId: tgRun.workspaceId,
        workspaceName: tgRun.workspaceName,
        title: `${baseTitle}（${branchCount} 分支协同）`,
        chiefAgent: 'Antigravity',
        writeHolder: tgRun.writeHolder ?? matchedB[0].writeHolder ?? null,
        taskId: tgRun.taskId,
        parentRunId: tgRun.parentRunId || anchorId,
        conversationId: tgRun.conversationId || matchedB[0].conversationId || '',
        supersededByRunId: tgRun.supersededByRunId,
        decisions: tgRun.decisions,
        outputVersion: tgRun.outputVersion,
        needsReview: tgRun.needsReview,
        createdAt,
        updatedAt,
        nodes: mergedNodes,
      })
    })

    // 最后一步：把「对 Source B 原票原地续发产生的 Source B 追问任务」归并进父票，
    // 不再在右侧另吐一张独立 ext-gemini-* 小票。
    // 父票可能仍留在 sourceBRuns 中，也可能在前面的跨源归并中已并入某张 TaskGraph 小票。
    const remainingSourceB = sourceBRunsForFuse.filter((_, idx) => !consumedSourceB.has(idx))
    const combinedRuns = [...fusedTaskGraphRuns, ...remainingSourceB]
    const absorbed = this._fuseFollowupSourceBRuns(remainingSourceB, combinedRuns)
    const absorbedChildRunIds = absorbed.absorbedChildRunIds || new Set()
    const childrenByParentId = absorbed.childrenByParentId || new Map()

    const finalTaskGraphRuns = fusedTaskGraphRuns.map((tgRun) =>
      this._appendFollowupChildNodes(tgRun, childrenByParentId.get(tgRun.id))
    )
    const finalSourceBRuns = []
    for (const run of remainingSourceB) {
      if (absorbedChildRunIds.has(run.id)) continue
      const children = childrenByParentId.get(run.id)
      let merged = run
      if (children && children.length > 0) {
        for (const child of children) {
          merged = this._mergeFollowupSourceBRun(merged, child)
        }
      }
      finalSourceBRuns.push(merged)
    }
    return { taskGraphRuns: finalTaskGraphRuns, sourceBRuns: finalSourceBRuns }
  }

  // Source B 原地续发归并：
  // 当对 Source B 原票（ext-gemini-*）发起原地续发时，底层 gemini-app-run 会为追问
  // 新落一份任务 JSON（同 workspaceId；失败时 conv_id 常为空，原票的 conv_id 也不会回写），
  // 它必须并入父票而不是另吐独立小票。
  // 归并条件（满足其一）：
  //   1) 追问任务带 conv_id 且与父 Source B 原票的 conv_id 相同；
  //   2) 同 workspaceId + 与父票续发分支时间窗 ≤90s + 文本重叠达到阈值（未归档）。
  _fuseFollowupSourceBRuns(sourceBRuns, allRuns = []) {
    if (!Array.isArray(sourceBRuns) || sourceBRuns.length < 1) {
      return { sourceBRuns: sourceBRuns || [], absorbedChildRunIds: new Set(), childrenByParentId: new Map() }
    }

    const convIdsOf = (run) => collectConvIdsForRun(run)
    const isFollowupNode = (n) =>
      Boolean(n) && n.stepType !== 'origin' && (isFollowupBranchNode(n) || Boolean(n.followup))
    const followupBranchNodesOf = (run) => (run.nodes || []).filter(isFollowupNode)

    // 原票判定：至少有一条「非续发」的原生执行分支（如原 Gemini 任务节点）。
    // 只有续发节点、没有原始执行分支的票才是「追问子票」。
    const hasOriginalBranch = (run) =>
      (run.nodes || []).some(
        (n) =>
          n &&
          n.stepType !== 'origin' &&
          !isFollowupNode(n) &&
          normalizeAgentName(n.agent) === 'Gemini',
      )
    const looksLikeFollowupText = (run) => {
      if (!run) return false
      const parts = [run.title, run.summary]
      for (const n of run.nodes || []) {
        if (!n || n.stepType === 'origin') continue
        parts.push(n.title, n.summary, n.errorReason)
      }
      const blob = parts.filter((s) => typeof s === 'string' && s.trim()).join(' ')
      return blob.includes('【追问】') || blob.includes('【交回自检未过') || /原会话\s+\S+\s+未找到或不可用，无法追问/.test(blob)
    }
    // 追问子票判定：有 followup 节点，或文本命中追问/无法追问语义。
    // 仅靠时间窗不足以认定，避免把独立任务误并进其它小票。
    const isFollowupChild = (run) =>
      Boolean(run) &&
      run.id !== '' &&
      (followupBranchNodesOf(run).length > 0 || looksLikeFollowupText(run))

    // 候选父票池：所有未归档 run（TaskGraph 融合票 + 剩余 Source B 票），且必须有原始执行分支
    const parentPool = (Array.isArray(allRuns) ? allRuns : []).filter(
      (r) =>
        r &&
        !r.archived &&
        String(r.id) !== '' &&
        hasOriginalBranch(r),
    )

    // 父票续发分支集合：父票自身含续发/追问节点 + 挂在父票上的 TaskGraph 续发 run 的节点
    const followupBranchesForParent = (parentRun) => {
      const branches = []
      for (const n of followupBranchNodesOf(parentRun)) {
        branches.push({ time: n.time, blob: nodeTextBlob(n) })
      }
      for (const other of parentPool) {
        if (other.id === parentRun.id) continue
        if (String(other.id || '').startsWith('ext-gemini-')) continue
        if (String(other.parentRunId || '').trim() !== parentRun.id) continue
        for (const n of followupBranchNodesOf(other)) {
          branches.push({
            time: n.time || other.createdAt || other.updatedAt,
            blob: nodeTextBlob(n),
          })
        }
      }
      return branches
    }

    const childrenByParentId = new Map()
    const absorbedChildRunIds = new Set()

    // 追问子票按 createdAt 升序处理，确定性归并
    const childRuns = sourceBRuns
      .filter((r) => r && !r.archived && isFollowupChild(r))
      .sort((a, b) => {
        const dt = toTimestamp(a.createdAt) - toTimestamp(b.createdAt)
        if (dt !== 0) return dt
        return String(a.id).localeCompare(String(b.id))
      })

    for (const childRun of childRuns) {
      const childConvIds = convIdsOf(childRun)
      const childBlob = runTextBlob(childRun)
      const childTs = toTimestamp(childRun.createdAt || childRun.updatedAt)
      if (!childTs) continue
      const candidates = []

      for (const parentRun of parentPool) {
        if (parentRun.id === childRun.id) continue
        if (absorbedChildRunIds.has(parentRun.id)) continue
        if (String(parentRun.workspaceId) !== String(childRun.workspaceId)) continue
        const parentTs = toTimestamp(parentRun.createdAt || parentRun.updatedAt)
        if (parentTs && parentTs > childTs) continue
        // 同 conv_id 只允许归并到「最近一次同槽位任务」：同一 Gemini 槽位会被多条独立任务复用，
        // 避免把追问错并进很早以前的历史票。
        const convDt = parentTs ? Math.max(0, childTs - parentTs) : Number.MAX_SAFE_INTEGER

        // 1) 同 conv_id
        const parentConvIds = convIdsOf(parentRun)
        const sharedConv = [...childConvIds].some((cid) => parentConvIds.has(cid))
        if (sharedConv) {
          // 同一置顶槽位 conv_id 会被多条历史任务复用：优先选时间上最靠近追问任务的父票
          candidates.push({ parentRun, dt: convDt, overlap: 1, reason: 'conv' })
          continue
        }

        // 2) 与父票续发分支时间窗 ≤90s + 文本重叠
        const parentBranches = followupBranchesForParent(parentRun)
        if (parentBranches.length === 0) continue
        let bestBranch = null
        for (const br of parentBranches) {
          const brTs = toTimestamp(br.time)
          if (!brTs) continue
          const dt = Math.abs(childTs - brTs)
          if (dt > CROSS_SOURCE_MERGE_WINDOW_MS) continue
          const overlap = textContainmentOverlap(br.blob, childBlob)
          if (
            !bestBranch ||
            overlap > bestBranch.overlap ||
            (overlap === bestBranch.overlap && dt < bestBranch.dt)
          ) {
            bestBranch = { dt, overlap }
          }
        }
        if (!bestBranch) continue
        const geminiPair = runHasGeminiAgent(parentRun) && runHasGeminiAgent(childRun)
        const threshold = geminiPair
          ? CROSS_SOURCE_GEMINI_OVERLAP_THRESHOLD
          : CROSS_SOURCE_TEXT_OVERLAP_THRESHOLD
        if (bestBranch.overlap < threshold) continue
        candidates.push({ parentRun, dt: bestBranch.dt, overlap: bestBranch.overlap, reason: 'window' })
      }

      if (candidates.length === 0) continue
      candidates.sort((a, b) => {
        if (a.reason !== b.reason) return a.reason === 'conv' ? -1 : 1
        if (b.overlap !== a.overlap) return b.overlap - a.overlap
        if (a.dt !== b.dt) return a.dt - b.dt
        return String(a.parentRun.id).localeCompare(String(b.parentRun.id))
      })
      const best = candidates[0]
      absorbedChildRunIds.add(childRun.id)
      const list = childrenByParentId.get(best.parentRun.id) || []
      list.push(childRun)
      childrenByParentId.set(best.parentRun.id, list)
    }

    return { sourceBRuns, absorbedChildRunIds, childrenByParentId }
  }

  _appendFollowupChildNodes(tgRun, children) {
    if (!children || children.length === 0) return tgRun
    const baseNodes = (tgRun.nodes || []).filter((n) => !String(n?.id || '').endsWith(':commander-close'))
    const seen = new Set(baseNodes.map((n) => n.id))
    const nodes = [...baseNodes]
    let latestIso = tgRun.updatedAt
    for (const child of children) {
      for (const n of child.nodes || []) {
        if (!n || n.stepType === 'origin' || seen.has(n.id)) continue
        seen.add(n.id)
        nodes.push({ ...n, followup: true })
        if (toTimestamp(n.time) > toTimestamp(latestIso)) latestIso = n.time
      }
    }
    const originNode = nodes.find((n) => n && n.stepType === 'origin') || null
    const branchCount = nodes.filter((n) => n && n.stepType !== 'origin' && n.stepType !== 'merge').length
    if (branchCount > 1) {
      this._appendCommanderCloseNode({
        runId: tgRun.id,
        nodes,
        originAgent: originNode?.agent || tgRun.chiefAgent || 'Antigravity',
        fallbackTime: latestIso,
        externalSid: tgRun.conversationId || originNode?.externalSid || null,
        workspacePath: originNode?.workspacePath || null,
      })
    }
    return this._finalizeRun({
      ...tgRun,
      updatedAt: latestIso,
      nodes,
    })
  }

  _mergeFollowupSourceBRun(parentRun, childRun) {
    const parentNodes = Array.isArray(parentRun.nodes) ? parentRun.nodes : []
    const childNodes = Array.isArray(childRun.nodes) ? childRun.nodes : []
    const originNode = parentNodes.find((n) => n.stepType === 'origin') || parentNodes[0] || null

    const seen = new Set()
    const mergedNodes = []
    if (originNode) {
      seen.add(originNode.id)
      mergedNodes.push(originNode)
    }
    for (const n of parentNodes) {
      if (!n || n.stepType === 'origin' || seen.has(n.id)) continue
      seen.add(n.id)
      mergedNodes.push(n)
    }
    for (const n of childNodes) {
      if (!n || n.stepType === 'origin' || seen.has(n.id)) continue
      // 追问分支节点标记 followup，保留其真实失败/完成状态，不另起 origin
      const next = { ...n, followup: true }
      seen.add(n.id)
      mergedNodes.push(next)
    }

    const createdAt =
      toTimestamp(childRun.createdAt) < toTimestamp(parentRun.createdAt)
        ? childRun.createdAt
        : parentRun.createdAt
    const updatedAt =
      toTimestamp(childRun.updatedAt) > toTimestamp(parentRun.updatedAt)
        ? childRun.updatedAt
        : parentRun.updatedAt

    return this._finalizeRun({
      id: parentRun.id,
      workspaceId: parentRun.workspaceId,
      workspaceName: parentRun.workspaceName,
      title: parentRun.title,
      chiefAgent: parentRun.chiefAgent || 'Antigravity',
      writeHolder: parentRun.writeHolder ?? childRun.writeHolder ?? null,
      taskId: parentRun.taskId ?? null,
      parentRunId: parentRun.parentRunId || null,
      conversationId: parentRun.conversationId || childRun.conversationId || '',
      supersededByRunId: parentRun.supersededByRunId || null,
      decisions: parentRun.decisions || [],
      outputVersion: parentRun.outputVersion || '',
      needsReview: Boolean(parentRun.needsReview),
      source: parentRun.source || null,
      createdAt,
      updatedAt,
      nodes: mergedNodes,
    })
  }

  _mergeDuplicateSourceBRun(tgRun, bRun) {
    const isOrigin = (n) => n.stepType === 'origin'
    const originNode =
      tgRun.nodes.find(isOrigin) ||
      bRun.nodes.find(isOrigin) || {
        id: `${tgRun.id}:origin`,
        stepType: 'origin',
        agent: 'Antigravity',
        status: 'done',
        time: tgRun.createdAt,
        title: tgRun.title,
        summary: '同源跨端去重归并起点',
        files: [],
        errorReason: null,
        approvalId: null,
        externalSid: tgRun.conversationId || null,
        workspacePath: null,
      }

    const mergedExecNodes = (tgRun.nodes || []).filter((n) => !isOrigin(n)).map((n) => ({
      ...n,
      files: Array.isArray(n.files) ? [...n.files] : [],
    }))
    const appendOrMerge = (bn) => {
      if (isOrigin(bn)) return
      const target = mergedExecNodes.find(
        (n) => normalizeAgentName(n.agent) === normalizeAgentName(bn.agent)
      )
      if (!target) {
        mergedExecNodes.push({ ...bn, files: Array.isArray(bn.files) ? [...bn.files] : [] })
        return
      }
      // 原生 Gemini 会话 ID（sidebar.conversation.*）比内部 sessionRef 更有跳转价值，优先保留
      const bnSid = String(bn.externalSid || '').trim()
      const curSid = String(target.externalSid || '').trim()
      if (bnSid && (!curSid || (bnSid.includes('sidebar.conversation.') && !curSid.includes('sidebar.conversation.')))) {
        target.externalSid = bnSid
        target.jumpLabel = computeJumpLabel(target.agent, target.externalSid)
      }
      const files = [...(target.files || [])]
      for (const f of bn.files || []) {
        if (f && !files.includes(f)) files.push(String(f))
      }
      target.files = files
      if (!target.taskId && bn.taskId) target.taskId = bn.taskId
      target.errorReason = pickLongerText(target.errorReason, bn.errorReason) || null
      const mergedSummary = pickLongerText(target.summary, bn.summary)
      if (mergedSummary) target.summary = mergedSummary
      if (!target.title && bn.title) target.title = bn.title
      const mergedStatus = mergeNodeStatus(target.status, bn.status)
      if (mergedStatus !== target.status) target.status = mergedStatus
      if (bn.status === 'failed' || bn.errorReason) target.stepType = 'error'
      if (toTimestamp(bn.time) > toTimestamp(target.time)) target.time = bn.time
      if (!target.workspacePath && bn.workspacePath) target.workspacePath = bn.workspacePath
    }
    for (const bn of bRun.nodes || []) appendOrMerge(bn)

    const createdAt =
      bRun.createdAt && toTimestamp(bRun.createdAt) < toTimestamp(tgRun.createdAt)
        ? bRun.createdAt
        : tgRun.createdAt
    const updatedAt =
      toTimestamp(bRun.updatedAt) > toTimestamp(tgRun.updatedAt) ? bRun.updatedAt : tgRun.updatedAt

    return this._finalizeRun({
      id: tgRun.id,
      workspaceId: tgRun.workspaceId,
      workspaceName: tgRun.workspaceName,
      title: tgRun.title || bRun.title,
      chiefAgent: tgRun.chiefAgent,
      writeHolder: tgRun.writeHolder ?? bRun.writeHolder ?? null,
      taskId: tgRun.taskId,
      parentRunId: tgRun.parentRunId || null,
      conversationId: tgRun.conversationId || bRun.conversationId || '',
      supersededByRunId: tgRun.supersededByRunId,
      decisions: tgRun.decisions,
      outputVersion: tgRun.outputVersion,
      needsReview: tgRun.needsReview,
      createdAt,
      updatedAt,
      nodes: [originNode, ...mergedExecNodes],
    })
  }

  _matchWorkspaceByTitle(title, workspaces) {
    const cleanTitle = String(title || '').trim().toLowerCase()
    if (cleanTitle && Array.isArray(workspaces) && workspaces.length > 0) {
      let bestWs = null
      let bestScore = 0
      for (const ws of workspaces) {
        const wsId = String(ws.id || '').trim()
        const wsName = String(ws.name || '').trim()
        const strippedName = wsName.replace(/^\d{2}[-_\s]+/, '').trim()
        const baseDir = ws.path ? path.basename(String(ws.path)) : ''
        const tokens = new Set()
        if (wsName) tokens.add(wsName)
        if (strippedName) tokens.add(strippedName)
        if (baseDir) tokens.add(baseDir)
        if (wsId && /^\d{2}$/.test(wsId)) {
          tokens.add(`${wsId}-`)
          tokens.add(`工作区 ${wsId}`)
          tokens.add(`工作区${wsId}`)
        }
        for (const raw of [strippedName, baseDir]) {
          for (const part of String(raw || '').split(/[-_\s/、,，]+/)) {
            const t = part.trim()
            if (t.length >= 2) tokens.add(t)
          }
        }
        let score = 0
        for (const token of tokens) {
          const lower = token.toLowerCase()
          if (lower && cleanTitle.includes(lower)) {
            score = Math.max(score, lower.length)
          }
        }
        if (score > bestScore) {
          bestScore = score
          bestWs = ws
        }
      }
      if (bestWs) return bestWs
    }
    return {
      id: 'manual-gemini',
      name: 'Gemini 手动对话',
      path: '',
    }
  }

  _collectKnownGeminiConvIds(sourceARuns = [], sourceBRuns = [], taskGraphRuns = []) {
    const known = new Set()
    const addId = (val) => {
      const s = String(val || '').trim()
      if (s) known.add(s)
    }
    for (const run of [...sourceARuns, ...sourceBRuns, ...taskGraphRuns]) {
      if (!run) continue
      if (String(run.conversationId || '').includes('sidebar.conversation.')) {
        addId(run.conversationId)
      }
      for (const node of run.nodes || []) {
        if (node?.externalSid) addId(node.externalSid)
      }
    }
    if (this.geminiTasksDir) {
      try {
        if (fs.existsSync(this.geminiTasksDir)) {
          for (const name of fs.readdirSync(this.geminiTasksDir)) {
            if (!name.endsWith('.json')) continue
            try {
              const data = JSON.parse(fs.readFileSync(path.join(this.geminiTasksDir, name), 'utf8'))
              addId(data?.conv_id || data?.external_sid || data?.externalSid)
            } catch {
              // ignore malformed task json
            }
          }
        }
      } catch {
        // ignore unreadable geminiTasksDir
      }
    }
    for (const row of this._queryTable("SELECT external_sid FROM sessions WHERE external_sid IS NOT NULL AND external_sid != ''")) {
      addId(row.external_sid)
    }
    for (const row of this._queryTable("SELECT session_ref FROM ct_runs WHERE session_ref IS NOT NULL AND session_ref != ''")) {
      addId(row.session_ref)
    }
    return known
  }

  _collectSourceCManualGeminiRuns(workspaces, knownConvIds) {
    const runs = []
    if (!this.geminiManualWatcher || typeof this.geminiManualWatcher.listManualSessions !== 'function') {
      return { runs }
    }
    const sessions = this.geminiManualWatcher.listManualSessions() || []
    const nowIso = new Date().toISOString()
    for (const item of sessions) {
      if (!item || typeof item !== 'object') continue
      const convId = String(item.convId || item.id || '').trim()
      if (!convId || knownConvIds?.has(convId)) continue

      const convIdSuffix = convId.replace(/^sidebar\.conversation\./, '')
      const runId = `manual-gemini-${convIdSuffix}`
      const code = `#GM-${(convIdSuffix.slice(-4) || '0000').toUpperCase()}`
      const ws = this._matchWorkspaceByTitle(item.title, workspaces)

      const needsAttention = item.status === 'needs_attention' || Boolean(item.needsAttention)
      const isRunning = !needsAttention && (item.status === 'running' || Boolean(item.inProgress))
      const toneOverride = needsAttention ? 'warn' : isRunning ? 'run' : 'ok'
      const priorityOverride = needsAttention ? 'P0' : isRunning ? 'P1' : 'P2'
      const statusLabelOverride = needsAttention ? '待确认' : isRunning ? '手动执行中' : '手动已完工'
      const nodeStatus = needsAttention ? 'pending_approval' : isRunning ? 'running' : 'done'
      const stepType = needsAttention ? 'approval' : 'branch'

      const createdAt = toIsoString(item.firstSeenAt, nowIso)
      const updatedAt = toIsoString(item.updatedAt || item.completedAt || item.firstSeenAt, createdAt)
      const title = String(item.title || '').trim() || 'Gemini 手动对话'
      const summary = needsAttention
        ? 'Gemini.app 手动对话等待人工确认'
        : isRunning
          ? 'Gemini.app 手动对话正在执行中'
          : 'Gemini.app 手动对话已完工'

      runs.push(
        this._finalizeRun({
          id: runId,
          code,
          workspaceId: String(ws.id),
          workspaceName: ws.name,
          title,
          chiefAgent: 'Gemini',
          source: 'gemini-manual',
          conversationId: convId,
          priorityOverride,
          toneOverride,
          statusLabelOverride,
          summary,
          createdAt,
          updatedAt,
          nodes: [
            {
              id: `${runId}:gemini`,
              stepType,
              agent: 'Gemini',
              status: nodeStatus,
              time: updatedAt,
              title,
              summary,
              files: [],
              errorReason: null,
              approvalId: null,
              externalSid: convId,
              workspacePath: ws.path || null,
            },
          ],
        })
      )
    }
    return { runs }
  }

  _collectAllRuns() {
    const workspaces = this._getWorkspaces()
    const sourceA = this._collectSourceARuns(workspaces)
    const sourceB = this._collectSourceBRuns(workspaces, sourceA.coveredTaskIds)
    const sourceTaskGraph = this._collectTaskGraphRuns(workspaces)
    const fused = this._fuseRunsByConversationOrParent(sourceTaskGraph.runs, sourceB.runs)
    const knownConvIds = this._collectKnownGeminiConvIds(sourceA.runs, sourceB.runs, sourceTaskGraph.runs)
    const sourceC = this._collectSourceCManualGeminiRuns(workspaces, knownConvIds)
    const allRuns = [...fused.taskGraphRuns, ...sourceA.runs, ...fused.sourceBRuns, ...sourceC.runs]
    const quietCronCount = sourceA.quietCronCount + sourceB.quietCronCount
    return { allRuns, quietCronCount, workspaces }
  }

  _listStandaloneArchiveHistory(allRuns, workspaces, workspaceId = null) {
    // Never add these to the normal run projection, queues, DAG or archive
    // actions. A legacy archived ID is evidence of archive membership only.
    const existingIds = new Set(allRuns.map((run) => String(run.id)))
    const weKnow = new Map()
    for (const id of this.archivedIds) {
      if (existingIds.has(id)) continue
      const identity = standaloneArchiveIdentity(id)
      if (identity) weKnow.set(identity.taskId, { id, ...identity })
    }
    if (weKnow.size === 0) return []
    const sourceByTask = new Map()
    if (this.geminiTasksDir) {
      try {
        const ambiguousSources = new Set()
        for (const name of fs.readdirSync(this.geminiTasksDir)) {
          if (!name.endsWith('.json')) continue
          const stem = path.basename(name, '.json')
          const withoutPid = stem.replace(/-\d+$/, '')
          if (!weKnow.has(stem) && !weKnow.has(withoutPid)) continue
          try {
            const full = path.join(this.geminiTasksDir, name)
            const stat = fs.lstatSync(full)
            if (!stat.isFile() || stat.size > 2_000_000) continue
            const raw = JSON.parse(fs.readFileSync(full, 'utf8'))
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
            const task = String(raw.task_id || raw.id || stem).trim()
            if (!weKnow.has(task) || (task !== stem && task !== withoutPid) ||
                ambiguousSources.has(task)) continue
            if (sourceByTask.has(task)) {
              sourceByTask.delete(task)
              ambiguousSources.add(task)
            } else {
              sourceByTask.set(task, raw)
            }
          } catch { /* absent or unreadable evidence remains unresolved */ }
        }
      } catch { /* the archived index remains available without the spool */ }
    }
    const results = []
    for (const known of weKnow.values()) {
      const raw = sourceByTask.get(known.taskId)
      const dir = String(raw?.dir || raw?.mount_dir || raw?.cwd || '')
      const ws = dir && path.isAbsolute(dir) ? [...workspaces]
        .filter((w) => w.path && (dir === w.path || dir.startsWith(String(w.path).replace(/\/+$/, '') + '/')))
        .sort((a,b) => String(b.path).length - String(a.path).length)[0] : null
      if (workspaceId && String(ws?.id ?? '') !== workspaceId) continue
      const rawTime = raw && (raw.created_at || raw.started_at || raw.createdAt ||
        raw.finished_at || raw.updated_at || raw.updatedAt)
      const receiptTime = rawTime ? toIsoString(rawTime, '') : ''
      const briefCopy = typeof raw?.brief_copy === 'string' && raw.brief_copy.includes('\n')
        ? raw.brief_copy.slice(0, 4096) : ''
      const title = extractTitleFromBrief(briefCopy) || cleanDisplayTitle(raw?.conv_title) ||
        cleanDisplayTitle(raw?.title) || (raw ? '历史 Gemini 回执' : '历史票 · 原始回执暂不可用')
      const resultPath = String(raw?.result_path || raw?.resultPath || '')
      let attachmentStatus = raw ? 'not-recorded' : 'unknown'
      if (resultPath) {
        attachmentStatus = 'unavailable'
        // Observe existence only. No artifact contents/absolute paths are
        // exposed by this read-only compatibility projection.
        try {
          const root = ws?.path && fs.realpathSync(ws.path)
          const actual = root && path.isAbsolute(resultPath) && fs.realpathSync(resultPath)
          if (actual && actual.startsWith(root + path.sep) && fs.statSync(actual).isFile()) {
            attachmentStatus = 'available'
          }
        } catch { /* a dangling reference does not imply the original file exists */ }
      }
      results.push({
        id: known.id, code: makeShortCode(known.id),
        workspaceId: ws ? String(ws.id) : null, workspaceName: ws?.name || '',
        title, evidence: raw ? 'native-receipt' : 'index-only',
        originalTime: receiptTime || known.idTime || null,
        originalTimeSource: receiptTime ? 'native-receipt' : known.idTime ? 'task-identifier' : 'unknown',
        nativeStatus: raw ? String(raw.status || '').trim().toLowerCase() : '',
        attachmentStatus,
      })
    }
    return results.sort((a,b) => toTimestamp(b.originalTime) - toTimestamp(a.originalTime) ||
      b.id.localeCompare(a.id))
  }

  listRuns({ workspaceId = null, includeArchived = false } = {}) {
    const { allRuns, workspaces, quietCronCount } = this._collectAllRuns()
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
      ...(includeArchived ? { archivedHistory: this._listStandaloneArchiveHistory(allRuns, workspaces || [], wsFilter) } : {}),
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
