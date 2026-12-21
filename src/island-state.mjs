/**
 * Raya Top Dynamic Island — pure state aggregation module.
 * Aggregates active Control Tower runs, pending approvals, workspaces, and channel loads
 * into the three-bucket Island UI model (decision / running / ready).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DECISION_STATUSES = new Set([
  'waiting_approval',
  'pending_approval',
  'returned',
  'blocked',
])

const ERROR_STATUSES = new Set([
  'failed',
  'error',
  'blocked',
])

const RUNNING_STATUSES = new Set([
  'queued',
  'starting',
  'dispatched',
  'running',
  'in_progress',
  'developing',
  'testing',
  'assigned_waiting_for_review_start',
  'review_in_progress',
])

function truncate(text, maxLen) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  if (s.length <= maxLen) return s
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function stripTitlePrefixes(title) {
  const raw = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  let cleaned = raw
  let prev = null
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned.replace(/^\s*(?:【[^】]{1,18}】|\[[^\]]{1,18}\])\s*/, '')
  }
  const strippedPrefix = cleaned.replace(/^(?:[A-Za-z0-9\u4e00-\u9fa5]{1,8})\s*[｜|·]\s*(?=\S{2,})/, '').trim()
  if (strippedPrefix) {
    cleaned = strippedPrefix
  }
  return cleaned || raw
}

export function formatShortName(title) {
  return truncate(stripTitlePrefixes(title), 9)
}

export function formatCardTitle(title) {
  return truncate(stripTitlePrefixes(title), 22)
}

function cleanDistilledText(raw) {
  if (raw == null) return ''
  let text = String(raw).replace(/[\r\n]+/g, ' ')
  text = text
    .replace(/#{1,6}\s*/g, ' ')
    .replace(/\*\*|__/g, '')
    .replace(/`+/g, '')
    .replace(/-\s*\[[ xX]\]\s*/g, ' ')
    .replace(/\|/g, ' ')
    .replace(/sha256\s*[:=]?\s*[0-9a-fA-F]{6,}/gi, ' ')
    .replace(/[（(]\s*(?:ctrun-[A-Za-z0-9_-]+|#R-[A-Za-z0-9_-]+)\s*[）)]/gi, ' ')
    .replace(/\bctrun-[A-Za-z0-9_-]+\b/gi, ' ')
    .replace(/#R-[A-Za-z0-9_-]+/gi, ' ')
    .replace(/\/Users\/[^\s,，。;；)）]+/g, ' ')
    .replace(/(?:^|[\s(（:：])(?:02-work|03-deliverables|src|tests|public|docs|scripts|companion)\/[^\s,，。;；)）]+/g, ' ')
    .replace(/\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}\b/g, ' ')
    .replace(/[（(]\s*[）)]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  let prev = null
  while (text !== prev) {
    prev = text
    text = text
      .replace(/^(?:我(?:已经|已)?(?:按照|按)(?:你|您)?(?:列出的|给出的)?(?:验收项|要求|清单|步骤|规范)[，,、:：\s]*|我(?:已经|已)完成[，,、:：\s]*)/, '')
      .replace(/^(?:执行结果|验收结论|收口结论|最终结论|结论|本轮已完成|已完成本轮|已完成|总结)\s*[：:，,、\-]?\s*/, '')
      .replace(/^[，,、。;；:：\-]+\s*/, '')
      .trim()
  }
  return text.replace(/[，,、;；:：\-]+$/, '').trim()
}

export function distillLiveAction({ run = {}, nodes = [], activeAgent = null } = {}) {
  const list = Array.isArray(nodes) ? nodes : []
  let activeNode = null
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const n = list[i]
    const st = String(n?.resolvedStatus || n?.status || '').toLowerCase()
    if (RUNNING_STATUSES.has(st) || st === 'started') {
      activeNode = n
      break
    }
  }
  if (!activeNode) {
    const nonOrigin = list.filter((n) => n && n.stepType !== 'origin')
    activeNode = nonOrigin[nonOrigin.length - 1] || list[list.length - 1] || null
  }

  const nodeStatus = String(activeNode?.resolvedStatus || activeNode?.status || '').toLowerCase()
  const runStatus = String(run?.status || '').toLowerCase()
  const effectiveStatus = nodeStatus || runStatus

  if (effectiveStatus === 'queued' || effectiveStatus === 'starting') {
    return '正在派发接单'
  }
  if (effectiveStatus === 'assigned_waiting_for_review_start' || runStatus === 'assigned_waiting_for_review_start') {
    return '等待验收开测'
  }

  const corpus = [activeNode?.title, activeNode?.summary, run?.title, run?.summary, run?.statusLabel]
    .filter(Boolean)
    .join(' ')
  const agent = String(activeAgent || activeNode?.agent || '').trim()

  if (/编译|build|swift|RayaCompanion\.app/i.test(corpus)) return '正在编译原生应用'
  if (agent.toUpperCase() === 'DSH' || /测试|验收|回归|check/i.test(corpus)) return '正在运行测试验收'
  if (/GitHub|推送|脱敏/i.test(corpus)) return '正在同步代码仓库'
  if (/视觉|样式|CSS|卡片|界面|预览|\bUI\b/i.test(corpus)) return '正在调整界面样式'
  if (/修复|排查|bug|报错|卡死|故障/i.test(corpus)) return '正在排查并修复'
  if (/开发|修改|写入|重构/i.test(corpus)) return '正在修改代码文件'
  return '正在推进执行'
}

export function distillConclusion({ run = {}, nodes = [] } = {}) {
  const list = Array.isArray(nodes) ? nodes : []
  const nonOrigin = list.filter((n) => n && n.stepType !== 'origin')
  let deliveredNode = null
  for (let i = nonOrigin.length - 1; i >= 0; i -= 1) {
    const st = String(nonOrigin[i]?.resolvedStatus || nonOrigin[i]?.status || '').toLowerCase()
    if (['delivered', 'done', 'completed', 'passed', 'technical_complete'].includes(st)) {
      deliveredNode = nonOrigin[i]
      break
    }
  }
  if (!deliveredNode) {
    deliveredNode = nonOrigin[nonOrigin.length - 1] || list[list.length - 1] || null
  }

  const candidates = [
    run?.receiptFlow?.technicalCloseout?.summary,
    run?.receiptFlow?.closeoutSummary,
    run?.summary,
    deliveredNode?.summary,
  ]
  let cleaned = ''
  for (const c of candidates) {
    const next = cleanDistilledText(c)
    if (next) {
      cleaned = next
      break
    }
  }
  if (!cleaned) return '已完成，可查阅并归档'

  if (cleaned.length > 22) {
    const ratioMatch = cleaned.match(/\b(\d+\/\d+)\b/)
    if (ratioMatch) {
      const ratio = ratioMatch[1]
      const suffix = /测试|单测|回归|用例/.test(cleaned) ? `${ratio} 测试通过` : `${ratio} 通过`
      if (cleaned.indexOf(ratio) > 16) {
        const prefixBudget = Math.max(4, 22 - suffix.length - 1)
        const head = cleaned.replace(ratio, '').trim()
        const headShort = head.length > prefixBudget ? head.slice(0, prefixBudget).replace(/[，,、。;；:：\s]+$/, '') : head
        if (headShort) {
          return truncate(`${headShort}，${suffix}`, 22)
        }
        return truncate(suffix, 22)
      }
    }
  }
  return truncate(cleaned, 22)
}

export function distillDecisionHint(ap, run = {}, isBlocked = false) {
  const kind = String(ap?.kind || '').toLowerCase()
  if (kind === 'readonly_review') {
    const rawDetail = `${ap?.title || ''} ${ap?.detail || ''}`
    const countFromArray = Array.isArray(ap?.files) ? ap.files.length : 0
    const countFromField = Number(ap?.fileCount || 0)
    const countMatch = rawDetail.match(/(\d+)\s*个文件/)
    const n = countFromArray || countFromField || (countMatch ? Number(countMatch[1]) : 0)
    return n > 0 ? truncate(`等待复核变更（${n} 个文件）`, 18) : '等待复核变更'
  }
  if (isBlocked) {
    return '执行受阻，需排查处理'
  }
  const raw = ap?.detail || ap?.title || run?.summary || ''
  const cleaned = cleanDistilledText(raw)
  return cleaned ? truncate(cleaned, 18) : '等待你的批复决定'
}

function normalizeAgentName(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return null
  const k = s.toLowerCase()
  if (k.includes('antigravity') || k === 'ag' || s.includes('反重力')) return 'Antigravity'
  if (k.includes('codex')) return 'Codex'
  if (k.includes('gemini')) return 'Gemini'
  if (k.includes('workbuddy')) return 'WorkBuddy'
  if (k === 'dsh' || k.includes('dsh')) return 'DSH'
  return s
}

function formatWorkspaceShort(workspaceId, workspaceName) {
  const raw = String(workspaceName || workspaceId || '').trim()
  if (!raw) return '工作区'
  if (/02[-\s]*Raya|^02\b.*Raya/i.test(raw) || String(workspaceId || '') === '02') {
    return '02 Raya'
  }
  const normalized = raw
    .replace(/^(\d{1,3})[-_]/, '$1 ')
    .replace(/(?:系统|工程|工作区|项目|中心|目录|空间)$/, '')
    .trim()
  return truncate(normalized || raw, 8)
}

function toTimestampMs(value, fallbackMs) {
  if (value == null) return fallbackMs
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : fallbackMs
}

function toIso(value, fallbackIso) {
  if (value == null) return fallbackIso
  const ms = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallbackIso
}

function extractFirstFile(node) {
  if (!node || typeof node !== 'object') return null
  if (typeof node.artifactPath === 'string' && node.artifactPath.trim()) {
    return node.artifactPath.trim()
  }
  if (Array.isArray(node.files) && node.files.length > 0) {
    const first = node.files[0]
    if (typeof first === 'string' && first.trim()) return first.trim()
    if (first && typeof first === 'object') {
      const p = first.path || first.filePath || first.file || null
      if (typeof p === 'string' && p.trim()) return p.trim()
    }
  }
  return null
}

function normalizeApproval(ap, serverTime) {
  const status = ap?.status == null ? 'pending' : String(ap.status).toLowerCase()
  return {
    id: String(ap.id),
    runId: ap.runId || ap.run_id || null,
    sessionId: ap.sessionId || ap.session_id || null,
    workspaceId: ap.workspaceId || ap.workspace_id || null,
    agent: ap.agent || null,
    kind: ap.kind || 'approval',
    title: String(ap.title || '待批复').trim(),
    detail: String(ap.detail || '').trim(),
    status,
    createdAt: toIso(ap.createdAt || ap.created_at, serverTime),
  }
}

function formatSnapshot(snapshot) {
  if (!snapshot) return null
  if (typeof snapshot === 'string') {
    const cleaned = snapshot.trim()
    return cleaned ? truncate(cleaned, 240) : null
  }
  if (typeof snapshot === 'object') {
    const parts = []
    if (snapshot.summary) parts.push(String(snapshot.summary).trim())
    if (snapshot.nextAction || snapshot.next_action) {
      parts.push(`下一步：${String(snapshot.nextAction || snapshot.next_action).trim()}`)
    }
    if (snapshot.markdown && parts.length === 0) {
      parts.push(String(snapshot.markdown).trim())
    }
    if (snapshot.text && parts.length === 0) {
      parts.push(String(snapshot.text).trim())
    }
    const joined = parts.filter(Boolean).join(' · ')
    return joined ? truncate(joined, 240) : null
  }
  return null
}

function buildFallbackHandoff(run, nodes) {
  const parts = []
  if (run.title) parts.push(`任务：${String(run.title).trim()}`)
  if (run.statusLabel) parts.push(`状态：${String(run.statusLabel).trim()}`)
  if (run.summary) parts.push(`进展：${String(run.summary).trim()}`)
  const lastNode = nodes[nodes.length - 1]
  if (lastNode && (lastNode.summary || lastNode.title)) {
    const label = lastNode.agent ? `${lastNode.agent}` : '节点'
    parts.push(`最近(${label})：${String(lastNode.summary || lastNode.title).trim()}`)
  }
  const text = parts.join(' | ')
  return text ? truncate(text, 240) : null
}

export function readLocalCodexQuota({ sessionsDir, nowMs } = {}) {
  void nowMs
  const rootDir = sessionsDir || path.join(os.homedir(), '.codex', 'sessions')
  try {
    if (!fs.existsSync(rootDir)) return null
    const jsonlFiles = []
    const walk = (dir) => {
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        const fullPath = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          walk(fullPath)
        } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
          try {
            const st = fs.statSync(fullPath)
            jsonlFiles.push({ filePath: fullPath, mtimeMs: st.mtimeMs })
          } catch {
            // Ignore unreadable file
          }
        }
      }
    }
    walk(rootDir)
    if (jsonlFiles.length === 0) return null
    jsonlFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const recent = jsonlFiles.slice(0, 5)

    const toRemaining = (bucket) => (
      typeof bucket?.used_percent === 'number' && Number.isFinite(bucket.used_percent)
        ? Math.max(0, Math.min(100, Math.round(100 - bucket.used_percent)))
        : null
    )
    const toUsed = (bucket) => (
      typeof bucket?.used_percent === 'number' && Number.isFinite(bucket.used_percent)
        ? Math.round(bucket.used_percent)
        : null
    )
    const toResetIso = (bucket) => {
      if (bucket?.resets_at == null) return null
      const num = Number(bucket.resets_at)
      if (!Number.isFinite(num)) return null
      const d = new Date(num > 1e12 ? num : num * 1000)
      return Number.isNaN(d.getTime()) ? null : d.toISOString()
    }

    for (const { filePath } of recent) {
      let content
      try {
        content = fs.readFileSync(filePath, 'utf8')
      } catch {
        continue
      }
      const lines = content.split('\n').reverse()
      for (const line of lines) {
        if (!line || !line.includes('"rate_limits"')) continue
        let obj
        try {
          obj = JSON.parse(line)
        } catch {
          continue
        }
        const rateLimits = obj?.payload?.rate_limits || obj?.rate_limits || null
        if (!rateLimits || typeof rateLimits !== 'object') continue
        const primary = rateLimits.primary || null
        const secondary = rateLimits.secondary || null
        if (!primary && !secondary) continue
        return {
          agent: 'Codex',
          source: 'local-codex-session',
          fiveHourRemainingPct: toRemaining(primary),
          weeklyRemainingPct: toRemaining(secondary),
          fiveHourUsedPct: toUsed(primary),
          weeklyUsedPct: toUsed(secondary),
          fiveHourResetsAt: toResetIso(primary),
          weeklyResetsAt: toResetIso(secondary),
          sampledAt: obj?.timestamp || null,
        }
      }
    }
    return null
  } catch {
    return null
  }
}

function buildChannels(overview) {
  const loads = Array.isArray(overview?.agentLoads) ? overview.agentLoads : []
  return loads
    .filter((entry) => entry && entry.agent)
    .map((entry) => {
      const running = Math.max(0, Number(entry.running || 0))
      const doneToday = Math.max(0, Number(entry.doneToday || 0))
      let state = 'ready'
      if (entry.state && ['ready', 'busy', 'cooldown', 'offline'].includes(String(entry.state))) {
        state = String(entry.state)
      } else if (running > 0) {
        state = 'busy'
      }
      const item = {
        agent: String(entry.agent),
        state,
        running,
        doneToday,
      }
      if (entry.cooldownSec != null && Number.isFinite(Number(entry.cooldownSec))) {
        item.cooldownSec = Math.max(0, Math.round(Number(entry.cooldownSec)))
      }
      return item
    })
}

export function buildIslandState({
  runs = [],
  pendingApprovals = [],
  workspaces = [],
  overview = null,
  readSnapshot = null,
  now = new Date(),
  maxAgeHours = 24,
  codexQuota = null,
} = {}) {
  const nowMs = now instanceof Date
    ? now.getTime()
    : (Number.isFinite(Date.parse(String(now))) ? Date.parse(String(now)) : Date.now())
  const serverTime = new Date(nowMs).toISOString()
  const maxAgeMs = Number.isFinite(Number(maxAgeHours)) && Number(maxAgeHours) > 0
    ? Number(maxAgeHours) * 3600 * 1000
    : 24 * 3600 * 1000

  const workspaceMap = new Map()
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (ws && ws.id) workspaceMap.set(String(ws.id), ws)
  }
  const hasWorkspaceList = workspaceMap.size > 0

  const activeRuns = (Array.isArray(runs) ? runs : []).filter((r) => {
    if (!r || typeof r !== 'object') return false
    if (r.archived === true) return false
    if (r.supersededByRunId) return false
    return true
  })

  const normalizedApprovals = (Array.isArray(pendingApprovals) ? pendingApprovals : [])
    .filter((ap) => ap && ap.id != null)
    .map((ap) => normalizeApproval(ap, serverTime))
    .filter((ap) => ap.status === 'pending')

  // Strict approval binding: ONLY match by runId / node.runId / node.approvalId / sessionId.
  // NEVER fall back to workspaceId matching to prevent stale approvals from polluting unrelated runs.
  const runApprovalMap = new Map()
  const matchedApprovalIds = new Set()

  for (const ap of normalizedApprovals) {
    let matchedRun = null

    if (ap.runId) {
      matchedRun = activeRuns.find((r) =>
        String(r.id) === String(ap.runId) ||
        (Array.isArray(r.nodes) && r.nodes.some((n) => n && String(n.runId || '') === String(ap.runId)))
      ) || null
    }
    if (!matchedRun) {
      matchedRun = activeRuns.find((r) =>
        Array.isArray(r.nodes) && r.nodes.some((n) => n && String(n.approvalId || '') === ap.id)
      ) || null
    }
    if (!matchedRun && ap.sessionId) {
      const apSid = String(ap.sessionId)
      matchedRun = activeRuns.find((r) =>
        String(r.sessionId || '') === apSid ||
        String(r.conversationId || '') === apSid ||
        String(r.externalSid || '') === apSid ||
        (Array.isArray(r.nodes) && r.nodes.some((n) =>
          n && (String(n.externalSid || '') === apSid || String(n.sessionId || '') === apSid)
        ))
      ) || null
    }

    if (matchedRun) {
      matchedApprovalIds.add(ap.id)
      const existing = runApprovalMap.get(matchedRun.id)
      if (!existing || toTimestampMs(ap.createdAt, 0) >= toTimestampMs(existing.createdAt, 0)) {
        runApprovalMap.set(matchedRun.id, ap)
      }
    }
  }

  const items = []

  for (const r of activeRuns) {
    const id = String(r.id)
    const ws = r.workspaceId ? workspaceMap.get(String(r.workspaceId)) : null
    const rawNodes = Array.isArray(r.nodes) ? r.nodes : []
    const matchedAp = runApprovalMap.get(id) || null

    const status = String(r.status || '').toLowerCase()
    const headerPhase = String(r.receiptFlow?.headerPhase || '').toLowerCase()
    const tone = String(r.tone || r.headTone || '').toLowerCase()
    const statusLabelText = String(r.statusLabel || '')

    const isTechnicalComplete =
      headerPhase === 'technical_complete' ||
      headerPhase === 'legacy_accepted' ||
      r.receiptFlow?.headerPhase === 'technical_complete' ||
      Boolean(r.receiptFlow?.ownerAcceptance) ||
      r.receiptFlow?.ownerArchiveAllowed === true ||
      r.receiptFlow?.legacyAccepted === true ||
      r.accepted === true ||
      statusLabelText.includes('技术通过') ||
      statusLabelText.includes('已验收')

    const isLocalReceiptManaged =
      r.receiptFlow?.entryMode === 'local-receipt-v2' ||
      headerPhase === 'delivered_pending_review'

    const hasPendingNode = rawNodes.some(
      (n) => String(n?.resolvedStatus || n?.status || '').toLowerCase() === 'pending_approval'
    )
    const hasRunningNode = rawNodes.some(
      (n) => String(n?.resolvedStatus || n?.status || '').toLowerCase() === 'running'
    )
    const hasError =
      Number(r.unresolvedErrorCount || 0) > 0 ||
      tone === 'err' ||
      ERROR_STATUSES.has(status) ||
      ERROR_STATUSES.has(headerPhase) ||
      Number(r.receiptFlow?.currentIncidentCount || 0) > 0

    const isWaitingApproval =
      Boolean(matchedAp) ||
      DECISION_STATUSES.has(status) ||
      DECISION_STATUSES.has(headerPhase) ||
      r.needsReview === true ||
      hasPendingNode

    const isRunning =
      RUNNING_STATUSES.has(status) ||
      RUNNING_STATUSES.has(headerPhase) ||
      tone === 'run' ||
      hasRunningNode

    const isPendingInternalHandoff = isLocalReceiptManaged && !isTechnicalComplete

    let bucket = 'ready'
    let isBlocked = false
    if (isWaitingApproval || hasError) {
      bucket = 'decision'
      isBlocked = Boolean(hasError)
    } else if (isRunning || isPendingInternalHandoff) {
      bucket = 'running'
      isBlocked = false
    } else {
      bucket = 'ready'
      isBlocked = false
    }

    // Real-time cockpit freshness filter: running tasks are ALWAYS kept;
    // non-running tasks must be within maxAgeHours and belong to a mounted workspace (if workspace list is provided).
    if (bucket !== 'running') {
      const updatedMs = toTimestampMs(r.updatedAt || r.createdAt, nowMs)
      if (nowMs - updatedMs > maxAgeMs) continue
      if (hasWorkspaceList && r.workspaceId && !workspaceMap.has(String(r.workspaceId))) continue
    }

    // Real progress percent only — never fabricate
    let percent = null
    let progressLabel = ''
    const reqFlow = r.receiptFlow?.required
    if (reqFlow && Number(reqFlow.total) > 0) {
      const passed = Math.max(0, Number(reqFlow.passed || 0))
      const total = Number(reqFlow.total)
      percent = Math.max(0, Math.min(100, Math.round((passed / total) * 100)))
      progressLabel = `${passed}/${total} 项通过`
    } else if (Number(r.requiredCount) > 0) {
      const passed = Math.max(0, Number(r.passedCount || 0))
      const total = Number(r.requiredCount)
      percent = Math.max(0, Math.min(100, Math.round((passed / total) * 100)))
      progressLabel = `${passed}/${total} 项通过`
    } else if (Number(r.totalBranchCount) > 0) {
      const done = Math.max(0, Number(r.completedBranchCount || 0))
      const total = Number(r.totalBranchCount)
      percent = Math.max(0, Math.min(100, Math.round((done / total) * 100)))
      progressLabel = `${done}/${total} 分支`
    } else {
      percent = null
      if (bucket === 'decision') {
        progressLabel = isBlocked ? '异常受阻' : '待你拍板'
      } else if (bucket === 'running') {
        progressLabel = String(r.statusLabel || '执行中')
      } else {
        progressLabel = String(r.statusLabel || '待验收')
      }
    }

    const originAgent = r.chiefAgent || r.originAgent || r.issuer || rawNodes[0]?.agent || null
    const originNodeAgent = rawNodes.find((n) => n && n.stepType === 'origin')?.agent || null
    const issuerAgent = normalizeAgentName(r.issuer || r.chiefAgent || r.originAgent || originNodeAgent || rawNodes[0]?.agent || null)
    const externalSid =
      r.externalSid ||
      rawNodes.find((n) => n && n.externalSid)?.externalSid ||
      r.conversationId ||
      null
    const workspaceName = r.workspaceName || ws?.name || r.workspaceId || '未命名工作区'
    const workspacePath = ws?.path || r.workspacePath || rawNodes.find((n) => n && n.workspacePath)?.workspacePath || null

    let artifactPath = typeof r.artifactPath === 'string' && r.artifactPath.trim() ? r.artifactPath.trim() : null
    if (!artifactPath) {
      for (let i = rawNodes.length - 1; i >= 0; i -= 1) {
        const candidate = extractFirstFile(rawNodes[i])
        if (candidate) {
          artifactPath = candidate
          break
        }
      }
    }

    const nonOriginNodes = rawNodes.filter((n) => n && n.stepType !== 'origin')
    const displaySourceNodes = nonOriginNodes.length > 0 ? nonOriginNodes : rawNodes
    const nodes = displaySourceNodes.slice(-3).map((n) => ({
      agent: n.agent || null,
      status: String(n.resolvedStatus || n.status || 'unknown'),
      summary: truncate(n.summary || n.title || n.errorReason || '', 80),
      at: n.time || n.updatedAt || null,
      artifactPath: extractFirstFile(n),
    }))

    let handoffSummary = null
    if (typeof readSnapshot === 'function' && r.workspaceId) {
      try {
        const snap = readSnapshot(r.workspaceId, r.matterId || r.taskId || r.id)
        handoffSummary = formatSnapshot(snap)
      } catch {
        handoffSummary = null
      }
    }
    if (!handoffSummary) {
      handoffSummary = buildFallbackHandoff(r, rawNodes)
    }

    const createdAtIso = toIso(r.createdAt || r.updatedAt, serverTime)
    const updatedAtIso = toIso(r.updatedAt || r.createdAt, serverTime)
    const createdMs = toTimestampMs(createdAtIso, nowMs)
    const elapsedSec = Math.max(0, Math.floor((nowMs - createdMs) / 1000))

    const title = String(r.title || workspaceName || id).trim()
    const summaryText = matchedAp
      ? (matchedAp.detail || matchedAp.title || r.summary || '')
      : (r.summary || nodes[nodes.length - 1]?.summary || r.statusLabel || '')

    const pendingApprovalObj = matchedAp
      ? {
          id: matchedAp.id,
          kind: matchedAp.kind,
          title: matchedAp.title,
          detail: matchedAp.detail,
        }
      : null

    let activeAgent = issuerAgent || originAgent
    let jumpAgent = issuerAgent || normalizeAgentName(originAgent) || null
    let activeElapsedSec = elapsedSec
    if (bucket === 'running') {
      let runningNode = null
      for (let i = rawNodes.length - 1; i >= 0; i -= 1) {
        const st = String(rawNodes[i]?.resolvedStatus || rawNodes[i]?.status || '').toLowerCase()
        if (RUNNING_STATUSES.has(st) || st === 'started') {
          runningNode = rawNodes[i]
          break
        }
      }
      if (runningNode?.agent) {
        activeAgent = normalizeAgentName(runningNode.agent) || runningNode.agent
      } else {
        activeAgent = normalizeAgentName(originAgent) || issuerAgent || null
      }
      jumpAgent = issuerAgent || activeAgent || null
      const stageStartRaw = runningNode?.startedAt || runningNode?.startTime || runningNode?.createdAt || runningNode?.time || null
      if (stageStartRaw) {
        const stageStartMs = toTimestampMs(stageStartRaw, createdMs)
        activeElapsedSec = Math.max(0, Math.floor((nowMs - stageStartMs) / 1000))
      }
    } else if (bucket === 'decision') {
      let pendingNode = null
      for (let i = rawNodes.length - 1; i >= 0; i -= 1) {
        const st = String(rawNodes[i]?.resolvedStatus || rawNodes[i]?.status || '').toLowerCase()
        if (st === 'pending_approval' || DECISION_STATUSES.has(st) || ERROR_STATUSES.has(st)) {
          pendingNode = rawNodes[i]
          break
        }
      }
      const apAgentNorm = normalizeAgentName(matchedAp?.agent || pendingNode?.agent)
      activeAgent = apAgentNorm || issuerAgent || normalizeAgentName(originAgent) || null
      if (apAgentNorm && ['Gemini', 'Codex', 'Antigravity', 'WorkBuddy'].includes(apAgentNorm)) {
        jumpAgent = apAgentNorm
      } else {
        jumpAgent = issuerAgent || (activeAgent && activeAgent !== 'DSH' ? activeAgent : null)
      }
      const stageStartRaw = matchedAp?.createdAt || pendingNode?.time || pendingNode?.updatedAt || null
      if (stageStartRaw) {
        const stageStartMs = toTimestampMs(stageStartRaw, createdMs)
        activeElapsedSec = Math.max(0, Math.floor((nowMs - stageStartMs) / 1000))
      }
    } else {
      let fallbackAgent = null
      if (!issuerAgent) {
        for (let i = rawNodes.length - 1; i >= 0; i -= 1) {
          const n = rawNodes[i]
          if (!n || n.stepType === 'origin') continue
          const norm = normalizeAgentName(n.agent)
          if (norm && norm !== 'DSH') {
            fallbackAgent = norm
            break
          }
        }
      }
      activeAgent = issuerAgent || normalizeAgentName(originAgent) || fallbackAgent || null
      jumpAgent = issuerAgent || activeAgent || null
    }

    const cardTitle = formatCardTitle(title)
    const workspaceShort = formatWorkspaceShort(r.workspaceId, workspaceName)
    let stageText = ''
    if (bucket === 'decision') {
      stageText = distillDecisionHint(matchedAp, r, isBlocked)
    } else if (bucket === 'running') {
      if (isPendingInternalHandoff && !isRunning) {
        const handoffNodes = rawNodes.length > 0
          ? rawNodes
          : (Array.isArray(r.receiptFlow?.nodes) ? r.receiptFlow.nodes : [])
        let lastDeliveredNode = null
        for (let i = handoffNodes.length - 1; i >= 0; i -= 1) {
          const n = handoffNodes[i]
          if (!n || n.stepType === 'origin') continue
          const st = String(n.resolvedStatus || n.status || n.phase || '').toLowerCase()
          if (['delivered', 'done', 'completed', 'passed', 'delivered_pending_review'].includes(st)) {
            lastDeliveredNode = n
            break
          }
        }
        const lastActor = String(lastDeliveredNode?.agent || lastDeliveredNode?.actor || '').trim().toUpperCase()
        stageText = lastActor === 'DSH'
          ? '验收已回传，等待总师收口'
          : '开发已交付，等待 DSH 验收'
      } else {
        stageText = distillLiveAction({ run: r, nodes: rawNodes, activeAgent })
      }
    } else {
      stageText = distillConclusion({ run: r, nodes: rawNodes })
    }

    const canConfirmAcceptance = Boolean(id && bucket === 'ready' && !isTechnicalComplete)
    const canTear = Boolean(id && (isTechnicalComplete || bucket === 'ready'))
    const eventDigest = `${id}|${bucket}|${pendingApprovalObj?.id || ''}|${updatedAtIso}`

    items.push({
      id,
      runId: id,
      workspaceId: r.workspaceId || null,
      workspaceName,
      workspaceShort,
      workspacePath,
      title,
      shortName: formatShortName(title),
      cardTitle,
      bucket,
      isBlocked,
      percent,
      progressLabel,
      summary: truncate(summaryText, 80),
      stageText,
      originAgent,
      issuerAgent,
      activeAgent,
      jumpAgent,
      externalSid,
      artifactPath,
      pendingApproval: pendingApprovalObj,
      isTechnicalComplete: Boolean(isTechnicalComplete),
      canConfirmAcceptance,
      canTear,
      nodes,
      handoffSummary,
      elapsedSec,
      activeElapsedSec,
      updatedAt: updatedAtIso,
      eventDigest,
    })
  }

  // Standalone unmatched pending approvals -> decision bucket ONLY if fresh (<= maxAgeHours) and workspace is mounted
  for (const ap of normalizedApprovals) {
    if (matchedApprovalIds.has(ap.id)) continue
    const createdMs = toTimestampMs(ap.createdAt, nowMs)
    if (nowMs - createdMs > maxAgeMs) continue
    if (hasWorkspaceList && ap.workspaceId && !workspaceMap.has(String(ap.workspaceId))) continue
    const ws = ap.workspaceId ? workspaceMap.get(String(ap.workspaceId)) : null
    const id = `ap:${ap.id}`
    const workspaceName = ws?.name || ap.workspaceId || '待批复请求'
    const workspaceShort = formatWorkspaceShort(ap.workspaceId, workspaceName)
    const workspacePath = ws?.path || null
    const elapsedSec = Math.max(0, Math.floor((nowMs - createdMs) / 1000))
    const title = ap.title || '待批复请求'

    items.push({
      id,
      runId: null,
      workspaceId: ap.workspaceId || null,
      workspaceName,
      workspaceShort,
      workspacePath,
      title,
      shortName: formatShortName(title),
      cardTitle: formatCardTitle(title),
      bucket: 'decision',
      isBlocked: false,
      percent: null,
      progressLabel: '待你拍板',
      summary: truncate(ap.detail || title, 80),
      stageText: distillDecisionHint(ap, {}, false),
      originAgent: ap.agent || null,
      issuerAgent: normalizeAgentName(ap.agent),
      activeAgent: normalizeAgentName(ap.agent) || ap.agent || null,
      jumpAgent: normalizeAgentName(ap.agent) !== 'DSH' ? normalizeAgentName(ap.agent) : null,
      externalSid: ap.sessionId || null,
      artifactPath: null,
      pendingApproval: {
        id: ap.id,
        kind: ap.kind,
        title: ap.title,
        detail: ap.detail,
      },
      isTechnicalComplete: false,
      canConfirmAcceptance: false,
      canTear: false,
      nodes: [],
      handoffSummary: ap.detail ? truncate(ap.detail, 240) : null,
      elapsedSec,
      activeElapsedSec: elapsedSec,
      updatedAt: ap.createdAt,
      eventDigest: `${id}|decision|${ap.id}|${ap.createdAt}`,
    })
  }

  const BUCKET_RANK = { decision: 0, running: 1, ready: 2 }
  items.sort((a, b) => {
    const rankDiff = (BUCKET_RANK[a.bucket] ?? 9) - (BUCKET_RANK[b.bucket] ?? 9)
    if (rankDiff !== 0) return rankDiff
    if (a.bucket === 'decision' && a.isBlocked !== b.isBlocked) {
      return a.isBlocked ? -1 : 1
    }
    return toTimestampMs(b.updatedAt, 0) - toTimestampMs(a.updatedAt, 0)
  })

  let decision = 0
  let running = 0
  let ready = 0
  for (const item of items) {
    if (item.bucket === 'decision') decision += 1
    else if (item.bucket === 'running') running += 1
    else if (item.bucket === 'ready') ready += 1
  }

  return {
    serverTime,
    counts: {
      decision,
      running,
      ready,
      totalActive: items.length,
    },
    items,
    channels: buildChannels(overview),
    quotas: {
      codex: codexQuota || null,
    },
  }
}
