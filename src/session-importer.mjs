// 只读吸纳本机真实历史会话（Antigravity / Gemini.app / WorkBuddy / Codex / DSH / 外部桥）
// 严格遵循只读原则：绝不修改任何外部工具的原生数据库或日志文件
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { zstdDecompressSync } from 'node:zlib'
import path from 'node:path'
import os from 'node:os'

function safeReadText(filePath, maxBytes = 64 * 1024) {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return ''
    const raw = readFileSync(filePath, 'utf8')
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw
  } catch {
    return ''
  }
}

export function safeReadTailText(filePath, maxBytes = 1024 * 1024) {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return ''
    if (st.size <= maxBytes) return readFileSync(filePath, 'utf8')
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const bytesRead = readSync(fd, buf, 0, maxBytes, st.size - maxBytes)
      const text = buf.subarray(0, bytesRead).toString('utf8')
      const idx = text.indexOf('\n')
      return idx >= 0 ? text.slice(idx + 1) : text
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

function safeMtimeIso(filePath) {
  try {
    return new Date(statSync(filePath).mtimeMs).toISOString()
  } catch {
    return new Date().toISOString()
  }
}

function normalizeTextTitle(raw, fallback = '外部导入会话') {
  const cleaned = String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/^#+\s*/, '')
    .trim()
  if (!cleaned) return fallback
  return cleaned.length > 72 ? `${cleaned.slice(0, 72)}…` : cleaned
}

// 按 cwd 路径前缀与目录编号匹配 02~12 工作区，未命中归入 inbox
export function matchWorkspaceId({ cwd = '', title = '', workspaces = [] }) {
  const normCwd = String(cwd || '').trim()
  const normTitle = String(title || '').trim()

  // 1. 优先最长绝对路径匹配
  if (normCwd) {
    const sorted = [...workspaces]
      .filter((w) => w.path)
      .sort((a, b) => String(b.path).length - String(a.path).length)
    for (const ws of sorted) {
      const wsPath = String(ws.path).replace(/\/+$/, '')
      if (normCwd === wsPath || normCwd.startsWith(`${wsPath}/`)) {
        return ws.id
      }
    }
    // 2. cwd 中包含两位编号目录名（兼容标准路径 /04-project-alpha 与 DSH 编码路径 -Documents-07-~6D6A...）
    const decodedCwd = normCwd.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    const numHit =
      decodedCwd.match(/\/(0[2-9]|1[0-2])-[^/]+/) ||
      decodedCwd.match(/-Documents-(0[2-9]|1[0-2])(?:-|$)/)
    if (numHit) {
      const ws = workspaces.find((w) => w.id === numHit[1])
      if (ws) return ws.id
    }
  }

  // 3. 标题命中工作区编号、名称或常用业务别名关键词
  if (normTitle) {
    const tagHit = normTitle.match(/#(0[2-9]|1[0-2])\b/)
    if (tagHit && workspaces.some((w) => w.id === tagHit[1])) return tagHit[1]
    for (const ws of workspaces) {
      const shortName = String(ws.name || '').replace(/^\d+-/, '').trim()
      if (shortName.length >= 2 && normTitle.includes(shortName)) {
        return ws.id
      }
    }
    const ALIAS_RULES = [
      { id: '02', re: /\bRaya\b|workspace-demo/i },
      { id: '03', re: /行业云|industry-cloud/i },
      { id: '04', re: /行业研究|industry-research/i },
      { id: '05', re: /Customer Alpha|account-alpha/i },
      { id: '06', re: /OntoThink|knowledge-garden/i },
      { id: '07', re: /collab-project|Collaboration Project/i },
      { id: '08', re: /Project Beta/i },
      { id: '09', re: /learning-notes|课程资料/i },
      { id: '10', re: /academy|体验优化/i },
      { id: '11', re: /market-report|市场报告/i },
      { id: '12', re: /energy|utility/i },
    ]
    for (const rule of ALIAS_RULES) {
      if (rule.re.test(normTitle) && workspaces.some((w) => w.id === rule.id)) {
        return rule.id
      }
    }
  }

  return 'inbox'
}

const ANTIGRAVITY_NOISE_TITLE_RE =
  /^(?:\/plan\s+)?(以下是该对话最近的历史上下文|你是\s*Raya\s*编排大脑|请只回复|reply\s+with|\[SMOKE\]|T3_CODEX_OK|session-[0-9a-f-]{8,}|[？?！!。.…\s]+$)/i

const ANTIGRAVITY_ORPHAN_PREVIEW_RE = /^(\/plan\s+)?以下是该对话最近的历史上下文/

function parseAntigravityTranscript(transcriptPath) {
  let title = ''
  let cwd = ''
  let summary = ''
  const messages = []
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { title, cwd, summary, messages }
  }
  const raw = safeReadTailText(transcriptPath, 1024 * 1024)
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    if (!cwd) {
      const pathHit = line.match(/\/Users\/[^/]+\/Documents\/(0[2-9]|1[0-2])-[^/'"\\\s]+/)
      if (pathHit) cwd = pathHit[0]
    }
    try {
      const obj = JSON.parse(line)
      if (!cwd && (obj.cwd || obj.workspace || obj.workspacePath)) {
        cwd = String(obj.cwd || obj.workspace || obj.workspacePath)
      }
      const rawText =
        typeof obj.content === 'string'
          ? obj.content
          : typeof obj.text === 'string'
            ? obj.text
            : typeof obj.message === 'string'
              ? obj.message
              : ''
      if (!rawText) continue
      if (obj.type === 'USER_INPUT' || obj.role === 'user' || obj.type === 'user') {
        const reqMatch = rawText.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)
        const text = (reqMatch ? reqMatch[1] : rawText).trim()
        if (!text || text.startsWith('The following is a <SYSTEM_MESSAGE>')) continue
        if (!title) title = normalizeTextTitle(text)
        messages.push({ role: 'user', who: 'Owner', content: text.slice(0, 3000) })
        summary = text.slice(0, 220)
      } else if (obj.type === 'PLANNER_RESPONSE' || obj.role === 'assistant') {
        const text = rawText.trim()
        // 过滤纯内部思维/空回复，只保留面向用户的真实回复
        if (!text || text.length < 4 || text.startsWith('Thought:') || text.startsWith('{')) continue
        // 合并连续 assistant 段落或追加为新回复
        if (messages.length > 0 && messages[messages.length - 1].role === 'agent') {
          messages[messages.length - 1].content = text.slice(0, 4000)
        } else {
          messages.push({ role: 'agent', who: 'Antigravity', content: text.slice(0, 4000) })
        }
        summary = text.slice(0, 220)
      }
    } catch { /* ignore malformed line */ }
  }
  return { title, cwd, summary, messages: messages.slice(-24) }
}

function parseWorkspaceUriFromJson(rawUris) {
  if (!rawUris) return ''
  try {
    const arr = typeof rawUris === 'string' ? JSON.parse(rawUris) : rawUris
    if (!Array.isArray(arr)) return ''
    for (const entry of arr) {
      const s = String(entry || '').trim()
      if (s.startsWith('file://')) {
        const stripped = s.slice('file://'.length)
        try {
          return decodeURIComponent(stripped)
        } catch {
          return stripped
        }
      }
    }
  } catch { /* ignore invalid json */ }
  return ''
}

function normalizeAgvTimestamp(rawTime, fallbackPath) {
  const raw = String(rawTime || '').trim()
  if (raw) {
    const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T')
    const d = new Date(normalized)
    if (!Number.isNaN(d.getTime())) return d.toISOString()
  }
  return safeMtimeIso(fallbackPath)
}

// 1. Antigravity / Gemini: 优先只读 conversation_summaries.db，缺失时降级扫描 brain/<conv-id>/transcript.jsonl
export function scanAntigravitySessions(rootDir, { limit = 40, summaryDbPath = null, cliBrainDir = null } = {}) {
  const items = []
  const dbPath = summaryDbPath || (rootDir ? path.join(path.dirname(rootDir), 'conversation_summaries.db') : null)
  const resolvedCliBrainDir = cliBrainDir || (rootDir ? path.join(path.dirname(path.dirname(rootDir)), 'antigravity-cli', 'brain') : null)

  if (dbPath && existsSync(dbPath)) {
    let db = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const rows = db.prepare(`
        SELECT conversation_id, title, preview, last_modified_time, workspace_uris, source, app_data_dir, nesting_depth, killed
        FROM conversation_summaries
        WHERE COALESCE(nesting_depth, 0) = 0 AND COALESCE(killed, 0) = 0
        ORDER BY last_modified_time DESC
        LIMIT ?
      `).all(limit * 4)

      for (const row of rows) {
        const convId = String(row.conversation_id || '').trim()
        if (!convId || convId === 'tempmediaStorage' || convId.startsWith('.')) continue
        const isCli = row.app_data_dir === 'antigravity-cli' || row.source === 'CORTEX_TRAJECTORY_SOURCE_CLI'
        const nativeChannel = isCli ? 'agv-cli' : 'agv-desktop'

        const cliTranscript = resolvedCliBrainDir
          ? path.join(resolvedCliBrainDir, convId, '.system_generated', 'logs', 'transcript.jsonl')
          : ''
        const desktopTranscript = rootDir
          ? path.join(rootDir, convId, '.system_generated', 'logs', 'transcript.jsonl')
          : ''
        let transcript = ''
        if (isCli && cliTranscript && existsSync(cliTranscript)) {
          transcript = cliTranscript
        } else if (desktopTranscript && existsSync(desktopTranscript)) {
          transcript = desktopTranscript
        } else if (cliTranscript && existsSync(cliTranscript)) {
          transcript = cliTranscript
        }

        const parsed = parseAntigravityTranscript(transcript)
        const rawTitle = String(row.title || '').trim()
        const rawPreview = String(row.preview || '').trim()

        let title = ''
        if (rawTitle) {
          title = normalizeTextTitle(rawTitle)
        } else if (rawPreview) {
          if (ANTIGRAVITY_ORPHAN_PREVIEW_RE.test(rawPreview)) continue
          title = normalizeTextTitle(rawPreview.replace(/^\/plan\s+/i, ''))
        } else {
          title = parsed.title
        }

        if (!title || ANTIGRAVITY_NOISE_TITLE_RE.test(title)) continue

        const cwd = parseWorkspaceUriFromJson(row.workspace_uris) || parsed.cwd
        const summary = parsed.summary || rawPreview.replace(/^\/plan\s+/i, '').slice(0, 220)
        const updatedAt = normalizeAgvTimestamp(row.last_modified_time, transcript || rootDir)

        items.push({
          agent: 'Antigravity',
          externalSid: convId,
          nativeChannel,
          title,
          cwd,
          summary,
          messages: parsed.messages,
          updatedAt,
        })
      }
      return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit)
    } catch {
      // DB 只读打开或查询异常时降级到目录扫描
    } finally {
      try { if (db) db.close() } catch { /* ignore */ }
    }
  }

  if (!rootDir || !existsSync(rootDir)) return items
  let dirs = []
  try {
    dirs = readdirSync(rootDir, { withFileTypes: true }).filter((d) => d.isDirectory())
  } catch {
    return items
  }

  for (const dir of dirs) {
    const convId = dir.name
    if (convId === 'tempmediaStorage' || convId.startsWith('.')) continue
    const convPath = path.join(rootDir, convId)
    const transcript = path.join(convPath, '.system_generated', 'logs', 'transcript.jsonl')
    const hasTranscript = existsSync(transcript)
    const targetFile = hasTranscript ? transcript : convPath
    const parsed = hasTranscript ? parseAntigravityTranscript(transcript) : { title: '', cwd: '', summary: '', messages: [] }
    // 严格剔除无 transcript、无真实人类标题（杜绝虚假 Antigravity · <hash>）、小脑/测试/纯符号噪声
    if (!hasTranscript || !parsed.title) continue
    if (ANTIGRAVITY_NOISE_TITLE_RE.test(parsed.title)) continue
    items.push({
      agent: 'Antigravity',
      externalSid: convId,
      nativeChannel: 'agv-desktop',
      title: parsed.title,
      cwd: parsed.cwd,
      summary: parsed.summary,
      messages: parsed.messages,
      updatedAt: safeMtimeIso(targetFile),
    })
  }

  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit)
}

// 2. WorkBuddy: ~/.workbuddy/workbuddy.db（严格只读打开）
export function scanWorkBuddySessions(dbPath, { limit = 40 } = {}) {
  const items = []
  if (!dbPath || !existsSync(dbPath)) return items
  let db = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name)
    const tableName = tables.find((t) => /^sessions?$/i.test(t) || /conversation/i.test(t))
    if (!tableName) return items
    const cols = new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name))
    const idCol = cols.has('id') ? 'id' : cols.has('session_id') ? 'session_id' : null
    if (!idCol) return items
    const titleCol = cols.has('title') ? 'title' : cols.has('name') ? 'name' : null
    const cwdCol = cols.has('cwd') ? 'cwd' : cols.has('workspace') ? 'workspace' : cols.has('working_dir') ? 'working_dir' : null
    const updatedCol = cols.has('updated_at') ? 'updated_at' : cols.has('updatedAt') ? 'updatedAt' : cols.has('created_at') ? 'created_at' : null

    const orderClause = updatedCol ? `ORDER BY ${updatedCol} DESC` : ''
    const rows = db.prepare(`SELECT * FROM ${tableName} ${orderClause} LIMIT ?`).all(limit)
    for (const r of rows) {
      const extId = String(r[idCol] || '').trim()
      if (!extId) continue
      const rawUpdated = updatedCol ? r[updatedCol] : null
      let updatedAt = new Date().toISOString()
      if (typeof rawUpdated === 'number') {
        updatedAt = new Date(rawUpdated > 1e12 ? rawUpdated : rawUpdated * 1000).toISOString()
      } else if (typeof rawUpdated === 'string' && rawUpdated.trim()) {
        const d = new Date(rawUpdated)
        if (!Number.isNaN(d.getTime())) updatedAt = d.toISOString()
      }
      items.push({
        agent: 'WorkBuddy',
        externalSid: extId,
        title: normalizeTextTitle(titleCol ? r[titleCol] : '', `WorkBuddy · ${extId.slice(0, 8)}`),
        cwd: cwdCol ? String(r[cwdCol] || '') : '',
        summary: '',
        updatedAt,
      })
    }
  } catch {
    return items
  } finally {
    try { if (db) db.close() } catch { /* ignore */ }
  }
  return items
}

// 3. Codex: 优先只读 ~/.codex/state_5.sqlite (threads 表，同步桌面端与 CLI 最新全量对话)，再兜底 session_index.jsonl + sessions/
export function scanCodexSessions({ indexPath, sessionsDir, stateDbPath = null, limit = 40 } = {}) {
  const byId = new Map()
  const cwdById = new Map()

  // 3a. 优先读取 state_5.sqlite（Codex 桌面端 + CLI 共享实时库）
  const dbPath = stateDbPath || (indexPath ? path.join(path.dirname(indexPath), 'state_5.sqlite') : null)
  if (dbPath && existsSync(dbPath)) {
    let db = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
      if (tables.includes('threads')) {
        const cols = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name))
        const selectCols = ['id', 'cwd', 'title', 'updated_at']
        if (cols.has('name')) selectCols.push('name')
        if (cols.has('first_user_message')) selectCols.push('first_user_message')
        if (cols.has('archived')) selectCols.push('archived')
        const where = cols.has('archived') ? 'WHERE COALESCE(archived, 0) = 0' : ''
        const rows = db
          .prepare(`SELECT ${selectCols.join(', ')} FROM threads ${where} ORDER BY updated_at DESC LIMIT ?`)
          .all(limit * 2)
        for (const row of rows) {
          const sid = String(row.id || '').trim()
          if (!sid) continue
          const rawTitle = row.name || row.title || row.first_user_message || ''
          const tsNum = Number(row.updated_at || 0)
          const updatedAt =
            tsNum > 1e12
              ? new Date(tsNum).toISOString()
              : tsNum > 1e9
                ? new Date(tsNum * 1000).toISOString()
                : safeMtimeIso(dbPath)
          byId.set(sid, {
            agent: 'Codex',
            externalSid: sid,
            title: normalizeTextTitle(rawTitle, `Codex · ${sid.slice(0, 8)}`),
            cwd: String(row.cwd || '').trim(),
            summary: '',
            updatedAt,
          })
        }
      }
    } catch { /* ignore sqlite read error */ } finally {
      try { if (db) db.close() } catch { /* ignore */ }
    }
  }

  // 3b. 递归浅扫 sessionsDir 提取每个 session 的 cwd（兜底补齐）
  const walkSessions = (dir, depth = 0) => {
    if (!dir || depth > 4 || !existsSync(dir)) return
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        walkSessions(full, depth + 1)
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        const head = safeReadText(full, 4096)
        const firstLine = head.split('\n')[0]
        if (!firstLine) continue
        try {
          const obj = JSON.parse(firstLine)
          const payload = obj.payload || obj
          const sid = String(payload.id || obj.id || '').trim()
          const cwd = String(payload.cwd || obj.cwd || '').trim()
          if (sid && cwd) cwdById.set(sid, cwd)
        } catch { /* ignore */ }
      }
    }
  }
  if (sessionsDir) walkSessions(sessionsDir)

  if (indexPath && existsSync(indexPath)) {
    const raw = safeReadText(indexPath, 256 * 1024)
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        const sid = String(row.id || row.thread_id || '').trim()
        if (!sid) continue
        const existing = byId.get(sid)
        const cwd = String(row.cwd || cwdById.get(sid) || (existing ? existing.cwd : '') || '')
        const updatedAt = row.updated_at || row.timestamp || safeMtimeIso(indexPath)
        if (!existing || String(updatedAt) > String(existing.updatedAt)) {
          byId.set(sid, {
            agent: 'Codex',
            externalSid: sid,
            title: normalizeTextTitle(row.thread_name || row.title || (existing ? existing.title : ''), `Codex · ${sid.slice(0, 8)}`),
            cwd,
            summary: '',
            updatedAt,
          })
        } else if (!existing.cwd && cwd) {
          existing.cwd = cwd
        }
      } catch { /* ignore */ }
    }
  }

  return [...byId.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, limit)
}

function extractDshTitleFromZstd(zstdPath) {
  if (!existsSync(zstdPath)) return ''
  try {
    const buf = readFileSync(zstdPath)
    const text = zstdDecompressSync(buf).toString('utf8')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)
        const role = obj.role || obj.message?.role || obj.type
        if (role !== 'user' && role !== 'USER_INPUT') continue
        const content = obj.content ?? obj.message?.content ?? obj.text ?? ''
        let raw = ''
        if (typeof content === 'string') {
          raw = content
        } else if (Array.isArray(content)) {
          const t = content.find((b) => typeof b === 'string' || (b && typeof b.text === 'string'))
          raw = typeof t === 'string' ? t : t?.text || ''
        }
        const cleaned = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        if (cleaned.length >= 2) return normalizeTextTitle(cleaned, '')
      } catch { /* ignore bad line */ }
    }
  } catch { /* ignore corrupt zstd */ }
  return ''
}

// 4. DSH: ~/.dsh/sessions/<workspace>/<session>/（支持 meta.json 与新版 session.v4.jsonl.zstd 提取真实标题）
export function scanDshSessions(rootDir, { limit = 40 } = {}) {
  const items = []
  if (!rootDir || !existsSync(rootDir)) return items
  let wsDirs = []
  try {
    wsDirs = readdirSync(rootDir, { withFileTypes: true }).filter((d) => d.isDirectory())
  } catch {
    return items
  }

  for (const wsDir of wsDirs) {
    const wsFull = path.join(rootDir, wsDir.name)
    let sessDirs = []
    try {
      sessDirs = readdirSync(wsFull, { withFileTypes: true }).filter((d) => d.isDirectory() || d.name.endsWith('.json'))
    } catch {
      continue
    }
    for (const sEnt of sessDirs) {
      const sFull = path.join(wsFull, sEnt.name)
      const metaFile = sEnt.isDirectory() ? path.join(sFull, 'meta.json') : sFull
      const zstdFile = sEnt.isDirectory() ? path.join(sFull, 'session.v4.jsonl.zstd') : null
      let title = ''
      let cwd = ''
      let sid = sEnt.name.replace(/\.json$/, '')
      if (existsSync(metaFile)) {
        try {
          const meta = JSON.parse(safeReadText(metaFile, 16 * 1024))
          if (meta.id) sid = String(meta.id)
          if (meta.title) title = normalizeTextTitle(meta.title)
          if (meta.cwd || meta.workspacePath) cwd = String(meta.cwd || meta.workspacePath)
        } catch { /* ignore */ }
      }
      if (!title && zstdFile && existsSync(zstdFile)) {
        title = extractDshTitleFromZstd(zstdFile)
      }
      const mtimeSource = existsSync(metaFile) ? metaFile : (zstdFile && existsSync(zstdFile) ? zstdFile : sFull)
      items.push({
        agent: 'DSH',
        externalSid: sid,
        title: title || `DSH · ${wsDir.name}/${sid.slice(0, 12)}`,
        cwd: cwd || wsDir.name,
        summary: '',
        updatedAt: safeMtimeIso(mtimeSource),
      })
    }
  }

  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit)
}

// 5. Gemini.app（桌面端直接对话 + GeminiDock 池）：融合 gemini-ax-helper 侧栏、conv_pool.json 与 ~/.gemini/tasks/c_*/backup
function resolveGeminiAxHelperPath() {
  const candidates = [
    process.env.GEMINI_APP_RUN_HELPER_BIN,
    path.join(os.homedir(), '.local', 'bin', 'gemini-ax-helper'),
  ].filter(Boolean)
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  const runBin = path.join(os.homedir(), '.local', 'bin', 'gemini-app-run')
  if (existsSync(runBin)) {
    try {
      const realDir = path.dirname(realpathSync(runBin))
      const helper = path.join(realDir, 'gemini-ax-helper')
      if (existsSync(helper)) return helper
    } catch { /* ignore */ }
  }
  return null
}

function findCwdFromGeminiBackup(taskDir) {
  const backupRoot = path.join(taskDir, 'backup')
  if (!existsSync(backupRoot)) return ''
  // 查找 backup/Users/<user>/Documents/<NN-项目名> 或任意一级挂载目录
  const queue = [{ dir: backupRoot, depth: 0 }]
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()
    if (depth > 5) continue
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory())
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      const rel = path.relative(backupRoot, full)
      const asAbs = `/${rel.replace(/\\/g, '/')}`
      if (/^\/Users\/[^/]+\/Documents\/(0[2-9]|1[0-2])-[^/]+$/.test(asAbs)) {
        return asAbs
      }
      if (depth < 5) queue.push({ dir: full, depth: depth + 1 })
    }
  }
  return ''
}

const GEMINI_DISPATCH_TITLE_RE =
  /(·#\d{4}|workspace-demo 任务执行|Raya重活\d*|gemini_[a-z0-9_]+)/i

function cleanGeminiSidebarTitle(raw) {
  return normalizeTextTitle(
    String(raw || '')
      .replace(/[，,]\s*(已固定|正在运行|进行中|准备就绪|需要注意|pinned)\s*$/gi, '')
      .replace(/^[“"'](.+)[”"']$/, '$1')
      .trim(),
    '',
  )
}

function collectDispatchedGeminiConvIds(convPoolPath, tasksStateDir) {
  const dispatched = new Set()
  const addId = (cid) => {
    const raw = String(cid || '').trim()
    if (!raw) return
    dispatched.add(raw.startsWith('sidebar.conversation.') ? raw : `sidebar.conversation.${raw}`)
  }
  if (convPoolPath && existsSync(convPoolPath)) {
    try {
      const pool = JSON.parse(safeReadText(convPoolPath, 512 * 1024) || '{}')
      const convs = pool && typeof pool.conversations === 'object' ? pool.conversations : {}
      for (const cid of Object.keys(convs)) addId(cid)
    } catch { /* ignore */ }
  }
  if (tasksStateDir && existsSync(tasksStateDir)) {
    try {
      const files = readdirSync(tasksStateDir).filter((f) => f.endsWith('.json'))
      for (const f of files) {
        try {
          const obj = JSON.parse(safeReadText(path.join(tasksStateDir, f), 64 * 1024) || '{}')
          if (obj.conv_id) addId(obj.conv_id)
          if (obj.convId) addId(obj.convId)
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  return dispatched
}

export function scanGeminiAppSessions({
  tasksDir = null,
  convPoolPath = null,
  tasksStateDir = null,
  axHelperPath = null,
  sidebarDumpText = null,
  disableAxHelper = false,
  limit = 40,
} = {}) {
  const byId = new Map()
  const dispatchedConvIds = collectDispatchedGeminiConvIds(convPoolPath, tasksStateDir)
  const ensureEntry = (cid) => {
    const normCid = cid.startsWith('sidebar.conversation.') ? cid : `sidebar.conversation.${cid}`
    if (!byId.has(normCid)) {
      byId.set(normCid, {
        source: 'gemini-app',
        agent: 'Gemini',
        externalSid: normCid,
        title: '',
        cwd: '',
        summary: '',
        updatedAt: '',
        pinned: false,
        inSidebar: false,
      })
    }
    return byId.get(normCid)
  }

  // A. 扫描 ~/.gemini/tasks/c_<hex> 及其 backup/ 恢复原生挂载目录与真实修改时间（仅补充元数据，不凭空造无标题条目）
  const backupMetaById = new Map()
  if (tasksDir && existsSync(tasksDir)) {
    try {
      const dirs = readdirSync(tasksDir, { withFileTypes: true }).filter((d) => d.isDirectory() && /^c_[a-zA-Z0-9_-]+$/.test(d.name))
      for (const d of dirs) {
        const full = path.join(tasksDir, d.name)
        const normCid = `sidebar.conversation.${d.name}`
        backupMetaById.set(normCid, {
          cwd: findCwdFromGeminiBackup(full),
          updatedAt: safeMtimeIso(full),
        })
      }
    } catch { /* ignore */ }
  }

  // B. 读取 Gemini.app 实时侧栏（含用户在 Gemini.app 直接手建与置顶的所有原生对话标题与 conv-id）
  let dumpOut = typeof sidebarDumpText === 'string' ? sidebarDumpText : ''
  if (!dumpOut && !disableAxHelper && axHelperPath && existsSync(axHelperPath)) {
    try {
      const res = spawnSync(axHelperPath, ['dump'], {
        encoding: 'utf8',
        timeout: 3500,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      if (res.status === 0 && res.stdout) dumpOut = res.stdout
    } catch { /* Gemini.app 未运行或无 AX 权限时静默回退 */ }
  }

  if (dumpOut) {
    let orderIdx = 0
    for (const line of dumpOut.split('\n')) {
      const m = line.match(/id=(sidebar\.conversation\.c_[a-zA-Z0-9_-]+)\s*\|\s*desc=([^|\n]+)/)
      if (!m) continue
      const cid = m[1]
      const rawDesc = m[2]
      const isPinned = /[，,]\s*(已固定|pinned)\s*$/i.test(rawDesc)
      const cleanTitle = cleanGeminiSidebarTitle(rawDesc)
      if (!cleanTitle) continue
      // 剔除所有被 gemini-app-run（反重力/Raya）调度过的槽位对话，除非用户显式在原厂侧栏置顶了它
      if (!isPinned && (dispatchedConvIds.has(cid) || GEMINI_DISPATCH_TITLE_RE.test(cleanTitle))) {
        continue
      }
      const entry = ensureEntry(cid)
      entry.inSidebar = true
      entry.pinned = isPinned
      entry.title = cleanTitle
      const backupMeta = backupMetaById.get(cid)
      if (backupMeta) {
        if (backupMeta.cwd) entry.cwd = backupMeta.cwd
        if (backupMeta.updatedAt) entry.updatedAt = backupMeta.updatedAt
      }
      if (!entry.updatedAt) {
        entry.updatedAt = new Date(Date.now() - orderIdx * 1000).toISOString()
      }
      orderIdx += 1
    }
  }

  const items = []
  for (const entry of byId.values()) {
    if (!entry.title || !entry.inSidebar) continue
    const shortId = entry.externalSid.replace(/^sidebar\.conversation\./, '')
    items.push({
      source: 'gemini-app',
      agent: 'Gemini',
      externalSid: entry.externalSid,
      title: entry.title,
      cwd: entry.cwd,
      pinned: entry.pinned,
      summary: entry.summary || `来自 Gemini.app 桌面端原生对话（${shortId}，支持原地续聊）`,
      updatedAt: entry.updatedAt || new Date(0).toISOString(),
    })
  }

  return items
    .sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1
      return b.updatedAt.localeCompare(a.updatedAt)
    })
    .slice(0, limit)
}

export class SessionImporter {
  constructor({ store, registry, paths = {} } = {}) {
    this.store = store
    this.registry = registry
    const home = os.homedir()
    const isolated = Object.keys(paths).length > 0
    this.paths = {
      antigravityBrainDir: paths.antigravityBrainDir ?? path.join(home, '.gemini', 'antigravity', 'brain'),
      antigravitySummaryDbPath: paths.antigravitySummaryDbPath ?? null,
      antigravityCliBrainDir: paths.antigravityCliBrainDir ?? null,
      workbuddyDbPath: paths.workbuddyDbPath ?? path.join(home, '.workbuddy', 'workbuddy.db'),
      codexIndexPath: paths.codexIndexPath ?? path.join(home, '.codex', 'session_index.jsonl'),
      codexSessionsDir: paths.codexSessionsDir ?? path.join(home, '.codex', 'sessions'),
      dshSessionsDir: paths.dshSessionsDir ?? path.join(home, '.dsh', 'sessions'),
      geminiTasksDir: paths.geminiTasksDir !== undefined ? paths.geminiTasksDir : (isolated ? null : path.join(home, '.gemini', 'tasks')),
      geminiConvPoolPath: paths.geminiConvPoolPath !== undefined ? paths.geminiConvPoolPath : (isolated ? null : '/tmp/gemini-app-run-state/conv_pool.json'),
      geminiTasksStateDir: paths.geminiTasksStateDir !== undefined ? paths.geminiTasksStateDir : (isolated ? null : '/tmp/gemini-app-run-state/tasks'),
      geminiAxHelperPath: paths.geminiAxHelperPath !== undefined ? paths.geminiAxHelperPath : (isolated ? null : resolveGeminiAxHelperPath()),
      geminiSidebarDumpText: paths.geminiSidebarDumpText ?? null,
      disableGeminiAxHelper: paths.disableGeminiAxHelper ?? isolated,
    }
  }

  scanAll({ limitPerSource = 30 } = {}) {
    const workspaces = this.registry ? this.registry.listWorkspaces() : []
    const raw = [
      ...scanAntigravitySessions(this.paths.antigravityBrainDir, {
        limit: limitPerSource,
        summaryDbPath: this.paths.antigravitySummaryDbPath,
        cliBrainDir: this.paths.antigravityCliBrainDir,
      }),
      ...scanGeminiAppSessions({
        tasksDir: this.paths.geminiTasksDir,
        convPoolPath: this.paths.geminiConvPoolPath,
        tasksStateDir: this.paths.geminiTasksStateDir,
        axHelperPath: this.paths.geminiAxHelperPath,
        sidebarDumpText: this.paths.geminiSidebarDumpText,
        disableAxHelper: this.paths.disableGeminiAxHelper,
        limit: limitPerSource,
      }),
      ...scanWorkBuddySessions(this.paths.workbuddyDbPath, { limit: limitPerSource }),
      ...scanCodexSessions({
        indexPath: this.paths.codexIndexPath,
        sessionsDir: this.paths.codexSessionsDir,
        limit: limitPerSource,
      }),
      ...scanDshSessions(this.paths.dshSessionsDir, { limit: limitPerSource }),
    ]
    return raw.map((item) => ({
      ...item,
      workspaceId: matchWorkspaceId({ cwd: item.cwd, title: item.title, workspaces }),
    }))
  }

  importAll({ limitPerSource = 30 } = {}) {
    const scanned = this.scanAll({ limitPerSource })
    const byAgent = {}
    let imported = 0
    let updated = 0
    let skipped = 0
    const sessions = []

    for (const item of scanned) {
      if (
        this.store &&
        typeof this.store.isExternalSidIgnored === 'function' &&
        this.store.isExternalSidIgnored(item.externalSid, { agent: item.agent, title: item.title })
      ) {
        skipped += 1
        continue
      }
      const res = this.store.upsertImportedSession({
        workspaceId: item.workspaceId,
        agent: item.agent,
        title: item.title,
        externalSid: item.externalSid,
        nativeChannel: item.nativeChannel || null,
        sourceCwd: item.cwd,
        updatedAt: item.updatedAt,
        summaryText: item.summary,
        messages: item.messages || [],
      })
      if (res && res.skipped) {
        skipped += 1
        continue
      }
      byAgent[item.agent] = (byAgent[item.agent] || 0) + 1
      if (res.created && item.pinned && typeof this.store.pinSession === 'function') {
        this.store.pinSession(res.session.id, true)
      }
      if (res.created) imported += 1
      else updated += 1
      sessions.push(res.session)
    }

    return {
      ok: true,
      scanned: scanned.length,
      imported,
      updated,
      skipped,
      byAgent,
      sessions,
    }
  }
}
