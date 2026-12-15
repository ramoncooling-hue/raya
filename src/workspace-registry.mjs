// FS-Native 工作区真相索引器（唯一真相源：01-总控规范/MATTERS.md + 02~11 扁平工作区）
// 替代旧版 lib/workspace-resolver.mjs 的模糊关键词猜测逻辑
import { existsSync, readdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const STANDARD_DIRS = ['01-inputs', '02-work', '03-deliverables', '99-archive']

// 默认事项目录清单（当受沙箱限制只挂载了单个工作区时，自动优雅降级显示其余事项为外部引用）
const DEFAULT_MATTERS = [
  { id: '01', name: '01-podcast-studio', desc: 'Content & video production workspace' },
  { id: '02', name: '02-raya-control-tower', desc: 'Raya multi-agent local control tower' },
  { id: '03', name: '03-indie-saas', desc: 'Indie SaaS product engineering' },
  { id: '04', name: '04-industry-research', desc: 'Research notes & competitive analysis' },
  { id: '05', name: '05-knowledge-garden', desc: 'Local Markdown wiki & concept graph' },
]

export class WorkspaceRegistry {
  constructor({ docsRoot, activeMatterRoot } = {}) {
    this.docsRoot = docsRoot || process.env.RAYA_DOCS_ROOT || path.join(os.homedir(), 'Documents')
    this.activeMatterRoot = activeMatterRoot || process.env.RAYA_ACTIVE_MATTER || path.resolve(process.cwd(), '..', '..')
    this.customWorkspaces = new Map()
  }

  registerWorkspace({ id, name, path: dirPath, desc = '本地新建工作区' } = {}) {
    const wsId = String(id || '').trim()
    const wsName = String(name || wsId).trim()
    if (!wsId || !wsName) return null
    const entry = { id: wsId, name: wsName, desc, customPath: dirPath ? path.resolve(dirPath) : null }
    this.customWorkspaces.set(wsId, entry)
    return entry
  }

  #safeRead(file, maxLines = 0) {
    try {
      if (!existsSync(file)) return ''
      const text = readFileSync(file, 'utf8')
      if (!maxLines) return text
      return text.split('\n').slice(0, maxLines).join('\n')
    } catch {
      return ''
    }
  }

  #resolveMatterDir(name) {
    const direct = path.join(this.docsRoot, name)
    if (existsSync(direct)) return direct
    if (this.activeMatterRoot && path.basename(this.activeMatterRoot) === name && existsSync(this.activeMatterRoot)) {
      return this.activeMatterRoot
    }
    return direct
  }

  // 解析 01-总控规范/MATTERS.md；不可读时扫描目录并合并默认注册表
  listWorkspaces() {
    const mattersFile = path.join(this.docsRoot, '01-总控规范', 'MATTERS.md')
    const raw = this.#safeRead(mattersFile)
    const discovered = new Map()

    if (raw) {
      const re = /\b(0[2-9]|[1-8]\d)-([^\s|`]+)/g
      let m
      while ((m = re.exec(raw))) {
        const id = m[1]
        const fullName = `${m[1]}-${m[2]}`
        if (!discovered.has(id)) {
          discovered.set(id, { id, name: fullName, desc: '来自 01-总控规范/MATTERS.md' })
        }
      }
    }

    // 补充扫描 docsRoot 下真实存在的 02-* ~ 89-* 目录（排除 99-archive）
    try {
      if (existsSync(this.docsRoot)) {
        for (const ent of readdirSync(this.docsRoot, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue
          const m = /^(0[2-9]|[1-8]\d)-(.+)$/.exec(ent.name)
          if (m && !discovered.has(m[1])) {
            discovered.set(m[1], { id: m[1], name: ent.name, desc: '本地目录自动发现' })
          }
        }
      }
    } catch { /* sandbox fallback */ }

    for (const d of DEFAULT_MATTERS) {
      if (!discovered.has(d.id)) discovered.set(d.id, d)
    }
    for (const [cid, citem] of this.customWorkspaces.entries()) {
      discovered.set(cid, citem)
    }

    return [...discovered.values()]
      .sort((a, b) => {
        const na = Number(a.id)
        const nb = Number(b.id)
        if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb
        return String(a.id).localeCompare(String(b.id))
      })
      .map((item) => {
        const dir = item.customPath || this.#resolveMatterDir(item.name)
        const mounted = existsSync(dir)
        const woHead = mounted ? this.#safeRead(path.join(dir, 'WORKORDERS.md'), 35) : ''
        const openLoops = this.#parseOpenLoops(woHead)
        return {
          id: item.id,
          name: item.name,
          desc: item.desc,
          path: dir,
          mounted,
          openLoopCount: openLoops.filter((l) => !l.done).length,
        }
      })
  }

  getWorkspaceContext(id) {
    const ws = this.listWorkspaces().find((w) => w.id === String(id))
    if (!ws) return null
    const brief = ws.mounted ? this.#safeRead(path.join(ws.path, 'BRIEF.md'), 80) : ''
    const workordersHead = ws.mounted ? this.#safeRead(path.join(ws.path, 'WORKORDERS.md'), 45) : ''
    const openLoops = this.#parseOpenLoops(workordersHead)
    const recentWorkorders = this.#parseWorkorderRows(workordersHead).slice(0, 8)
    const dirs = {}
    for (const d of STANDARD_DIRS) {
      const full = path.join(ws.path, d)
      if (!ws.mounted || !existsSync(full)) {
        dirs[d] = []
      } else {
        try {
          dirs[d] = readdirSync(full)
            .filter((n) => !n.startsWith('.'))
            .slice(0, 30)
            .map((name) => {
              let isDir = false
              try { isDir = statSync(path.join(full, name)).isDirectory() } catch {}
              return { name, isDir }
            })
        } catch {
          dirs[d] = []
        }
      }
    }
    return {
      ...ws,
      brief: brief || ws.desc,
      workordersHead,
      openLoops,
      recentWorkorders,
      dirs,
    }
  }

  // 倒序插入 WORKORDERS.md 表格第 1 行（遵守总控红线）
  prependWorkorder(id, { agent, status = 'DONE', task, outputPath = '—', openLoop = '—' }) {
    const ws = this.listWorkspaces().find((w) => w.id === String(id))
    if (!ws || !ws.mounted) return { ok: false, reason: 'workspace_not_mounted' }
    const file = path.join(ws.path, 'WORKORDERS.md')
    if (!existsSync(file)) return { ok: false, reason: 'workorders_missing' }
    const content = readFileSync(file, 'utf8')
    const marker = '| :--- | :--- | :--- | :--- | :--- | :--- |'
    const idx = content.indexOf(marker)
    if (idx === -1) return { ok: false, reason: 'table_header_not_found' }
    const today = new Date().toISOString().slice(0, 10)
    const clean = (s) => String(s || '—').replace(/\|/g, '｜').replace(/\s+/g, ' ').trim()
    const row = `| ${today} | ${clean(agent)} | ${clean(status)} | ${clean(task)} | ${clean(outputPath)} | ${clean(openLoop)} |`
    const insertPos = idx + marker.length
    const next = content.slice(0, insertPos) + '\n' + row + content.slice(insertPos)
    const tmpFile = path.join(ws.path, `.WORKORDERS.md.tmp.${process.pid}.${Date.now()}`)
    writeFileSync(tmpFile, next, 'utf8')
    renameSync(tmpFile, file)
    return { ok: true, file, row }
  }

  // Orca --precheck 思路：先扫描 local-wiki/wiki/raw/提炼md/ 是否有 pending 文件，无新料绝不唤醒 DSH
  precheckWikiQueue() {
    const candidates = [
      path.join(this.docsRoot, 'local-wiki', 'wiki', 'raw', '提炼md'),
      path.join(this.docsRoot, 'LLMWiki', 'wiki', 'raw', '提炼md'),
    ]
    const dir = candidates.find((d) => existsSync(d))
    if (!dir) {
      return { reachable: false, pendingCount: 0, items: [], shouldWakeDsh: false, dir: candidates[0] }
    }
    const items = []
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.md')) continue
        const head = this.#safeRead(path.join(dir, name), 20)
        const status = /status:\s*ingested/i.test(head) ? 'ingested' : 'pending'
        items.push({ name, status, path: path.join(dir, name) })
      }
    } catch { /* ignore */ }
    const pendingCount = items.filter((i) => i.status === 'pending').length
    return { reachable: true, dir, pendingCount, items: items.slice(0, 30), shouldWakeDsh: pendingCount > 0 }
  }

  #parseOpenLoops(md) {
    const out = []
    for (const line of String(md || '').split('\n')) {
      const m = /^\s*-\s*\[([ xX])\]\s+(.+)$/.exec(line)
      if (m) out.push({ done: m[1].toLowerCase() === 'x', text: m[2].replace(/\*\*/g, '').trim() })
    }
    return out.slice(0, 8)
  }

  #parseWorkorderRows(md) {
    const out = []
    for (const line of String(md || '').split('\n')) {
      if (!line.startsWith('|')) continue
      const cols = line.split('|').slice(1, -1).map((c) => c.trim())
      if (cols.length < 5) continue
      if (/^日期$|^:---/.test(cols[0])) continue
      out.push({
        date: cols[0],
        agent: cols[1],
        status: cols[2],
        task: cols[3],
        output: cols[4],
        todo: cols[5] || '',
      })
    }
    return out
  }
}
