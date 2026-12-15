// 知识图谱桥（KnowledgeBridge）知识衔接层与跨 Agent 上下文包自动构建器（零外部依赖 · 纯 Node ESM）
import crypto from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SUPPORTED_EVENT_TYPES = new Set([
  'orch.worker_done',
  'orch.gate_resolved',
  'approval.decided',
])

const WIKI_IGNORE_NAMES = new Set(['.git', '.DS_Store', 'node_modules', '.obsidian', '.vscode'])
const MAX_WIKI_EXCERPT_CHARS = 400
const MAX_WIKI_FILE_BYTES = 256 * 1024
const MAX_WIKI_SCAN_FILES = 300
const MAX_WIKI_SCAN_DEPTH = 4

function isPathInside(root, target) {
  const r = path.resolve(root)
  const t = path.resolve(target)
  return t === r || t.startsWith(r + path.sep)
}

function normalizeFiles(files) {
  if (!Array.isArray(files)) return []
  const seen = new Set()
  const out = []
  for (const f of files) {
    const s = String(f || '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function tokenizeQuery(text) {
  const raw = String(text || '').trim().toLowerCase()
  if (!raw) return []
  const tokens = new Set()
  // 拆分空白与常见标点
  for (const part of raw.split(/[\s,，。；;、:/\\|()（）[\]【】\-_]+/)) {
    const t = part.trim()
    if (t.length >= 2) tokens.add(t)
  }
  // 兼容中文短语（若整段未含空格，提取连续汉字片段及 2-gram 补充召回）
  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/g) || []
  for (const run of cjkRuns) {
    tokens.add(run)
    if (run.length > 4) {
      for (let i = 0; i <= run.length - 2 && tokens.size < 24; i += 2) {
        tokens.add(run.slice(i, i + 2))
      }
    }
  }
  if (tokens.size === 0 && raw.length >= 1) tokens.add(raw)
  return Array.from(tokens).slice(0, 24)
}

function clampText(text, maxChars) {
  const s = String(text || '')
  if (s.length <= maxChars) return s
  if (maxChars <= 1) return s.slice(0, Math.max(0, maxChars))
  const cut = s.slice(0, maxChars - 1)
  const lastNl = cut.lastIndexOf('\n')
  if (lastNl > Math.floor((maxChars - 1) * 0.65)) {
    return `${cut.slice(0, lastNl).trimEnd()}…`
  }
  return `${cut.trimEnd()}…`
}

function buildSummary(eventName, payload) {
  const explicit = String(payload.summary || '').trim()
  if (explicit) return explicit
  if (eventName === 'orch.gate_resolved') {
    const decision = String(payload.decision || 'decided').trim()
    const reason = String(payload.reason || '').trim()
    return reason ? `[${decision}] ${reason}` : `[${decision}] gate resolved`
  }
  if (eventName === 'approval.decided') {
    const decision = String(payload.decision || 'decided').trim()
    const title = String(payload.title || '').trim()
    const reason = String(payload.reason || '').trim()
    return [title, `[${decision}]`, reason].filter(Boolean).join(' · ')
  }
  const status = String(payload.status || 'done').trim()
  return `worker ${status}`
}

function extractBriefCore(briefText, maxChars = 900) {
  const text = String(briefText || '').trim()
  if (!text) return ''
  // 去掉多余空行，保留前段核心信息
  const compact = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
  return clampText(compact, maxChars)
}

function extractWikiExcerpt(content, tokens, maxChars = MAX_WIKI_EXCERPT_CHARS) {
  const clean = String(content || '').replace(/\r\n/g, '\n').trim()
  if (!clean) return ''
  const lower = clean.toLowerCase()
  let bestIdx = -1
  for (const tok of tokens) {
    const idx = lower.indexOf(tok)
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx
    }
  }
  if (bestIdx <= 80) {
    return clampText(clean, maxChars)
  }
  // 从命中点附近的段落/行起点截取
  const startHint = Math.max(0, bestIdx - 80)
  const prevNl = clean.lastIndexOf('\n', startHint)
  const start = prevNl !== -1 && bestIdx - prevNl < 160 ? prevNl + 1 : startHint
  const slice = clean.slice(start, start + maxChars + 40).trim()
  return clampText(slice, maxChars)
}

export class OntoThinkBridge {
  constructor({
    dataDir,
    registry = null,
    wikiRoot = path.join(os.homedir(), 'Documents', 'local-wiki', 'wiki', 'wiki'),
  } = {}) {
    if (!dataDir) throw new Error('OntoThinkBridge requires dataDir')
    this.dataDir = path.resolve(dataDir)
    this.registry = registry
    this.wikiRoot = wikiRoot ? path.resolve(wikiRoot) : null
    this.eventsFile = path.join(this.dataDir, 'ontothink-events.jsonl')
    this.acksFile = path.join(this.dataDir, 'ontothink-acks.json')

    this._events = []
    this._eventsById = new Map()
    this._lastSeq = 0
    this._ackedIds = new Set()

    this._loadState()
  }

  _ensureDataDir() {
    mkdirSync(this.dataDir, { recursive: true })
  }

  _loadState() {
    if (existsSync(this.eventsFile)) {
      try {
        const raw = readFileSync(this.eventsFile, 'utf8')
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const ev = JSON.parse(trimmed)
            if (!ev || !ev.id) continue
            if (this._eventsById.has(ev.id)) continue
            const seq = Number(ev.seq) || this._lastSeq + 1
            ev.seq = seq
            if (seq > this._lastSeq) this._lastSeq = seq
            this._events.push(ev)
            this._eventsById.set(ev.id, ev)
          } catch {
            // 忽略损坏单行，保障 append-only 读取容错
          }
        }
      } catch {
        // 忽略读取异常
      }
    }

    if (existsSync(this.acksFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.acksFile, 'utf8'))
        const ids = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.ids) ? parsed.ids : []
        for (const id of ids) {
          const s = String(id || '').trim()
          if (s) this._ackedIds.add(s)
        }
      } catch {
        // 忽略损坏 acks 文件
      }
    }
  }

  _persistAcks() {
    this._ensureDataDir()
    const payload = JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        ids: Array.from(this._ackedIds),
      },
      null,
      2,
    )
    const tmpFile = `${this.acksFile}.tmp.${process.pid}.${Date.now()}`
    writeFileSync(tmpFile, `${payload}\n`, 'utf8')
    renameSync(tmpFile, this.acksFile)
  }

  recordOrchEvent(eventName, payload = {}) {
    const type = String(eventName || '').trim()
    if (!SUPPORTED_EVENT_TYPES.has(type)) return null
    const p = payload && typeof payload === 'object' ? payload : {}

    const workspaceId = String(p.workspaceId || p.workspace_id || '').trim()
    const runId = p.runId || p.run_id ? String(p.runId || p.run_id) : null
    const taskId = p.taskId || p.task_id ? String(p.taskId || p.task_id) : null
    const dispatchId = p.dispatchId || p.dispatch_id ? String(p.dispatchId || p.dispatch_id) : null
    const approvalId = p.approvalId || p.approval_id ? String(p.approvalId || p.approval_id) : null
    const agent = String(p.agent || p.toAgent || p.to_agent || '').trim() || null
    const summary = buildSummary(type, p)
    const files = normalizeFiles(p.files)

    // 幂等去重键：相同业务事件（不依赖时间戳）生成稳定 ID，避免重复写盘
    let id = p.id ? String(p.id).trim() : ''
    if (!id) {
      const dedupBasis = JSON.stringify([
        type,
        workspaceId,
        runId || '',
        taskId || '',
        dispatchId || '',
        approvalId || '',
        String(p.status || p.decision || ''),
        summary,
        files,
      ])
      const digest = crypto.createHash('sha256').update(dedupBasis).digest('hex').slice(0, 16)
      id = `ot-${digest}`
    }

    if (this._eventsById.has(id)) {
      const existing = this._eventsById.get(id)
      return { ...existing, acked: this._ackedIds.has(existing.id) }
    }

    const seq = this._lastSeq + 1
    const record = {
      id,
      seq,
      type,
      workspaceId,
      runId,
      taskId,
      dispatchId,
      agent,
      summary,
      files,
      createdAt: p.createdAt ? String(p.createdAt) : new Date().toISOString(),
      acked: false,
    }

    this._ensureDataDir()
    appendFileSync(this.eventsFile, `${JSON.stringify(record)}\n`, 'utf8')
    this._lastSeq = seq
    this._events.push(record)
    this._eventsById.set(id, record)

    return { ...record, acked: this._ackedIds.has(id) }
  }

  listEvents({ workspaceId = '', sinceSeq = 0, unackedOnly = false, limit = 50 } = {}) {
    const wsFilter = String(workspaceId || '').trim()
    const minSeq = Number.isFinite(Number(sinceSeq)) ? Number(sinceSeq) : 0
    const onlyUnacked = unackedOnly === true || unackedOnly === '1' || unackedOnly === 'true'
    const maxItems = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)))

    const out = []
    for (const ev of this._events) {
      if (ev.seq <= minSeq) continue
      if (wsFilter && ev.workspaceId !== wsFilter) continue
      const acked = this._ackedIds.has(ev.id)
      if (onlyUnacked && acked) continue
      out.push({ ...ev, acked })
      if (out.length >= maxItems) break
    }
    return out
  }

  ackEvents(ids = []) {
    const rawList = Array.isArray(ids) ? ids : []
    const validIds = []
    let newlyAcked = 0
    for (const raw of rawList) {
      const id = String(raw || '').trim()
      if (!id) continue
      validIds.push(id)
      if (!this._ackedIds.has(id)) {
        this._ackedIds.add(id)
        newlyAcked += 1
      }
    }
    if (newlyAcked > 0 || !existsSync(this.acksFile)) {
      this._persistAcks()
    }
    return {
      ok: true,
      ackedIds: validIds,
      newlyAcked,
      totalAcked: this._ackedIds.size,
    }
  }

  _searchWikiExcerpts(queryText, maxResults = 3) {
    if (!this.wikiRoot || !existsSync(this.wikiRoot)) return []
    let wikiRealRoot
    try {
      const rootStat = lstatSync(this.wikiRoot)
      if (!rootStat.isDirectory() && !rootStat.isSymbolicLink()) return []
      wikiRealRoot = realpathSync(this.wikiRoot)
    } catch {
      return []
    }

    const tokens = tokenizeQuery(queryText)
    if (tokens.length === 0) return []

    const candidates = []
    let scannedCount = 0

    const walk = (dir, depth) => {
      if (depth > MAX_WIKI_SCAN_DEPTH || scannedCount >= MAX_WIKI_SCAN_FILES) return
      let entries
      try {
        entries = readdirSync(dir)
      } catch {
        return
      }
      for (const name of entries) {
        if (scannedCount >= MAX_WIKI_SCAN_FILES) break
        if (WIKI_IGNORE_NAMES.has(name) || name.startsWith('.')) continue
        const full = path.join(dir, name)
        let lst
        try {
          lst = lstatSync(full)
        } catch {
          continue
        }
        // 严格防路径穿越与符号链接逃逸：任何指向 wikiRealRoot 之外的条目一律跳过
        let realTarget
        try {
          realTarget = realpathSync(full)
        } catch {
          continue
        }
        if (!isPathInside(wikiRealRoot, realTarget)) continue

        if (lst.isDirectory()) {
          walk(full, depth + 1)
          continue
        }
        if (lst.isSymbolicLink()) {
          // 即使在 root 内，也不递归符号链接目录，只允许读取 root 内的合法 .md 文件
          try {
            const targetStat = lstatSync(realTarget)
            if (!targetStat.isFile()) continue
          } catch {
            continue
          }
        }
        if (!name.toLowerCase().endsWith('.md')) continue

        scannedCount += 1
        try {
          const st = lstatSync(realTarget)
          if (st.size > MAX_WIKI_FILE_BYTES) continue
          const content = readFileSync(realTarget, 'utf8')
          const relPath = path.relative(wikiRealRoot, realTarget)
          const lowerRel = relPath.toLowerCase()
          const lowerContent = content.toLowerCase()

          let score = 0
          for (const tok of tokens) {
            if (lowerRel.includes(tok)) score += 4
            if (lowerContent.includes(tok)) score += 2
          }
          if (score > 0) {
            const titleMatch = /^#\s+(.+)$/m.exec(content)
            const title = titleMatch ? titleMatch[1].trim() : path.basename(relPath, '.md')
            candidates.push({
              relPath,
              title,
              score,
              excerpt: extractWikiExcerpt(content, tokens, MAX_WIKI_EXCERPT_CHARS),
            })
          }
        } catch {
          // 单个文件不可读直接跳过
        }
      }
    }

    walk(wikiRealRoot, 0)
    candidates.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath))
    return candidates.slice(0, maxResults)
  }

  buildContextPack({ workspaceId, query = '', maxChars = 3600 } = {}) {
    const wsId = String(workspaceId || '').trim()
    const effectiveMaxChars = Math.max(50, Math.floor(Number(maxChars) || 3600))
    const ctx = wsId && this.registry && typeof this.registry.getWorkspaceContext === 'function'
      ? this.registry.getWorkspaceContext(wsId)
      : null

    const sources = []
    const sections = []

    const headerTitle = ctx ? `${ctx.id} · ${ctx.name}` : wsId || 'unknown'
    sections.push(`# 上下文包（${headerTitle}）`)

    // 1. BRIEF.md 核心段
    if (ctx && ctx.brief && ctx.brief.trim()) {
      const briefBudget = Math.min(950, Math.floor(effectiveMaxChars * 0.32))
      const briefCore = extractBriefCore(ctx.brief, Math.max(120, briefBudget))
      sections.push(`## BRIEF 核心\n${briefCore}`)
      sources.push({ kind: 'brief', path: path.join(ctx.path, 'BRIEF.md') })
    }

    // 2. WORKORDERS.md 顶部 Open Loops + 最近 3 条工单
    const openLoops = Array.isArray(ctx?.openLoops) ? ctx.openLoops : []
    const rawWorkorders = Array.isArray(ctx?.recentWorkorders) ? ctx.recentWorkorders : []
    const recentWorkorders = rawWorkorders
      .filter((w) => {
        const d = String(w?.date || '').trim()
        const t = String(w?.task || '').trim()
        if (!d && !t) return false
        if (/^[-:\s]+$/.test(d) || /^[-:\s]+$/.test(t)) return false
        if (/^(日期|时间|date|time)$/i.test(d)) return false
        return true
      })
      .slice(0, 3)
    if (openLoops.length > 0 || recentWorkorders.length > 0) {
      const woLines = []
      const activeLoops = openLoops.filter((l) => !l.done).slice(0, 5)
      const shownLoops = activeLoops.length > 0 ? activeLoops : openLoops.slice(0, 3)
      if (shownLoops.length > 0) {
        woLines.push('**Open Loops：**')
        for (const l of shownLoops) {
          woLines.push(`- [${l.done ? 'x' : ' '}] ${String(l.text || '').trim()}`)
        }
      }
      if (recentWorkorders.length > 0) {
        woLines.push('**最近工单：**')
        for (const w of recentWorkorders) {
          const parts = [w.date, w.agent, w.status, w.task].filter(Boolean).join(' | ')
          const outPart = w.output ? ` → ${w.output}` : ''
          woLines.push(`- ${parts}${outPart}`)
        }
      }
      sections.push(`## 工单与待闭环（WORKORDERS）\n${woLines.join('\n')}`)
      if (ctx?.path) {
        sources.push({ kind: 'workorders', path: path.join(ctx.path, 'WORKORDERS.md') })
      }
    }

    // 3. 最近 3 条知识图谱桥（KnowledgeBridge）完工摘要
    const wsEvents = this._events.filter((ev) => !wsId || ev.workspaceId === wsId)
    const workerDone = wsEvents.filter((ev) => ev.type === 'orch.worker_done')
    const pickedEvents = (workerDone.length >= 3 ? workerDone : wsEvents).slice(-3).reverse()
    if (pickedEvents.length > 0) {
      const evLines = pickedEvents.map((ev) => {
        const who = ev.agent || ev.type
        const filesSuffix = ev.files && ev.files.length > 0 ? `（文件：${ev.files.slice(0, 4).join(', ')}）` : ''
        return `- [#${ev.seq} · ${who}] ${clampText(ev.summary, 180)}${filesSuffix}`
      })
      sections.push(`## 最近协同完工摘要\n${evLines.join('\n')}`)
      sources.push({ kind: 'ontothink_events', count: pickedEvents.length, ids: pickedEvents.map((e) => e.id) })
    }

    // 4. local-wiki 只读检索摘录（最多 3 条，每条 <= 400 字）
    const effectiveQuery = String(query || '').trim() || [ctx?.name, ctx?.desc].filter(Boolean).join(' ')
    const wikiHits = effectiveQuery ? this._searchWikiExcerpts(effectiveQuery, 3) : []
    if (wikiHits.length > 0) {
      const wikiLines = wikiHits.map((hit) => `### ${hit.title} (${hit.relPath})\n${hit.excerpt}`)
      sections.push(`## 相关知识摘录（Wiki）\n${wikiLines.join('\n\n')}`)
      for (const hit of wikiHits) {
        sources.push({ kind: 'wiki', path: hit.relPath, title: hit.title })
      }
    }

    const assembled = sections.join('\n\n')
    const markdown = clampText(assembled, effectiveMaxChars)

    return {
      ok: true,
      workspaceId: wsId,
      sources,
      markdown,
      charCount: markdown.length,
    }
  }
}
