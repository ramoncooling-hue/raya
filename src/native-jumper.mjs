import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function shellSingleQuote(value) {
  const str = String(value ?? '').replace(/[\r\n\0]+/g, ' ')
  return `'${str.replace(/'/g, "'\\''")}'`
}

function appleScriptEscape(value) {
  return String(value ?? '')
    .replace(/[\r\n\0]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
}

function normalizeAgentKey(agent) {
  const lower = String(agent || '').trim().toLowerCase()
  if (lower.includes('gemini')) return 'gemini'
  if (lower.includes('dsh') || lower.includes('claude')) return 'dsh'
  if (lower.includes('antigravity') || lower === 'ag') return 'antigravity'
  if (lower.includes('codex') || lower.includes('openai')) return 'codex'
  if (lower.includes('workbuddy') || lower.includes('wb')) return 'workbuddy'
  return ''
}

function resolveGeminiAxHelper() {
  try {
    const cliPath = path.join(os.homedir(), '.local', 'bin', 'gemini-app-run')
    if (!fs.existsSync(cliPath)) return null
    const realCliPath = fs.realpathSync(cliPath)
    const helperPath = path.join(path.dirname(realCliPath), 'gemini-ax-helper')
    if (fs.existsSync(helperPath)) return helperPath
  } catch {
    // ignore missing helper
  }
  return null
}

function buildTerminalAppleScript(shellCommand) {
  const escaped = appleScriptEscape(shellCommand)
  return `tell application "Terminal"\nactivate\ndo script "${escaped}"\nend tell`
}

async function defaultExec(cmd, args) {
  return execFileAsync(cmd, args, { timeout: 10000 })
}

export async function jumpToNativeAgent(
  { agent, workspacePath = '', externalSid = '', title = '' } = {},
  { execFn = null } = {}
) {
  const runCmd = typeof execFn === 'function' ? execFn : defaultExec
  const key = normalizeAgentKey(agent)
  const cleanWorkspacePath = String(workspacePath || '').trim()
  const cleanSid = String(externalSid || '').trim()
  const cleanTitle = String(title || '').trim()

  if (!key) {
    return {
      ok: false,
      agent: String(agent || 'unknown'),
      error: 'unsupported_agent',
      detail: `不支持的原生 Agent：${agent || '空'}`,
    }
  }

  try {
    if (key === 'gemini') {
      const helperPath = resolveGeminiAxHelper()
      await runCmd('open', ['-a', 'Gemini'])

      if (cleanSid.startsWith('sidebar.conversation.') && helperPath) {
        let focused = false
        try {
          await runCmd(helperPath, ['focus', cleanSid])
          focused = true
        } catch {
          focused = false
        }
        return {
          ok: true,
          agent: 'Gemini',
          method: focused ? 'ax-helper' : 'open-app',
          target: cleanSid,
          commandPreview: focused
            ? `open -a Gemini && ${helperPath} focus ${shellSingleQuote(cleanSid)}`
            : 'open -a Gemini',
          detail: focused
            ? `已唤起 Gemini 并尝试定位会话 ${cleanSid}`
            : `已唤起 Gemini（辅助定位未生效，会话 ID：${cleanSid}）`,
        }
      }

      return {
        ok: true,
        agent: 'Gemini',
        method: 'open-app',
        target: cleanSid || 'Gemini',
        commandPreview: 'open -a Gemini',
        detail: cleanSid
          ? `已唤起 Gemini 原生应用（会话：${cleanSid}）`
          : '已唤起 Gemini 原生应用',
      }
    }

    if (key === 'dsh') {
      const parts = []
      if (cleanWorkspacePath) {
        parts.push(`cd ${shellSingleQuote(cleanWorkspacePath)}`)
      }
      if (cleanSid) {
        parts.push(`dsh --resume ${shellSingleQuote(cleanSid)}`)
      } else {
        parts.push('dsh')
      }
      const shellCmd = parts.join(' && ')
      const script = buildTerminalAppleScript(shellCmd)
      await runCmd('osascript', ['-e', script])

      return {
        ok: true,
        agent: 'DSH',
        method: 'terminal-osascript',
        target: cleanSid || cleanWorkspacePath || 'dsh',
        commandPreview: shellCmd,
        detail: cleanSid
          ? `已在 Terminal 中恢复 DSH 会话 ${cleanSid}`
          : '已在 Terminal 中打开 DSH',
      }
    }

    if (key === 'antigravity') {
      const openArgs = cleanWorkspacePath ? ['-a', 'Antigravity', cleanWorkspacePath] : ['-a', 'Antigravity']
      await runCmd('open', openArgs)

      const commandPreview = cleanWorkspacePath
        ? `open -a Antigravity ${shellSingleQuote(cleanWorkspacePath)}`
        : 'open -a Antigravity'

      return {
        ok: true,
        agent: 'Antigravity',
        method: 'open-app',
        target: cleanWorkspacePath || 'Antigravity',
        copiedSid: cleanSid || null,
        commandPreview,
        detail: cleanSid
          ? `已打开 Antigravity${cleanWorkspacePath ? `（${cleanWorkspacePath}）` : ''}，可参考会话 ID：${cleanSid}`
          : `已打开 Antigravity${cleanWorkspacePath ? `（${cleanWorkspacePath}）` : ''}`,
      }
    }

    if (key === 'codex') {
      if (cleanSid) {
        const parts = []
        if (cleanWorkspacePath) {
          parts.push(`cd ${shellSingleQuote(cleanWorkspacePath)}`)
        }
        parts.push(`codex resume ${shellSingleQuote(cleanSid)}`)
        const shellCmd = parts.join(' && ')
        const script = buildTerminalAppleScript(shellCmd)
        await runCmd('osascript', ['-e', script])

        return {
          ok: true,
          agent: 'Codex',
          method: 'terminal-osascript',
          target: cleanSid,
          commandPreview: shellCmd,
          detail: `已在 Terminal 中恢复 Codex 会话 ${cleanSid}`,
        }
      }

      let appName = 'Codex'
      try {
        await runCmd('open', ['-a', 'Codex'])
      } catch {
        appName = 'ChatGPT'
        await runCmd('open', ['-a', 'ChatGPT'])
      }

      return {
        ok: true,
        agent: 'Codex',
        method: 'open-app',
        target: appName,
        commandPreview: `open -a ${appName}`,
        detail: `已唤起 ${appName} 原生应用${cleanTitle ? `（${cleanTitle}）` : ''}`,
      }
    }

    // workbuddy
    await runCmd('open', ['-a', 'WorkBuddy'])
    return {
      ok: true,
      agent: 'WorkBuddy',
      method: 'open-app',
      target: 'WorkBuddy',
      commandPreview: 'open -a WorkBuddy',
      detail: '已唤起 WorkBuddy 原生应用',
    }
  } catch (err) {
    return {
      ok: false,
      agent: String(agent || key),
      error: 'jump_failed',
      detail: err?.message || '唤起原生应用失败',
    }
  }
}
