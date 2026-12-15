// Agent 发现、注册表（config/agents.json + ~/.config/raya/agents.json）、--env-file 解析与 300s 失败冷却
import { existsSync, readFileSync, readdirSync, statSync, accessSync, constants as fsConstants } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_AGENTS_JSON = path.resolve(HERE, '..', 'config', 'agents.json')

const EXTRA_PATHS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(os.homedir(), '.local', 'bin'),
  path.join(os.homedir(), '.npm-global', 'bin'),
]

function expandHome(p) {
  if (!p) return ''
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function isRunnable(filePath) {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if (/\.(m?js|cjs)$/.test(filePath)) {
      accessSync(filePath, fsConstants.R_OK)
      return true
    }
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function versionSortDesc(a, b) {
  const ta = a.split(/(\d+)/)
  const tb = b.split(/(\d+)/)
  const len = Math.max(ta.length, tb.length)
  for (let i = 0; i < len; i += 1) {
    const pa = ta[i] || ''
    const pb = tb[i] || ''
    if (pa === pb) continue
    const na = /^\d+$/.test(pa) ? Number(pa) : null
    const nb = /^\d+$/.test(pb) ? Number(pb) : null
    if (na !== null && nb !== null) return nb - na
    return pb.localeCompare(pa)
  }
  return 0
}

// 支持简单通配路径（如 ~/Library/Application Support/Claude/claude-code/*/*/claude.app/Contents/MacOS/claude）
export function resolveGlobNewest(pattern) {
  const expanded = expandHome(pattern)
  if (!expanded.includes('*')) return isRunnable(expanded) ? expanded : null

  const parts = expanded.split(path.sep)
  let candidates = [expanded.startsWith(path.sep) ? path.sep : '.']
  for (const part of parts) {
    if (!part) continue
    const next = []
    for (const base of candidates) {
      if (part.includes('*')) {
        const re = new RegExp('^' + part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
        try {
          for (const ent of readdirSync(base)) {
            if (re.test(ent)) next.push(path.join(base, ent))
          }
        } catch { /* ignore */ }
      } else {
        const p = path.join(base, part)
        if (existsSync(p)) next.push(p)
      }
    }
    candidates = next
    if (!candidates.length) return null
  }

  const runnable = candidates.filter(isRunnable).sort(versionSortDesc)
  return runnable[0] || null
}

export function findAgentBinary(spec) {
  if (spec.envKey && process.env[spec.envKey]) {
    const fromEnv = expandHome(process.env[spec.envKey])
    if (isRunnable(fromEnv)) return fromEnv
  }

  const dirs = [...new Set([...EXTRA_PATHS, ...(process.env.PATH || '').split(path.delimiter)])].filter(Boolean)
  for (const name of spec.find || []) {
    for (const dir of dirs) {
      const full = path.join(dir, name)
      if (isRunnable(full)) return full
    }
  }

  for (const pattern of spec.paths || []) {
    const hit = resolveGlobNewest(pattern)
    if (hit) return hit
  }

  return null
}

// 解析 --env-file（支持 export KEY=VALUE 与引号），绝不把密钥写进 agents.json
export function parseEnvFile(envFilePath) {
  const full = expandHome(envFilePath)
  if (!full || !existsSync(full)) {
    throw new Error(`找不到环境变量文件：${full}`)
  }
  const out = {}
  const warnings = []
  try {
    const mode = statSync(full).mode & 0o077
    if (mode !== 0) warnings.push(`环境变量文件 ${full} 权限较宽，建议执行 chmod 600`)
  } catch { /* ignore */ }

  const lines = readFileSync(full, 'utf8').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line
    const eqIdx = cleaned.indexOf('=')
    if (eqIdx <= 0) continue
    const key = cleaned.slice(0, eqIdx).trim()
    let val = cleaned.slice(eqIdx + 1).trim()
    if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === '"' || val[0] === "'")) {
      val = val.slice(1, -1)
    }
    if (key && !key.startsWith('#')) out[key] = val
  }
  return { env: out, warnings }
}

export class AgentRegistry {
  constructor({
    bundledConfigPath = DEFAULT_AGENTS_JSON,
    userConfigPath = process.env.RAYA_AGENTS_CONFIG || path.join(os.homedir(), '.config', 'raya', 'agents.json'),
    cooldownMs = Number(process.env.RAYA_RETRY_COOLDOWN_MS || 300_000),
  } = {}) {
    this.bundledConfigPath = bundledConfigPath
    this.userConfigPath = userConfigPath
    this.cooldownMs = cooldownMs
    this.cooldowns = new Map() // agentId -> { until, reason, failedAt }
  }

  loadSpecs() {
    const merged = new Map()
    const loadFile = (filePath) => {
      if (!filePath || !existsSync(filePath)) return
      try {
        const list = JSON.parse(readFileSync(filePath, 'utf8'))
        if (!Array.isArray(list)) return
        for (const item of list) {
          if (!item || !item.id) continue
          const prev = merged.get(item.id) || {}
          merged.set(item.id, { ...prev, ...item })
        }
      } catch { /* ignore malformed user override */ }
    }
    loadFile(this.bundledConfigPath)
    loadFile(this.userConfigPath)
    return [...merged.values()]
  }

  resolveAgent(idOrAlias) {
    const needle = String(idOrAlias || '').trim().toLowerCase()
    const specs = this.loadSpecs()
    return (
      specs.find(
        (s) =>
          s.id.toLowerCase() === needle ||
          (Array.isArray(s.aliases) && s.aliases.some((a) => String(a).toLowerCase() === needle)),
      ) || null
    )
  }

  recordFailure(agentId, reason) {
    const now = Date.now()
    this.cooldowns.set(agentId, {
      failedAt: new Date(now).toISOString(),
      until: now + this.cooldownMs,
      reason: String(reason || 'unknown').slice(0, 200),
    })
  }

  clearCooldown(agentId) {
    this.cooldowns.delete(agentId)
  }

  getCooldown(agentId, now = Date.now()) {
    const entry = this.cooldowns.get(agentId)
    if (!entry) return null
    if (now >= entry.until) {
      this.cooldowns.delete(agentId)
      return null
    }
    return {
      active: true,
      remainingSec: Math.ceil((entry.until - now) / 1000),
      reason: entry.reason,
      failedAt: entry.failedAt,
    }
  }

  probeAll() {
    const now = Date.now()
    return this.loadSpecs().map((spec) => {
      const binary = spec.kind === 'bridge' ? null : findAgentBinary(spec)
      const cooldown = this.getCooldown(spec.id, now)
      let mode = 'local-diagnostic-fallback'
      if (spec.kind === 'bridge') {
        mode = 'cdp-bridge'
      } else if (binary) {
        if (spec.kind === 'acp') mode = 'acp-stdio'
        else if (spec.kind === 'wb-acp') mode = 'wb-acp'
        else if (spec.kind === 'gemini') mode = path.basename(binary) === 'agy' ? 'agy-flash-fallback' : 'acp-stdio'
        else mode = 'native-cli'
      }
      const ready = spec.kind === 'bridge' ? true : Boolean(binary)
      const status = !ready ? 'unavailable' : cooldown ? 'cooldown' : 'ready'
      return {
        id: spec.id,
        aliases: spec.aliases || [],
        name: spec.name || spec.id,
        role: spec.role || '通用执行节点',
        roleTag: spec.roleTag || 'general',
        quotaTier: spec.quotaTier || 'abundant',
        kind: spec.kind,
        args: spec.args || [],
        login: spec.login || [],
        envFile: spec.envFile || null,
        acceptsProactiveInput: spec.acceptsProactiveInput !== false,
        nativeSteer: Boolean(spec.nativeSteer),
        interactivePermission: Boolean(spec.interactivePermission),
        binary,
        mode,
        nativeReady: ready,
        status,
        cooldown,
      }
    })
  }
}
