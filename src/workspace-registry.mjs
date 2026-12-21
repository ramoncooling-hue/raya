// FS-Native 工作区真相索引器（唯一真相源：01-总控规范/MATTERS.md + 已登记的主工作区）
// 替代旧版 lib/workspace-resolver.mjs 的模糊关键词猜测逻辑
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const STANDARD_DIRS = ['01-inputs', '02-work', '03-deliverables', '99-archive']

// 默认事项目录清单（当受沙箱限制只挂载了单个工作区时，自动优雅降级显示其余事项为外部引用）
const DEFAULT_MATTERS = [
  { id: '02', name: '02-raya-control-tower', desc: 'Raya 主工作区。默认主线为 Raya 控制塔、调度、督办、验收、通道和底座。产品板块包括协作项目、MakeSenseTo、学习体验中心' },
  { id: '04', name: '04-industry-research', desc: '企业 AI 工程主线。业务板块包括企业云业务、行业客户A、能源行业、市场报告' },
  { id: '06', name: '06-knowledge-garden', desc: '知识图谱桥 OntoThink 产品研发、商业计划书与品牌资产' },
  { id: '09', name: '09-learning-notes', desc: 'MBA 课程资料、作业与学习笔记' },
]

const LEGACY_06 = DEFAULT_MATTERS.find((d) => d.id === '06')

const EXPLICIT_NEW_MEDIA = {
  id: '13',
  name: '13-media-studio',
  desc: '新媒体工作区（来自 01-总控规范/MATTERS.md 显式登记）',
}

export class WorkspaceRegistry {
  constructor({ docsRoot, activeMatterRoot } = {}) {
    this.docsRoot = docsRoot || process.env.WOAGENT_DOCS_ROOT || path.join(os.homedir(), 'Documents')
    this.activeMatterRoot = activeMatterRoot || process.env.WOAGENT_ACTIVE_MATTER || path.resolve(process.cwd(), '..', '..')
    this.customWorkspaces = new Map()
  }

  #isRealDirectory(dirPath) {
    if (!dirPath) return false
    try {
      const st = lstatSync(dirPath)
      return !st.isSymbolicLink() && st.isDirectory()
    } catch {
      return false
    }
  }

  #hasExplicitNewMediaRegistration(raw) {
    if (!raw) return false
    return /^\s*\|\s*06\s*\|\s*新媒体\s*\|\s*`13`\s*\|/m.test(raw)
  }

  #readMattersRaw() {
    const mattersFile = path.join(this.docsRoot, '01-总控规范', 'MATTERS.md')
    return this.#safeRead(mattersFile)
  }

  registerWorkspace({ id, name, path: dirPath, desc = '本地新建工作区' } = {}) {
    const wsId = String(id || '').trim()
    const wsName = String(name || wsId).trim()
    if (!wsId || !wsName) return null
    const resolvedPath = dirPath ? path.resolve(dirPath) : null
    if (resolvedPath) {
      try {
        const st = lstatSync(resolvedPath)
        if (st.isSymbolicLink() || !st.isDirectory()) return null
      } catch { /* 目录可能尚未创建 */ }
    }

    // 禁止 13-media-studio 落到非 13 的 ID，禁止旧 06 被覆盖为其他目录
    if (wsName === EXPLICIT_NEW_MEDIA.name && wsId !== EXPLICIT_NEW_MEDIA.id) return null
    if (wsId === LEGACY_06.id && wsName !== LEGACY_06.name) return null

    // Reserved workspace mappings never enter the mutable alias map.
    if (wsId === EXPLICIT_NEW_MEDIA.id || wsId === LEGACY_06.id) {
      const fixed = this.listWorkspaces().find(w => w.id === wsId)
      return fixed && fixed.name === wsName && (!resolvedPath || resolvedPath === fixed.path) ? fixed : null
    }
    const existingList = this.listWorkspaces()
    const byId = existingList.find((w) => String(w.id) === wsId)
    if (byId) {
      const sameTarget = byId.name === wsName && (!resolvedPath || path.resolve(byId.path || '') === resolvedPath)
      if (!sameTarget) return null
    }
    if (resolvedPath) {
      const byPath = existingList.find((w) => w.path && path.resolve(w.path) === resolvedPath && String(w.id) !== wsId)
      if (byPath) return null
    }
    const entry = { id: wsId, name: wsName, desc, customPath: resolvedPath }
    this.customWorkspaces.set(wsId, entry)
    return entry
  }

  resolveWorkspaceFolder(rawFolder) {
    const folder = String(rawFolder || '').trim()
    if (!folder || folder.includes('..') || folder.includes('/') || folder.includes('\\') || folder.includes('\0')) {
      return { ok: false, status: 400, code: 'INVALID_FOLDER_NAME', error: '新项目文件夹名不可包含路径分隔符或 ..' }
    }
    const baseDocsRoot = this.docsRoot || path.join(os.homedir(), 'Documents')
    const workspacePath = path.resolve(baseDocsRoot, folder)
    if (path.dirname(workspacePath) !== path.resolve(baseDocsRoot)) {
      return { ok: false, status: 400, code: 'INVALID_FOLDER_NAME', error: '新项目文件夹名不可越界' }
    }

    const existingList = this.listWorkspaces()
    const matchedExisting = existingList.find(
      (w) => (w.path && path.resolve(w.path) === workspacePath) || w.name === folder
    )
    if (matchedExisting) {
      return {
        ok: true,
        existing: true,
        id: String(matchedExisting.id),
        name: matchedExisting.name,
        path: matchedExisting.path || workspacePath,
      }
    }

    // 路径已存在时拒绝软链或非目录文件
    try {
      const st = lstatSync(workspacePath)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, status: 409, code: 'WORKSPACE_PATH_CONFLICT', error: `目标路径已存在且非真实目录：${folder}` }
      }
    } catch { /* 路径尚未存在 */ }

    if (folder === EXPLICIT_NEW_MEDIA.name) {
      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_ID_CONFLICT',
        error: `${EXPLICIT_NEW_MEDIA.name} 仅在真实目录且已于 MATTERS.md 显式登记为 ID ${EXPLICIT_NEW_MEDIA.id} 时可用`,
      }
    }

    const numMatch = /^(0[2-9]|[1-8]\d)-(.+)$/.exec(folder)
    const candidateId = numMatch ? numMatch[1] : folder

    const idOwner = existingList.find((w) => String(w.id) === String(candidateId))
    if (idOwner) {
      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_ID_CONFLICT',
        error: `工作区 ID ${candidateId} 已被 ${idOwner.name} 占用，拒绝覆盖`,
      }
    }

    if (candidateId === EXPLICIT_NEW_MEDIA.id) {
      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_ID_CONFLICT',
        error: `工作区 ID ${EXPLICIT_NEW_MEDIA.id} 已在 MATTERS.md 保留给 ${EXPLICIT_NEW_MEDIA.name}`,
      }
    }

    return {
      ok: true,
      existing: false,
      id: candidateId,
      name: folder,
      path: workspacePath,
    }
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
    const raw = this.#readMattersRaw()
    const discovered = new Map()

    if (raw) {
      const re = /\b(0[2-9]|[1-8]\d)-([^\s|`]+)/g
      let m
      while ((m = re.exec(raw))) {
        const id = m[1]
        const fullName = `${m[1]}-${m[2]}`
        // 13-media-studio 走显式 ID 13 映射，绝不参与旧 06 抢占
        if (fullName === EXPLICIT_NEW_MEDIA.name) continue
        if (id === LEGACY_06.id && fullName !== LEGACY_06.name) continue
        if (!discovered.has(id)) {
          discovered.set(id, { id, name: fullName, desc: '来自 01-总控规范/MATTERS.md' })
        }
      }
    }

    // 补充扫描 docsRoot 下真实存在的 02-* ~ 89-* 目录（排除软链与 99-archive）
    try {
      if (existsSync(this.docsRoot)) {
        for (const ent of readdirSync(this.docsRoot, { withFileTypes: true })) {
          if (ent.isSymbolicLink() || !ent.isDirectory()) continue
          if (ent.name === EXPLICIT_NEW_MEDIA.name) continue
          const m = /^(0[2-9]|[1-8]\d)-(.+)$/.exec(ent.name)
          if (!m) continue
          if (m[1] === LEGACY_06.id && ent.name !== LEGACY_06.name) continue
          if (!this.#isRealDirectory(path.join(this.docsRoot, ent.name))) continue
          if (!discovered.has(m[1])) {
            discovered.set(m[1], { id: m[1], name: ent.name, desc: '本地目录自动发现' })
          }
        }
      }
    } catch { /* sandbox fallback */ }

    // 目录顺序可以调整，历史会话、授权和写锁仍按原 ID 查找。仅对本机这组已登记的名称生效。
    if (raw.includes('<!-- Raya 旧版路径兼容') ||
        DEFAULT_MATTERS.slice(1).every(d => existsSync(path.join(this.docsRoot, d.name)))) {
      for (const [id, entry] of discovered) {
        if (['03-indie-saas', '05-knowledge-garden', '04-企业智能工程', '06-knowledge-garden', '09-learning-notes'].includes(entry.name) ||
            DEFAULT_MATTERS.some(d => d.name === entry.name)) discovered.delete(id)
      }
    }

    // 保留旧四区，并保证旧 06 始终映射为 06-knowledge-garden
    discovered.set(LEGACY_06.id, LEGACY_06)
    for (const d of DEFAULT_MATTERS) {
      if (!discovered.has(d.id)) discovered.set(d.id, d)
    }

    // 显式映射 13-media-studio -> ID 13：仅在真实目录且非软链、MATTERS.md 显式登记且 13 未被抢占时加入
    const newMediaDir = path.join(this.docsRoot, EXPLICIT_NEW_MEDIA.name)
    const hasNewMediaReg = this.#hasExplicitNewMediaRegistration(raw)
    const hasRealNewMediaDir = this.#isRealDirectory(newMediaDir)
    const occupant13 = discovered.get(EXPLICIT_NEW_MEDIA.id) || this.customWorkspaces.get(EXPLICIT_NEW_MEDIA.id)
    const id13Preempted = Boolean(occupant13 && occupant13.name !== EXPLICIT_NEW_MEDIA.name)
    if (hasNewMediaReg && id13Preempted) discovered.delete(EXPLICIT_NEW_MEDIA.id)
    if (hasNewMediaReg && hasRealNewMediaDir && !id13Preempted) {
      discovered.set(EXPLICIT_NEW_MEDIA.id, EXPLICIT_NEW_MEDIA)
    }

    for (const [cid, citem] of this.customWorkspaces.entries()) {
      if (cid === EXPLICIT_NEW_MEDIA.id || citem.name === EXPLICIT_NEW_MEDIA.name) continue
      if (cid === LEGACY_06.id && citem.name !== LEGACY_06.name) continue
      const existing = discovered.get(cid)
      if (existing && existing.name !== citem.name) continue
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
        const mounted = item.id === EXPLICIT_NEW_MEDIA.id && item.name === EXPLICIT_NEW_MEDIA.name
          ? this.#isRealDirectory(dir)
          : existsSync(dir)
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

  // Orca --precheck 思路：先扫描 00-LLMWiki/LLM wiki/raw/提炼md/ 是否有 pending 文件，无新料绝不唤醒 DSH
  precheckWikiQueue() {
    const candidates = [
      path.join(this.docsRoot, '00-LLMWiki', 'LLM wiki', 'raw', '提炼md'),
      path.join(this.docsRoot, 'LLMWiki', 'LLM wiki', 'raw', '提炼md'),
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
