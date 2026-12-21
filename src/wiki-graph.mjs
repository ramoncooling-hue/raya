// 00-LLMWiki 全量星图知识图谱扫描器（只读扫描 wiki/ 全部科目与 proposals/，解析完整 [[双链]] 生成 nodes + edges）
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g
const SKIP_WIKI_DIRS = new Set(['_governance', '_index', '_ingest', '_staging', '.obsidian', '.git', 'node_modules'])
const SKIP_WIKI_FILES = /^(log|index|changelog|history|readme|health_report.*)\.md$/i

// 轻量 30s 缓存，避免高频刷新重复扫描千级文件
const GRAPH_CACHE = new Map()
const GRAPH_CACHE_TTL_MS = 30 * 1000

function resolveWikiBase(docsRoot, wikiBaseDir) {
  if (wikiBaseDir) return wikiBaseDir
  if (process.env.RAYA_WIKI_BASE) return process.env.RAYA_WIKI_BASE
  const preferred = path.join(docsRoot || '', '00-LLMWiki', 'LLM wiki')
  const alt = path.join(docsRoot || '', 'LLMWiki', 'LLM wiki')
  if (existsSync(preferred)) return preferred
  if (existsSync(alt)) return alt
  return preferred
}

function collectMarkdownFiles(rootDir, limit = 2000, { skipNoise = true } = {}) {
  if (!rootDir || !existsSync(rootDir)) return []
  const out = []
  const queue = [''] // BFS 广度优先，确保顶层 MOC 与所有一级科目均衡纳入
  while (queue.length && out.length < limit) {
    const relDir = queue.shift()
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir
    let items
    try { items = readdirSync(absDir, { withFileTypes: true }) } catch { continue }
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of items) {
      if (ent.name.startsWith('.')) continue
      if (skipNoise && ent.isDirectory() && (ent.name.startsWith('_') || SKIP_WIKI_DIRS.has(ent.name))) continue
      const rel = relDir ? path.join(relDir, ent.name) : ent.name
      if (ent.isDirectory()) {
        queue.push(rel)
      } else if (ent.name.endsWith('.md')) {
        if (skipNoise && SKIP_WIKI_FILES.test(ent.name)) continue
        out.push({ rel, abs: path.join(rootDir, rel), domain: relDir ? relDir.split(path.sep)[0] : 'MOC' })
        if (out.length >= limit) break
      }
    }
  }
  return out
}

export function buildWikiGraph({ docsRoot, wikiBaseDir, maxNodes = 2000, forceRefresh = false } = {}) {
  const base = resolveWikiBase(docsRoot, wikiBaseDir)
  const cacheKey = `${base}::${maxNodes}`
  const cached = !forceRefresh && GRAPH_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.at < GRAPH_CACHE_TTL_MS) {
    return cached.data
  }

  const wikiDir = path.join(base, 'wiki')
  const proposalsDir = path.join(base, 'proposals')

  const currentFiles = collectMarkdownFiles(wikiDir, maxNodes, { skipNoise: true })
  const proposalFiles = collectMarkdownFiles(proposalsDir, 60, { skipNoise: false })

  const nodes = []
  const titleToId = new Map()
  const rawLinks = []
  const domainCounts = new Map()

  const ingest = (files, status) => {
    for (const f of files) {
      const stem = path.basename(f.rel, '.md')
      const id = `${status}:${stem}`
      let raw = ''
      try { raw = readFileSync(f.abs, 'utf8') } catch { raw = '' }
      const head = raw.slice(0, 4000)
      const h1 = /^#\s+(.+)$/m.exec(head)
      const label = h1 ? h1[1].trim() : stem
      const summaryLine = head
        .replace(/^---[\s\S]*?---/, '')
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith('#') && !l.startsWith('>')) || ''
      const domain = status === 'pending' ? 'proposals' : f.domain
      const isMoc = /^MOC-/i.test(stem)
      domainCounts.set(domain, (domainCounts.get(domain) || 0) + 1)

      nodes.push({
        id,
        stem,
        label: label.slice(0, 60),
        domain,
        isMoc,
        status, // 'current' | 'pending'
        relPath: f.rel,
        summary: summaryLine.slice(0, 180),
      })
      titleToId.set(stem, id)
      titleToId.set(label, id)
      titleToId.set(f.rel.replace(/\.md$/i, ''), id)

      // 解析全文双链，避免长 MOC 后半段连线丢失
      let m
      WIKILINK_RE.lastIndex = 0
      while ((m = WIKILINK_RE.exec(raw))) {
        const target = m[1].trim()
        if (target) rawLinks.push({ from: id, target })
      }
    }
  }

  ingest(currentFiles, 'current')
  ingest(proposalFiles, 'pending')

  const edgeSet = new Set()
  const edges = []
  for (const lk of rawLinks) {
    const baseTarget = lk.target.includes('/') ? path.basename(lk.target) : lk.target
    const to = titleToId.get(lk.target) || titleToId.get(baseTarget)
    if (!to || to === lk.from) continue
    const key = `${lk.from}->${to}`
    if (edgeSet.has(key)) continue
    edgeSet.add(key)
    edges.push({ source: lk.from, target: to })
  }

  const domains = [...domainCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name === 'MOC' ? -1 : b.name === 'MOC' ? 1 : b.count - a.count))

  const data = {
    ok: true,
    reachable: existsSync(wikiDir) || existsSync(proposalsDir),
    base,
    stats: {
      total: nodes.length,
      current: currentFiles.length,
      pending: proposalFiles.length,
      edges: edges.length,
      domainCount: domains.length,
    },
    domains,
    nodes,
    edges,
  }
  GRAPH_CACHE.set(cacheKey, { at: Date.now(), data })
  return data
}
