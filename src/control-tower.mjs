import fs from 'node:fs'
import {localOwnerAcceptance,presentLocalOwnerAcceptance} from './local-owner-acceptance.mjs'
import { readCloseouts, presentCloseout } from './receipt-closeout.mjs'
import { presentReceiptTerminalEvidence } from './receipt-terminal-display.mjs'
import { readLegacyOwnerDeliveries, presentLegacyOwnerDelivery } from './legacy-owner-delivery.mjs'
import { readLegacyStaticReviewDisplays, presentLegacyStaticReview } from './legacy-static-review-display.mjs'
import os from 'node:os'
import path from 'node:path'
import { parseGeminiDockBriefRunKey } from './adapter-runtime.mjs'

const KNOWN_AGENTS = ['Antigravity', 'Gemini', 'DSH', 'Codex', 'WorkBuddy']

const REVIEW_STATUS_LABELS = {
  pending: '已交付 · 待验收',
  awaiting_signature: '等待署名验收',
  changes_requested: '独立验收不通过 · 退回',
  accepted: '已验收',
}

function reviewFields(reviewStatus) {
  return { reviewStatus, reviewStatusLabel: REVIEW_STATUS_LABELS[reviewStatus] }
}

function isIndependentReviewReturn(ev) {
  if (ev?.type !== 'decision' || ev.source !== 'dot-qa') return false
  const decision = String(ev.decisionText || ev.summary || '').trim()
  // Structured decisions first; a narrowly scoped compatibility read of the original QA audit.
  return decision === 'changes_requested' || /^dot\s+独立验收不通过(?=[（(:：\s]|$)/i.test(decision)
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

function archiveGroupIdentity(id) {
  const match = /^ext-group-(.+?)-(\d{4}-\d{2}-\d{2})-[a-z0-9_-]+$/i.exec(id)
  return match ? { workspaceId: match[1], dateKey: match[2] } : null
}

function readProjectionJson(filePath) {
  if (!filePath) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function normalizeFsPath(rawPath) {
  const trimmed = String(rawPath || '').trim()
  if (!trimmed) return ''
  let normalized = trimmed.replace(/^file:\/\//i, '')
  if (normalized.startsWith('~/')) {
    normalized = path.join(os.homedir(), normalized.slice(2))
  }
  normalized = normalized.replace(/\\/g, '/')
  if (normalized.startsWith('/private/var/')) {
    normalized = normalized.slice('/private'.length)
  } else if (normalized.startsWith('/private/tmp/')) {
    normalized = normalized.slice('/private'.length)
  }
  return normalized.replace(/\/+$/, '')
}

function extractTracePathsFromValue(val, out = { briefPaths: new Set(), resultPaths: new Set() }) {
  if (val == null) return out
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (!trimmed) return out
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      const parsed = safeJsonParse(trimmed, null)
      if (parsed && typeof parsed === 'object') {
        extractTracePathsFromValue(parsed, out)
        return out
      }
    }
    const pathMatches = trimmed.match(/(?:\/private)?(?:\/var|\/tmp|\/Users|\/Volumes)\/[^\s"'`<>\)\]\uff08\uff09\uff0c\uff1b\uff1a\u3002\u3011\u300d\u3001\u300a\u300b\u201c\u201d\u2018\u2019]+/g) || []
    for (const rawMatch of pathMatches) {
      const cleaned = rawMatch.replace(/[.,;:!?\uff0c\uff1b\uff1a\u3002\uff01\uff1f]+$/, '')
      const norm = normalizeFsPath(cleaned)
      if (!norm) continue
      const base = path.basename(norm)
      if (base.startsWith('raya-gemini-brief') || base === 'brief.md') {
        out.briefPaths.add(norm)
      } else if (base === 'result.md' || norm.includes('/.gemini-task/')) {
        out.resultPaths.add(norm)
      }
    }
    return out
  }
  if (Array.isArray(val)) {
    for (const item of val) extractTracePathsFromValue(item, out)
    return out
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if ((k === 'brief_src' || k === 'briefSrc' || k === 'brief_path' || k === 'briefPath') && typeof v === 'string') {
        const norm = normalizeFsPath(v)
        if (norm) out.briefPaths.add(norm)
      } else if ((k === 'result_path' || k === 'resultPath') && typeof v === 'string') {
        const norm = normalizeFsPath(v)
        if (norm) out.resultPaths.add(norm)
      } else {
        extractTracePathsFromValue(v, out)
      }
    }
  }
  return out
}

function isVerifiedDispatchThoughtTarget(target) {
  const t = String(target || '').trim().toLowerCase()
  if (!t) return false
  return (
    t === 'dispatch' ||
    t === 'gemini_app_run' ||
    t === 'geminidock' ||
    t.startsWith('geminidock') ||
    t.startsWith('geminidock 任务书派发')
  )
}

function extractVerifiedDispatchPathsFromSteps(stepsVal, out = { briefPaths: new Set(), resultPaths: new Set() }) {
  if (stepsVal == null) return out
  if (typeof stepsVal === 'string') {
    const trimmed = stepsVal.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      const parsed = safeJsonParse(trimmed, null)
      if (parsed && typeof parsed === 'object') {
        extractVerifiedDispatchPathsFromSteps(parsed, out)
      }
    }
    return out
  }
  if (Array.isArray(stepsVal)) {
    for (const item of stepsVal) extractVerifiedDispatchPathsFromSteps(item, out)
    return out
  }
  if (typeof stepsVal === 'object') {
    for (const [k, v] of Object.entries(stepsVal)) {
      if ((k === 'brief_src' || k === 'briefSrc' || k === 'brief_path' || k === 'briefPath') && typeof v === 'string') {
        const norm = normalizeFsPath(v)
        if (norm) out.briefPaths.add(norm)
      } else if ((k === 'result_path' || k === 'resultPath') && typeof v === 'string') {
        const norm = normalizeFsPath(v)
        if (norm) out.resultPaths.add(norm)
      }
    }
    const isVerifiedStep =
      stepsVal.kind === 'dispatch' ||
      (String(stepsVal.op || '').toUpperCase() === 'THOUGHT' && isVerifiedDispatchThoughtTarget(stepsVal.target))
    if (isVerifiedStep) {
      extractTracePathsFromValue(stepsVal, out)
    }
    for (const v of Object.values(stepsVal)) {
      if (v && typeof v === 'object') {
        extractVerifiedDispatchPathsFromSteps(v, out)
      }
    }
  }
  return out
}
const UNKNOWN_ISSUER_LABEL = '未记录'

function normalizeIssuer(raw) {
  if (!raw) return ''
  const trimmed = String(raw).trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  if (lower === '未记录' || lower === 'unknown' || lower === 'unrecorded' || lower === 'none') return ''
  if (lower === 'owner' || lower === 'human' || lower === 'user' || lower === 'raya-app-manual') return 'Owner'
  if (lower === 'codex' || lower.includes('codex') || lower === 'dot' || lower === 'openai') return 'Codex'
  if (lower === 'antigravity' || lower === 'ag' || lower === 'chief' || lower.includes('antigravity')) return 'Antigravity'
  if (lower === 'gemini' || lower.includes('gemini')) return 'Gemini'
  if (lower === 'dsh' || lower.includes('dsh') || lower.includes('claude')) return 'DSH'
  if (lower === 'workbuddy' || lower === 'wb' || lower.includes('workbuddy')) return 'WorkBuddy'
  return ''
}

function normalizeIssuerSource(raw, resolvedIssuer = '') {
  const trimmed = String(raw || '').trim()
  if (trimmed && /^[a-zA-Z0-9._:-]{1,64}$/.test(trimmed)) return trimmed
  if (resolvedIssuer === 'Owner') return 'raya-app-manual'
  if (resolvedIssuer) return 'explicit-dispatch'
  return ''
}

function pickEvidencedIssuer(primaryRun, secondaryRuns = []) {
  const candidates = [primaryRun, ...secondaryRuns].filter(Boolean)
  for (const r of candidates) {
    const iss = normalizeIssuer(r.issuer)
    if (iss) {
      return {
        issuer: iss,
        issuerSource: r.issuerSource || 'fused-origin',
      }
    }
  }
  return { issuer: '', issuerSource: 'legacy-unrecorded' }
}

function normalizeReviewer(raw) {
  if (!raw) return ''
  const trimmed = String(raw).trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  if (['未记录', 'unknown', 'unrecorded', 'none', 'test', 'system', 'auto', 'default', 'null', 'undefined'].includes(lower)) {
    return ''
  }
  if (lower === 'acv') return 'ACV'
  if (lower === 'dot' || lower === 'dot-qa') return 'Dot'
  if (lower === 'codex' || lower === 'openai' || lower.includes('codex')) return 'Codex'
  if (lower === 'owner' || lower === 'human' || lower === 'user' || lower === 'raya-app-manual') return 'Owner'
  if (lower === 'antigravity' || lower === 'ag' || lower === 'chief' || lower.includes('antigravity')) return 'Antigravity'
  if (lower === 'dsh' || lower === 'claude' || lower.includes('dsh') || lower.includes('claude')) return 'DSH'
  if (lower === 'gemini' || lower.includes('gemini')) return 'Gemini'
  if (lower === 'workbuddy' || lower === 'wb' || lower.includes('workbuddy')) return 'WorkBuddy'
  return ''
}

function parseDecisionJson(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  const parsed = safeJsonParse(trimmed, null)
  return parsed && typeof parsed === 'object' ? parsed : null
}

function resolveReviewerFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return { reviewer: '', reviewerSource: '' }
  const decisionObj = parseDecisionJson(ev.decisionText)
  const candidates = [
    [ev.reviewer, 'event.reviewer'],
    [ev.signedBy, 'event.signedBy'],
    [ev.actor, 'event.actor'],
    [decisionObj?.reviewer, 'decision.reviewer'],
    [decisionObj?.signedBy, 'decision.signedBy'],
    [decisionObj?.actor, 'decision.actor'],
    [ev.source, 'event.source'],
  ]
  for (const [val, src] of candidates) {
    const resolved = normalizeReviewer(val)
    if (resolved) return { reviewer: resolved, reviewerSource: src }
  }
  return { reviewer: '', reviewerSource: '' }
}

function isAcceptedEventForVersion(ev, currentOutputVersion) {
  if (!ev || ev.type !== 'accepted') return false
  const decisionObj = parseDecisionJson(ev.decisionText)
  const curVer = String(currentOutputVersion ?? '').trim()
  const evVer = String(ev.outputVersion ?? ev.version ?? decisionObj?.outputVersion ?? decisionObj?.version ?? '').trim()
  if (curVer && evVer && evVer !== curVer) return false
  return true
}

function detectFollowupIssuer(nodes, originalIssuer = '') {
  if (!Array.isArray(nodes)) return { followupIssuer: '', followupIssuerSource: '' }
  for (const n of nodes) {
    if (!n || n.stepType === 'origin' || n.stepType === 'merge' || n.stepType === 'review') continue
    const cand = normalizeIssuer(n.followupIssuer || n.issuer || '')
    if (cand && cand !== originalIssuer) {
      return {
        followupIssuer: cand,
        followupIssuerSource: n.followupIssuerSource || n.issuerSource || 'followup-node',
      }
    }
  }
  return { followupIssuer: '', followupIssuerSource: '' }
}

function normalizeAgentName(raw) {
  if (!raw) return 'Antigravity'
  const trimmed = String(raw).trim()
  const lower = trimmed.toLowerCase()
  if (lower === '未记录' || lower === 'unknown' || lower === 'unrecorded') return UNKNOWN_ISSUER_LABEL
  if (lower === 'owner' || lower === 'human') return 'Owner'
  if (lower === 'acv') return 'ACV'
  if (lower === 'dot' || lower === 'dot-qa') return 'Dot'
  if (lower.includes('antigravity') || lower === 'ag' || lower === 'chief') return 'Antigravity'
  if (lower.includes('gemini')) return 'Gemini'
  if (lower.includes('dsh') || lower.includes('claude')) return 'DSH'
  if (lower.includes('codex') || lower.includes('openai')) return 'Codex'
  if (lower.includes('workbuddy') || lower === 'wb') return 'WorkBuddy'
  return trimmed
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

function realWorkspaceArtifact(workspaceRoot, expectedPath) {
  if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot) ||
      typeof expectedPath !== 'string' || !path.isAbsolute(expectedPath)) return ''
  try {
    const root = fs.realpathSync(workspaceRoot)
    const actual = fs.realpathSync(expectedPath)
    const relation = path.relative(root, actual)
    if (!relation || relation === '..' || relation.startsWith('..' + path.sep) || path.isAbsolute(relation)) return ''
    return fs.statSync(actual).isFile() ? actual : ''
  } catch {
    return ''
  }
}

function extractSummaryFromResultPath(resultPath) {
  if (!resultPath) return ''
  let fd
  try {
    // Keep previews bounded regardless of attachment size.
    fd = fs.openSync(resultPath, 'r')
    if (!fs.fstatSync(fd).isFile()) return ''
    const buffer = Buffer.alloc(4096)
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0)
    const lines = buffer.subarray(0, size).toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*#>\s]+/, '').trim())
      .filter((line) => line && line.toUpperCase() !== 'DONE')
    return lines.length ? truncateText(lines.slice(0, 2).join('；'), 140) : ''
  } catch {
    return ''
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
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

export function computeJumpLabel(agent, externalSid) {
  const norm = normalizeAgentName(agent)
  if (norm === 'Owner' || norm === UNKNOWN_ISSUER_LABEL) return ''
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
    nodeResolutionsFilePath = stateFilePath
      ? path.join(path.dirname(stateFilePath), 'control-tower-node-resolutions.json')
      : path.join(os.homedir(), '.config', 'raya', 'data', 'control-tower-node-resolutions.json'),
    antigravityBrainDirs = [
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
    ],
    persistArchivedFn = null,
    legacyArchiveMembershipsFilePath = process.env.RAYA_LEGACY_ARCHIVE_MEMBERSHIPS_PATH ||
      (stateFilePath ? path.join(path.dirname(stateFilePath), 'control-tower-legacy-archive-memberships.json') : ''),
  } = {}) {
    this.store = store
    this.registry = registry
    this.taskGraph = taskGraph
    this.broadcast = typeof broadcast === 'function' ? broadcast : () => {}
    this.geminiManualWatcher = geminiManualWatcher
    this.geminiTasksDir = geminiTasksDir
    this.stateFilePath = stateFilePath
    this.displayCloseouts = readCloseouts(stateFilePath)
    this.legacyOwnerDeliveries = readLegacyOwnerDeliveries(stateFilePath)
    this.legacyStaticReviewDisplays = readLegacyStaticReviewDisplays(stateFilePath)
    this.legacyArchiveMembershipsFilePath = legacyArchiveMembershipsFilePath
    this.qaNodesFilePath = qaNodesFilePath
    this.nodeResolutionsFilePath = nodeResolutionsFilePath
    this.antigravityBrainDirs = Array.isArray(antigravityBrainDirs) ? antigravityBrainDirs.filter(Boolean) : []
    this.persistArchivedFn = typeof persistArchivedFn === 'function' ? persistArchivedFn : null
    this.archivedIds = new Set()
    this.nodeResolutions = new Map()
    this._watcher = null
    this._qaWatcher = null
    this._debounceTimer = null
    this._loadArchived()
    this._loadNodeResolutions()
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
          issuer TEXT DEFAULT '',
          issuer_source TEXT DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ct_rg_ws_conv ON ct_receipt_groups(workspace_id, conversation_id);
        CREATE INDEX IF NOT EXISTS idx_ct_rg_parent ON ct_receipt_groups(parent_run_id);
      `)
      const cols = this.store.db.prepare('PRAGMA table_info(ct_receipt_groups)').all() || []
      const colNames = new Set(cols.map((c) => c.name))
      if (!colNames.has('issuer')) {
        this.store.db.exec("ALTER TABLE ct_receipt_groups ADD COLUMN issuer TEXT DEFAULT ''")
      }
      if (!colNames.has('issuer_source')) {
        this.store.db.exec("ALTER TABLE ct_receipt_groups ADD COLUMN issuer_source TEXT DEFAULT ''")
      }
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
    issuer = '',
    issuerSource = '',
  } = {}) {
    const tid = String(taskId || '').trim()
    const wsId = String(workspaceId || '').trim()
    if (!tid || !wsId || !this.store?.db) return null
    this._ensureReceiptGroupsTable()
    const now = new Date().toISOString()
    const resolvedIssuer = normalizeIssuer(issuer)
    const resolvedIssuerSource = normalizeIssuerSource(issuerSource, resolvedIssuer)
    const record = {
      taskId: tid,
      runId: String(runId || '').trim(),
      workspaceId: wsId,
      parentRunId: String(parentRunId || '').trim(),
      parentTaskId: String(parentTaskId || '').trim(),
      conversationId: String(conversationId || '').trim(),
      issuer: resolvedIssuer,
      issuerSource: resolvedIssuerSource,
      createdAt: now,
    }
    const writeGroup = () => {
      if (record.runId && this.taskGraph?.db===this.store.db) {
        const identity=this.taskGraph.getA03Identity?.({workspaceId:wsId,runId:record.runId})
        // An old request replay cannot replace today's grouping with a superseded run.
        if (identity && identity.identityEvidence!=='legacy_unverified' &&
            (!identity.current||identity.logicalTaskId!==tid)) return null
      }
      const result = this.store.db
        .prepare(
          `INSERT INTO ct_receipt_groups (
            task_id, run_id, workspace_id, parent_run_id, parent_task_id, conversation_id, issuer, issuer_source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET
            run_id = CASE WHEN excluded.run_id != '' THEN excluded.run_id ELSE ct_receipt_groups.run_id END,
            workspace_id = CASE WHEN excluded.workspace_id != '' THEN excluded.workspace_id ELSE ct_receipt_groups.workspace_id END,
            parent_run_id = CASE WHEN ct_receipt_groups.parent_run_id != '' THEN ct_receipt_groups.parent_run_id ELSE excluded.parent_run_id END,
            parent_task_id = CASE WHEN ct_receipt_groups.parent_task_id != '' THEN ct_receipt_groups.parent_task_id ELSE excluded.parent_task_id END,
            conversation_id = CASE WHEN ct_receipt_groups.conversation_id != '' THEN ct_receipt_groups.conversation_id ELSE excluded.conversation_id END,
            issuer = CASE WHEN ct_receipt_groups.issuer != '' THEN ct_receipt_groups.issuer ELSE excluded.issuer END,
            issuer_source = CASE WHEN ct_receipt_groups.issuer_source != '' THEN ct_receipt_groups.issuer_source ELSE excluded.issuer_source END
          WHERE ct_receipt_groups.workspace_id=excluded.workspace_id`,
        )
        .run(
          record.taskId,
          record.runId,
          record.workspaceId,
          record.parentRunId,
          record.parentTaskId,
          record.conversationId,
          record.issuer,
          record.issuerSource,
          record.createdAt,
        )
      if (!result.changes) return null
      if (record.runId && this.taskGraph?.db===this.store.db) this.taskGraph.bindA03DispatchGroup?.(record.workspaceId,record.runId,record.taskId)
      return record
    }
    try {
      return this.taskGraph?.db===this.store.db && typeof this.taskGraph?._inTransaction==='function'
        ? this.taskGraph._inTransaction(writeGroup) : writeGroup()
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
      return { parentRunId: pRunId, parentTaskId: pTaskId, conversationId: convId, issuer: '', issuerSource: '', matched: false }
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
            issuer: normalizeIssuer(meta?.issuer || ''),
            issuerSource: meta?.issuer_source || '',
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
            issuer: normalizeIssuer(groupRow.issuer || ''),
            issuerSource: groupRow.issuer_source || '',
            matched: true,
          }
        }
        if (pRunId.startsWith('ext-gemini-') || pRunId.startsWith('ext-group-')) {
          return { parentRunId: pRunId, parentTaskId: pTaskId, conversationId: convId, issuer: '', issuerSource: '', matched: true }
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
            issuer: normalizeIssuer(meta?.issuer || ''),
            issuerSource: meta?.issuer_source || '',
            matched: true,
          }
        }
      }
    }

    if (convId && !convId.includes('sidebar.conversation.')) {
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
          issuer: normalizeIssuer(row.issuer || ''),
          issuerSource: row.issuer_source || '',
          matched: true,
        }
      }
    }

    return { parentRunId: pRunId, parentTaskId: pTaskId, conversationId: convId, issuer: '', issuerSource: '', matched: false }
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
    const parsed = readProjectionJson(this.stateFilePath)
    const list = Array.isArray(parsed) ? parsed : parsed?.archivedIds
    this.archivedIds = new Set(
      Array.isArray(list) ? list.map((id) => String(id ?? '').trim()).filter(Boolean) : [],
    )
    this.nativeArchiveGroups = new Map()
    this.localReadArchives = Array.isArray(parsed?.localReadArchives)
      ? parsed.localReadArchives.filter(x => x?.source === 'local_desktop_archive_action' &&
          typeof x.runId === 'string' && typeof x.workspaceId === 'string' && typeof x.at === 'string' &&
          Array.isArray(x.reviewEventIds) && x.reviewEventIds.length > 0 &&
          x.reviewEventIds.every(id => typeof id === 'string'))
      : []

    const add = (entries, archivedOnly = false) => {
      if (!entries || typeof entries !== 'object') return
      for (const [id, entry] of Object.entries(entries)) {
        const identity = archiveGroupIdentity(id)
        if (!identity || !entry || entry.workspaceId !== identity.workspaceId) continue
        if (this.nativeArchiveGroups.has(id) || (archivedOnly && !this.archivedIds.has(id))) continue
        if (!Array.isArray(entry.nativeTaskIds)) continue
        const nativeTaskIds = [...new Set(
          entry.nativeTaskIds.filter((value) => typeof value === 'string' && /^[A-Za-z0-9._-]+$/.test(value)),
        )]
        this.nativeArchiveGroups.set(id, { workspaceId: identity.workspaceId, nativeTaskIds })
      }
    }

    add(parsed?.nativeGroups)
    const observed = readProjectionJson(this.legacyArchiveMembershipsFilePath)
    if (observed?.version === 1) add(observed.groups, true)
  }

  _archiveGroupsForMutation(runId) {
    const current = this.nativeArchiveGroups
    const identity = archiveGroupIdentity(runId)
    if (!identity || current.has(runId)) return current
    const run = this._collectAllRuns().allRuns.find((item) => item.id === runId)
    if (!Array.isArray(run?.nativeTaskIds)) return current
    const next = new Map(current)
    next.set(runId, { workspaceId: identity.workspaceId, nativeTaskIds: [...run.nativeTaskIds] })
    return next
  }

  _writeArchivedAtomic(nextArchivedIds, { operation = 'save', runId = '', nativeGroups = this.nativeArchiveGroups, localReadArchives = this.localReadArchives } = {}) {
    if (!this.stateFilePath) return
    const nextList = [...nextArchivedIds]
    const payload = {
      archivedIds: nextList,
      ...(nativeGroups.size ? { nativeGroups: Object.fromEntries(nativeGroups) } : {}),
      ...(localReadArchives.length ? { localReadArchives } : {}),
      updatedAt: new Date().toISOString(),
    }
    const defaultPersist = () => {
      const dir = path.dirname(this.stateFilePath)
      fs.mkdirSync(dir, { recursive: true })
      const tmpFile = path.join(
        dir,
        `.${path.basename(this.stateFilePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
      )
      try {
        fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8')
        fs.renameSync(tmpFile, this.stateFilePath)
      } catch (err) {
        try {
          if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
        } catch {
          // ignore tmp cleanup failure
        }
        throw err
      }
    }
    if (typeof this.persistArchivedFn === 'function') {
      this.persistArchivedFn({
        stateFilePath: this.stateFilePath,
        nextArchivedIds: nextList,
        payload,
        operation,
        runId,
        defaultPersist,
      })
      return
    }
    defaultPersist()
  }

  _saveArchived() {
    this._writeArchivedAtomic(this.archivedIds, { operation: 'save' })
  }

  readAndArchiveLocalReceipt(runId, { localDesktopArchive = false } = {}) {
    const id = String(runId || '').trim()
    // Existing signed/protected records never enter this route.
    if (this.receiptFlowJournal?.tracks(id) !== false)
      return {ok:false,code:'FLOW_ARCHIVE_AUTHORITY_REQUIRED',error:'该票保留原有归档保护'}
    if (!localDesktopArchive)
      return {ok:false,code:'LOCAL_RECEIPT_DESKTOP_REQUIRED',error:'请在本机 Raya 桌面从原票归档'}
    if (!this.stateFilePath || !this.localReceiptV2?.root(id))
      return {ok:false,code:'LOCAL_RECEIPT_NOT_AVAILABLE',error:'该票不使用本机普通归档'}
    const item = this._collectAllRuns().allRuns.find(r => r.id === id)
    if (item?.archived && item.receiptFlow?.readState === 'read' && item.localReadArchive)
      return {ok:true,runId:id,archived:true,readConfirmed:true,idempotent:true}
    const f = item?.receiptFlow, owner=f?.ownerAcceptance
    const isLegacyAccepted = f?.headerPhase==='legacy_accepted' && f?.legacyReview?.state==='accepted' && Boolean(f.legacyReview?.actor) && !owner && item?.accepted===true && Array.isArray(f.nodes) && f.nodes.some(n=>n.phase==='delivered_pending_review'&&n.disposition==='legacy_accepted') && !f.nodes.some(n=>n.phase==='review_static_only'||n.phase==='review_returned')
    const failedNodes = Array.isArray(f?.nodes) ? f.nodes.filter(n => n?.phase === 'execution_failed') : []
    const isDisposedFailureOnly = !owner && !isLegacyAccepted &&
      f?.required?.total === 0 && f?.required?.open === 0 &&
      f?.currentIncidentCount === 0 &&
      (!Array.isArray(f?.activeApprovals) || f.activeApprovals.length === 0) &&
      failedNodes.length > 0 &&
      failedNodes.every(n => n.resolvedStatus === 'ignored' || n.resolvedStatus === 'healed') &&
      !f.nodes.some(n => n?.stillDeveloping === true || n?.phase === 'delivered_pending_review' || n?.phase === 'review_static_only' || n?.phase === 'review_returned')
    const verdictIds=owner?[owner.eventId]:isLegacyAccepted?[`legacy-accepted:${id}:${f.legacyReview.actor}`]:isDisposedFailureOnly?failedNodes.map(n=>'disposed-failure:'+n.eventId):f?.technicalCloseout?.sourceEventIds
    const complete=owner || isLegacyAccepted || isDisposedFailureOnly || (f?.headerPhase==='technical_complete' && f.required?.total>0 &&
      f.required.open===0 && f.required.passed===f.required.total && verdictIds?.length===f.required.total)
    if (!item || item.archived || item.supersededByRunId || f?.entryMode !== 'local-receipt-v2' ||
        f?.bindingState !== 'local' || f.scope?.rootRunId !== id || f.scope.workspaceId !== item.workspaceId ||
        !complete || f.currentIncidentCount !== 0 ||
        !Array.isArray(verdictIds) ||
        new Set(verdictIds).size !== verdictIds.length)
      return {ok:false,code:'LOCAL_RECEIPT_REVIEW_REQUIRED',error:'还没有当前版本的完整验收通过记录'}
    const read = {runId:id,workspaceId:item.workspaceId,at:new Date().toISOString(),
      source:'local_desktop_archive_action',reviewEventIds:[...verdictIds],
      ...(owner?{acceptanceKind:'owner-business',acceptanceEventId:owner.eventId}:{}),
      ...(isDisposedFailureOnly?{archiveKind:'disposed-failure-only'}:{})}
    const nextAudit = [...this.localReadArchives,read]
    const nextIds = new Set(this.archivedIds)
    nextIds.add(id)
    const nativeGroups = this._archiveGroupsForMutation(id)
    try {
      this._writeArchivedAtomic(nextIds, {operation:'read-and-archive',runId:id,nativeGroups,localReadArchives:nextAudit})
    } catch {
      return {ok:false,code:'archive_persist_failed',error:'查阅和归档均未保存'}
    }
    this.localReadArchives=nextAudit
    this.archivedIds=nextIds
    this.nativeArchiveGroups=nativeGroups
    return {ok:true,runId:id,archived:true,readConfirmed:true}
  }

  tearRun(runId) {
    const id = String(runId || '').trim()
    if (this.receiptFlowJournal?.tracks(id)) return {ok:false,code:'FLOW_ARCHIVE_AUTHORITY_REQUIRED',error:'FLOW_ARCHIVE_AUTHORITY_REQUIRED'}
    if (this.localReceiptV2?.root(id))
      return {ok:false,code:'LOCAL_RECEIPT_READ_ARCHIVE_REQUIRED',error:'本机普通票请在验收通过后，从原票撕下归档'}
    if (!id) {
      return { ok: false, error: 'missing_run_id', archivedCount: this.archivedIds.size }
    }
    const nextArchivedIds = new Set(this.archivedIds)
    nextArchivedIds.add(id)
    const nativeGroups = this._archiveGroupsForMutation(id)
    try {
      this._writeArchivedAtomic(nextArchivedIds, { operation: 'tear', runId: id, nativeGroups })
    } catch (err) {
      return {
        ok: false,
        code: 'archive_persist_failed',
        error: String((err && err.message) || err || 'archive_persist_failed'),
        runId: id,
        archived: this.archivedIds.has(id),
        archivedCount: this.archivedIds.size,
      }
    }
    this.archivedIds = nextArchivedIds
    this.nativeArchiveGroups = nativeGroups
    return {
      ok: true,
      runId: id,
      archived: true,
      archivedCount: this.archivedIds.size,
    }
  }

  restoreRun(runId) {
    const id = String(runId || '').trim()
    if (this.receiptFlowJournal?.tracks(id)) return {ok:false,code:'FLOW_ARCHIVE_AUTHORITY_REQUIRED',error:'FLOW_ARCHIVE_AUTHORITY_REQUIRED'}
    if (!id) {
      return { ok: false, error: 'missing_run_id', archivedCount: this.archivedIds.size }
    }
    const nextArchivedIds = new Set(this.archivedIds)
    nextArchivedIds.delete(id)
    const nativeGroups = this._archiveGroupsForMutation(id)
    try {
      this._writeArchivedAtomic(nextArchivedIds, { operation: 'restore', runId: id, nativeGroups })
    } catch (err) {
      return {
        ok: false,
        code: 'archive_persist_failed',
        error: String((err && err.message) || err || 'archive_persist_failed'),
        runId: id,
        archived: this.archivedIds.has(id),
        archivedCount: this.archivedIds.size,
      }
    }
    this.archivedIds = nextArchivedIds
    this.nativeArchiveGroups = nativeGroups
    return {
      ok: true,
      runId: id,
      archived: false,
      archivedCount: this.archivedIds.size,
    }
  }

  _loadNodeResolutions() {
    this.nodeResolutions = new Map()
    if (!this.nodeResolutionsFilePath) return
    try {
      if (!fs.existsSync(this.nodeResolutionsFilePath)) return
      const raw = fs.readFileSync(this.nodeResolutionsFilePath, 'utf8')
      const parsed = JSON.parse(raw)
      const mapObj = parsed && typeof parsed === 'object' && parsed.resolutions && typeof parsed.resolutions === 'object'
        ? parsed.resolutions
        : parsed && typeof parsed === 'object'
          ? parsed
          : {}
      for (const [k, v] of Object.entries(mapObj)) {
        if (!k || !v || typeof v !== 'object') continue
        const st = String(v.status || '').trim().toLowerCase()
        if (st !== 'healed' && st !== 'ignored') continue
        this.nodeResolutions.set(String(k), {
          runId: String(v.runId || '').trim(),
          nodeId: String(v.nodeId || '').trim(),
          status: st,
          reason: String(v.reason || '').trim(),
          resolvedAt: String(v.resolvedAt || '').trim(),
        })
      }
    } catch {
      // Ignore corrupt or missing node resolutions file
    }
  }

  _saveNodeResolutions() {
    if (!this.nodeResolutionsFilePath) return
    const dir = path.dirname(this.nodeResolutionsFilePath)
    fs.mkdirSync(dir, { recursive: true })
    const payload = {
      resolutions: Object.fromEntries(this.nodeResolutions.entries()),
      updatedAt: new Date().toISOString(),
    }
    fs.writeFileSync(this.nodeResolutionsFilePath, JSON.stringify(payload, null, 2), 'utf8')
  }

  _getNodeResolution(runId, nodeId) {
    const rid = String(runId || '').trim()
    const nid = String(nodeId || '').trim()
    if (!nid) return null
    if (rid && this.nodeResolutions.has(`${rid}::${nid}`)) {
      return this.nodeResolutions.get(`${rid}::${nid}`)
    }
    if (this.nodeResolutions.has(`*::${nid}`)) {
      return this.nodeResolutions.get(`*::${nid}`)
    }
    return null
  }

  resolveNode({ runId = '', nodeId = '', resolution = '', reason = '' } = {}) {
    const rid = String(runId || '').trim()
    if (this.receiptFlowJournal?.tracks(rid)) return {ok:false,code:'FLOW_INCIDENT_WITNESS_REQUIRED',error:'FLOW_INCIDENT_WITNESS_REQUIRED'}
    const nid = String(nodeId || '').trim()
    const res = String(resolution || '').trim().toLowerCase()
    const rsn = String(reason || '').trim()
    if (!nid) {
      return { ok: false, error: 'missing_node_id', count: this.nodeResolutions.size }
    }
    if (!['healed', 'ignored', 'clear'].includes(res)) {
      return { ok: false, error: 'invalid_resolution', count: this.nodeResolutions.size }
    }
    const key = `${rid || '*'}::${nid}`
    if (res === 'clear') {
      this.nodeResolutions.delete(key)
      if (rid) this.nodeResolutions.delete(`*::${nid}`)
      this._saveNodeResolutions()
      return {
        ok: true,
        runId: rid,
        nodeId: nid,
        resolution: 'clear',
        cleared: true,
        count: this.nodeResolutions.size,
      }
    }
    const entry = {
      runId: rid,
      nodeId: nid,
      status: res,
      reason: rsn || (res === 'healed' ? '已确认自修复' : '已忽略（无关紧要）'),
      resolvedAt: new Date().toISOString(),
    }
    this.nodeResolutions.set(key, entry)
    this._saveNodeResolutions()
    return {
      ok: true,
      runId: rid,
      nodeId: nid,
      resolution: res,
      reason: entry.reason,
      resolvedAt: entry.resolvedAt,
      count: this.nodeResolutions.size,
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
            try { this.onReceiptFlowManifest?.(filename) } catch { /* no positive receipt on unavailable evidence */ }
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
    originAgent = UNKNOWN_ISSUER_LABEL,
    reviewer = '',
    reviewerSource = '',
    fallbackTime = '',
    accepted = false,
    externalSid = null,
    workspacePath = null,
  } = {}) {
    const resolvedReviewer = normalizeReviewer(reviewer)
    if (!accepted || !resolvedReviewer || !Array.isArray(nodes) || nodes.length === 0) return nodes
    for (const n of nodes) {
      if (n && n.stepType === 'merge' && normalizeReviewer(n.reviewer || n.agent) !== resolvedReviewer) {
        n.stepType = 'branch'
      }
    }
    const hasReviewerMerge = nodes.some(
      (n) => n && n.stepType === 'merge' && normalizeReviewer(n.reviewer || n.agent) === resolvedReviewer,
    )
    if (hasReviewerMerge) return nodes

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
      agent: resolvedReviewer,
      reviewer: resolvedReviewer,
      reviewerSource: reviewerSource || '',
      status: hasAnyErr ? 'warn' : 'done',
      ...reviewFields('accepted'),
      title: '验收通过 · 合拢交付',
      summary: `由 ${resolvedReviewer} 验收通过并合拢交付，共 ${branchNodes.length} 个协同节点`,
      files: aggregatedFiles,
      time: latestBranchTime,
      errorReason: null,
      approvalId: null,
      externalSid: null,
      jumpLabel: '',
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
      .map((n) => {
        const mapped = {
          ...n,
          jumpLabel: (n.stepType === 'merge' || n.stepType === 'review') ? '' : (n.jumpLabel || computeJumpLabel(n.agent, n.externalSid)),
        }
        const manualRes = this._getNodeResolution(raw.id, mapped.id)
        if (manualRes && (manualRes.status === 'healed' || manualRes.status === 'ignored')) {
          mapped.resolvedStatus = manualRes.status
          mapped.resolvedReason = manualRes.reason || ''
          mapped.resolvedAt = manualRes.resolvedAt || ''
        } else {
          delete mapped.resolvedStatus
          delete mapped.resolvedReason
          delete mapped.resolvedAt
        }
        return mapped
      })

    const branchNodes = nodes.filter((n) => n.stepType !== 'origin' && n.stepType !== 'merge')
    let unresolvedErrorCount = 0
    for (let i = 0; i < branchNodes.length; i++) {
      const n = branchNodes[i]
      if (n.status !== 'failed') continue
      delete n.recoveredBy
      delete n.recoveredAt
      delete n.recoveryNote
      if (n.resolvedStatus === 'healed' || n.resolvedStatus === 'ignored') {
        n.recovered = false
        continue
      }
      const recoveryNode = branchNodes.slice(i + 1).find(
        (later) =>
          later.status === 'done' && later.stepType==='branch' &&
          normalizeAgentName(later.agent) === normalizeAgentName(n.agent) &&
          // Two simultaneous branches often share an executor. A new start,
          // QA or another job completing does not resolve the failed attempt.
          ((n.taskId && later.taskId===n.taskId && later.runId && later.runId!==n.runId &&
            later.eventType==='delivered') ||
           (later.retryOfNativeTaskId && n.id==='ext-gemini-'+later.retryOfNativeTaskId+':gemini' &&
            later.id!==n.id && toTimestamp(later.time)>toTimestamp(n.time)))
      )
      if (recoveryNode) {
        n.recovered = true
        n.recoveredAt = recoveryNode.time
        n.recoveredBy = recoveryNode.agent
        n.recoveryNote = '已由后续节点自动恢复'
      } else {
        n.recovered = false
        unresolvedErrorCount += 1
      }
    }
    const approvalCount = nodes.filter((n) => n.status === 'pending_approval').length
    const runningCount = branchNodes.filter((n) => n.status === 'running').length
    const totalBranchCount = branchNodes.length
    const completedBranchCount = branchNodes.filter(
      (n) =>
        n.status === 'done' ||
        (n.status === 'failed' && (n.recovered || n.resolvedStatus === 'healed' || n.resolvedStatus === 'ignored'))
    ).length

    for (const n of nodes) {
      if (n.stepType !== 'merge') continue
      if (unresolvedErrorCount > 0) {
        n.status = 'warn'
        delete n.reviewStatus
        delete n.reviewStatusLabel
        n.title = `指挥官待决 · 尚有 ${unresolvedErrorCount} 处报错待处置`
        n.summary = `共 ${totalBranchCount} 个分支（已闭环 ${completedBranchCount}/${totalBranchCount}），尚有 ${unresolvedErrorCount} 处报错待处置`
      } else if (runningCount === 0 && approvalCount === 0) {
        n.status = 'done'
        if (!n.title || n.title.startsWith('指挥官待决') || n.title.startsWith('待决')) {
          n.title = '验收通过 · 合拢交付'
        }
      }
    }

    const archived = this.archivedIds.has(raw.id)
    const needsReview = Boolean(raw.needsReview)
    const supersededByRunId = raw.supersededByRunId || null
    const awaitingReviewerSignature =
      Boolean(raw.awaitingReviewerSignature) &&
      !supersededByRunId &&
      unresolvedErrorCount === 0 &&
      !needsReview &&
      approvalCount === 0 &&
      runningCount === 0
    const accepted =
      Boolean(raw.accepted) &&
      !awaitingReviewerSignature &&
      !supersededByRunId &&
      unresolvedErrorCount === 0 &&
      !needsReview &&
      approvalCount === 0 &&
      runningCount === 0

    const acceptedCloseNode = [...nodes].reverse().find(
      (n) => (n.stepType === 'merge' || n.stepType === 'review') && n.reviewStatus === 'accepted'
    )
    const resolvedReviewer = accepted
      ? (normalizeReviewer(raw.reviewer) || normalizeReviewer(acceptedCloseNode?.reviewer || acceptedCloseNode?.agent || ''))
      : ''
    const reviewerSource = resolvedReviewer
      ? String(raw.reviewerSource || acceptedCloseNode?.reviewerSource || '').trim()
      : ''

    let priority = 'P1'
    let tone = 'ok'
    let headTone = 'review'
    let statusLabel = archived ? '未验收 · 已归档' : '待验收'

    if (supersededByRunId) {
      priority = 'P1'
      tone = 'ok'
      headTone = 'ok'
      statusLabel = '已被接替'
    } else if (unresolvedErrorCount > 0) {
      priority = 'P0'
      tone = 'err'
      headTone = 'err'
      statusLabel = `${unresolvedErrorCount} 报错`
    } else if (needsReview) {
      priority = 'P0'
      tone = 'warn'
      headTone = 'warn'
      statusLabel = '需复核'
    } else if (approvalCount > 0) {
      priority = 'P0'
      tone = 'warn'
      headTone = 'warn'
      statusLabel = `${approvalCount} 待审批`
    } else if (runningCount > 0 && !archived) {
      priority = 'P2'
      tone = 'run'
      headTone = 'run'
      statusLabel = `${runningCount} 进行中`
    } else if (accepted) {
      priority = 'P2'
      tone = 'ok'
      headTone = 'ok'
      statusLabel = '已验收'
    } else if (awaitingReviewerSignature) {
      priority = 'P1'
      tone = 'ok'
      headTone = 'review'
      statusLabel = archived ? '未验收 · 已归档' : '等待署名验收'
    }

    if (raw.priorityOverride) priority = raw.priorityOverride
    if (raw.toneOverride) {
      tone = raw.toneOverride
      headTone = raw.headToneOverride || raw.toneOverride
    }
    if (raw.statusLabelOverride) statusLabel = raw.statusLabelOverride

    const latestNonOrigin = [...nodes].reverse().find((n) => n.stepType !== 'origin') || nodes[nodes.length - 1]
    const summary = truncateText(
      raw.summary ||
        latestNonOrigin?.errorReason ||
        latestNonOrigin?.summary ||
        latestNonOrigin?.title ||
        raw.title,
      120
    )

    const resolvedIssuer =
      raw.issuer !== undefined
        ? normalizeIssuer(raw.issuer)
        : normalizeIssuer(raw.chiefAgent === UNKNOWN_ISSUER_LABEL ? '' : raw.chiefAgent)
    const issuerLabel = resolvedIssuer || UNKNOWN_ISSUER_LABEL
    const issuerSource = raw.issuerSource
      ? String(raw.issuerSource).trim()
      : resolvedIssuer
        ? 'explicit-dispatch'
        : 'legacy-unrecorded'
    const resolvedChiefAgent = raw.chiefAgent
      ? normalizeAgentName(raw.chiefAgent)
      : issuerLabel

    const detectedFollowup = detectFollowupIssuer(nodes, resolvedIssuer)
    const followupIssuer = raw.followupIssuer !== undefined
      ? normalizeIssuer(raw.followupIssuer)
      : detectedFollowup.followupIssuer
    const followupIssuerLabel = followupIssuer && followupIssuer !== resolvedIssuer ? followupIssuer : ''
    const followupIssuerSource = followupIssuerLabel
      ? String(raw.followupIssuerSource || detectedFollowup.followupIssuerSource || '').trim()
      : ''

    return {
      id: raw.id,
      code: raw.code || makeShortCode(raw.id),
      workspaceId: raw.workspaceId,
      workspaceName: raw.workspaceName,
      title: raw.title,
      chiefAgent: resolvedChiefAgent,
      issuer: resolvedIssuer,
      issuerLabel,
      issuerSource,
      followupIssuer: followupIssuerLabel,
      followupIssuerLabel,
      followupIssuerSource,
      reviewer: resolvedReviewer,
      reviewerLabel: resolvedReviewer || '',
      reviewerSource,
      awaitingReviewerSignature,
      source: raw.source || null,
      priority,
      tone,
      headTone,
      statusLabel,
      unresolvedErrorCount,
      completedBranchCount,
      totalBranchCount,
      summary,
      archived,
      accepted,
      writeHolder: raw.writeHolder ?? null,
      taskId: raw.taskId ?? null,
      parentRunId: raw.parentRunId || null,
      conversationId: raw.conversationId || '',
      supersededByRunId,
      decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
      outputVersion: raw.outputVersion || '',
      needsReview,
      ...(Array.isArray(raw.nativeTaskIds) ? { nativeTaskIds: raw.nativeTaskIds } : {}),
      ...(Array.isArray(raw.missingNativeTaskIds) ? { missingNativeTaskIds: raw.missingNativeTaskIds } : {}),
      ...(raw.nativeParentTaskId ? { nativeParentTaskId: raw.nativeParentTaskId } : {}),
      ...(raw.isNativeContinuation ? { isNativeContinuation: true } : {}),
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

      const runAccepted =
        String(r.status || '').toLowerCase() === 'accepted' ||
        (tasks.length > 0 && tasks.every((t) => String(t.status || '').toLowerCase() === 'accepted'))

      const rootIssuer = normalizeIssuer(rootSession?.agent || '')
      const orchReviewer = runAccepted ? normalizeReviewer(rootIssuer || chiefAgent) : ''
      runs.push(
        this._finalizeRun({
          id: String(r.id),
          workspaceId: String(ws.id),
          workspaceName: ws.name,
          title: r.title || '未命名协作任务',
          chiefAgent,
          issuer: rootIssuer,
          issuerSource: rootIssuer ? 'orch-root-session' : 'legacy-unrecorded',
          reviewer: orchReviewer,
          reviewerSource: orchReviewer ? 'orch-root-session' : '',
          writeHolder: this._getWriteHolder(ws.id),
          accepted: runAccepted,
          createdAt,
          updatedAt: latestTime,
          nodes,
        })
      )
    }

    return { runs, coveredTaskIds, quietCronCount }
  }

  _collectSourceBRuns(workspaces, coveredTaskIds, attemptIndex = null) {
    const runs = []
    const claimedByRunId = new Map()
    const claimedConvIds = new Set()
    let quietCronCount = 0

    const frozenGroups = new Map(this.nativeArchiveGroups)
    // Keep legacy identities addressable even when no historic membership could be verified.
    for (const id of this.archivedIds) {
      const identity = archiveGroupIdentity(id)
      if (identity && !frozenGroups.has(id)) {
        frozenGroups.set(id, { workspaceId: identity.workspaceId, nativeTaskIds: [] })
      }
    }
    const frozenIdByMember = new Map()
    const frozenTaskIds = new Set()
    for (const [id, group] of frozenGroups) {
      for (const taskId of group.nativeTaskIds) {
        const key = `${group.workspaceId}::${taskId}`
        if (!frozenIdByMember.has(key)) frozenIdByMember.set(key, id)
        frozenTaskIds.add(taskId)
      }
    }

    let entries = []
    try {
      if (this.geminiTasksDir && fs.existsSync(this.geminiTasksDir)) {
        entries = fs.readdirSync(this.geminiTasksDir)
          .filter((name) => name.endsWith('.json'))
          .map((name) => {
            const fullPath = path.join(this.geminiTasksDir, name)
            try {
              return { name, fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs }
            } catch {
              return null
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
          .filter(({ name }, index) => {
            // Normal view is bounded; retain explicitly frozen historical members outside that window.
            const stem = path.basename(name, '.json')
            return index < 60 || frozenTaskIds.has(stem) || frozenTaskIds.has(stem.replace(/-\d+$/, ''))
          })
      }
    } catch {
      // Existing archive identities can still be projected with missing-evidence placeholders.
    }

    const parsedItems = []
    const seenMembers = new Set()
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
      const memberKey = `${ws.id}::${taskId}`
      if (seenMembers.has(memberKey)) continue
      seenMembers.add(memberKey)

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

      // Preserve the expected protocol path as an identity key, but never present it as a delivery.
      const resultPath = data.result_path || data.resultPath || ''
      const actualArtifact = realWorkspaceArtifact(ws.path, resultPath)
      const files = actualArtifact ? [String(resultPath)] : []

      let deliverySummary = ''
      let errorReason = null
      if (status === 'done') {
        deliverySummary =
          truncateText(data.summary, 140) ||
          extractSummaryFromResultPath(actualArtifact) ||
          (resultPath ? 'Gemini 已回报结束，未核实交付内容' : 'Gemini 已回报结束')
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
      const explicitIssuer = normalizeIssuer(data.issuer || data.origin_agent || data.originAgent || '')
      const explicitIssuerSource = normalizeIssuerSource(
        data.issuer_source || data.issuerSource || '',
        explicitIssuer,
      )
      const declaredOriginConversation = String(
        data.conversation_id ||
          data.conversationId ||
          data.parent_conv_id ||
          data.parentConvId ||
          data.origin_conv_id ||
          data.originConvId ||
          data.ag_conversation_id ||
          '',
      ).trim()
      const explicitParentConv = declaredOriginConversation.includes('sidebar.conversation.') ||
        declaredOriginConversation === externalSid ? '' : declaredOriginConversation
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

      const initialIssuer = explicitIssuer || (explicitParentConv ? 'Antigravity' : '')
      const initialIssuerSource = explicitIssuer
        ? explicitIssuerSource
        : explicitParentConv
          ? 'antigravity-origin'
          : 'legacy-unrecorded'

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
        briefSrc: String(data.brief_src || data.briefSrc || '').trim(),
        briefPath: String(data.brief_path || data.briefPath || '').trim(),
        resultPath: String(resultPath || '').trim(),
        explicitRunId: String(data.ct_run_id || data.raya_run_id || '').trim(),
        rayaRunId: String(data.raya_run_id || '').trim(),
        failedFollowupSid: rawStatus==='failed' && !externalSid && !declaredOriginConversation &&
          !data.brief_src && !data.briefSrc && !data.brief_path && !data.briefPath && !resultPath &&
          !data.ct_run_id && !data.raya_run_id && data.created_at && data.updated_at &&
          String(data.prompt||'').startsWith('【追问】沿用本对话上下文，读 .gemini-task/'+taskId+'/brief.md 照做（工作目录 '+dirPath+'），把本次追问的结果分批写进新的 .gemini-task/'+taskId+'/result.md，') &&
          /^原会话 (sidebar\.conversation\.c_[a-zA-Z0-9_-]+) 未找到或不可用，无法追问，请改用新派$/.exec(data.error)?.[1],
        explicitParentRunId: String(data.parent_run_id || data.parentRunId || '').trim(),
        retryOfNativeTaskId: String(data.retry_of_task_id || '').trim(),
        explicitParentTaskId: String(data.parent_task_id || data.parentTaskId || '').trim(),
        parentConversationId: explicitParentConv,
        issuer: initialIssuer,
        issuerSource: initialIssuerSource,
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
          if (!it.issuer) {
            it.issuer = 'Antigravity'
            it.issuerSource = 'antigravity-transcript'
          }
        }
      }
    }

    const qaNodes = this._readQaNodes()
    const qaNodesFor = (runId, workspaceId, nativeTaskIds, legacyFrozen = false) => {
      return qaNodes.filter((qa) => {
        if (String(qa.workspaceId || '') !== String(workspaceId)) return false
        const exactRunId = String(qa.runId || '').trim()
        const exactTaskId = String(qa.nativeTaskId || '').trim()
        if (exactRunId || exactTaskId) {
          return (!exactRunId || exactRunId === runId) && (!exactTaskId || nativeTaskIds.includes(exactTaskId))
        }
        // Preserve only the old QA-to-group linkage when that exact historic group is documented.
        return legacyFrozen && runId === `ext-group-${workspaceId}-${qa.dateKey}-${qa.themeKey}`
      })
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

    // 进入 Source B 分桶之前，先按精确证据（不可变逐次关联键 > 同工作区唯一历史路径证据）认领归属到 TaskGraph ct_run
    const unownedItems = []
    for (const item of parsedItems) {
      if (frozenIdByMember.has(`${item.ws.id}::${item.taskId}`)) {
        unownedItems.push(item)
        continue
      }
      const match = this._matchSourceBToTaskGraphAttempt(item, attemptIndex)
      if (match) {
        const list = claimedByRunId.get(match.runId) || []
        list.push({ item, match })
        claimedByRunId.set(match.runId, list)
        if (item.externalSid) claimedConvIds.add(String(item.externalSid).trim())
      } else {
        unownedItems.push(item)
      }
    }

    // A frozen archive wins over display attribution; no member outside the recorded set
    // may enter it. For current work, only explicit main-conversation provenance can group
    // siblings. Native slot/conv, theme, and followup text are not business identity.
    const groupMap = new Map([...frozenGroups.keys()].map((id) => [`frozen::${id}`, []]))
    for (const item of unownedItems) {
      const frozenId = frozenIdByMember.get(`${item.ws.id}::${item.taskId}`)
      let groupKey = `single::${item.runId}`
      if (frozenId) {
        groupKey = `frozen::${frozenId}`
      } else if (!this.archivedIds.has(item.runId) &&
        !item.explicitRunId && !item.rayaRunId && !parseGeminiDockBriefRunKey(item.briefSrc) && !parseGeminiDockBriefRunKey(item.briefPath) &&
        !item.explicitParentRunId && !item.explicitParentTaskId && item.parentConversationId) {
        groupKey = `agconv::${item.ws.id}::${item.dateKey}::${item.parentConversationId}`
      }
      const list = groupMap.get(groupKey) || []
      list.push(item)
      groupMap.set(groupKey, list)
    }

    for (const [groupKey, items] of groupMap.entries()) {
      const frozenId = groupKey.startsWith('frozen::') ? groupKey.slice('frozen::'.length) : ''
      const frozen = frozenGroups.get(frozenId)
      const hasLegacyMembers = Boolean(frozen?.nativeTaskIds.length)
      const missingNativeTaskIds = frozen
        ? frozen.nativeTaskIds.filter((taskId) => !items.some((item) => item.taskId === taskId))
        : []
      if (items.length === 0 && frozen) {
        const ws = this._matchWorkspaceById(frozen.workspaceId, workspaces)
        const time = `${archiveGroupIdentity(frozenId).dateKey}T00:00:00.000Z`
        const summary = hasLegacyMembers ? '已确认历史成员，原始回执暂不可用' : '暂无可验证的历史成员记录'
        runs.push(this._finalizeRun({
          id: frozenId,
          workspaceId: String(ws.id),
          workspaceName: ws.name,
          title: '历史协同任务',
          summary,
          createdAt: time,
          updatedAt: time,
          statusLabelOverride: this.archivedIds.has(frozenId) ? '已归档 · 原始回执暂不可用' : '原始回执暂不可用',
          nativeTaskIds: frozen.nativeTaskIds,
          missingNativeTaskIds,
          nodes: qaNodesFor(frozenId, ws.id, frozen.nativeTaskIds, hasLegacyMembers)
            .map((qa, idx) => toQaTimelineNode(qa, idx, time, ws.path || null)),
        }))
        continue
      }

      if (items.length === 1 && !frozen) {
        const item = items[0]
        const effectiveRunId = item.runId
        let singleUpdatedAt = item.updatedAt
        const itemOriginAgent = item.issuer || UNKNOWN_ISSUER_LABEL
        const nodes = [
          {
            id: `${item.runId}:origin`,
            stepType: 'origin',
            agent: itemOriginAgent,
            status: 'done',
            time: item.createdAt,
            title: item.issuer ? '派发 Gemini 任务' : '外部 Gemini 任务',
            summary: item.issuer ? `由 ${item.issuer} 派发：${item.title}` : `来源未记录 · ${item.title}`,
            files: [],
            errorReason: null,
            approvalId: null,
            externalSid: item.issuer === 'Antigravity' ? (item.parentConversationId || null) : null,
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
            ...(item.failedFollowupSid ? { failedFollowupSid:item.failedFollowupSid } : {}),
            ...(item.status === 'done' ? reviewFields('pending') : {}),
            workspacePath: item.workspacePath,
          },
        ]

        qaNodesFor(effectiveRunId, item.ws.id, [item.taskId]).forEach((qa, idx) => {
          const qaNode = toQaTimelineNode(qa, idx, singleUpdatedAt, item.workspacePath)
          nodes.push(qaNode)
          if (toTimestamp(qaNode.time) > toTimestamp(singleUpdatedAt)) singleUpdatedAt = qaNode.time
        })

        runs.push(
          this._finalizeRun({
            id: effectiveRunId,
            workspaceId: String(item.ws.id),
            workspaceName: item.ws.name,
            title: item.title,
            chiefAgent: itemOriginAgent,
            issuer: item.issuer,
            issuerSource: item.issuerSource,
            writeHolder: this._getWriteHolder(item.ws.id),
            conversationId: item.parentConversationId || '',
            parentRunId: item.explicitParentRunId || null,
            nativeParentTaskId: item.explicitParentTaskId,
            isNativeContinuation: Boolean(item.explicitParentRunId || item.explicitParentTaskId),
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
        return toTimestamp(a.updatedAt) - toTimestamp(b.updatedAt) || a.taskId.localeCompare(b.taskId)
      })

      const first = items[0]
      const evidencedItem = items.find((it) => Boolean(it.issuer)) || null
      const groupIssuer = evidencedItem ? evidencedItem.issuer : ''
      const groupIssuerSource = evidencedItem ? evidencedItem.issuerSource : 'legacy-unrecorded'
      const groupOriginAgent = groupIssuer || UNKNOWN_ISSUER_LABEL
      const earliestCreatedAt = items.reduce(
        (min, it) => (toTimestamp(it.createdAt) < toTimestamp(min) ? it.createdAt : min),
        first.createdAt
      )
      let latestUpdatedAt = items.reduce(
        (max, it) => (toTimestamp(it.updatedAt) > toTimestamp(max) ? it.updatedAt : max),
        first.updatedAt
      )

      const bucketSlug = `ag-${String(first.parentConversationId).replace(/[^a-zA-Z0-9_-]/g, '').slice(-12)}`
      const groupId = frozenId || `ext-group-${first.ws.id}-${first.dateKey}-${bucketSlug}`
      if (!frozen && frozenGroups.has(groupId)) {
        // An old frozen ID must never acquire a new cohort, even with the same provenance.
        for (const item of items) groupMap.set(`single::${item.runId}`, [item])
        continue
      }
      const nativeTaskIds = frozen?.nativeTaskIds || items.map((item) => item.taskId)
      const groupTitle = first.theme
        ? `${first.theme.label}（${nativeTaskIds.length} 轮）`
        : `${first.title}（${nativeTaskIds.length} 轮）`

      const nodes = [
        {
          id: `${groupId}:origin`,
          stepType: 'origin',
          agent: groupOriginAgent,
          status: 'done',
          time: earliestCreatedAt,
          title: first.parentConversationId ? '同会话多分支派发起点' : '同源任务聚合起点',
          summary: frozen
            ? `历史已记录 ${nativeTaskIds.length} 条任务${missingNativeTaskIds.length ? ` · ${missingNativeTaskIds.length} 条原始回执暂不可用` : ''}`
            : `同一主会话聚合 ${items.length} 条分支任务`,
          files: [],
          errorReason: null,
          approvalId: null,
          externalSid: groupIssuer === 'Antigravity' ? (first.parentConversationId || null) : null,
          workspacePath: first.workspacePath,
        },
      ]

      for (const it of items) {
        nodes.push({
          id: `${it.runId}:gemini`,
          ...(it.retryOfNativeTaskId ? {retryOfNativeTaskId:it.retryOfNativeTaskId} : {}),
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
          ...(it.status === 'done' ? reviewFields('pending') : {}),
          workspacePath: it.workspacePath,
        })
      }

      qaNodesFor(groupId, first.ws.id, nativeTaskIds, hasLegacyMembers).forEach((qa, idx) => {
        const qaNode = toQaTimelineNode(qa, idx, latestUpdatedAt, first.workspacePath)
        nodes.push(qaNode)
        if (toTimestamp(qaNode.time) > toTimestamp(latestUpdatedAt)) latestUpdatedAt = qaNode.time
      })

      // A collection of completed native jobs is evidence of delivery, not acceptance.
      runs.push(
        this._finalizeRun({
          id: groupId,
          nativeTaskIds,
          missingNativeTaskIds,
          workspaceId: String(first.ws.id),
          workspaceName: first.ws.name,
          title: groupTitle,
          chiefAgent: groupOriginAgent,
          issuer: groupIssuer,
          issuerSource: groupIssuerSource,
          writeHolder: this._getWriteHolder(first.ws.id),
          conversationId: first.parentConversationId || '',
          createdAt: earliestCreatedAt,
          updatedAt: latestUpdatedAt,
          nodes,
        })
      )
    }

    return { runs, claimedByRunId, claimedConvIds, quietCronCount }
  }

  _buildTaskGraphNodes({ task, run, events, ws, includeOrigin = true, allowMerge = true, issuer = '' }) {
    const agentName = normalizeAgentName(run.agent || task.assignee)
    const originAgent = normalizeIssuer(issuer) || UNKNOWN_ISSUER_LABEL
    const externalSid = run.sessionRef || null
    const currentOutputVersion = String(task.outputVersion || '').trim()
    const lastReturned = events.findLastIndex(isIndependentReviewReturn)
    const lastDelivered = events.findLastIndex((ev) => ev.type === 'delivered')
    // TaskGraph revision (v1, …) and the native ACP digest identify
    // different layers. A digest can only sign this exact current output.
    const lastAccepted = events.findLastIndex(ev=>{
      if(isAcceptedEventForVersion(ev,currentOutputVersion))return true
      if(ev.type!=='accepted'||!/^v[0-9]+$/.test(currentOutputVersion)||agentName!=='DSH')return false
      const version=this.localReceiptV2?.currentAcpVersion?.(run.id,task.id)
      return !!version&&isAcceptedEventForVersion(ev,version)
    })
    const lastAcceptedEv = lastAccepted >= 0 ? events[lastAccepted] : null
    const evReviewerInfo = lastAcceptedEv ? resolveReviewerFromEvent(lastAcceptedEv) : { reviewer: '', reviewerSource: '' }
    const acceptedByPolicy = task.acceptanceMode === 'auto' && Boolean(currentOutputVersion) && lastReturned < 0
    const reviewIntent =
      task.currentRunId === run.id &&
      task.status === 'accepted' &&
      !run.supersededByRunId &&
      run.status !== 'superseded' &&
      run.status !== 'cancelled' &&
      ((lastAccepted > lastReturned && lastAccepted > lastDelivered) || acceptedByPolicy)
    const resolvedReviewer = evReviewerInfo.reviewer || (acceptedByPolicy ? normalizeReviewer(issuer) : '')
    const resolvedReviewerSource =
      evReviewerInfo.reviewerSource || (acceptedByPolicy && resolvedReviewer ? 'policy-auto-issuer' : '')
    const hasReliableReviewer = Boolean(resolvedReviewer)
    const reviewAccepted = Boolean(reviewIntent && hasReliableReviewer)
    const awaitingReviewerSignature = Boolean(reviewIntent && !hasReliableReviewer)
    const createdAt = toIsoString(run.createdAt || task.createdAt, new Date().toISOString())
    let latestTime = toIsoString(run.lastEventAt || task.updatedAt || createdAt, createdAt)
    const isRunDone = run.status === 'delivered' || run.status === 'superseded' || reviewAccepted || awaitingReviewerSignature
    const isRunBlocking = run.status === 'blocked' || run.status === 'failed'
    const nodes = []

    if (includeOrigin) {
      nodes.push({
        id: `${run.id}:origin`,
        stepType: 'origin',
        agent: originAgent,
        status: 'done',
        time: createdAt,
        title: `派发任务 · ${task.title}`,
        summary: truncateText(
          task.goal ||
            (originAgent === UNKNOWN_ISSUER_LABEL
              ? `来源未记录 · 由 ${agentName} 承接执行`
              : `由 ${originAgent} 派发，${agentName} 承接执行`),
          140,
        ),
        files: [],
        errorReason: null,
        approvalId: null,
        externalSid: null,
        taskId: task.id,
        workspacePath: ws.path || null,
      })
    }

    const isRunPendingApproval =
      run.status === 'pending_approval' ||
      run.status === 'waiting_approval' ||
      task.status === 'pending_approval' ||
      task.status === 'waiting_approval'

    if (events.length === 0) {
      const st = run.status === 'blocked' || run.status === 'failed'
        ? 'failed'
        : isRunPendingApproval
          ? 'pending_approval'
          : run.status === 'delivered' || run.status === 'superseded' || reviewAccepted || awaitingReviewerSignature
            ? 'done'
            : 'running'
      nodes.push({
        id: `${run.id}:exec`,
        stepType: st === 'failed' ? 'error' : st === 'pending_approval' ? 'approval' : 'branch',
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
        runId: run.id,
        taskId: task.id,
        outputVersion: task.outputVersion || '',
        decisions: task.decisions || [],
        ...(isRunDone ? reviewFields(reviewAccepted ? 'accepted' : awaitingReviewerSignature ? 'awaiting_signature' : 'pending') : {}),
        workspacePath: ws.path || null,
      })
    } else {
      const hasPostStart = events.some((ev) => ev.type !== 'started')
      const effectiveEvents = hasPostStart
        ? events.filter((ev) => ev.type !== 'started')
        : events
      let hasExecutorDelivery = effectiveEvents.some((ev) => ev.type === 'delivered')
      let hasPendingApproval = isRunPendingApproval
      let acceptedEventForMerge = null

      effectiveEvents.forEach((ev, idx) => {
        const isLast = idx === effectiveEvents.length - 1
        const evTime = toIsoString(ev.createdAt, latestTime)
        if (toTimestamp(evTime) > toTimestamp(latestTime)) latestTime = evTime

        if (ev.type === 'accepted') {
          if ((reviewAccepted || awaitingReviewerSignature) && ev === events[lastAccepted]) {
            acceptedEventForMerge = { ev, evTime }
          }
          if (!hasExecutorDelivery) {
            hasExecutorDelivery = true
            const execFiles = Array.isArray(ev.artifacts) && ev.artifacts.length > 0
              ? ev.artifacts
              : run.artifacts || []
            nodes.push({
              id: `ctev:${ev.eventId}:exec`,
              stepType: 'branch',
              agent: agentName,
              status: 'done',
              time: evTime,
              title: `${task.title} · 交付`,
              eventType: 'delivered',
              ...reviewFields('pending'),
              summary: truncateText(
                run.summary || ev.summary || `${agentName} 已完成交付`,
                140,
              ),
              files: execFiles,
              errorReason: null,
              approvalId: null,
              externalSid,
              runId: run.id,
              taskId: task.id,
              outputVersion: '',
              decisions: [],
              workspacePath: ws.path || null,
            })
          }
          if (awaitingReviewerSignature && ev === events[lastAccepted]) {
            nodes.push({
              id: `ctev:${ev.eventId}`,
              stepType: 'review',
              agent: UNKNOWN_ISSUER_LABEL,
              reviewer: '',
              reviewerSource: '',
              status: 'done',
              time: evTime,
              title: '等待署名验收',
              summary: truncateText(ev.summary || '已收到验收意图但缺少可靠署名验收人，请补充署名证据', 140),
              files: ev.artifacts || [],
              runId: run.id,
              taskId: task.id,
              eventType: ev.type,
              jumpLabel: '',
              ...reviewFields('awaiting_signature'),
              workspacePath: ws.path || null,
            })
            return
          }
          if (!allowMerge && reviewAccepted && ev === events[lastAccepted]) {
            nodes.push({
              id: `ctev:${ev.eventId}`,
              stepType: 'review',
              agent: resolvedReviewer,
              reviewer: resolvedReviewer,
              reviewerSource: resolvedReviewerSource,
              status: 'done',
              time: evTime,
              title: '验收通过',
              summary: truncateText(ev.summary || `由 ${resolvedReviewer} 验收通过`, 140),
              files: ev.artifacts || [],
              runId: run.id,
              taskId: task.id,
              eventType: ev.type,
              jumpLabel: '',
              ...reviewFields('accepted'),
              workspacePath: ws.path || null,
            })
          }
          return
        }

        if (isIndependentReviewReturn(ev)) {
          nodes.push({
            id: `ctev:${ev.eventId}`,
            stepType: 'review',
            agent: 'Dot',
            reviewer: 'Dot',
            reviewerSource: 'dot-qa',
            status: 'done',
            time: evTime,
            title: 'Dot 独立验收不通过',
            summary: ev.summary || ev.decisionText,
            files: ev.artifacts || [],
            runId: run.id,
            taskId: task.id,
            eventType: ev.type,
            jumpLabel: '',
            ...reviewFields('changes_requested'),
            workspacePath: ws.path || null,
          })
          return
        }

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
        } else if (ev.type === 'pending_approval' || ev.type === 'waiting_approval') {
          status = isLast && !isRunDone && !isRunBlocking ? 'pending_approval' : 'done'
          stepType = status === 'pending_approval' ? 'approval' : 'branch'
          if (status === 'pending_approval') hasPendingApproval = true
        } else if (ev.type === 'started' || ev.type === 'resumed' || ev.type === 'reopened') {
          status = isLast && !isRunDone && !isRunBlocking ? 'running' : 'done'
        }

        const summaryText =
          ev.type === 'resumed' && ev.decisionText
            ? `已恢复执行（决定：${ev.decisionText}）`
            : ev.summary || ev.decisionText || `${agentName} ${ev.type}`

        nodes.push({
          id: `ctev:${ev.eventId}`,
          stepType,
          agent: agentName,
          status,
          time: evTime,
          title: `${task.title} · ${ev.type === 'delivered' ? '交付' : ev.type}`,
          eventType: ev.type,
          ...(ev.type === 'delivered' ? reviewFields(acceptedByPolicy && reviewAccepted ? 'accepted' : awaitingReviewerSignature ? 'awaiting_signature' : 'pending') : {}),
          summary: truncateText(summaryText, 140),
          files: ev.artifacts || [],
          errorReason,
          approvalId: null,
          externalSid,
          runId: run.id,
          taskId: task.id,
          outputVersion: '',
          decisions: ev.type === 'resumed' && ev.decisionText ? [ev.decisionText] : [],
          workspacePath: ws.path || null,
        })
      })

      if (
        allowMerge &&
        reviewAccepted &&
        acceptedEventForMerge &&
        !isRunBlocking &&
        !hasPendingApproval &&
        !run.supersededByRunId &&
        !nodes.some((n) => n && n.stepType === 'merge')
      ) {
        const { ev, evTime } = acceptedEventForMerge
        const mergeFiles = []
        const addFile = (f) => {
          const s = String(f || '').trim()
          if (s && !mergeFiles.includes(s)) mergeFiles.push(s)
        }
        for (const n of nodes) {
          if (n && n.stepType !== 'origin') {
            for (const f of n.files || []) addFile(f)
          }
        }
        for (const f of run.artifacts || []) addFile(f)
        for (const f of ev.artifacts || []) addFile(f)

        const mergeSummary = `${resolvedReviewer} 验收通过${task.outputVersion ? ` (${task.outputVersion})` : ''}${ev.summary ? ` · ${ev.summary}` : ''}`
        nodes.push({
          id: `ctev:${ev.eventId}`,
          stepType: 'merge',
          agent: resolvedReviewer,
          reviewer: resolvedReviewer,
          reviewerSource: resolvedReviewerSource,
          status: 'done',
          time: evTime,
          title: '验收通过 · 合拢交付',
          summary: truncateText(mergeSummary, 140),
          files: mergeFiles,
          errorReason: null,
          approvalId: null,
          externalSid: null,
          jumpLabel: '',
          runId: run.id,
          taskId: task.id,
          eventType: ev.type,
          ...reviewFields('accepted'),
          outputVersion: task.outputVersion || '',
          decisions: [],
          workspacePath: ws.path || null,
        })
      }
    }

    return {
      nodes,
      createdAt,
      latestTime,
      agentName,
      reviewAccepted,
      awaitingReviewerSignature,
      reviewer: resolvedReviewer,
      reviewerSource: resolvedReviewerSource,
    }
  }

  _collectTaskGraphRuns(workspaces) {
    if (!this.taskGraph || typeof this.taskGraph.listAllTaskReceipts !== 'function') {
      return { runs: [], receipts: [] }
    }
    const receipts = this.taskGraph.listAllTaskReceipts({
      includeCancelledReceipt:(_task,run)=>this.receiptFlowJournal?.hasObservedManagedCancellation(run.id)===true,
    })
    if (receipts.length === 0) return { runs: [], receipts: [] }

    const runs = []
    const currentReceiptsByWs = new Map()

    for (const item of receipts) {
      const { task, run, events } = item
      const ws = this._matchWorkspaceById(task.workspaceId, workspaces)
      if (run.supersededByRunId) {
        const meta = this._queryTable('SELECT * FROM ct_receipt_groups WHERE task_id = ? LIMIT 1', [task.id])[0]
        const resolvedIssuer = normalizeIssuer(meta?.issuer || '')
        const resolvedIssuerSource =
          meta?.issuer_source || (resolvedIssuer ? 'receipt-group' : 'legacy-unrecorded')
        const originAgent = resolvedIssuer || UNKNOWN_ISSUER_LABEL
        const built = this._buildTaskGraphNodes({
          task,
          run,
          events,
          ws,
          includeOrigin: true,
          allowMerge: true,
          issuer: resolvedIssuer,
        })
        runs.push(
          this._finalizeRun({
            id: run.id,
            workspaceId: String(ws.id),
            workspaceName: ws.name,
            title: task.title,
            chiefAgent: originAgent,
            issuer: resolvedIssuer,
            issuerSource: resolvedIssuerSource,
            writeHolder: this._getWriteHolder(ws.id),
            taskId: task.id,
            supersededByRunId: run.supersededByRunId,
            decisions: task.decisions,
            outputVersion: task.outputVersion,
            needsReview: false,
            accepted: false,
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
      const localRootByTask=this.localReceiptV2?new Map(wsItems.flatMap(it=>{
        const v=this.localReceiptV2.attempt(it.run.id)
        return v?[[it.task.id,v.root]]:[]
      })):new Map()
      for (const dep of dag?.dependencies || []) {
        // A dependency still governs scheduling in TaskGraph. It cannot merge a
        // newly issued receipt into an older/disjoint receipt or replace its ID.
        const left=localRootByTask.get(dep.taskId),right=localRootByTask.get(dep.dependsOnTaskId)
        if((left||right)&&left!==right)continue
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
        if (meta.conversation_id && !meta.conversation_id.includes('sidebar.conversation.') && !this.archivedIds.has(it.run.id)) {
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

      const requiredStagesByComponent = new Map()
      for (const stage of dag?.stages || []) {
        const cid = compIdByTask.get(stage.id)
        if (cid == null || stage.status === 'cancelled') continue
        const stages = requiredStagesByComponent.get(cid) || []
        stages.push(stage)
        requiredStagesByComponent.set(cid, stages)
      }

      for (const [cid, group] of compGroups) {
        const allRequiredAccepted = (requiredStagesByComponent.get(cid) || [])
          .every((stage) => stage.status === 'accepted')
        if (group.length === 1) {
          const { task, run, events, ws } = group[0]
          const meta = metaByTask.get(task.id)
          const resolvedIssuer = normalizeIssuer(meta?.issuer || '')
          const resolvedIssuerSource =
            meta?.issuer_source || (resolvedIssuer ? 'receipt-group' : 'legacy-unrecorded')
          const originAgent = resolvedIssuer || UNKNOWN_ISSUER_LABEL
          const isCurrentRun = task.currentRunId === run.id
          const built = this._buildTaskGraphNodes({
            task,
            run,
            events,
            ws,
            includeOrigin: true,
            allowMerge: allRequiredAccepted,
            issuer: resolvedIssuer,
          })
          runs.push(
            this._finalizeRun({
              id: run.id,
              workspaceId: String(ws.id),
              workspaceName: ws.name,
              title: task.title,
              chiefAgent: originAgent,
              issuer: resolvedIssuer,
              issuerSource: resolvedIssuerSource,
              reviewer: built.reviewer,
              reviewerSource: built.reviewerSource,
              awaitingReviewerSignature: built.awaitingReviewerSignature,
              writeHolder: this._getWriteHolder(ws.id),
              taskId: task.id,
              parentRunId: meta?.parent_run_id || null,
              conversationId: meta?.conversation_id || '',
              supersededByRunId: run.supersededByRunId,
              decisions: task.decisions,
              outputVersion: task.outputVersion,
              needsReview: isCurrentRun && task.status === 'needs_review',
              accepted: built.reviewAccepted && allRequiredAccepted,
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
              issuer: metaByTask.get(it.task.id)?.issuer || '',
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
        const anyAwaitingSignature = builtItems.some((x) => x.built.awaitingReviewerSignature)
        const allAccepted = allRequiredAccepted && !anyAwaitingSignature && builtItems.every((x) => x.built.reviewAccepted)
        const reviewerHolder = [...builtItems].reverse().find((x) => Boolean(x.built.reviewer))
        const componentReviewer = allAccepted ? (reviewerHolder?.built.reviewer || '') : ''
        const componentReviewerSource = componentReviewer ? (reviewerHolder?.built.reviewerSource || '') : ''
        const mergedDecisions = []
        for (const x of builtItems) {
          for (const d of x.task.decisions || []) mergedDecisions.push(d)
        }

        const firstTask = builtItems[0].task
        const evidencedMeta =
          builtItems.map((x) => x.meta).find((m) => Boolean(normalizeIssuer(m?.issuer || ''))) || null
        const groupIssuer = normalizeIssuer(evidencedMeta?.issuer || '')
        const groupIssuerSource =
          evidencedMeta?.issuer_source || (groupIssuer ? 'receipt-group' : 'legacy-unrecorded')
        const groupOriginAgent = groupIssuer || UNKNOWN_ISSUER_LABEL
        const planTitle = hasReceiptGroupLink
          ? `${firstTask.title}（${builtItems.length} 分支协同）`
          : `${firstTask.title}（${builtItems.length} 阶段协同）`
        const allNodes = [
          {
            id: `${primary.run.id}:origin`,
            stepType: 'origin',
            agent: groupOriginAgent,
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
            externalSid: groupIssuer === 'Antigravity' ? (sharedConvId || null) : null,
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
          originAgent: groupOriginAgent,
          reviewer: componentReviewer,
          reviewerSource: componentReviewerSource,
          fallbackTime: latestUpdatedAt,
          accepted: allAccepted,
          externalSid: groupIssuer === 'Antigravity' ? (sharedConvId || null) : null,
          workspacePath: ws.path || null,
        })

        runs.push(
          this._finalizeRun({
            id: primary.run.id,
            workspaceId: String(ws.id),
            workspaceName: ws.name,
            title: planTitle,
            chiefAgent: groupOriginAgent,
            issuer: groupIssuer,
            issuerSource: groupIssuerSource,
            reviewer: componentReviewer,
            reviewerSource: componentReviewerSource,
            awaitingReviewerSignature: anyAwaitingSignature,
            writeHolder: this._getWriteHolder(ws.id),
            taskId: primary.task.id,
            parentRunId: explicitParentRunId,
            conversationId: sharedConvId,
            supersededByRunId: null,
            decisions: mergedDecisions,
            outputVersion: primary.task.outputVersion || '',
            needsReview: anyNeedsReview,
            accepted: allAccepted,
            createdAt: earliestCreatedAt,
            updatedAt: latestUpdatedAt,
            nodes: allNodes,
          })
        )
      }
    }

    return { runs, receipts }
  }

  _buildTaskGraphAttemptIndex(receipts = []) {
    const byRunId = new Map()
    const byBriefPath = new Map()
    const byResultPath = new Map()
    const runIdsBySessionRef = new Map()
    const TERMINAL_EVENT_TYPES = new Set(['delivered', 'accepted', 'failed', 'blocked', 'cancelled', 'superseded'])
    const TERMINAL_STATUSES = new Set(['delivered', 'accepted', 'failed', 'blocked', 'cancelled', 'superseded'])

    const addPathMapping = (map, workspaceId, rawPath, runId) => {
      const wsId = String(workspaceId || '').trim()
      const norm = normalizeFsPath(rawPath)
      if (!wsId || !norm || !runId) return
      const key = `${wsId}::${norm}`
      if (!map.has(key)) map.set(key, new Set())
      map.get(key).add(runId)
    }

    const recordAttempt = ({
      runId,
      taskId = '',
      workspaceId = '',
      status = '',
      supersededByRunId = null,
      taskStatus = '',
      sessionRef = '',
      createdAt = '',
      lastEventAt = '',
    }) => {
      const rid = String(runId || '').trim()
      const wsId = String(workspaceId || '').trim()
      if (!rid || !wsId) return null
      const normStatus = String(status || '').trim().toLowerCase()
      const normTaskStatus = String(taskStatus || '').trim().toLowerCase()
      const sup = String(supersededByRunId || '').trim() || null
      const isSupersededOrCancelled =
        Boolean(sup) ||
        normStatus === 'superseded' ||
        normStatus === 'cancelled' ||
        normTaskStatus === 'cancelled'
      const sref = String(sessionRef || '').trim()
      const prev = byRunId.get(rid)
      const createdAtStr = String(createdAt || prev?.createdAt || '').trim()
      const lastEventAtStr = String(lastEventAt || prev?.lastEventAt || '').trim()
      const startTs = toTimestamp(createdAtStr) || prev?.startTs || 0
      const entry = {
        runId: rid,
        taskId: String(taskId || prev?.taskId || '').trim(),
        workspaceId: wsId,
        status: normStatus || prev?.status || '',
        supersededByRunId: sup || prev?.supersededByRunId || null,
        isSupersededOrCancelled: Boolean(isSupersededOrCancelled || prev?.isSupersededOrCancelled),
        sessionRef: sref || prev?.sessionRef || '',
        createdAt: createdAtStr,
        lastEventAt: lastEventAtStr,
        startTs,
        terminalTs: prev?.terminalTs || 0,
      }
      byRunId.set(rid, entry)
      if (entry.sessionRef) {
        if (!runIdsBySessionRef.has(entry.sessionRef)) runIdsBySessionRef.set(entry.sessionRef, new Set())
        runIdsBySessionRef.get(entry.sessionRef).add(rid)
      }
      return entry
    }

    const indexTraceObject = (workspaceId, runId, payload, { treatStringsAsResult = false } = {}) => {
      const extracted = extractTracePathsFromValue(payload)
      for (const bp of extracted.briefPaths) addPathMapping(byBriefPath, workspaceId, bp, runId)
      for (const rp of extracted.resultPaths) addPathMapping(byResultPath, workspaceId, rp, runId)
      if (treatStringsAsResult && Array.isArray(payload)) {
        for (const item of payload) {
          if (typeof item !== 'string') continue
          const norm = normalizeFsPath(item)
          if (!norm) continue
          const base = path.basename(norm)
          if (base.startsWith('raya-gemini-brief') || base === 'brief.md') {
            addPathMapping(byBriefPath, workspaceId, norm, runId)
          } else {
            addPathMapping(byResultPath, workspaceId, norm, runId)
          }
        }
      }
    }

    for (const item of receipts || []) {
      const { task, run, events } = item || {}
      if (!task || !run) continue
      const entry = recordAttempt({
        runId: run.id,
        taskId: task.id,
        workspaceId: task.workspaceId,
        status: run.status,
        supersededByRunId: run.supersededByRunId,
        taskStatus: task.status,
        sessionRef: run.sessionRef,
        createdAt: run.createdAt,
        lastEventAt: run.lastEventAt,
      })
      if (!entry) continue
      indexTraceObject(entry.workspaceId, entry.runId, run.artifacts, { treatStringsAsResult: true })
      indexTraceObject(entry.workspaceId, entry.runId, run.summary)
      for (const ev of events || []) {
        const evType = String(ev.type || '').trim().toLowerCase()
        const evTs = toTimestamp(ev.createdAt)
        if (TERMINAL_EVENT_TYPES.has(evType) && evTs > 0) {
          entry.terminalTs = Math.max(entry.terminalTs || 0, evTs)
        }
        indexTraceObject(entry.workspaceId, entry.runId, ev.artifacts, { treatStringsAsResult: true })
        indexTraceObject(entry.workspaceId, entry.runId, ev.summary)
      }
    }

    const dbRunRows = this._queryTable(
      `SELECT r.id, r.task_id, r.status, r.superseded_by_run_id, r.session_ref, r.artifacts_json, r.summary,
              r.created_at, r.last_event_at, t.workspace_id, t.status AS task_status
       FROM ct_runs r
       LEFT JOIN ct_tasks t ON t.id = r.task_id`,
    )
    for (const row of dbRunRows) {
      const entry = recordAttempt({
        runId: row.id,
        taskId: row.task_id,
        workspaceId: row.workspace_id,
        status: row.status,
        supersededByRunId: row.superseded_by_run_id,
        taskStatus: row.task_status,
        sessionRef: row.session_ref,
        createdAt: row.created_at,
        lastEventAt: row.last_event_at,
      })
      if (!entry) continue
      const parsedArtifacts = safeJsonParse(row.artifacts_json, [])
      indexTraceObject(entry.workspaceId, entry.runId, parsedArtifacts, { treatStringsAsResult: true })
      indexTraceObject(entry.workspaceId, entry.runId, row.summary)
    }

    const dbEventRows = this._queryTable('SELECT run_id, type, summary, artifacts_json, created_at FROM ct_events')
    for (const ev of dbEventRows) {
      const entry = byRunId.get(String(ev.run_id || '').trim())
      if (!entry) continue
      const evType = String(ev.type || '').trim().toLowerCase()
      const evTs = toTimestamp(ev.created_at)
      if (TERMINAL_EVENT_TYPES.has(evType) && evTs > 0) {
        entry.terminalTs = Math.max(entry.terminalTs || 0, evTs)
      }
      const parsedArtifacts = safeJsonParse(ev.artifacts_json, [])
      indexTraceObject(entry.workspaceId, entry.runId, parsedArtifacts, { treatStringsAsResult: true })
      indexTraceObject(entry.workspaceId, entry.runId, ev.summary)
    }

    for (const entry of byRunId.values()) {
      if (!entry.terminalTs && TERMINAL_STATUSES.has(entry.status)) {
        const fallbackEnd = toTimestamp(entry.lastEventAt)
        if (fallbackEnd > 0) {
          entry.terminalTs = Math.max(entry.startTs || 0, fallbackEnd)
        }
      }
    }

    // 历史读兼容：从持久化 sessions / messages.steps_json 中按时间区间 [startTs, terminalTs] 唯一归属精确 brief_src / result_path 证据
    if (runIdsBySessionRef.size > 0) {
      const sessionIdsToQuery = new Set()
      const runIdsByDbSessionId = new Map()
      const linkDbSession = (sid, runIds) => {
        const key = String(sid || '').trim()
        if (!key) return
        sessionIdsToQuery.add(key)
        if (!runIdsByDbSessionId.has(key)) runIdsByDbSessionId.set(key, new Set())
        for (const rid of runIds) runIdsByDbSessionId.get(key).add(rid)
      }

      const refList = [...runIdsBySessionRef.keys()]
      for (const ref of refList) {
        linkDbSession(ref, runIdsBySessionRef.get(ref))
      }
      const sessionRows = this._queryTable('SELECT id, external_sid, cli_external_sid FROM sessions')
      for (const s of sessionRows) {
        const matched = new Set()
        for (const candidate of [s.id, s.external_sid, s.cli_external_sid]) {
          const key = String(candidate || '').trim()
          if (key && runIdsBySessionRef.has(key)) {
            for (const rid of runIdsBySessionRef.get(key)) matched.add(rid)
          }
        }
        if (matched.size > 0) linkDbSession(s.id, matched)
      }

      for (const sid of sessionIdsToQuery) {
        const rids = runIdsByDbSessionId.get(sid)
        if (!rids || rids.size === 0) continue
        const sessionAttempts = [...rids]
          .map((rid) => byRunId.get(rid))
          .filter(Boolean)
          .sort((a, b) => (a.startTs - b.startTs) || a.runId.localeCompare(b.runId))
        if (sessionAttempts.length === 0) continue

        const scopedAttempts = sessionAttempts.map((attempt, idx) => {
          const start = attempt.startTs || 0
          let end = attempt.terminalTs > 0 ? attempt.terminalTs : Number.POSITIVE_INFINITY
          if (!Number.isFinite(end) && idx + 1 < sessionAttempts.length) {
            const nextStart = sessionAttempts[idx + 1].startTs || 0
            if (nextStart > start) {
              end = nextStart - 1
            }
          }
          return { attempt, start, end }
        })

        const msgRows = this._queryTable(
          'SELECT steps_json, created_at FROM messages WHERE session_id = ?',
          [sid],
        )
        for (const msg of msgRows) {
          const extracted = extractVerifiedDispatchPathsFromSteps(msg.steps_json)
          if (extracted.briefPaths.size === 0 && extracted.resultPaths.size === 0) continue
          const msgTs = toTimestamp(msg.created_at)
          if (!msgTs) continue
          const matching = scopedAttempts.filter(({ start, end }) => msgTs >= start && msgTs <= end)
          if (matching.length !== 1) continue
          const target = matching[0].attempt
          for (const bp of extracted.briefPaths) addPathMapping(byBriefPath, target.workspaceId, bp, target.runId)
          for (const rp of extracted.resultPaths) addPathMapping(byResultPath, target.workspaceId, rp, target.runId)
        }
      }
    }

    return { byRunId, byBriefPath, byResultPath }
  }

  _matchSourceBToTaskGraphAttempt(item, attemptIndex) {
    if (!item || !attemptIndex || !attemptIndex.byRunId || attemptIndex.byRunId.size === 0) {
      return null
    }
    const wsId = String(item.ws?.id || '').trim()
    if (!wsId) return null

    // 优先级 1：不可变逐次关联键（ct_run_id / raya_run_id / brief_src 中的 run_<id>）
    // 命中其它工作区时硬拒绝且绝不回退到历史路径匹配，保证跨工作区零串单。
    const keys = new Set([item.explicitRunId,item.rayaRunId,parseGeminiDockBriefRunKey(item.briefSrc),
      parseGeminiDockBriefRunKey(item.briefPath)].filter(Boolean))
    if(keys.size>1)return null
    const [explicitKey]=keys
    if (explicitKey) {
      const attempt = attemptIndex.byRunId.get(explicitKey)
      if (!attempt) return null
      if (String(attempt.workspaceId) !== wsId) return null
      return {
        runId: attempt.runId,
        attempt,
        reason: 'explicit-run-key',
      }
    }

    // 优先级 2（历史读兼容）：精确完整 brief_src / brief_path 或 result_path 仅在同工作区唯一命中 1 条 ct_run 时折叠
    const briefCandidates = [normalizeFsPath(item.briefSrc), normalizeFsPath(item.briefPath)].filter(Boolean)
    for (const normBrief of briefCandidates) {
      const matchedRunIds = attemptIndex.byBriefPath.get(`${wsId}::${normBrief}`)
      if (!matchedRunIds || matchedRunIds.size === 0) continue
      if (matchedRunIds.size > 1) return null
      const [matchedRunId] = matchedRunIds
      const attempt = attemptIndex.byRunId.get(matchedRunId)
      if (attempt && String(attempt.workspaceId) === wsId) {
        return {
          runId: attempt.runId,
          attempt,
          reason: 'historical-brief-path',
        }
      }
    }

    const normResult = normalizeFsPath(item.resultPath)
    if (normResult) {
      const matchedRunIds = attemptIndex.byResultPath.get(`${wsId}::${normResult}`)
      if (matchedRunIds && matchedRunIds.size === 1) {
        const [matchedRunId] = matchedRunIds
        const attempt = attemptIndex.byRunId.get(matchedRunId)
        if (attempt && String(attempt.workspaceId) === wsId) {
          return {
            runId: attempt.runId,
            attempt,
            reason: 'historical-result-path',
          }
        }
      }
    }

    return null
  }

  _applyClaimedSourceBToTaskGraphRuns(taskGraphRuns, claimedByRunId, attemptIndex) {
    if (!Array.isArray(taskGraphRuns) || taskGraphRuns.length === 0) return taskGraphRuns
    if (!claimedByRunId || claimedByRunId.size === 0) return taskGraphRuns

    return taskGraphRuns.map((tgRun) => {
      const nodes = (tgRun.nodes || []).map((n) => ({
        ...n,
        files: Array.isArray(n.files) ? [...n.files] : [],
      }))
      let mutated = false
      let latestUpdatedAt = tgRun.updatedAt
      const addedFiles = []

      const evidenceTargets = new Map()
      for (const n of nodes) {
        if (!n || !n.runId || n.stepType === 'origin' || n.stepType === 'merge' ||
          n.stepType === 'review' || n.eventType === 'decision') continue
        const previous = evidenceTargets.get(n.runId)
        if (!previous || n.eventType === 'delivered' || previous.eventType !== 'delivered') {
          evidenceTargets.set(n.runId, n)
        }
      }
      for (const n of evidenceTargets.values()) {
        const nodeRunId = String(n.runId || '').trim()
        if (!nodeRunId) continue
        const claimedEntries = claimedByRunId.get(nodeRunId)
        if (!claimedEntries || claimedEntries.length === 0) continue

        const attempt = attemptIndex?.byRunId?.get(nodeRunId)
        // 过期/被接替/已取消的原生证据只能附着在对应历史记录上，绝不回写到活跃分支
        if (attempt?.isSupersededOrCancelled && !tgRun.supersededByRunId) continue

        const sorted = [...claimedEntries].sort(
          (a, b) => toTimestamp(a.item.createdAt || a.item.updatedAt) - toTimestamp(b.item.createdAt || b.item.updatedAt),
        )
        for (const { item } of sorted) {
          const bnSid = String(item.externalSid || '').trim()
          const curSid = String(n.externalSid || '').trim()
          if (bnSid && (!curSid || (bnSid.includes('sidebar.conversation.') && !curSid.includes('sidebar.conversation.')))) {
            n.externalSid = bnSid
            n.jumpLabel = computeJumpLabel(n.agent, n.externalSid)
          }
          for (const f of item.files || []) {
            const s = String(f || '').trim()
            if (s && !n.files.includes(s)) {
              n.files.push(s)
              if (!addedFiles.includes(s)) addedFiles.push(s)
            }
          }
          if (item.errorReason && (n.status === 'failed' || item.status === 'failed')) {
            if (n.status !== 'done') {
              n.errorReason = pickLongerText(n.errorReason, item.errorReason) || null
            }
          }
          const mergedSummary = pickLongerText(n.summary, item.deliverySummary)
          if (mergedSummary) n.summary = mergedSummary
          if (!n.workspacePath && item.workspacePath) n.workspacePath = item.workspacePath
          if (!tgRun.supersededByRunId && toTimestamp(item.updatedAt) > toTimestamp(latestUpdatedAt)) {
            latestUpdatedAt = item.updatedAt
          }
          mutated = true
        }
      }

      if (!mutated) return tgRun

      if (addedFiles.length > 0) {
        for (const n of nodes) {
          if (n && n.stepType === 'merge') {
            for (const f of addedFiles) {
              if (!n.files.includes(f)) n.files.push(f)
            }
          }
        }
      }

      return this._finalizeRun({
        ...tgRun,
        updatedAt: latestUpdatedAt,
        nodes,
      })
    })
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
        if (!this.nativeArchiveGroups.has(bRun.id) && !bRun.isNativeContinuation &&
          !this.localReceiptV2?.root(tgRun.id) && !this.receiptFlowJournal?.tracks(tgRun.id) &&
          tgRun.conversationId && bRun.conversationId &&
          !tgRun.conversationId.includes('sidebar.conversation.') && tgRun.conversationId === bRun.conversationId) {
          const bDay = getLocalDateKey(bRun.createdAt || bRun.updatedAt)
          if (!tgDay || !bDay || tgDay === bDay) matchedIdx.push(idx)
        }
      })
      if (matchedIdx.length > 0) {
        for (const idx of matchedIdx) consumedSourceB.add(idx)
        matchInfoByTgIndex.set(tgIdx, { indices: matchedIdx, fallback: false })
      }
    })

    const fusedTaskGraphRuns = taskGraphRuns.map((tgRun, tgIdx) => {
      const info = matchInfoByTgIndex.get(tgIdx)
      if (!info) return tgRun
      const matchedB = info.indices.map((idx) => sourceBRunsForFuse[idx]).filter(Boolean)
      if (matchedB.length === 0) return tgRun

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
      const evidenced = pickEvidencedIssuer(tgRun, matchedB)
      const fusedOriginAgent = evidenced.issuer || UNKNOWN_ISSUER_LABEL
      const rawOriginNode =
        matchedB[0].nodes.find((n) => n.stepType === 'origin') ||
        tgRun.nodes.find((n) => n.stepType === 'origin')
      const originNode = rawOriginNode
        ? {
            ...rawOriginNode,
            agent: fusedOriginAgent,
            externalSid:
              fusedOriginAgent === 'Owner' || fusedOriginAgent === UNKNOWN_ISSUER_LABEL
                ? null
                : rawOriginNode.externalSid || null,
          }
        : {
            id: `${anchorId}:origin`,
            stepType: 'origin',
            agent: fusedOriginAgent,
            status: 'done',
            time: tgRun.createdAt,
            title: tgRun.title,
            summary: '同会话跨端多分支协同',
            files: [],
            errorReason: null,
            approvalId: null,
            externalSid:
              fusedOriginAgent === 'Owner' || fusedOriginAgent === UNKNOWN_ISSUER_LABEL
                ? null
                : tgRun.conversationId || null,
            workspacePath: null,
          }

      const seenNodeIds = new Set([originNode.id])
      const mergedNodes = [originNode]
      for (const r of [...matchedB, tgRun]) {
        for (const n of r.nodes || []) {
          if (n.stepType === 'origin' || seenNodeIds.has(n.id)) continue
          if (n.stepType === 'merge') {
            if (n.eventType !== 'accepted') continue
            const rev = normalizeReviewer(n.reviewer || n.agent)
            mergedNodes.push({
              ...n,
              stepType: 'review',
              reviewer: rev,
              agent: rev || UNKNOWN_ISSUER_LABEL,
              jumpLabel: '',
            })
          } else {
            mergedNodes.push(n)
          }
          seenNodeIds.add(n.id)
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
      const sourceBHealthy = matchedB.every(
        (run) =>
          !run.unresolvedErrorCount &&
          !run.needsReview &&
          run.tone !== 'run' &&
          run.tone !== 'warn' &&
          !(run.nodes || []).some((n) => n && (n.status === 'running' || n.status === 'pending_approval')),
      )
      const accepted = Boolean(tgRun.accepted) && sourceBHealthy
      const fusedReviewer = accepted ? normalizeReviewer(tgRun.reviewer || '') : ''
      const fusedReviewerSource = fusedReviewer ? (tgRun.reviewerSource || '') : ''
      this._appendCommanderCloseNode({
        runId: anchorId,
        nodes: mergedNodes,
        originAgent: fusedOriginAgent,
        reviewer: fusedReviewer,
        reviewerSource: fusedReviewerSource,
        fallbackTime: updatedAt,
        accepted,
        externalSid: tgRun.conversationId || matchedB[0].conversationId || null,
        workspacePath: originNode?.workspacePath || null,
      })
      const baseTitle = String(matchedB[0].title || tgRun.title).replace(/（\d+\s*(?:轮|分支协同|阶段协同)）$/, '')
      return this._finalizeRun({
        id: anchorId,
        workspaceId: tgRun.workspaceId,
        workspaceName: tgRun.workspaceName,
        title: `${baseTitle}（${branchCount} 分支协同）`,
        chiefAgent: fusedOriginAgent,
        issuer: evidenced.issuer,
        issuerSource: evidenced.issuerSource,
        reviewer: fusedReviewer,
        reviewerSource: fusedReviewerSource,
        awaitingReviewerSignature: Boolean(tgRun.awaitingReviewerSignature),
        writeHolder: tgRun.writeHolder ?? matchedB[0].writeHolder ?? null,
        taskId: tgRun.taskId,
        parentRunId: tgRun.parentRunId || anchorId,
        conversationId: tgRun.conversationId || matchedB[0].conversationId || '',
        supersededByRunId: tgRun.supersededByRunId,
        decisions: tgRun.decisions,
        outputVersion: tgRun.outputVersion,
        needsReview: tgRun.needsReview,
        accepted,
        nativeTaskIds: matchedParentB?.nativeTaskIds,
        missingNativeTaskIds: matchedParentB?.missingNativeTaskIds,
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
    return this._coDisplayRejectedFollowups(finalTaskGraphRuns, finalSourceBRuns)
  }

  // Older GeminiDock exit 18 generates two observations of a single refusal
  // before a new SID exists. Collapse only a bijective diagnostic pair for
  // display. Never attach files, alter ownership or write back a relationship.
  _coDisplayRejectedFollowups(taskGraphRuns, sourceBRuns) {
    const pairs=[]
    for(const child of sourceBRuns){
      if(child.archived || child.isNativeContinuation || child.parentRunId || child.conversationId ||
         child.nativeTaskIds || child.nodes.length!==2 || !child.id.startsWith('ext-gemini-'))continue
      const native=child.nodes.find(n=>n.failedFollowupSid && n.status==='failed' && n.followup)
      if(!native || native.files?.length || native.recovered)continue
      for(const parent of taskGraphRuns){
        if(parent.archived || parent.supersededByRunId || parent.id!==parent.parentRunId ||
           !parent.id.startsWith('ext-gemini-') || parent.workspaceId!==child.workspaceId ||
           !parent.nodes.some(n=>n.id===parent.id+':gemini' && n.externalSid===native.failedFollowupSid))continue
        for(const n of parent.nodes){
          if(n.taskId?.startsWith('ct-fu-') && n.agent==='Gemini' && n.eventType==='failed' && !n.recovered &&
            n.externalSid===native.failedFollowupSid && n.errorReason==='GeminiDock 退出码 18：'+native.errorReason &&
            Math.abs(Date.parse(n.time)-Date.parse(native.time))<=3000)pairs.push({child,n})
        }
      }
    }
    const matched=new Set()
    for(const {child,n} of pairs){
      if(pairs.some(p=>(p.child===child)!==(p.n===n)))continue
      n.followup=true
      n.nativeFailureObservation=child.id
      matched.add(child)
    }
    return {taskGraphRuns,sourceBRuns:sourceBRuns.filter(x=>!matched.has(x))}
  }

  // A continuation must identify the exact parent. A reused native conversation,
  // nearby timestamp, or the phrase “追问” is not a ticket relationship.
  _fuseFollowupSourceBRuns(sourceBRuns, allRuns = []) {
    const eligible = allRuns.filter((run) => !run.archived && !run.supersededByRunId)
    const parentByChild = new Map()
    for (const child of sourceBRuns) {
      if (child.archived || !child.isNativeContinuation) continue
      const { parentRunId, nativeParentTaskId } = child
      const candidates = eligible.filter((parent) => {
        if (parent.id === child.id || parent.workspaceId !== child.workspaceId) return false
        const nodes = parent.nodes || []
        const hasRun = (id) => parent.id === id ||
          nodes.some((node) => node.runId === id || String(node.id || '').startsWith(`${id}:`))
        if (parentRunId && !hasRun(parentRunId)) return false
        return !nativeParentTaskId || parent.taskId === nativeParentTaskId ||
          nodes.some((node) => node.taskId === nativeParentTaskId) || hasRun(`ext-gemini-${nativeParentTaskId}`)
      })
      if (candidates.length === 1) parentByChild.set(child.id, candidates[0].id)
    }

    const absorbedChildRunIds = new Set()
    const childrenByParentId = new Map()
    for (const child of sourceBRuns) {
      let parentId = parentByChild.get(child.id)
      const seen = new Set([child.id])
      while (parentId && parentByChild.has(parentId) && !seen.has(parentId)) {
        seen.add(parentId)
        parentId = parentByChild.get(parentId)
      }
      if (!parentId || seen.has(parentId)) continue
      absorbedChildRunIds.add(child.id)
      const children = childrenByParentId.get(parentId) || []
      children.push(child)
      childrenByParentId.set(parentId, children)
    }
    return { sourceBRuns, absorbedChildRunIds, childrenByParentId }
  }

  _appendFollowupChildNodes(tgRun, children) {
    if (!children || children.length === 0) return tgRun
    const baseNodes = (tgRun.nodes || []).filter((n) => n && (n.stepType !== 'merge' || n.eventType === 'accepted'))
      .map((n) => {
        if (n.stepType !== 'merge') return n
        const rev = normalizeReviewer(n.reviewer || n.agent)
        return { ...n, stepType: 'review', reviewer: rev, agent: rev || UNKNOWN_ISSUER_LABEL, jumpLabel: '' }
      })
    const seen = new Set(baseNodes.map((n) => n.id))
    const nodes = [...baseNodes]
    let latestIso = tgRun.updatedAt
    for (const child of children) {
      for (const n of child.nodes || []) {
        if (!n || n.stepType === 'origin' || n.stepType === 'merge' || seen.has(n.id)) continue
        seen.add(n.id)
        nodes.push({ ...n, followup: true })
        if (toTimestamp(n.time) > toTimestamp(latestIso)) latestIso = n.time
      }
    }
    const originNode = nodes.find((n) => n && n.stepType === 'origin') || null
    const branchCount = nodes.filter((n) => n && n.stepType !== 'origin' && n.stepType !== 'merge').length
    const accepted = tgRun.accepted && children.every((child) => child.accepted)
    const followupReviewer = accepted ? normalizeReviewer(tgRun.reviewer || '') : ''
    const followupReviewerSource = followupReviewer ? (tgRun.reviewerSource || '') : ''
    if (branchCount > 1) {
      this._appendCommanderCloseNode({
        runId: tgRun.id,
        nodes,
        originAgent: originNode?.agent || tgRun.issuer || tgRun.chiefAgent || UNKNOWN_ISSUER_LABEL,
        reviewer: followupReviewer,
        reviewerSource: followupReviewerSource,
        fallbackTime: latestIso,
        accepted,
        externalSid: tgRun.conversationId || originNode?.externalSid || null,
        workspacePath: originNode?.workspacePath || null,
      })
    }
    return this._finalizeRun({
      ...tgRun,
      reviewer: followupReviewer,
      reviewerSource: followupReviewerSource,
      accepted,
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

    const evidenced = pickEvidencedIssuer(parentRun, [childRun])
    const resolvedChief = parentRun.chiefAgent || evidenced.issuer || UNKNOWN_ISSUER_LABEL

    return this._finalizeRun({
      id: parentRun.id,
      workspaceId: parentRun.workspaceId,
      workspaceName: parentRun.workspaceName,
      title: parentRun.title,
      chiefAgent: resolvedChief,
      issuer: evidenced.issuer,
      issuerSource: evidenced.issuerSource,
      writeHolder: parentRun.writeHolder ?? childRun.writeHolder ?? null,
      taskId: parentRun.taskId ?? null,
      parentRunId: parentRun.parentRunId || null,
      conversationId: parentRun.conversationId || childRun.conversationId || '',
      supersededByRunId: parentRun.supersededByRunId || null,
      decisions: parentRun.decisions || [],
      outputVersion: parentRun.outputVersion || '',
      needsReview: Boolean(parentRun.needsReview),
      accepted: Boolean(parentRun.accepted) && Boolean(childRun.accepted),
      nativeTaskIds: parentRun.nativeTaskIds,
      missingNativeTaskIds: parentRun.missingNativeTaskIds,
      source: parentRun.source || null,
      createdAt,
      updatedAt,
      nodes: mergedNodes,
    })
  }

  _mergeDuplicateSourceBRun(tgRun, bRun) {
    const evidenced = pickEvidencedIssuer(tgRun, [bRun])
    const resolvedChief =
      evidenced.issuer ||
      (tgRun.chiefAgent && tgRun.chiefAgent !== UNKNOWN_ISSUER_LABEL
        ? normalizeAgentName(tgRun.chiefAgent)
        : UNKNOWN_ISSUER_LABEL)
    const isOrigin = (n) => n.stepType === 'origin'
    const rawOrigin = tgRun.nodes.find(isOrigin) || bRun.nodes.find(isOrigin)
    const originNode = rawOrigin
      ? {
          ...rawOrigin,
          agent: resolvedChief,
          externalSid:
            resolvedChief === 'Owner' || resolvedChief === UNKNOWN_ISSUER_LABEL
              ? null
              : rawOrigin.externalSid || null,
        }
      : {
          id: `${tgRun.id}:origin`,
          stepType: 'origin',
          agent: resolvedChief,
          status: 'done',
          time: tgRun.createdAt,
          title: tgRun.title,
          summary: '同源跨端去重归并起点',
          files: [],
          errorReason: null,
          approvalId: null,
          externalSid:
            resolvedChief === 'Owner' || resolvedChief === UNKNOWN_ISSUER_LABEL
              ? null
              : tgRun.conversationId || null,
          workspacePath: null,
        }

    const mergedExecNodes = (tgRun.nodes || []).filter((n) => !isOrigin(n)).map((n) => ({
      ...n,
      ...(n.stepType === 'merge' ? { agent: resolvedChief } : {}),
      files: Array.isArray(n.files) ? [...n.files] : [],
    }))
    const appendOrMerge = (bn) => {
      if (isOrigin(bn)) return
      if (bn.stepType === 'merge') {
        if (mergedExecNodes.some((n) => n.stepType === 'merge')) return
        mergedExecNodes.push({ ...bn, agent: resolvedChief, files: Array.isArray(bn.files) ? [...bn.files] : [] })
        return
      }
      const target = mergedExecNodes.find(
        (n) => n.stepType !== 'merge' && normalizeAgentName(n.agent) === normalizeAgentName(bn.agent)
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
      chiefAgent: resolvedChief,
      issuer: evidenced.issuer,
      issuerSource: evidenced.issuerSource,
      writeHolder: tgRun.writeHolder ?? bRun.writeHolder ?? null,
      taskId: tgRun.taskId,
      parentRunId: tgRun.parentRunId || null,
      conversationId: tgRun.conversationId || bRun.conversationId || '',
      supersededByRunId: tgRun.supersededByRunId,
      decisions: tgRun.decisions,
      outputVersion: tgRun.outputVersion,
      needsReview: tgRun.needsReview,
      accepted: Boolean(tgRun.accepted),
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
          issuer: 'Owner',
          issuerSource: 'gemini-manual',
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
    const sourceTaskGraph = this._collectTaskGraphRuns(workspaces)
    const attemptIndex = this._buildTaskGraphAttemptIndex(sourceTaskGraph.receipts)
    const sourceB = this._collectSourceBRuns(workspaces, sourceA.coveredTaskIds, attemptIndex)
    const enrichedTaskGraphRuns = this._applyClaimedSourceBToTaskGraphRuns(
      sourceTaskGraph.runs,
      sourceB.claimedByRunId,
      attemptIndex,
    )
    const fused = this._fuseRunsByConversationOrParent(enrichedTaskGraphRuns, sourceB.runs)
    const knownConvIds = this._collectKnownGeminiConvIds(sourceA.runs, sourceB.runs, enrichedTaskGraphRuns)
    for (const cid of sourceB.claimedConvIds || []) {
      if (cid) knownConvIds.add(cid)
    }
    const sourceC = this._collectSourceCManualGeminiRuns(workspaces, knownConvIds)
    const stockRuns = [...fused.taskGraphRuns, ...sourceA.runs, ...fused.sourceBRuns, ...sourceC.runs]
    const allRuns = stockRuns.map(run=>{
      const observed=this.receiptFlowJournal?.enabled?this.receiptFlowJournal.project(run):run
      if (observed.receiptFlow) {
        const f=observed.receiptFlow
        const done=f.bindingState==='verified'&&f.headerPhase==='technical_complete'&&
          f.required?.total>0&&f.required.open===0&&f.required.total===f.required.passed&&f.technicalCloseout
        const failed=f.currentIncidentCount>0||f.headerPhase==='blocked'
        const uncertain=f.bindingState!=='verified'||['unknown','returned','interrupted','intake_unverified'].includes(f.headerPhase)
        const active=['developing','testing'].includes(f.headerPhase)
        const tone=failed?'err':uncertain?'warn':done?'ok':active?'run':'review'
        return {...observed,tone,headTone:tone,needsReview:uncertain,priority:failed||uncertain?'P0':active||done?'P2':'P1',
          completedBranchCount:f.required?.passed||0,totalBranchCount:f.required?.total||0,
          statusLabel:failed?'阻塞 · 待处理':uncertain?(f.headerPhase==='returned'?'已退回 · 待返工':'状态待核实'):
            done?(f.readState==='read'?'技术通过 · 已阅':f.readState==='read_delegated'?'技术通过 · 已代查收':'技术通过 · 待查收'):
            ({queued:'待接单',testing:'正在验收',developing:'正在开发',delivered_pending_review:'已交付 · 待验收'}[f.headerPhase]||observed.statusLabel)}
      }
      let local=this.localReceiptV2?.project(observed)||observed
      if(this.receiptFlowJournal?.tracks(run.id)===false)
        local=presentLocalOwnerAcceptance(local,localOwnerAcceptance(local,this.localReceiptV2,this.taskGraph?.db))
      const f=local.receiptFlow, owner=f?.ownerAcceptance
      const isLegacyAccepted=f?.headerPhase==='legacy_accepted' && f?.legacyReview?.state==='accepted' && Boolean(f.legacyReview?.actor) && !owner && local?.accepted===true && Array.isArray(f.nodes) && f.nodes.some(n=>n.phase==='delivered_pending_review'&&n.disposition==='legacy_accepted') && !f.nodes.some(n=>n.phase==='review_static_only'||n.phase==='review_returned')
      const ids=owner?[owner.eventId]:isLegacyAccepted?[`legacy-accepted:${run.id}:${f.legacyReview.actor}`]:f?.technicalCloseout?.sourceEventIds
      if (f?.entryMode!=='local-receipt-v2' || !local.archived || !Array.isArray(ids) ||
          this.receiptFlowJournal?.tracks(run.id)!==false) return local
      const audit=this.localReadArchives.findLast(a=>a.runId===run.id && a.workspaceId===run.workspaceId &&
        a.reviewEventIds.length===ids.length && a.reviewEventIds.every((id,i)=>id===ids[i]))
      if(!audit) return local
      return {...local,localReadArchive:{at:audit.at,...(owner?{acceptanceKind:'owner-business'}:{})},
        statusLabel:owner?'本人验收通过 · 已查阅归档':isLegacyAccepted?'原流程已验收 · 已查阅归档':'技术通过 · 已查阅归档',
        receiptFlow:{...f,readState:'read',archiveState:'archived'}}
    })
    const quietCronCount = sourceA.quietCronCount + sourceB.quietCronCount
    return { allRuns, quietCronCount, workspaces, claimedByRunId: sourceB.claimedByRunId }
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
        // Observe existence only. No artifact contents/absolute paths are exposed.
        if (realWorkspaceArtifact(ws?.path, resultPath)) attachmentStatus = 'available'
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
    const { allRuns, quietCronCount, claimedByRunId, workspaces } = this._collectAllRuns()
    const wsFilter = workspaceId != null && String(workspaceId).trim() !== ''
      ? String(workspaceId).trim()
      : null

    const scoped = wsFilter ? allRuns.filter((r) => String(r.workspaceId) === wsFilter) : allRuns
    const archivedCount = scoped.filter((r) => r.archived).length
    const archivedP0Count = scoped.filter((r) => r.archived && r.priority === 'P0').length
    // Last presentation step only: a reviewed, local legacy wrap-up is not a DAG signature.
    const visible = (includeArchived ? scoped : scoped.filter((r) => !r.archived))
      .map((r) => presentLegacyStaticReview(presentLegacyOwnerDelivery(presentReceiptTerminalEvidence(
        presentCloseout(r, this.store?.db, this.displayCloseouts.get(r.id)), this.store?.db),
        this.store?.db, this.legacyOwnerDeliveries.get(r.id)),
        this.store?.db, this.legacyStaticReviewDisplays.get(r.id)))

    // 就近原则：最新活跃任务严格排最左（updatedAt 降序），不因昨日旧报错挤压今天的新任务
    visible.sort((a, b) => toTimestamp(b.updatedAt) - toTimestamp(a.updatedAt))

    // 窄轨 HUD 队列：P0 必须保留已归档未决票，P1/P2 排除已验收票
    const p0All = scoped
      .filter((r) => r.priority === 'P0')
      .sort((a, b) => toTimestamp(b.updatedAt) - toTimestamp(a.updatedAt))
    const queues = {
      p0: p0All,
      p1: visible.filter((r) => r.priority === 'P1' && !r.accepted),
      p2: visible.filter((r) => r.priority === 'P2' && !r.accepted),
    }

    const workspaceDag = wsFilter && this.taskGraph ? this.taskGraph.getWorkspaceDag(wsFilter) : null
    // A cancelled attempt remains cancelled. Exact late receipts are visible only in that
    // attempt's history, not as a new card, event, or change in DAG progress.
    const dag = workspaceDag && {
      ...workspaceDag,
      runs: (workspaceDag.runs || []).map((run) => {
        const claims = (claimedByRunId.get(run.id) || []).filter(({ match }) => match.attempt.isSupersededOrCancelled)
        if (claims.length === 0) return run
        return {
          ...run,
          lateNativeReceipts: claims.map(({ item }) => ({
            nativeTaskId: item.taskId,
            externalSid: item.externalSid,
            status: item.status,
            time: item.updatedAt,
            files: [...item.files],
            summary: item.deliverySummary,
          })),
        }
      }),
    }

    return {
      runs: visible,
      ...(includeArchived ? { archivedHistory: this._listStandaloneArchiveHistory(allRuns, workspaces || [], wsFilter) } : {}),
      queues,
      archivedCount,
      archivedP0Count,
      quietCronCount,
      dag,
      dagSummary: dag ? dag.progress : null,
    }
  }

  getOverview() {
    const { allRuns, workspaces } = this._collectAllRuns()
    const todayKey = getLocalDateKey(new Date())

    const activeRunsList = allRuns.filter((r) => !r.archived)
    const p0Count = allRuns.filter((r) => r.priority === 'P0').length
    const p1Count = activeRunsList.filter((r) => r.priority === 'P1' && !r.accepted).length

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
        const normAgent = normalizeAgentName(node.agent)
        if (normAgent === 'Owner' || normAgent === UNKNOWN_ISSUER_LABEL) continue
        const stat = ensureAgent(normAgent)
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
      const wsP0 = wsAllRuns.filter((r) => r.priority === 'P0').length
      const wsP1 = wsActiveRuns.filter((r) => r.priority === 'P1' && !r.accepted).length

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
            const normAgent = normalizeAgentName(node.agent)
            if (normAgent !== 'Owner' && normAgent !== UNKNOWN_ISSUER_LABEL) {
              agentSet.add(normAgent)
            }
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
        issuer: run.issuer,
        issuerLabel: run.issuerLabel,
        issuerSource: run.issuerSource,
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
