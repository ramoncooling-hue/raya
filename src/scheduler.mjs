// 轻量定时巡检调度器（Orca --precheck 思路：先执行廉价本地预检，无新增待处理项直接 skipped_precheck 零 Token 跳过）
export class RayaScheduler {
  constructor({ dispatchJob, notify } = {}) {
    this.dispatchJob = dispatchJob
    this.notify = notify
    this.jobs = new Map() // id -> job
    this.timers = new Map() // id -> interval handle
  }

  addJob({
    id,
    name,
    intervalMs = 30 * 60 * 1000,
    workspaceId = '02',
    agent = 'DSH',
    accessMode = 'read',
    prompt,
    precheck = null,
    enabled = true,
  }) {
    const job = {
      id: String(id),
      name: String(name || id),
      intervalMs: Number(intervalMs),
      workspaceId,
      agent,
      accessMode,
      prompt: String(prompt || ''),
      precheck,
      enabled: Boolean(enabled),
      lastRunAt: null,
      lastResult: null,
      runs: 0,
      skipped: 0,
    }
    this.jobs.set(job.id, job)
    return this.#publicJob(job)
  }

  #publicJob(job) {
    return {
      id: job.id,
      name: job.name,
      intervalMs: job.intervalMs,
      workspaceId: job.workspaceId,
      agent: job.agent,
      accessMode: job.accessMode,
      enabled: job.enabled,
      lastRunAt: job.lastRunAt,
      lastResult: job.lastResult,
      runs: job.runs,
      skipped: job.skipped,
    }
  }

  listJobs() {
    return [...this.jobs.values()].map((j) => this.#publicJob(j))
  }

  async runJobNow(id) {
    const job = this.jobs.get(String(id))
    if (!job) return { ok: false, error: '定时任务不存在' }
    job.lastRunAt = new Date().toISOString()

    // --precheck 零消耗门禁：无新料直接跳过，绝不唤醒模型
    if (typeof job.precheck === 'function') {
      const check = await job.precheck()
      if (!check || !check.shouldRun) {
        job.skipped += 1
        job.lastResult = { status: 'skipped_precheck', reason: (check && check.reason) || '无新增待处理项' }
        return { ok: true, ...job.lastResult, job: this.#publicJob(job) }
      }
    }

    job.runs += 1
    const res =
      typeof this.dispatchJob === 'function'
        ? await this.dispatchJob({
            workspaceId: job.workspaceId,
            agent: job.agent,
            accessMode: job.accessMode,
            title: `[定时巡检] ${job.name}`,
            prompt: job.prompt,
          })
        : { ok: true, simulated: true }

    job.lastResult = {
      status: res && res.ok ? 'dispatched' : 'failed',
      sessionId: res?.session?.id || null,
      error: res && !res.ok ? res.error : null,
    }
    if (typeof this.notify === 'function' && res && res.ok && res.session) {
      this.notify('receipt', {
        workspaceId: job.workspaceId,
        agent: job.agent,
        accessMode: job.accessMode,
        sessionId: res.session.id,
        prompt: `[定时巡检] ${job.name}`,
      }).catch(() => {})
    }
    return { ok: Boolean(res && res.ok), ...job.lastResult, job: this.#publicJob(job) }
  }

  start() {
    this.stop()
    for (const job of this.jobs.values()) {
      if (!job.enabled || job.intervalMs <= 0) continue
      const timer = setInterval(() => {
        this.runJobNow(job.id).catch(() => {})
      }, job.intervalMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.timers.set(job.id, timer)
    }
  }

  stop() {
    for (const t of this.timers.values()) clearInterval(t)
    this.timers.clear()
  }
}
