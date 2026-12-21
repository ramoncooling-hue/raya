import fs from 'node:fs'
import path from 'node:path'

const SKIP_DIRS = new Set(['99-archive', 'node_modules'])
const SECTOR_DIRS = ['产品板块', '业务板块', 'projects', 'modules']

function toLocalDateStr(d) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function parseLocalDate(str) {
  if (!str || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return null
  const [y, m, d] = str.split('-').map(Number)
  return new Date(y, m - 1, d)
}

function addDays(dateObj, delta) {
  const d = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate())
  d.setDate(d.getDate() + delta)
  return d
}

function diffDays(laterDate, earlierDate) {
  const msPerDay = 24 * 60 * 60 * 1000
  const utcLater = Date.UTC(laterDate.getFullYear(), laterDate.getMonth(), laterDate.getDate())
  const utcEarlier = Date.UTC(earlierDate.getFullYear(), earlierDate.getMonth(), earlierDate.getDate())
  return Math.round((utcLater - utcEarlier) / msPerDay)
}

function extractParentCode(ws) {
  const candidates = [ws.code, ws.id, ws.name, ws.path ? path.basename(ws.path) : '']
  for (const c of candidates) {
    if (!c) continue
    const m = String(c).match(/(?:^|[^0-9])(0[1-9]|[1-9][0-9])(?:-|_|\s|$)/)
    if (m) return m[1]
  }
  return ''
}

function safeReadFile(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return fs.readFileSync(filePath, 'utf8')
    }
  } catch {
    // ignore read errors
  }
  return ''
}

function extractBriefSummary(projectDir) {
  const content = safeReadFile(path.join(projectDir, 'BRIEF.md'))
  if (!content) return ''
  const lines = content.split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#')) continue
    if (line.startsWith('---') || line.startsWith('===')) continue
    if (line.startsWith('|')) continue
    if (line.startsWith('<!--')) continue
    const cleaned = line
      .replace(/^>\s*/, '')
      .replace(/^[-*]\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim()
    if (cleaned.length >= 4) {
      return cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned
    }
  }
  return ''
}

function extractArtifactPath(rawCell, projectDir) {
  if (!rawCell) return ''
  const mdLink = rawCell.match(/\[[^\]]*\]\(([^)]+)\)/)
  let candidate = mdLink ? mdLink[1].trim() : ''
  if (!candidate) {
    const codeSpan = rawCell.match(/`([^`]+)`/)
    if (codeSpan) candidate = codeSpan[1].trim()
  }
  if (!candidate) {
    const trimmed = rawCell.trim()
    if (
      trimmed &&
      trimmed !== '-' &&
      trimmed !== '—' &&
      trimmed !== '无' &&
      (/[\\/]/.test(trimmed) || /\.[a-z0-9]{2,5}$/i.test(trimmed))
    ) {
      candidate = trimmed
    }
  }
  if (!candidate || /^https?:\/\//i.test(candidate)) return candidate
  if (candidate.startsWith('file://')) return candidate.replace(/^file:\/\//, '')
  if (path.isAbsolute(candidate)) return candidate
  return path.resolve(projectDir, candidate)
}

function looksLikeStatus(str) {
  const s = String(str || '').trim().toLowerCase()
  if (!s) return false
  return /(完成|done|ok|✅|进行|running|in_progress|🔄|阻塞|blocked|⚠|待|pending|todo|归档|archived|取消|失败|failed)/.test(s)
}

function parseWorkorders(projectDir) {
  const content = safeReadFile(path.join(projectDir, 'WORKORDERS.md'))
  if (!content) return { records: [], openLoops: [] }

  const lines = content.split(/\r?\n/)
  const records = []
  const openLoops = []

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue

    const openMatch = line.match(/^-\s*\[\s*\]\s+(.+)$/)
    if (openMatch && openLoops.length < 4) {
      const cleaned = openMatch[1]
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim()
      if (cleaned) openLoops.push(cleaned)
      continue
    }

    if (!line.startsWith('|')) continue
    const cells = line
      .split('|')
      .map((c) => c.trim())
    if (cells.length > 0 && cells[0] === '') cells.shift()
    if (cells.length > 0 && cells[cells.length - 1] === '') cells.pop()
    if (cells.length < 2) continue

    const dateMatch = cells[0].match(/^(\d{4}-\d{2}-\d{2})/)
    if (!dateMatch) continue
    const date = dateMatch[1]

    let agent = ''
    let status = ''
    let title = ''
    let artifactRaw = ''

    if (cells.length >= 5) {
      agent = cells[1]
      status = cells[2]
      title = cells[3]
      artifactRaw = cells[4]
    } else if (cells.length === 4) {
      if (looksLikeStatus(cells[2])) {
        agent = cells[1]
        status = cells[2]
        title = cells[3]
      } else {
        agent = cells[1]
        title = cells[2]
        artifactRaw = cells[3]
      }
    } else if (cells.length === 3) {
      if (looksLikeStatus(cells[1])) {
        status = cells[1]
        title = cells[2]
      } else {
        agent = cells[1]
        title = cells[2]
      }
    } else {
      title = cells[1]
    }

    const cleanTitle = String(title || '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim()

    records.push({
      date,
      source: 'workorders',
      runId: '',
      agent: agent || 'WORKORDERS',
      status: status || '已记录',
      title: cleanTitle || '(工单记录)',
      artifactPath: extractArtifactPath(artifactRaw || title, projectDir),
    })
  }

  return { records, openLoops }
}

function normalizeTitleKey(title) {
  return String(title || '')
    .replace(/【[^】]*】/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
    .slice(0, 24)
}

function normalizeNameKey(name) {
  return String(name || '')
    .replace(/【[^】]*】/g, '')
    .replace(/[\s\p{P}\p{S}_-]+/gu, '')
    .toLowerCase()
}

function getRunLocalDate(run) {
  const ts = run?.updatedAt || run?.completedAt || run?.createdAt || run?.startedAt
  if (!ts) return null
  if (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ts.trim())) {
    return ts.trim()
  }
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  return toLocalDateStr(d)
}

function matchProjectByText(text, projects) {
  const lower = String(text || '').toLowerCase()
  if (!lower) return null
  const compact = normalizeNameKey(lower)

  const nonRoot = projects.filter((p) => !p.isRoot)
  const rootOnly = projects.filter((p) => p.isRoot)

  // 1. Direct name match against subprojects (longest first, case-insensitive + compact normalized)
  const sortedSub = [...nonRoot].sort((a, b) => b.name.length - a.name.length)
  for (const p of sortedSub) {
    const nameLower = String(p.name || '').toLowerCase()
    if (nameLower && lower.includes(nameLower)) return p
    const nameKey = normalizeNameKey(p.name)
    if (nameKey && compact.includes(nameKey)) return p
  }

  // 2. Direct name match against root projects
  const sortedRoot = [...rootOnly].sort((a, b) => b.name.length - a.name.length)
  for (const p of sortedRoot) {
    const nameLower = String(p.name || '').toLowerCase()
    if (nameLower && lower.includes(nameLower)) return p
    const nameKey = normalizeNameKey(p.name)
    if (nameKey && compact.includes(nameKey)) return p
  }

  return null
}

function attributeRunToProject(run, projects) {
  const title = String(run?.title || '')
  const objective = String(run?.objective || '')

  // 1. Prefer bracketed prefix 【...】
  const bracketMatches = [
    ...(title.match(/【([^】]+)】/g) || []),
    ...(objective.match(/【([^】]+)】/g) || []),
  ]
  for (const bm of bracketMatches) {
    const inner = bm.slice(1, -1)
    const matched = matchProjectByText(inner, projects)
    if (matched) return matched
  }

  // 2. Full title + objective match
  const fullMatched = matchProjectByText(`${title} ${objective}`, projects)
  if (fullMatched) return fullMatched

  // 3. Fallback to workspaceId root row
  if (run?.workspaceId) {
    const rootByWs = projects.find((p) => p.isRoot && p.workspaceId === run.workspaceId)
    if (rootByWs) return rootByWs
    const anyByWs = projects.find((p) => p.workspaceId === run.workspaceId)
    if (anyByWs) return anyByWs
  }

  return null
}

function countToLevel(count) {
  if (count <= 0) return 0
  if (count === 1) return 1
  if (count <= 3) return 2
  if (count <= 5) return 3
  return 4
}

export function buildProjectHeatmap({
  workspaces = [],
  runs = [],
  days = 15,
  offsetDays = 0,
  now = new Date(),
} = {}) {
  const clampedDays = Math.max(7, Math.min(30, Math.trunc(Number(days) || 15)))
  const safeOffset = Math.max(0, Math.trunc(Number(offsetDays) || 0))
  const nowDate = now instanceof Date ? now : new Date(now)
  const todayObj = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())
  const todayStr = toLocalDateStr(todayObj)

  const endDateObj = addDays(todayObj, -safeOffset)
  const startDateObj = addDays(endDateObj, -(clampedDays - 1))

  const dates = []
  for (let i = 0; i < clampedDays; i++) {
    const d = addDays(startDateObj, i)
    const dateStr = toLocalDateStr(d)
    dates.push({
      date: dateStr,
      shortLabel: dateStr.slice(5).replace('-', '/'),
      dayNum: dateStr.slice(8),
      isToday: dateStr === todayStr,
    })
  }

  const startDate = dates[0].date
  const endDate = dates[dates.length - 1].date

  const discovered = []
  const seenIds = new Set()

  for (const ws of workspaces || []) {
    if (!ws || !ws.path) continue
    const wsPath = String(ws.path)
    if (!fs.existsSync(wsPath)) continue

    const parentCode = extractParentCode(ws)
    const parentName = ws.name || path.basename(wsPath)
    const workspaceId = ws.id || parentCode || path.basename(wsPath)

    let subCount = 0
    for (const sector of SECTOR_DIRS) {
      const sectorPath = path.join(wsPath, sector)
      if (!fs.existsSync(sectorPath)) continue
      let entries = []
      try {
        entries = fs.readdirSync(sectorPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
        const projPath = path.join(sectorPath, entry.name)
        const id = `${parentCode || workspaceId}:${entry.name}`
        if (seenIds.has(id)) continue
        seenIds.add(id)
        subCount += 1

        const parsed = parseWorkorders(projPath)
        discovered.push({
          id,
          name: entry.name,
          parentCode: parentCode || '',
          parentName,
          workspaceId,
          path: projPath,
          isRoot: false,
          briefSummary: extractBriefSummary(projPath),
          openLoops: parsed.openLoops,
          rawEvents: [...parsed.records],
        })
      }
    }

    // Root row: include only when it carries direct records or no subprojects were discovered
    const rootParsed = parseWorkorders(wsPath)
    const shouldIncludeRoot = rootParsed.records.length > 0 || subCount === 0

    if (shouldIncludeRoot) {
      const rootName = parentName
      const rootId = `${parentCode || workspaceId}:__root__`
      if (!seenIds.has(rootId)) {
        seenIds.add(rootId)
        discovered.push({
          id: rootId,
          name: rootName,
          parentCode: parentCode || '',
          parentName,
          workspaceId,
          path: wsPath,
          isRoot: true,
          briefSummary: extractBriefSummary(wsPath),
          openLoops: rootParsed.openLoops,
          rawEvents: [...rootParsed.records],
        })
      }
    }
  }

  // Attribute Raya runs
  for (const run of runs || []) {
    if (!run) continue
    const date = getRunLocalDate(run)
    if (!date) continue
    const target = attributeRunToProject(run, discovered)
    if (!target) continue

    target.rawEvents.push({
      date,
      source: 'run',
      runId: String(run.id || run.runId || ''),
      agent: String(run.agent || run.adapter || run.runner || 'Raya'),
      status: String(run.status || ''),
      title: String(run.title || run.objective || '(未命名任务)').trim(),
      artifactPath: String(run.artifactPath || run.outputPath || '').trim(),
    })
  }

  // Deduplicate per project per day & build metrics
  const projects = discovered.map((proj) => {
    const byDate = new Map()
    for (const ev of proj.rawEvents) {
      if (!ev.date) continue
      if (!byDate.has(ev.date)) {
        byDate.set(ev.date, { list: [], runIds: new Set(), titleKeys: new Map() })
      }
      const bucket = byDate.get(ev.date)
      if (ev.runId && bucket.runIds.has(ev.runId)) continue
      const tKey = normalizeTitleKey(ev.title)
      if (tKey && bucket.titleKeys.has(tKey)) {
        const existing = bucket.titleKeys.get(tKey)
        if (!existing.artifactPath && ev.artifactPath) existing.artifactPath = ev.artifactPath
        if (!existing.runId && ev.runId) {
          existing.runId = ev.runId
          bucket.runIds.add(ev.runId)
        }
        continue
      }
      const item = {
        date: ev.date,
        source: ev.source,
        runId: ev.runId || '',
        agent: ev.agent || '',
        status: ev.status || '',
        title: ev.title || '',
        artifactPath: ev.artifactPath || '',
      }
      bucket.list.push(item)
      if (item.runId) bucket.runIds.add(item.runId)
      if (tKey) bucket.titleKeys.set(tKey, item)
    }

    let total15d = 0
    let activeDays15d = 0
    let heatRaw = 0

    const cells = dates.map((d, idx) => {
      const bucket = byDate.get(d.date)
      const items = bucket ? bucket.list : []
      const count = items.length
      if (count > 0) {
        total15d += count
        activeDays15d += 1
        heatRaw += count * (1 + idx * 0.08)
      }
      return {
        date: d.date,
        count,
        level: countToLevel(count),
        items,
      }
    })

    const allDates = [...byDate.keys()].sort()
    const lastActiveDate = allDates.length > 0 ? allDates[allDates.length - 1] : null
    let idleDays = null
    if (lastActiveDate) {
      const lastObj = parseLocalDate(lastActiveDate)
      idleDays = lastObj ? Math.max(0, diffDays(todayObj, lastObj)) : null
    }

    const heatScore = total15d === 0 ? 0 : Number(heatRaw.toFixed(2))

    return {
      id: proj.id,
      name: proj.name,
      parentCode: proj.parentCode,
      parentName: proj.parentName,
      workspaceId: proj.workspaceId,
      path: proj.path,
      briefSummary: proj.briefSummary,
      openLoops: proj.openLoops,
      total15d,
      activeDays15d,
      lastActiveDate,
      idleDays,
      heatScore,
      cells,
    }
  })

  // Default sort: heatScore desc -> total15d desc -> lastActiveDate desc -> name asc
  projects.sort((a, b) => {
    if (b.heatScore !== a.heatScore) return b.heatScore - a.heatScore
    if (b.total15d !== a.total15d) return b.total15d - a.total15d
    const la = a.lastActiveDate || ''
    const lb = b.lastActiveDate || ''
    if (lb !== la) return lb.localeCompare(la)
    return a.name.localeCompare(b.name)
  })

  const totalProjects = projects.length
  const activeProjects15d = projects.filter((p) => p.total15d > 0).length
  const stagnantProjects = projects.filter((p) => p.idleDays === null || p.idleDays >= 7).length
  const totalEvents15d = projects.reduce((sum, p) => sum + p.total15d, 0)

  return {
    ok: true,
    generatedAt: nowDate.toISOString(),
    window: {
      days: clampedDays,
      offsetDays: safeOffset,
      startDate,
      endDate,
      dates,
    },
    summary: {
      totalProjects,
      activeProjects15d,
      stagnantProjects,
      totalEvents15d,
    },
    projects,
  }
}
