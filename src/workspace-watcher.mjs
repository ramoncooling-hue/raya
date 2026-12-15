// 工作区交付物文件系统监听（fs.watch + 防抖，自动同步外部 GUI/脚本落盘的新文件至 SSE 总线）
import { watch, existsSync } from 'node:fs'
import path from 'node:path'

const IGNORE_RE = /(?:^|\/)(?:\.|node_modules|\.git|\.WORKORDERS\.md\.tmp)/

export class WorkspaceWatcher {
  constructor({ registry, debounceMs = 400, onChange } = {}) {
    this.registry = registry
    this.debounceMs = debounceMs
    this.onChange = onChange
    this.watchers = []
    this.timers = new Map() // key -> timer
  }

  start() {
    this.stop()
    const workspaces = this.registry ? this.registry.listWorkspaces() : []
    for (const ws of workspaces) {
      if (!ws.mounted) continue
      for (const sub of ['02-work', '03-deliverables']) {
        const dir = path.join(ws.path, sub)
        if (!existsSync(dir)) continue
        try {
          const watcher = watch(dir, { persistent: false }, (eventType, filename) => {
            const name = String(filename || '')
            if (!name || IGNORE_RE.test(name)) return
            this.#schedule(ws.id, sub, eventType, name)
          })
          watcher.on('error', () => { /* ignore transient fs errors */ })
          this.watchers.push(watcher)
        } catch { /* ignore unsupported watch */ }
      }
    }
    return this.watchers.length
  }

  #schedule(workspaceId, subdir, eventType, filename) {
    const key = `${workspaceId}:${subdir}`
    const prev = this.timers.get(key)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      this.timers.delete(key)
      if (typeof this.onChange === 'function') {
        this.onChange({
          workspaceId,
          subdir,
          eventType,
          filename,
          at: new Date().toISOString(),
        })
      }
    }, this.debounceMs)
    if (typeof timer.unref === 'function') timer.unref()
    this.timers.set(key, timer)
  }

  stop() {
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    for (const w of this.watchers) {
      try { w.close() } catch { /* ignore */ }
    }
    this.watchers = []
  }
}
