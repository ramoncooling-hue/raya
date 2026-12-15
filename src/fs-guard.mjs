// 护栏 #4：工作区执行前后目录快照比对（兼容 git 仓库与普通目录，检测越界改动或汇总交付物）
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'

const IGNORE_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.pytest_cache', 'dist'])

function safeStatSig(fullPath) {
  try {
    const s = statSync(fullPath)
    return `${s.size}:${s.mtimeMs}`
  } catch {
    return null
  }
}

export function takeDirectorySnapshot(folder) {
  if (!folder || !existsSync(folder)) return { mode: 'none', entries: new Map() }

  // 优先用 git --no-optional-locks（速度快且不改写 index）
  try {
    const out = execFileSync(
      'git',
      ['--no-optional-locks', '-C', folder, '-c', 'core.quotePath=false', 'status', '--porcelain', '-uall', '-z'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const entries = new Map()
    const tokens = out.split('\0')
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i]
      if (!entry || entry.length <= 3) continue
      const status = entry.slice(0, 2)
      const rel = entry.slice(3)
      entries.set(rel, `${status}|${safeStatSig(path.join(folder, rel))}`)
      if ((status.includes('R') || status.includes('C')) && i + 1 < tokens.length) {
        i += 1
        const oldRel = tokens[i]
        if (oldRel) entries.set(oldRel, `${status}<-|${safeStatSig(path.join(folder, oldRel))}`)
      }
    }
    return { mode: 'git', entries }
  } catch {
    // 非 git 仓库回退到浅层目录扫描（最多 2000 个文件防卡顿）
  }

  const entries = new Map()
  const stack = ['']
  let count = 0
  while (stack.length && count < 2000) {
    const relDir = stack.pop()
    const absDir = relDir ? path.join(folder, relDir) : folder
    let items
    try { items = readdirSync(absDir, { withFileTypes: true }) } catch { continue }
    for (const ent of items) {
      if (ent.name === '.DS_Store') continue
      const rel = relDir ? path.join(relDir, ent.name) : ent.name
      if (ent.isDirectory()) {
        if (!IGNORE_DIRS.has(ent.name)) stack.push(rel)
      } else {
        entries.set(rel, `|${safeStatSig(path.join(folder, rel))}`)
        count += 1
        if (count >= 2000) break
      }
    }
  }
  return { mode: 'walk', entries }
}

export function diffSnapshots(before, after) {
  if (!before || !after) return []
  const keys = new Set([...before.entries.keys(), ...after.entries.keys()])
  const touched = []
  for (const k of keys) {
    if (before.entries.get(k) !== after.entries.get(k)) touched.push(k)
  }
  return touched.sort()
}
