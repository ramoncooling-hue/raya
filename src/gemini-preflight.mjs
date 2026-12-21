import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 2500
const DEFAULT_MAX_BUFFER = 32 * 1024
const DEFAULT_RETRY_DELAY_MS = 350

const PERMISSION_DENIED_RE =
  /permission.?denied|not.?trusted|accessibility.*(?:denied|disabled|permission|required)|kAXErrorAPIDisabled|\bTCC\b|辅助功能权限|无辅助功能权限|权限不足/i
const WINDOW_MISSING_RE = /未找到\s*Gemini\s*主窗口|window\s+not\s+found/i
const COMPOSER_BUSY_RE =
  /(?:composer|input|输入框).*(?:busy|忙碌|生成中|responding|streaming|尚未就绪)|\bcomposer_busy\b|\bbusy\b|忙碌/i

export function normalizePreflightAgent(rawAgent) {
  const s = String(rawAgent || 'DSH').trim().toLowerCase()
  if (s.includes('antigravity') || s === 'ag' || s === 'chief') return 'Antigravity'
  if (s.includes('gemini')) return 'Gemini'
  if (s.includes('codex') || s.includes('openai')) return 'Codex'
  if (s.includes('workbuddy') || s === 'wb') return 'WorkBuddy'
  return 'DSH'
}

export function extractJsonObject(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // fallback to embedded JSON object
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      return null
    }
  }
  return null
}

function defaultExecFile(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      resolve({
        err: err || null,
        stdout: stdout == null ? '' : String(stdout),
        stderr: stderr == null ? '' : String(stderr),
      })
    })
  })
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

export function resolveGeminiAxHelperPath(
  probedAgents,
  { realpathSyncFn = realpathSync, existsSyncFn = existsSync } = {},
) {
  if (!Array.isArray(probedAgents)) return null
  const geminiEntry =
    probedAgents.find(
      (a) => a && a.kind === 'gemini' && String(a.id || '').toLowerCase() === 'gemini' && typeof a.binary === 'string' && a.binary.trim(),
    ) ||
    probedAgents.find(
      (a) => a && a.kind === 'gemini' && typeof a.binary === 'string' && a.binary.trim(),
    )
  if (!geminiEntry) return null

  let realBinary = ''
  try {
    realBinary = realpathSyncFn(geminiEntry.binary)
  } catch {
    return null
  }
  if (!realBinary || path.basename(realBinary) !== 'gemini-app-run') {
    return null
  }

  const helperPath = path.join(path.dirname(realBinary), 'gemini-ax-helper')
  try {
    if (!existsSyncFn(helperPath)) return null
  } catch {
    return null
  }
  return { helperPath, realBinary, agentInfo: geminiEntry }
}

function getNumericExitCode(err) {
  if (!err || typeof err !== 'object') return 0
  if (typeof err.code === 'number' && Number.isInteger(err.code)) return err.code
  if (typeof err.status === 'number' && Number.isInteger(err.status)) return err.status
  return null
}

export function classifyComposerReadyResult({ err = null, stdout = '', stderr = '' } = {}) {
  const outText = String(stdout || '')
  const errText = String(stderr || '')
  const parsed = extractJsonObject(outText) || extractJsonObject(errText)
  const exitCode = getNumericExitCode(err)
  const parsedCode = parsed && Number.isInteger(Number(parsed.code)) ? Number(parsed.code) : null
  const effectiveCode = parsedCode ?? exitCode

  const combinedText = [
    parsed?.error,
    parsed?.reason,
    parsed?.message,
    parsed?.code_name,
    errText,
    outText,
    err?.message,
  ]
    .filter((v) => v != null && String(v).trim() !== '')
    .join(' ')

  // Spawn-level ENOENT/EACCES/timeout should preserve original path rather than claiming TCC denial or missing window
  if (err && typeof err.code === 'string' && ['ENOENT', 'EACCES', 'ENOTDIR', 'ETIMEDOUT'].includes(err.code)) {
    return { kind: 'passthrough', reason: `helper_spawn_${err.code.toLowerCase()}` }
  }
  if (err?.killed) {
    return { kind: 'passthrough', reason: 'helper_timeout' }
  }

  const permissionDenied =
    effectiveCode === 10 ||
    parsed?.permission_denied === true ||
    parsed?.tcc_denied === true ||
    parsed?.accessibility_denied === true ||
    parsed?.accessibility_trusted === false ||
    PERMISSION_DENIED_RE.test(combinedText)
  if (permissionDenied) {
    return { kind: 'permission_denied' }
  }

  if (parsed?.gemini_running === false) {
    return { kind: 'cold_start' }
  }

  const stateStr = String(parsed?.state || parsed?.status || parsed?.composer_state || '').toLowerCase()
  const composerBusy =
    parsed?.busy === true ||
    parsed?.composer_busy === true ||
    parsed?.input_busy === true ||
    ['busy', 'responding', 'streaming', 'generating'].includes(stateStr)
  if (composerBusy) {
    return { kind: 'busy' }
  }

  if (effectiveCode === 11 && parsed?.gemini_running === true) {
    if (WINDOW_MISSING_RE.test(combinedText)) {
      return { kind: 'window_missing' }
    }
    if (parsed?.composer_ready === false || COMPOSER_BUSY_RE.test(combinedText)) {
      return { kind: 'busy' }
    }
    return { kind: 'passthrough', reason: 'helper_exit_11_ambiguous' }
  }

  if (!err) {
    return { kind: 'ready' }
  }

  if (COMPOSER_BUSY_RE.test(combinedText)) {
    return { kind: 'busy' }
  }

  return { kind: 'passthrough', reason: `helper_exit_${effectiveCode ?? 'unknown'}` }
}

async function probeComposerReady(helperPath, { execFileFn, timeoutMs, maxBuffer }) {
  try {
    const res = await execFileFn(helperPath, ['composer-ready'], {
      timeout: timeoutMs,
      maxBuffer,
      windowsHide: true,
    })
    return classifyComposerReadyResult(res || {})
  } catch (err) {
    return classifyComposerReadyResult({
      err,
      stdout: err?.stdout ?? '',
      stderr: err?.stderr ?? '',
    })
  }
}

function computeRemainingSec(cooldown, nowFn) {
  if (!cooldown || typeof cooldown !== 'object') return 0
  if (cooldown.remainingSec != null && Number.isFinite(Number(cooldown.remainingSec))) {
    return Math.max(0, Math.ceil(Number(cooldown.remainingSec)))
  }
  if (cooldown.remainingMs != null && Number.isFinite(Number(cooldown.remainingMs))) {
    return Math.max(0, Math.ceil(Number(cooldown.remainingMs) / 1000))
  }
  if (cooldown.untilMs != null && Number.isFinite(Number(cooldown.untilMs))) {
    return Math.max(0, Math.ceil((Number(cooldown.untilMs) - nowFn()) / 1000))
  }
  return 0
}

export async function runChannelPreflight({
  runtime,
  agent,
  execFileFn = defaultExecFile,
  existsSyncFn = existsSync,
  realpathSyncFn = realpathSync,
  sleepFn = defaultSleep,
  nowFn = () => Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
} = {}) {
  const targetAgent = normalizePreflightAgent(agent)
  if (targetAgent !== 'Gemini' && targetAgent !== 'DSH') {
    return { ok: true, skipped: true, reason: 'agent_not_scoped' }
  }

  if (!runtime || typeof runtime.probeAgents !== 'function') {
    return { ok: true, skipped: true, reason: 'runtime_probe_unavailable' }
  }

  let probedAgents
  try {
    probedAgents = runtime.probeAgents()
  } catch {
    return { ok: true, skipped: true, reason: 'runtime_probe_failed' }
  }
  if (!Array.isArray(probedAgents)) {
    return { ok: true, skipped: true, reason: 'runtime_probe_empty' }
  }

  // 1. DSH / Gemini cooldown 检查：只读，绝不重置 cooldown
  const targetEntry = probedAgents.find(
    (a) => a && String(a.id || '').toLowerCase() === targetAgent.toLowerCase(),
  )
  if (targetEntry?.cooldown?.active === true) {
    const remainingSec = computeRemainingSec(targetEntry.cooldown, nowFn)
    const label = targetEntry.id || targetAgent
    return {
      ok: false,
      status: 409,
      code: 'AGENT_COOLDOWN_ACTIVE',
      agent: label,
      remainingSec,
      error: `${label} 当前处于失败冷却中（剩余 ${remainingSec} 秒），本次任务未派发。请等待冷却结束后重试。`,
    }
  }

  if (targetAgent !== 'Gemini') {
    return { ok: true, state: 'ready' }
  }

  // 2. Gemini 主窗口只读预检：仅限 kind==='gemini' 且真实 binary 为 gemini-app-run 的同目录 gemini-ax-helper
  const helperInfo = resolveGeminiAxHelperPath(probedAgents, { realpathSyncFn, existsSyncFn })
  if (!helperInfo) {
    return { ok: true, skipped: true, reason: 'helper_unavailable' }
  }

  const first = await probeComposerReady(helperInfo.helperPath, {
    execFileFn,
    timeoutMs,
    maxBuffer,
  })
  if (first.kind === 'permission_denied') {
    return {
      ok: false,
      status: 409,
      code: 'GEMINI_ACCESSIBILITY_DENIED',
      agent: 'Gemini',
      error: '缺少 macOS 辅助功能（TCC）权限，无法检查 Gemini 主窗口状态，本次任务未派发。请在系统设置中授予辅助功能权限并打开 Gemini 主窗口后重试。',
    }
  }
  if (first.kind !== 'window_missing') {
    return { ok: true, state: first.kind, ...(first.reason ? { reason: first.reason } : {}) }
  }

  // 3. 明确报告未找到 Gemini 主窗口：短延迟后执行二次只读探针确认
  await sleepFn(retryDelayMs)
  const second = await probeComposerReady(helperInfo.helperPath, {
    execFileFn,
    timeoutMs,
    maxBuffer,
  })
  if (second.kind === 'permission_denied') {
    return {
      ok: false,
      status: 409,
      code: 'GEMINI_ACCESSIBILITY_DENIED',
      agent: 'Gemini',
      error: '缺少 macOS 辅助功能（TCC）权限，无法检查 Gemini 主窗口状态，本次任务未派发。请在系统设置中授予辅助功能权限并打开 Gemini 主窗口后重试。',
    }
  }
  if (second.kind === 'window_missing') {
    return {
      ok: false,
      status: 409,
      code: 'GEMINI_WINDOW_NOT_READY',
      agent: 'Gemini',
      error: 'Gemini 正在运行但未找到主窗口，本次任务未派发。请先打开 Gemini 主窗口后重试。',
    }
  }

  return { ok: true, recovered: true, state: second.kind, ...(second.reason ? { reason: second.reason } : {}) }
}
