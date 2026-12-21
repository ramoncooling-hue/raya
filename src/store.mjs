// 单进程 SQLite WAL 持久化层（Node 25 内置 node:sqlite，零外部依赖）
// 彻底消灭旧架构中 core 与插件无锁并发 read-modify-write 丢数据的问题
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, appendFileSync, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export class RayaStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    mkdirSync(dataDir, { recursive: true })
    this.dbPath = path.join(dataDir, 'raya.sqlite')
    this.decisionsLog = path.join(dataDir, 'decisions.jsonl')
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this._txDepth = 0
    this.#initSchema()
  }

  // 同步事务包装（BEGIN IMMEDIATE 保证同一事件循环与跨调用写准入原子性，支持重入）
  runInTransaction(fn) {
    if (typeof fn !== 'function') throw new Error('runInTransaction requires a function')
    const isOuter = this._txDepth === 0
    this._txDepth += 1
    if (isOuter) this.db.exec('BEGIN IMMEDIATE;')
    try {
      const result = fn()
      if (isOuter) this.db.exec('COMMIT;')
      return result
    } catch (err) {
      if (isOuter) {
        try {
          this.db.exec('ROLLBACK;')
        } catch { /* ignore */ }
      }
      throw err
    } finally {
      this._txDepth -= 1
    }
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        title TEXT NOT NULL,
        state_json TEXT NOT NULL,
        live_step TEXT NOT NULL DEFAULT '空闲',
        external_sid TEXT,
        access_mode TEXT NOT NULL DEFAULT 'read',
        active_pid INTEGER,
        active_pgid INTEGER,
        origin TEXT NOT NULL DEFAULT 'raya',
        source_cwd TEXT,
        engine TEXT DEFAULT 'native',
        t3_thread_id TEXT,
        last_event_seq INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS channel_events (
        event_id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS personal_todos (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual',
        workspace_id TEXT,
        due_text TEXT,
        goal TEXT,
        done INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS calendar_overrides (
        event_id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        start_hour REAL NOT NULL,
        duration REAL NOT NULL,
        time_text TEXT NOT NULL,
        note TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspace_read_acks (
        workspace_id TEXT PRIMARY KEY,
        acked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        who TEXT NOT NULL,
        content TEXT NOT NULL,
        trace_meta TEXT,
        steps_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS queue_items (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        text TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'queue',
        status TEXT NOT NULL DEFAULT 'queued',
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'approval',
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision_reason TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pipelines (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'semi_auto',
        stages_json TEXT NOT NULL,
        current_stage INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        parent_permission TEXT DEFAULT 'auto-accept-edits',
        escalation_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_dispatches (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL DEFAULT 'feishu',
        user_id TEXT,
        chat_id TEXT,
        raw_text TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        resolved_session_id TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_ws ON sessions(workspace_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_sess ON messages(session_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_queue_sess ON queue_items(session_id, status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, workspace_id);
      CREATE INDEX IF NOT EXISTS idx_pipelines_ws ON pipelines(workspace_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pending_dispatches_status ON pending_dispatches(status, created_at DESC);
    `)
    // Step 1: 跨 Agent 互派协同（orch_* 4 张表；DecisionGate 复用 approvals 表，不另建）
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orch_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        parent_permission TEXT NOT NULL DEFAULT 'auto-accept-edits',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orch_tasks (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        parent_task_id TEXT,
        depth INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        spec TEXT NOT NULL,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        rework_count INTEGER NOT NULL DEFAULT 0,
        max_rework INTEGER NOT NULL DEFAULT 3,
        result_summary TEXT,
        result_files_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES orch_runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS orch_dispatches (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        from_session_id TEXT NOT NULL,
        to_agent TEXT NOT NULL,
        to_model TEXT,
        to_session_id TEXT,
        workspace_id TEXT NOT NULL,
        write_scope TEXT NOT NULL DEFAULT 'read-only',
        permission TEXT NOT NULL DEFAULT 'read-only',
        status TEXT NOT NULL DEFAULT 'queued',
        created_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (run_id) REFERENCES orch_runs(id) ON DELETE CASCADE,
        FOREIGN KEY (task_id) REFERENCES orch_tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS orch_messages (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT,
        dispatch_id TEXT,
        from_session_id TEXT,
        to_session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        read_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES orch_runs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_orch_runs_ws ON orch_runs(workspace_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orch_tasks_run ON orch_tasks(run_id, status);
      CREATE INDEX IF NOT EXISTS idx_orch_dispatches_ws ON orch_dispatches(workspace_id, status);
      CREATE INDEX IF NOT EXISTS idx_orch_messages_inbox ON orch_messages(to_session_id, read_at, created_at ASC);

      CREATE TABLE IF NOT EXISTS importer_filters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        external_sid TEXT,
        agent TEXT,
        reason TEXT NOT NULL DEFAULT 'hidden',
        title_pattern TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_importer_filters_sid ON importer_filters(external_sid);
    `)
    // 兼容存量库增量迁移
    const cols = new Set(this.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name))
    if (!cols.has('access_mode')) this.db.exec("ALTER TABLE sessions ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'read';")
    if (!cols.has('active_pid')) this.db.exec('ALTER TABLE sessions ADD COLUMN active_pid INTEGER;')
    if (!cols.has('active_pgid')) this.db.exec('ALTER TABLE sessions ADD COLUMN active_pgid INTEGER;')
    if (!cols.has('origin')) this.db.exec("ALTER TABLE sessions ADD COLUMN origin TEXT NOT NULL DEFAULT 'raya';")
    if (!cols.has('source_cwd')) this.db.exec('ALTER TABLE sessions ADD COLUMN source_cwd TEXT;')
    if (!cols.has('engine')) this.db.exec("ALTER TABLE sessions ADD COLUMN engine TEXT DEFAULT 'native';")
    if (!cols.has('t3_thread_id')) this.db.exec('ALTER TABLE sessions ADD COLUMN t3_thread_id TEXT;')
    if (!cols.has('last_event_seq')) this.db.exec('ALTER TABLE sessions ADD COLUMN last_event_seq INTEGER DEFAULT 0;')
    if (!cols.has('pinned')) this.db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;')
    if (!cols.has('hidden')) this.db.exec('ALTER TABLE sessions ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;')
    if (!cols.has('user_marked_noise')) this.db.exec('ALTER TABLE sessions ADD COLUMN user_marked_noise INTEGER NOT NULL DEFAULT 0;')
    if (!cols.has('native_channel')) this.db.exec('ALTER TABLE sessions ADD COLUMN native_channel TEXT;')
    if (!cols.has('cli_external_sid')) this.db.exec('ALTER TABLE sessions ADD COLUMN cli_external_sid TEXT;')
    const pipeCols = new Set(this.db.prepare('PRAGMA table_info(pipelines)').all().map((c) => c.name))
    if (!pipeCols.has('parent_permission')) {
      this.db.exec("ALTER TABLE pipelines ADD COLUMN parent_permission TEXT DEFAULT 'auto-accept-edits';")
    }
    if (!pipeCols.has('escalation_json')) {
      this.db.exec('ALTER TABLE pipelines ADD COLUMN escalation_json TEXT;')
    }
  }

  // 轻量摘要查询（不加载 messages/queue/approvals，彻底消除列表页 N+1；附带 initiator 供方案 B 左栏严格过滤自动子对话）
  listSessionsSummary(workspaceId) {
    const orchChildIds = new Set(
      this.db
        .prepare("SELECT to_session_id FROM orch_dispatches WHERE to_session_id IS NOT NULL AND to_session_id != ''")
        .all()
        .map((r) => r.to_session_id),
    )
    const stmt = workspaceId
      ? this.db.prepare(
          'SELECT id, workspace_id, agent, title, state_json, live_step, external_sid, native_channel, cli_external_sid, access_mode, active_pid, active_pgid, origin, source_cwd, engine, t3_thread_id, last_event_seq, pinned, hidden, user_marked_noise, created_at, updated_at FROM sessions WHERE workspace_id = ? ORDER BY pinned DESC, updated_at DESC',
        )
      : this.db.prepare(
          'SELECT id, workspace_id, agent, title, state_json, live_step, external_sid, native_channel, cli_external_sid, access_mode, active_pid, active_pgid, origin, source_cwd, engine, t3_thread_id, last_event_seq, pinned, hidden, user_marked_noise, created_at, updated_at FROM sessions ORDER BY pinned DESC, updated_at DESC',
        )
    const rows = workspaceId ? stmt.all(workspaceId) : stmt.all()
    return rows.map((row) => {
      const origin = row.origin || 'raya'
      const isAgentSpawned =
        Boolean(row.user_marked_noise) ||
        String(row.id || '').startsWith('sess-orch-') ||
        orchChildIds.has(row.id) ||
        origin === 'orch' ||
        origin === 'pipeline' ||
        origin === 'auto_worker'
      const initiator = isAgentSpawned
        ? 'agent_spawned'
        : origin === 'imported'
          ? 'human_native'
          : 'human_raya'
      return {
        id: row.id,
        workspaceId: row.workspace_id,
        agent: row.agent,
        title: row.title,
        state: JSON.parse(row.state_json),
        liveStep: row.live_step,
        externalSid: row.external_sid,
        nativeChannel: row.native_channel || null,
        cliExternalSid: row.cli_external_sid || null,
        accessMode: row.access_mode || 'read',
        activePid: row.active_pid || null,
        activePgid: row.active_pgid || null,
        origin,
        originType: origin === 'imported' ? 'native' : 'raya',
        initiator,
        pinned: Boolean(row.pinned),
        hidden: Boolean(row.hidden),
        userMarkedNoise: Boolean(row.user_marked_noise),
        sourceCwd: row.source_cwd || null,
        engine: row.engine || 'native',
        t3ThreadId: row.t3_thread_id || null,
        lastEventSeq: Number(row.last_event_seq || 0),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }
    })
  }

  listSessions(workspaceId) {
    const stmt = workspaceId
      ? this.db.prepare('SELECT * FROM sessions WHERE workspace_id = ? ORDER BY pinned DESC, updated_at DESC')
      : this.db.prepare('SELECT * FROM sessions ORDER BY pinned DESC, updated_at DESC')
    const rows = workspaceId ? stmt.all(workspaceId) : stmt.all()
    return rows.map((r) => this.#hydrateSession(r))
  }

  getSession(id) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id)
    return row ? this.#hydrateSession(row) : null
  }

  #hydrateSession(row) {
    const msgs = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(row.id)
      .map((m) => ({
        id: m.id,
        role: m.role,
        who: m.who,
        content: m.content,
        traceMeta: m.trace_meta || '',
        steps: m.steps_json ? JSON.parse(m.steps_json) : [],
        createdAt: m.created_at,
      }))
    const queue = this.db
      .prepare("SELECT * FROM queue_items WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC")
      .all(row.id)
    const approvals = this.db
      .prepare("SELECT * FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at DESC")
      .all(row.id)
    const origin = row.origin || 'raya'
    const isOrchChild =
      Boolean(row.user_marked_noise) ||
      String(row.id || '').startsWith('sess-orch-') ||
      origin === 'orch' ||
      origin === 'pipeline' ||
      origin === 'auto_worker' ||
      Boolean(this.db.prepare('SELECT 1 FROM orch_dispatches WHERE to_session_id = ? LIMIT 1').get(row.id))
    const initiator = isOrchChild
      ? 'agent_spawned'
      : origin === 'imported'
        ? 'human_native'
        : 'human_raya'
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      agent: row.agent,
      title: row.title,
      state: JSON.parse(row.state_json),
      liveStep: row.live_step,
      externalSid: row.external_sid,
      nativeChannel: row.native_channel || null,
      cliExternalSid: row.cli_external_sid || null,
      accessMode: row.access_mode || 'read',
      activePid: row.active_pid || null,
      activePgid: row.active_pgid || null,
      origin,
      originType: origin === 'imported' ? 'native' : 'raya',
      initiator,
      pinned: Boolean(row.pinned),
      hidden: Boolean(row.hidden),
      userMarkedNoise: Boolean(row.user_marked_noise),
      sourceCwd: row.source_cwd || null,
      engine: row.engine || 'native',
      t3ThreadId: row.t3_thread_id || null,
      lastEventSeq: Number(row.last_event_seq || 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messages: msgs,
      queue,
      pendingApprovals: approvals,
      approvals,
    }
  }

  createSession({
    id,
    workspaceId,
    agent,
    title,
    state,
    accessMode = 'read',
    liveStep = '已初始化 · 随时可下发任务',
    origin = 'raya',
    externalSid = null,
    sourceCwd = null,
    engine = 'native',
    t3ThreadId = null,
    lastEventSeq = 0,
  }) {
    const now = new Date().toISOString()
    const mode = accessMode === 'write' ? 'write' : 'read'
    const safeEngine = engine === 't3' ? 't3' : 'native'
    this.db
      .prepare(
        `INSERT INTO sessions (id, workspace_id, agent, title, state_json, live_step, external_sid, access_mode, origin, source_cwd, engine, t3_thread_id, last_event_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceId,
        agent,
        title,
        JSON.stringify(state),
        liveStep,
        externalSid,
        mode,
        origin,
        sourceCwd,
        safeEngine,
        t3ThreadId,
        Number(lastEventSeq || 0),
        now,
        now,
      )
    return this.getSession(id)
  }

  updateSessionT3Meta(id, { engine, t3ThreadId, lastEventSeq } = {}) {
    const current = this.db.prepare('SELECT engine, t3_thread_id, last_event_seq FROM sessions WHERE id = ?').get(id)
    if (!current) return null
    const now = new Date().toISOString()
    const nextEngine = engine !== undefined ? (engine === 't3' ? 't3' : 'native') : current.engine || 'native'
    const nextThreadId = t3ThreadId !== undefined ? t3ThreadId : current.t3_thread_id
    const nextSeq = lastEventSeq !== undefined ? Number(lastEventSeq || 0) : Number(current.last_event_seq || 0)
    this.db
      .prepare('UPDATE sessions SET engine = ?, t3_thread_id = ?, last_event_seq = ?, updated_at = ? WHERE id = ?')
      .run(nextEngine, nextThreadId, nextSeq, now, id)
    return this.getSession(id)
  }

  // 幂等吸纳外部工具历史会话（不覆盖已人工归位的工作区）
  upsertImportedSession({ workspaceId = 'inbox', agent, title, externalSid, nativeChannel = null, sourceCwd = '', updatedAt, summaryText = '', messages = [] }) {
    const ts = updatedAt || new Date().toISOString()
    // 派生副本去重：若该 agv-cli 会话已被某桌面会话绑定为 cli_external_sid，则跳过不重复建条目
    if (externalSid) {
      const boundParent = this.db
        .prepare('SELECT id, updated_at FROM sessions WHERE agent = ? AND cli_external_sid = ? AND (external_sid IS NULL OR external_sid != ?)')
        .get(agent, externalSid, externalSid)
      if (boundParent) {
        if (!boundParent.updated_at || String(ts) > String(boundParent.updated_at)) {
          this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(ts, boundParent.id)
        }
        return { created: false, skipped: true, session: this.getSession(boundParent.id) }
      }
    }
    const existing = this.db
      .prepare('SELECT id, workspace_id, title, native_channel, cli_external_sid, live_step FROM sessions WHERE agent = ? AND external_sid = ?')
      .get(agent, externalSid)
    const honestAgyLiveStep = (ch) =>
      ch === 'agv-cli'
        ? '已同步 AGV CLI 对话（AGV 桌面端可见可续聊）'
        : '已同步 AGV 桌面历史（首次回复将绑定双向 CLI 通道）'
    if (existing) {
      const nextWs = existing.workspace_id === 'inbox' && workspaceId && workspaceId !== 'inbox' ? workspaceId : existing.workspace_id
      const nextChannel = nativeChannel || existing.native_channel || null
      const nextCliSid = existing.cli_external_sid || (nextChannel === 'agv-cli' ? externalSid : null)
      const nextLiveStep =
        agent === 'Antigravity' && existing.live_step === '已同步本机 Antigravity 对话'
          ? honestAgyLiveStep(nextChannel)
          : existing.live_step
      this.db
        .prepare('UPDATE sessions SET workspace_id = ?, title = ?, source_cwd = ?, native_channel = ?, cli_external_sid = ?, live_step = ?, updated_at = ? WHERE id = ?')
        .run(nextWs, title || existing.title, sourceCwd || null, nextChannel, nextCliSid, nextLiveStep, ts, existing.id)
      // 若导入了完整真实多轮消息，且当前会话无用户本地新发消息，比对条数或最后一条内容有变化即刷新为最新完整对话
      if (Array.isArray(messages) && messages.length > 0) {
        const curMsgs = this.db.prepare('SELECT id, content, trace_meta FROM messages WHERE session_id = ? ORDER BY id ASC').all(existing.id)
        const hasLocalMsgs = curMsgs.some((m) => !String(m.trace_meta || '').includes('origin=imported'))
        const lastCur = curMsgs.length ? String(curMsgs[curMsgs.length - 1].content || '') : ''
        const lastNew = String(messages[messages.length - 1].content || '').slice(0, 4000)
        if (!hasLocalMsgs && (curMsgs.length !== messages.length || lastCur !== lastNew)) {
          this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(existing.id)
          for (const m of messages) {
            this.addMessage({
              sessionId: existing.id,
              role: m.role === 'user' ? 'user' : 'agent',
              who: m.who || (m.role === 'user' ? 'Owner' : agent),
              content: String(m.content || '').slice(0, 4000),
              traceMeta: `origin=imported · externalSid=${externalSid}`,
            })
          }
        }
      }
      return { created: false, session: this.getSession(existing.id) }
    }
    const id = `imp-${String(agent || 'ext').toLowerCase().replace(/[^a-z0-9]/g, '')}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const initState = {
      phase: 'idle',
      epoch: 0,
      activeDispatchId: null,
      requiresAction: { approval: 0, auth: 0, question: 0 },
      queueDepth: 0,
      capabilities: {
        acceptsProactiveInput: true,
        nativeSteer: agent === 'WorkBuddy',
        interactivePermission: agent === 'DSH' || agent === 'WorkBuddy',
      },
    }
    const initCliSid = nativeChannel === 'agv-cli' ? externalSid : null
    const initLiveStep = agent === 'Antigravity' ? honestAgyLiveStep(nativeChannel) : `已同步本机 ${agent} 对话`
    this.db
      .prepare(
        `INSERT INTO sessions (id, workspace_id, agent, title, state_json, live_step, external_sid, native_channel, cli_external_sid, access_mode, origin, source_cwd, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'read', 'imported', ?, ?, ?)`,
      )
      .run(id, workspaceId || 'inbox', agent, title || `${agent} 导入会话`, JSON.stringify(initState), initLiveStep, externalSid, nativeChannel || null, initCliSid, sourceCwd || null, ts, ts)
    if (Array.isArray(messages) && messages.length > 0) {
      for (const m of messages) {
        this.addMessage({
          sessionId: id,
          role: m.role === 'user' ? 'user' : 'agent',
          who: m.who || (m.role === 'user' ? 'Owner' : agent),
          content: String(m.content || '').slice(0, 4000),
          traceMeta: `origin=imported · externalSid=${externalSid}`,
        })
      }
    } else if (summaryText) {
      this.addMessage({
        sessionId: id,
        role: 'agent',
        who: agent,
        content: summaryText,
        traceMeta: `origin=imported · externalSid=${externalSid}`,
      })
    }
    return { created: true, session: this.getSession(id) }
  }

  assignSessionWorkspace(sessionId, workspaceId) {
    const row = this.db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId)
    if (!row) return null
    const now = new Date().toISOString()
    this.db.prepare('UPDATE sessions SET workspace_id = ?, updated_at = ? WHERE id = ?').run(String(workspaceId), now, sessionId)
    return this.getSession(sessionId)
  }

  setActiveProcess(sessionId, { pid = null, pgid = null } = {}) {
    this.db.prepare('UPDATE sessions SET active_pid = ?, active_pgid = ? WHERE id = ?').run(pid, pgid, sessionId)
  }

  clearActiveProcess(sessionId) {
    this.db.prepare('UPDATE sessions SET active_pid = NULL, active_pgid = NULL WHERE id = ?').run(sessionId)
  }

  // 查询同工作区全部正在运行的 write 租约持有会话
  listWorkspaceWriteHolders(workspaceId, excludeSessionId = null) {
    const rows = this.listSessionsSummary(workspaceId)
    return rows.filter(
      (s) =>
        s.id !== excludeSessionId &&
        s.accessMode === 'write' &&
        (s.state.phase === 'starting' || s.state.phase === 'running'),
    )
  }

  // 查询同工作区是否已有正在运行的 write 租约持有者
  getWorkspaceWriteHolder(workspaceId, excludeSessionId = null) {
    return this.listWorkspaceWriteHolders(workspaceId, excludeSessionId)[0] || null
  }

  // Startup Reconcile：重启/崩溃自恢复，将卡在 starting/running 的会话收敛并清理残留孤儿进程组
  reconcileInterruptedSessions(onOrphanProcess,keepNativeUnknown=null) {
    const rows = this.listSessionsSummary()
    const recovered = []
    const now = new Date().toISOString()
    for (const s of rows) {
      if (s.state.phase !== 'starting' && s.state.phase !== 'running') continue
      if(keepNativeUnknown?.(s.id)===true){
        this.db.prepare('UPDATE sessions SET live_step=?,active_pid=NULL,active_pgid=NULL,updated_at=? WHERE id=?')
          .run('连接中断 · 原生状态未知；未取消，未重派。',now,s.id)
        continue
      }
      if (typeof onOrphanProcess === 'function' && (s.activePid || s.activePgid)) {
        try {
          onOrphanProcess({ id: s.id, pid: s.activePid, pgid: s.activePgid })
        } catch { /* ignore */ }
      }
      const nextState = {
        ...s.state,
        phase: 'error',
        epoch: (s.state.epoch || 0) + 1,
        errorReason: 'daemon_restarted',
        requiresAction: { approval: 0, auth: 0, question: 0 },
      }
      this.db
        .prepare('UPDATE sessions SET state_json = ?, live_step = ?, active_pid = NULL, active_pgid = NULL, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(nextState), '服务已重启 · 上一回合已安全中断，可重新发单', now, s.id)
      recovered.push(s.id)
    }
    return recovered
  }

  // 飞书/外部通道事件幂等去重（返回 true 表示首次认领成功，false 表示重复事件）
  claimChannelEvent(eventId, channel = 'feishu') {
    const cleanId = String(eventId || '').trim()
    if (!cleanId) return false
    const now = new Date().toISOString()
    const res = this.db
      .prepare('INSERT OR IGNORE INTO channel_events (event_id, channel, created_at) VALUES (?, ?, ?)')
      .run(cleanId, channel, now)
    return Number(res.changes || 0) > 0
  }

  // 个人待办与外部桥邮箱归集任务（只存 Owner 亲办事项）
  listPersonalTodos() {
    return this.db
      .prepare('SELECT * FROM personal_todos ORDER BY done ASC, updated_at DESC')
      .all()
      .map((r) => ({
        id: r.id,
        title: r.title,
        source: r.source,
        workspaceId: r.workspace_id || null,
        dueText: r.due_text || '',
        goal: r.goal || '',
        done: Boolean(r.done),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }))
  }

  upsertPersonalTodo({ id, title, source = 'manual', workspaceId = null, dueText = '', goal = '', done = false }) {
    const now = new Date().toISOString()
    const todoId = id || `todo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    this.db
      .prepare(
        `INSERT INTO personal_todos (id, title, source, workspace_id, due_text, goal, done, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           workspace_id = excluded.workspace_id,
           due_text = excluded.due_text,
           goal = excluded.goal,
           done = excluded.done,
           updated_at = excluded.updated_at`,
      )
      .run(todoId, String(title || '').trim(), source, workspaceId, dueText, goal, done ? 1 : 0, now, now)
    return this.listPersonalTodos().find((t) => t.id === todoId) || null
  }

  patchPersonalTodo(id, patch = {}) {
    const row = this.db.prepare('SELECT * FROM personal_todos WHERE id = ?').get(id)
    if (!row) return null
    const now = new Date().toISOString()
    const done = patch.done !== undefined ? (patch.done ? 1 : 0) : row.done
    const title = patch.title !== undefined ? String(patch.title).trim() : row.title
    const dueText = patch.dueText !== undefined ? String(patch.dueText) : row.due_text
    this.db
      .prepare('UPDATE personal_todos SET title = ?, due_text = ?, done = ?, updated_at = ? WHERE id = ?')
      .run(title, dueText, done, now, id)
    return this.listPersonalTodos().find((t) => t.id === id) || null
  }

  // 日历原地重排覆写持久化
  listCalendarOverrides() {
    const map = new Map()
    for (const r of this.db.prepare('SELECT * FROM calendar_overrides').all()) {
      map.set(r.event_id, {
        eventId: r.event_id,
        day: r.day,
        startHour: r.start_hour,
        duration: r.duration,
        timeText: r.time_text,
        note: r.note || '',
        updatedAt: r.updated_at,
      })
    }
    return map
  }

  saveCalendarOverride({ eventId, day, startHour, duration, timeText, note = '' }) {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO calendar_overrides (event_id, day, start_hour, duration, time_text, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO UPDATE SET
           day = excluded.day,
           start_hour = excluded.start_hour,
           duration = excluded.duration,
           time_text = excluded.time_text,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      )
      .run(eventId, day, Number(startHour), Number(duration), String(timeText || ''), note, now)
  }

  // 首页「已完成项目标为已阅」持久化
  listWorkspaceReadAcks() {
    const map = new Map()
    for (const r of this.db.prepare('SELECT * FROM workspace_read_acks').all()) {
      map.set(r.workspace_id, r.acked_at)
    }
    return map
  }

  ackWorkspaceRead(workspaceId) {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO workspace_read_acks (workspace_id, acked_at) VALUES (?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET acked_at = excluded.acked_at`,
      )
      .run(String(workspaceId), now)
    return { workspaceId: String(workspaceId), ackedAt: now }
  }

  updateSessionState(id, state, { liveStep, externalSid, cliExternalSid, nativeChannel } = {}) {
    const now = new Date().toISOString()
    const current = this.db.prepare('SELECT live_step, external_sid, cli_external_sid, native_channel FROM sessions WHERE id = ?').get(id)
    if (!current) return null
    this.db
      .prepare('UPDATE sessions SET state_json = ?, live_step = ?, external_sid = ?, cli_external_sid = ?, native_channel = ?, updated_at = ? WHERE id = ?')
      .run(
        JSON.stringify(state),
        liveStep !== undefined ? liveStep : current.live_step,
        externalSid !== undefined ? externalSid : current.external_sid,
        cliExternalSid !== undefined ? cliExternalSid : current.cli_external_sid,
        nativeChannel !== undefined ? nativeChannel : current.native_channel,
        now,
        id,
      )
    return this.getSession(id)
  }

  addMessage({ id, sessionId, role, who, content, traceMeta = '', steps = [] }) {
    const now = new Date().toISOString()
    const msgId = id || `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, who, content, trace_meta, steps_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(msgId, sessionId, role, who, content, traceMeta, JSON.stringify(steps), now)
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId)
    return msgId
  }

  updateMessage(id, { content, traceMeta, steps }) {
    const current = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id)
    if (!current) return
    this.db
      .prepare('UPDATE messages SET content = ?, trace_meta = ?, steps_json = ? WHERE id = ?')
      .run(
        content !== undefined ? content : current.content,
        traceMeta !== undefined ? traceMeta : current.trace_meta,
        steps !== undefined ? JSON.stringify(steps) : current.steps_json,
        id,
      )
  }

  enqueue({ sessionId, text, mode = 'queue' }) {
    const id = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const now = new Date().toISOString()
    this.db
      .prepare('INSERT INTO queue_items (id, session_id, text, mode, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, sessionId, text, mode, 'queued', now)
    return { id, sessionId, text, mode, status: 'queued', createdAt: now }
  }

  dequeueNext(sessionId) {
    const row = this.db
      .prepare("SELECT * FROM queue_items WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1")
      .get(sessionId)
    if (!row) return null
    this.db.prepare("UPDATE queue_items SET status = 'dispatched' WHERE id = ?").run(row.id)
    return row
  }

  listQueued(sessionId) {
    return this.db
      .prepare("SELECT * FROM queue_items WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC")
      .all(sessionId)
  }

  createApproval({ sessionId, workspaceId, agent, kind = 'approval', title, detail }) {
    const id = `ap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO approvals (id, session_id, workspace_id, agent, kind, title, detail, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, sessionId, workspaceId, agent, kind, title, detail, now)
    return this.getApproval(id)
  }

  getApproval(id) {
    return this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) || null
  }

  listPendingApprovals(workspaceId) {
    return workspaceId
      ? this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND workspace_id = ? ORDER BY created_at DESC").all(workspaceId)
      : this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC").all()
  }

  decideApproval(id, { decision, reason }) {
    const ap = this.getApproval(id)
    if (!ap) return null
    const now = new Date().toISOString()
    this.db
      .prepare('UPDATE approvals SET status = ?, decision_reason = ?, decided_at = ? WHERE id = ?')
      .run(decision, reason, now, id)
    // Append-only 决策审计台账
    appendFileSync(
      this.decisionsLog,
      JSON.stringify({
        id: `dec-${Date.now().toString(36)}`,
        at: now,
        approvalId: id,
        sessionId: ap.session_id,
        workspaceId: ap.workspace_id,
        agent: ap.agent,
        decision,
        reason,
      }) + '\n',
      'utf8',
    )
    return this.getApproval(id)
  }

  // Append-only 通用决策审计记录（供流水线黄灯拍板与审批共用）
  recordDecision({ workspaceId, agent = 'Raya', decision, reason = '', approvalId = null, sessionId = null, pipelineId = null }) {
    const now = new Date().toISOString()
    const entry = {
      id: `dec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      at: now,
      approvalId,
      sessionId,
      pipelineId,
      workspaceId,
      agent,
      decision,
      reason,
    }
    appendFileSync(this.decisionsLog, JSON.stringify(entry) + '\n', 'utf8')
    return entry
  }

  // 读取 decisions.jsonl 最近 N 条决定，供 Raya 大脑与流水线反向注入
  readRecentDecisions(limit = 10) {
    if (!existsSync(this.decisionsLog)) return []
    try {
      const lines = readFileSync(this.decisionsLog, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      return lines
        .slice(-Math.max(1, limit))
        .map((l) => {
          try {
            return JSON.parse(l)
          } catch {
            return null
          }
        })
        .filter(Boolean)
    } catch {
      return []
    }
  }

  // Step 3: 多阶段项目接力流水线 CRUD
  createPipeline({
    id,
    workspaceId,
    title,
    mode = 'semi_auto',
    stages = [],
    currentStage = 0,
    status = 'running',
    parentPermission = 'auto-accept-edits',
    escalation = null,
  }) {
    const now = new Date().toISOString()
    const pid = id || `pipe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    this.db
      .prepare(
        `INSERT INTO pipelines (id, workspace_id, title, mode, stages_json, current_stage, status, parent_permission, escalation_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        pid,
        workspaceId,
        title,
        mode,
        JSON.stringify(stages),
        Number(currentStage),
        status,
        parentPermission || 'auto-accept-edits',
        escalation ? JSON.stringify(escalation) : null,
        now,
        now,
      )
    return this.getPipeline(pid)
  }

  #hydratePipeline(r) {
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      title: r.title,
      mode: r.mode,
      stages: JSON.parse(r.stages_json || '[]'),
      currentStage: r.current_stage,
      status: r.status,
      parentPermission: r.parent_permission || 'auto-accept-edits',
      escalation: r.escalation_json ? JSON.parse(r.escalation_json) : null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  getPipeline(id) {
    const r = this.db.prepare('SELECT * FROM pipelines WHERE id = ?').get(id)
    if (!r) return null
    return this.#hydratePipeline(r)
  }

  listPipelines(workspaceId = null) {
    const rows = workspaceId
      ? this.db.prepare('SELECT * FROM pipelines WHERE workspace_id = ? ORDER BY updated_at DESC').all(workspaceId)
      : this.db.prepare('SELECT * FROM pipelines ORDER BY updated_at DESC').all()
    return rows.map((r) => this.#hydratePipeline(r))
  }

  updatePipeline(id, patch = {}) {
    const cur = this.getPipeline(id)
    if (!cur) return null
    const now = new Date().toISOString()
    const stages = patch.stages !== undefined ? patch.stages : cur.stages
    const currentStage = patch.currentStage !== undefined ? Number(patch.currentStage) : cur.currentStage
    const status = patch.status !== undefined ? patch.status : cur.status
    const mode = patch.mode !== undefined ? patch.mode : cur.mode
    const parentPermission = patch.parentPermission !== undefined ? patch.parentPermission : cur.parentPermission
    const escalation = patch.escalation !== undefined ? patch.escalation : cur.escalation
    this.db
      .prepare(
        'UPDATE pipelines SET mode = ?, stages_json = ?, current_stage = ?, status = ?, parent_permission = ?, escalation_json = ?, updated_at = ? WHERE id = ?',
      )
      .run(
        mode,
        JSON.stringify(stages),
        currentStage,
        status,
        parentPermission || 'auto-accept-edits',
        escalation ? JSON.stringify(escalation) : null,
        now,
        id,
      )
    return this.getPipeline(id)
  }

  // Step 4: 移动端/飞书歧义归位待确认派单
  createPendingDispatch({ id, channel = 'feishu', userId = '', chatId = '', rawText, plan }) {
    const now = new Date().toISOString()
    const did = id || `pd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    this.db
      .prepare(
        `INSERT INTO pending_dispatches (id, channel, user_id, chat_id, raw_text, plan_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(did, channel, userId, chatId, rawText, JSON.stringify(plan || {}), now)
    return this.getPendingDispatch(did)
  }

  getPendingDispatch(id) {
    const r = this.db.prepare('SELECT * FROM pending_dispatches WHERE id = ?').get(id)
    if (!r) return null
    return {
      id: r.id,
      channel: r.channel,
      userId: r.user_id,
      chatId: r.chat_id,
      rawText: r.raw_text,
      plan: JSON.parse(r.plan_json || '{}'),
      status: r.status,
      resolvedSessionId: r.resolved_session_id || null,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at || null,
    }
  }

  listPendingDispatches(status = 'pending') {
    const rows = status
      ? this.db.prepare('SELECT * FROM pending_dispatches WHERE status = ? ORDER BY created_at DESC').all(status)
      : this.db.prepare('SELECT * FROM pending_dispatches ORDER BY created_at DESC').all()
    return rows.map((r) => ({
      id: r.id,
      channel: r.channel,
      userId: r.user_id,
      chatId: r.chat_id,
      rawText: r.raw_text,
      plan: JSON.parse(r.plan_json || '{}'),
      status: r.status,
      resolvedSessionId: r.resolved_session_id || null,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at || null,
    }))
  }

  resolvePendingDispatch(id, { status = 'resolved', resolvedSessionId = null } = {}) {
    const now = new Date().toISOString()
    this.db
      .prepare('UPDATE pending_dispatches SET status = ?, resolved_session_id = ?, resolved_at = ? WHERE id = ?')
      .run(status, resolvedSessionId, now, id)
    return this.getPendingDispatch(id)
  }

  // ── Step 1: 跨 Agent 互派闭环（orch_runs / orch_tasks / orch_dispatches / orch_messages）──

  #hydrateOrchRun(r) {
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      rootSessionId: r.root_session_id,
      title: r.title,
      status: r.status,
      parentPermission: r.parent_permission || 'auto-accept-edits',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  #hydrateOrchTask(r) {
    return {
      id: r.id,
      runId: r.run_id,
      parentTaskId: r.parent_task_id || null,
      depth: Number(r.depth || 0),
      title: r.title,
      spec: r.spec,
      dependsOn: parseJsonArray(r.depends_on_json),
      status: r.status,
      reworkCount: Number(r.rework_count || 0),
      maxRework: Number(r.max_rework || 3),
      resultSummary: r.result_summary || '',
      resultFiles: parseJsonArray(r.result_files_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  #hydrateOrchDispatch(r) {
    return {
      id: r.id,
      runId: r.run_id,
      taskId: r.task_id,
      fromSessionId: r.from_session_id,
      toAgent: r.to_agent,
      toModel: r.to_model || null,
      toSessionId: r.to_session_id || null,
      workspaceId: r.workspace_id,
      writeScope: r.write_scope || 'read-only',
      permission: r.permission || 'read-only',
      status: r.status,
      createdAt: r.created_at,
      finishedAt: r.finished_at || null,
    }
  }

  #hydrateOrchMessage(r) {
    return {
      id: r.id,
      runId: r.run_id,
      taskId: r.task_id || null,
      dispatchId: r.dispatch_id || null,
      fromSessionId: r.from_session_id || null,
      toSessionId: r.to_session_id,
      kind: r.kind,
      payload: parseJsonObject(r.payload_json),
      readAt: r.read_at || null,
      createdAt: r.created_at,
    }
  }

  createOrchRun({ id, workspaceId, rootSessionId, title, status = 'active', parentPermission = 'auto-accept-edits' }) {
    const now = new Date().toISOString()
    const runId = id || `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    this.db
      .prepare(
        `INSERT INTO orch_runs (id, workspace_id, root_session_id, title, status, parent_permission, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        String(workspaceId),
        String(rootSessionId),
        String(title || '跨 Agent 协同'),
        status,
        parentPermission || 'auto-accept-edits',
        now,
        now,
      )
    return this.getOrchRun(runId)
  }

  getOrchRun(id) {
    const r = this.db.prepare('SELECT * FROM orch_runs WHERE id = ?').get(id)
    return r ? this.#hydrateOrchRun(r) : null
  }

  listOrchRuns(workspaceId = null) {
    const rows = workspaceId
      ? this.db.prepare('SELECT * FROM orch_runs WHERE workspace_id = ? ORDER BY updated_at DESC, rowid DESC').all(workspaceId)
      : this.db.prepare('SELECT * FROM orch_runs ORDER BY updated_at DESC, rowid DESC').all()
    return rows.map((r) => this.#hydrateOrchRun(r))
  }

  updateOrchRun(id, patch = {}) {
    const cur = this.getOrchRun(id)
    if (!cur) return null
    const now = new Date().toISOString()
    const title = patch.title !== undefined ? String(patch.title) : cur.title
    const status = patch.status !== undefined ? String(patch.status) : cur.status
    const parentPermission =
      patch.parentPermission !== undefined ? String(patch.parentPermission) : cur.parentPermission
    const rootSessionId = patch.rootSessionId !== undefined ? String(patch.rootSessionId) : cur.rootSessionId
    const workspaceId = patch.workspaceId !== undefined ? String(patch.workspaceId) : cur.workspaceId
    this.db
      .prepare(
        'UPDATE orch_runs SET workspace_id = ?, root_session_id = ?, title = ?, status = ?, parent_permission = ?, updated_at = ? WHERE id = ?',
      )
      .run(workspaceId, rootSessionId, title, status, parentPermission || 'auto-accept-edits', now, id)
    return this.getOrchRun(id)
  }

  createOrchTask({
    id,
    runId,
    parentTaskId = null,
    depth = 0,
    title,
    spec,
    dependsOn = [],
    status = 'pending',
    reworkCount = 0,
    maxRework = 3,
    resultSummary = null,
    resultFiles = [],
  }) {
    const now = new Date().toISOString()
    const taskId = id || `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    this.db
      .prepare(
        `INSERT INTO orch_tasks (id, run_id, parent_task_id, depth, title, spec, depends_on_json, status, rework_count, max_rework, result_summary, result_files_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        String(runId),
        parentTaskId ? String(parentTaskId) : null,
        Number(depth || 0),
        String(title || '未命名任务'),
        String(spec || ''),
        JSON.stringify(Array.isArray(dependsOn) ? dependsOn : []),
        status,
        Number(reworkCount || 0),
        Number(maxRework || 3),
        resultSummary === null || resultSummary === undefined ? null : String(resultSummary),
        JSON.stringify(Array.isArray(resultFiles) ? resultFiles : []),
        now,
        now,
      )
    return this.getOrchTask(taskId)
  }

  getOrchTask(id) {
    const r = this.db.prepare('SELECT * FROM orch_tasks WHERE id = ?').get(id)
    return r ? this.#hydrateOrchTask(r) : null
  }

  listOrchTasks(runId) {
    const rows = runId
      ? this.db.prepare('SELECT * FROM orch_tasks WHERE run_id = ? ORDER BY created_at ASC, rowid ASC').all(runId)
      : this.db.prepare('SELECT * FROM orch_tasks ORDER BY created_at ASC, rowid ASC').all()
    return rows.map((r) => this.#hydrateOrchTask(r))
  }

  updateOrchTask(id, patch = {}) {
    const cur = this.getOrchTask(id)
    if (!cur) return null
    const now = new Date().toISOString()
    const pick = (key, fallback) => (patch[key] !== undefined ? patch[key] : fallback)
    this.db
      .prepare(
        `UPDATE orch_tasks SET parent_task_id = ?, depth = ?, title = ?, spec = ?, depends_on_json = ?, status = ?,
           rework_count = ?, max_rework = ?, result_summary = ?, result_files_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        pick('parentTaskId', cur.parentTaskId) ? String(pick('parentTaskId', cur.parentTaskId)) : null,
        Number(pick('depth', cur.depth) || 0),
        String(pick('title', cur.title)),
        String(pick('spec', cur.spec)),
        JSON.stringify(pick('dependsOn', cur.dependsOn) || []),
        String(pick('status', cur.status)),
        Number(pick('reworkCount', cur.reworkCount) || 0),
        Number(pick('maxRework', cur.maxRework) || 3),
        pick('resultSummary', cur.resultSummary) === null ? null : String(pick('resultSummary', cur.resultSummary)),
        JSON.stringify(pick('resultFiles', cur.resultFiles) || []),
        now,
        id,
      )
    return this.getOrchTask(id)
  }

  createOrchDispatch({
    id,
    runId,
    taskId,
    fromSessionId,
    toAgent,
    toModel = null,
    toSessionId = null,
    workspaceId,
    writeScope = 'read-only',
    permission = 'read-only',
    status = 'queued',
  }) {
    const now = new Date().toISOString()
    const dispatchId = id || `dsp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    this.db
      .prepare(
        `INSERT INTO orch_dispatches (id, run_id, task_id, from_session_id, to_agent, to_model, to_session_id, workspace_id, write_scope, permission, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        dispatchId,
        String(runId),
        String(taskId),
        String(fromSessionId),
        String(toAgent),
        toModel ? String(toModel) : null,
        toSessionId ? String(toSessionId) : null,
        String(workspaceId),
        String(writeScope || 'read-only'),
        String(permission || 'read-only'),
        status,
        now,
      )
    return this.getOrchDispatch(dispatchId)
  }

  getOrchDispatch(id) {
    const r = this.db.prepare('SELECT * FROM orch_dispatches WHERE id = ?').get(id)
    return r ? this.#hydrateOrchDispatch(r) : null
  }

  listOrchDispatches({ runId = null, taskId = null, workspaceId = null, status = null } = {}) {
    const where = []
    const args = []
    if (runId) {
      where.push('run_id = ?')
      args.push(String(runId))
    }
    if (taskId) {
      where.push('task_id = ?')
      args.push(String(taskId))
    }
    if (workspaceId) {
      where.push('workspace_id = ?')
      args.push(String(workspaceId))
    }
    if (status) {
      const list = Array.isArray(status) ? status : [status]
      where.push(`status IN (${list.map(() => '?').join(',')})`)
      for (const s of list) args.push(String(s))
    }
    const sql = `SELECT * FROM orch_dispatches${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, rowid ASC`
    return this.db.prepare(sql).all(...args).map((r) => this.#hydrateOrchDispatch(r))
  }

  updateOrchDispatch(id, patch = {}) {
    const cur = this.getOrchDispatch(id)
    if (!cur) return null
    const pick = (key, fallback) => (patch[key] !== undefined ? patch[key] : fallback)
    const finishedAt = patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt
    this.db
      .prepare(
        `UPDATE orch_dispatches SET to_model = ?, to_session_id = ?, write_scope = ?, permission = ?, status = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        pick('toModel', cur.toModel) ? String(pick('toModel', cur.toModel)) : null,
        pick('toSessionId', cur.toSessionId) ? String(pick('toSessionId', cur.toSessionId)) : null,
        String(pick('writeScope', cur.writeScope)),
        String(pick('permission', cur.permission)),
        String(pick('status', cur.status)),
        finishedAt ? String(finishedAt) : null,
        id,
      )
    return this.getOrchDispatch(id)
  }

  // 同项目全部活跃写租约（含 queued/running 派单，以及回执已到但子回合尚未退出仍在 starting/running 的派单）
  listActiveWriteLeases(workspaceId, excludeDispatchId = null) {
    const rows = this.db
      .prepare(
        `SELECT d.*, s.state_json AS session_state_json
         FROM orch_dispatches d
         LEFT JOIN sessions s ON s.id = d.to_session_id
         WHERE d.workspace_id = ? AND d.write_scope <> 'read-only'
           AND (d.status IN ('queued','running') OR (d.to_session_id IS NOT NULL AND s.state_json IS NOT NULL))
         ORDER BY d.created_at ASC, d.rowid ASC`,
      )
      .all(String(workspaceId))
    const out = []
    for (const r of rows) {
      if (excludeDispatchId && r.id === excludeDispatchId) continue
      if (r.status === 'queued' || r.status === 'running') {
        out.push(this.#hydrateOrchDispatch(r))
        continue
      }
      if (r.session_state_json) {
        try {
          const st = JSON.parse(r.session_state_json)
          if (st && (st.phase === 'starting' || st.phase === 'running')) {
            out.push(this.#hydrateOrchDispatch(r))
          }
        } catch { /* ignore */ }
      }
    }
    return out
  }

  // 同项目写租约互斥（无 worktree 护栏）：返回当前持有非只读租约的活跃派单
  findActiveWriteLease(workspaceId, excludeDispatchId = null) {
    return this.listActiveWriteLeases(workspaceId, excludeDispatchId)[0] || null
  }

  // 重启/崩溃自恢复：收敛遗留 running（或绑定会话已中断）的 orch_dispatches 及对应任务，释放写租约
  reconcileInterruptedOrchDispatches(recoveredSessionIds = []) {
    const recoveredSet = new Set(Array.isArray(recoveredSessionIds) ? recoveredSessionIds : [])
    const rows = this.db
      .prepare(
        `SELECT d.*, s.state_json AS session_state_json
         FROM orch_dispatches d
         LEFT JOIN sessions s ON s.id = d.to_session_id
         WHERE d.status IN ('queued','running')`,
      )
      .all()
    const now = new Date().toISOString()
    const reconciled = []
    const touchedRunIds = new Set()
    for (const r of rows) {
      let sessionAlive = false
      if (r.session_state_json) {
        try {
          const st = JSON.parse(r.session_state_json)
          sessionAlive = Boolean(st && (st.phase === 'starting' || st.phase === 'running'))
        } catch { /* ignore */ }
      }
      const shouldSettle =
        r.status === 'running' ||
        (r.to_session_id && recoveredSet.has(r.to_session_id)) ||
        (r.to_session_id && !sessionAlive)
      if (!shouldSettle) continue
      this.db
        .prepare("UPDATE orch_dispatches SET status = 'failed', finished_at = ? WHERE id = ?")
        .run(now, r.id)
      const task = this.getOrchTask(r.task_id)
      if (task && (task.status === 'dispatched' || task.status === 'running')) {
        this.updateOrchTask(task.id, {
          status: 'failed',
          resultSummary: task.resultSummary || '服务重启导致子任务执行中断',
        })
      }
      touchedRunIds.add(r.run_id)
      reconciled.push(r.id)
    }
    const terminal = new Set(['completed', 'failed', 'blocked', 'cancelled'])
    for (const runId of touchedRunIds) {
      const tasks = this.listOrchTasks(runId)
      if (tasks.length > 0 && tasks.every((t) => terminal.has(t.status))) {
        const anyBad = tasks.some((t) => t.status === 'failed' || t.status === 'blocked')
        this.updateOrchRun(runId, { status: anyBad ? 'failed' : 'completed' })
      }
    }
    return reconciled
  }

  // 取消 run/task 时同步作废关联的 pending DecisionGate，防止旧门禁回魂
  cancelPendingOrchApprovals({ runId = null, taskIds = [], dispatchIds = [], reason = 'run_or_task_cancelled' } = {}) {
    const taskSet = new Set(Array.isArray(taskIds) ? taskIds.filter(Boolean) : [])
    const dispatchSet = new Set(Array.isArray(dispatchIds) ? dispatchIds.filter(Boolean) : [])
    const rows = runId
      ? this.db.prepare("SELECT * FROM orch_messages WHERE kind = 'question' AND run_id = ?").all(String(runId))
      : this.db.prepare("SELECT * FROM orch_messages WHERE kind = 'question'").all()
    const now = new Date().toISOString()
    const cancelled = []
    for (const r of rows) {
      if (taskSet.size > 0 || dispatchSet.size > 0) {
        const matchTask = r.task_id && taskSet.has(r.task_id)
        const matchDispatch = r.dispatch_id && dispatchSet.has(r.dispatch_id)
        if (!matchTask && !matchDispatch) continue
      }
      const payload = parseJsonObject(r.payload_json)
      if (!payload.approvalId) continue
      const res = this.db
        .prepare("UPDATE approvals SET status = 'cancelled', decision_reason = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
        .run(String(reason || 'run_or_task_cancelled'), now, String(payload.approvalId))
      if (Number(res.changes || 0) > 0) cancelled.push(String(payload.approvalId))
    }
    return cancelled
  }

  postOrchMessage({
    id,
    runId,
    taskId = null,
    dispatchId = null,
    fromSessionId = null,
    toSessionId,
    kind,
    payload = {},
  }) {
    const now = new Date().toISOString()
    const msgId = id || `om-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    this.db
      .prepare(
        `INSERT INTO orch_messages (id, run_id, task_id, dispatch_id, from_session_id, to_session_id, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msgId,
        String(runId),
        taskId ? String(taskId) : null,
        dispatchId ? String(dispatchId) : null,
        fromSessionId ? String(fromSessionId) : null,
        String(toSessionId),
        String(kind),
        JSON.stringify(payload || {}),
        now,
      )
    return this.#hydrateOrchMessage(this.db.prepare('SELECT * FROM orch_messages WHERE id = ?').get(msgId))
  }

  listOrchInbox(toSessionId, { unreadOnly = false } = {}) {
    const rows = unreadOnly
      ? this.db
          .prepare(
            'SELECT * FROM orch_messages WHERE to_session_id = ? AND read_at IS NULL ORDER BY created_at ASC, rowid ASC',
          )
          .all(String(toSessionId))
      : this.db
          .prepare('SELECT * FROM orch_messages WHERE to_session_id = ? ORDER BY created_at ASC, rowid ASC')
          .all(String(toSessionId))
    return rows.map((r) => this.#hydrateOrchMessage(r))
  }

  listOrchMessages({ runId = null, kind = null } = {}) {
    const where = []
    const args = []
    if (runId) {
      where.push('run_id = ?')
      args.push(String(runId))
    }
    if (kind) {
      where.push('kind = ?')
      args.push(String(kind))
    }
    const sql = `SELECT * FROM orch_messages${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, rowid ASC`
    return this.db.prepare(sql).all(...args).map((r) => this.#hydrateOrchMessage(r))
  }

  markOrchMessagesRead(ids = []) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean)
    if (list.length === 0) return 0
    const now = new Date().toISOString()
    const stmt = this.db.prepare('UPDATE orch_messages SET read_at = ? WHERE id = ? AND read_at IS NULL')
    let changed = 0
    for (const id of list) {
      const res = stmt.run(now, String(id))
      changed += Number(res.changes || 0)
    }
    return changed
  }

  // DecisionGate 决议反查：从 question 邮箱消息中定位关联的 task/dispatch（重启后仍可追溯）
  findOrchGateMessage(approvalId) {
    if (!approvalId) return null
    const rows = this.db
      .prepare("SELECT * FROM orch_messages WHERE kind = 'question' ORDER BY created_at DESC, rowid DESC")
      .all()
    for (const r of rows) {
      const payload = parseJsonObject(r.payload_json)
      if (payload.approvalId === approvalId) return this.#hydrateOrchMessage(r)
    }
    return null
  }

  // 右栏 Git 分支式多 Agent 协作时间线只读聚合（基于 orch_dispatches / orch_tasks / orch_messages）
  getSessionTimeline(sessionId) {
    const sess = this.getSession(sessionId)
    if (!sess) return null
    const dispatches = this.db
      .prepare(
        `SELECT d.*, t.title AS task_title, t.spec AS task_spec, t.status AS task_status,
                t.result_summary AS task_summary, t.result_files_json AS task_files_json
         FROM orch_dispatches d
         LEFT JOIN orch_tasks t ON t.id = d.task_id
         WHERE d.from_session_id = ? OR d.to_session_id = ?
         ORDER BY d.created_at ASC, d.rowid ASC`,
      )
      .all(sessionId, sessionId)

    const orchMsgs = this.db
      .prepare(
        `SELECT * FROM orch_messages
         WHERE from_session_id = ? OR to_session_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId, sessionId)

    const events = []
    for (const d of dispatches) {
      const isOutgoing = d.from_session_id === sessionId
      const rawStatus = String(d.status || d.task_status || 'running').toLowerCase()
      const status =
        rawStatus === 'done' || rawStatus === 'completed' || rawStatus === 'replied'
          ? 'replied'
          : rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'cancelled' || rawStatus === 'canceled'
            ? 'failed'
            : rawStatus === 'delivered'
              ? 'delivered'
              : 'running'
      const files = parseJsonArray(d.task_files_json)
      events.push({
        id: d.id,
        taskId: d.task_id || null,
        dispatchId: d.id,
        kind: status === 'failed' ? 'error' : status === 'replied' ? 'reply' : 'dispatch',
        direction: isOutgoing ? 'outgoing' : 'incoming',
        fromAgent: isOutgoing ? sess.agent : d.to_agent,
        toAgent: d.to_agent,
        childSessionId: d.to_session_id || null,
        status,
        title: d.task_title || `派发给 ${d.to_agent}`,
        spec: String(d.task_spec || '').slice(0, 300),
        summary: String(d.task_summary || d.task_spec || '').slice(0, 320),
        files,
        writeScope: d.write_scope || 'read-only',
        timestamp: d.created_at,
        finishedAt: d.finished_at || null,
        anchorMsgId: null,
      })
    }

    for (const m of orchMsgs) {
      if (m.kind === 'dispatch' || m.kind === 'worker_done') continue
      const payload = parseJsonObject(m.payload_json)
      const isOutgoing = m.from_session_id === sessionId
      events.push({
        id: m.id,
        taskId: m.task_id || null,
        dispatchId: m.dispatch_id || null,
        kind: m.kind === 'question' ? 'question' : 'reply',
        direction: isOutgoing ? 'outgoing' : 'incoming',
        fromAgent: payload.fromAgent || (isOutgoing ? sess.agent : 'Agent'),
        toAgent: payload.toAgent || (!isOutgoing ? sess.agent : 'Agent'),
        childSessionId: isOutgoing ? m.to_session_id : m.from_session_id,
        status: m.kind === 'question' ? 'running' : 'delivered',
        title: payload.question || payload.title || m.kind,
        spec: '',
        summary: String(payload.detail || payload.summary || payload.question || '').slice(0, 320),
        files: Array.isArray(payload.files) ? payload.files : [],
        writeScope: 'read-only',
        timestamp: m.created_at,
        finishedAt: m.read_at || null,
        anchorMsgId: null,
      })
    }

    events.sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
    const stats = {
      total: events.length,
      running: events.filter((e) => e.status === 'running').length,
      replied: events.filter((e) => e.status === 'replied' || e.status === 'delivered').length,
      failed: events.filter((e) => e.status === 'failed').length,
    }
    return { sessionId, agent: sess.agent, workspaceId: sess.workspaceId, stats, events }
  }

  // 置顶 / 隐藏 / 标记为 Agent 过程对话（自学习过滤）/ 删除（不删原厂）
  pinSession(id, pinned = true) {
    const sess = this.getSession(id)
    if (!sess) return null
    this.db.prepare('UPDATE sessions SET pinned = ?, updated_at = ? WHERE id = ?').run(pinned ? 1 : 0, new Date().toISOString(), id)
    return this.getSession(id)
  }

  hideSession(id, { reason = 'hidden', learnPattern = false } = {}) {
    const sess = this.getSession(id)
    if (!sess) return null
    const now = new Date().toISOString()
    const isNoise = reason === 'agent_noise'
    this.db
      .prepare('UPDATE sessions SET hidden = 1, user_marked_noise = ?, updated_at = ? WHERE id = ?')
      .run(isNoise ? 1 : sess.userMarkedNoise ? 1 : 0, now, id)
    if (sess.externalSid || learnPattern) {
      let pattern = null
      if (learnPattern && sess.title) {
        // 提取可复用的前缀模式（如 "Antigravity · " / "workspace-demo 任务执行" / "coreA·gemini_"）
        const t = String(sess.title).trim()
        const prefixHit = t.match(/^([A-Za-z]+ · |Raya重活\d*-|[^·\s]{2,16}·gemini_)/)
        if (prefixHit) pattern = prefixHit[1]
        else if (t.length >= 6 && t.length <= 24) pattern = t
      }
      this.addImporterFilter({
        externalSid: sess.externalSid || null,
        agent: sess.agent,
        reason,
        titlePattern: pattern,
      })
    }
    return this.getSession(id)
  }

  deleteSession(id, { blockReimport = true } = {}) {
    const sess = this.getSession(id)
    if (!sess) return null
    if (blockReimport && sess.externalSid) {
      this.addImporterFilter({
        externalSid: sess.externalSid,
        agent: sess.agent,
        reason: 'deleted',
        titlePattern: null,
      })
    }
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM approvals WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM queue_items WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    return { deleted: true, id, blockedExternalSid: blockReimport ? sess.externalSid || null : null }
  }

  addImporterFilter({ externalSid = null, agent = null, reason = 'hidden', titlePattern = null } = {}) {
    const now = new Date().toISOString()
    if (externalSid) {
      const exists = this.db.prepare('SELECT id FROM importer_filters WHERE external_sid = ? LIMIT 1').get(String(externalSid))
      if (exists) {
        this.db.prepare('UPDATE importer_filters SET reason = ?, title_pattern = COALESCE(?, title_pattern) WHERE id = ?').run(reason, titlePattern, exists.id)
        return exists.id
      }
    }
    const res = this.db
      .prepare('INSERT INTO importer_filters (external_sid, agent, reason, title_pattern, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(externalSid ? String(externalSid) : null, agent ? String(agent) : null, String(reason), titlePattern ? String(titlePattern) : null, now)
    return res.lastInsertRowid
  }

  isExternalSidIgnored(externalSid, { agent = null, title = '' } = {}) {
    if (externalSid) {
      const hit = this.db.prepare('SELECT 1 FROM importer_filters WHERE external_sid = ? LIMIT 1').get(String(externalSid))
      if (hit) return true
    }
    if (title) {
      const patterns = this.db
        .prepare("SELECT agent, title_pattern FROM importer_filters WHERE title_pattern IS NOT NULL AND title_pattern != ''")
        .all()
      const normTitle = String(title).trim()
      for (const p of patterns) {
        if (p.agent && agent && p.agent.toLowerCase() !== String(agent).toLowerCase()) continue
        if (normTitle.startsWith(p.title_pattern) || normTitle === p.title_pattern) return true
      }
    }
    return false
  }

  close() {
    this.db.close()
  }
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// A03 v1 owns additive tables. It never rewrites legacy rows or archive files.
const a03Version = 1
function a03Fault(code) { return Object.assign(new Error(code), { code }) }

export function ensureA03IdentitySchema(db) {
  db.exec('SAVEPOINT raya_a03_schema')
  try { db.exec(`
    CREATE TABLE IF NOT EXISTS ct_a03_identity_schema(
      version INTEGER PRIMARY KEY CHECK(version>=1)
    );
    CREATE TABLE IF NOT EXISTS ct_a03_request_intents(
      operation TEXT NOT NULL, workspace_id TEXT NOT NULL, request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL, result_refs TEXT NOT NULL,
      PRIMARY KEY (operation,workspace_id,request_id), UNIQUE(operation,request_id)
    );
    CREATE TABLE IF NOT EXISTS ct_a03_attempt_ids(
      workspace_id TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE, logical_task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL UNIQUE, root_task_id TEXT, parent_run_id TEXT, parent_task_id TEXT,
      issuer TEXT, issuer_source TEXT, request_id TEXT, payload_hash TEXT, output_version TEXT,
      evidence_state TEXT NOT NULL CHECK(evidence_state IN('pending_group','proven','unverified_parent')),
      PRIMARY KEY (workspace_id,run_id)
    );
    CREATE INDEX IF NOT EXISTS ct_a03_attempt_task ON ct_a03_attempt_ids(workspace_id,logical_task_id);
    INSERT OR IGNORE INTO ct_a03_identity_schema(version) VALUES(1);
  `)
  db.exec('RELEASE raya_a03_schema')
  } catch (err) {
    db.exec('ROLLBACK TO raya_a03_schema; RELEASE raya_a03_schema')
    throw err
  }
}

export function a03RequestId(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,159}$/.test(value)) {
    throw a03Fault('INVALID_A03_REQUEST_ID')
  }
  return value
}

export function a03Hash(payload) {
  // Callers supply a normalized, bounded full intent, never just its title,
  // display excerpt, native artifact hash, or run ID.
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function readA03Intent(db, operation, workspaceId, requestId, payload) {
  if (!requestId) return null
  if (!db.isTransaction) throw a03Fault('A03_REQUEST_TRANSACTION_REQUIRED')
  const payloadHash = a03Hash([a03Version,operation,workspaceId,payload])
  const bound=db.prepare(`SELECT workspace_id,payload_hash,result_refs
     FROM ct_a03_request_intents WHERE operation=? AND request_id=?`).get(operation,requestId)
  if (bound && (bound.workspace_id!==workspaceId || bound.payload_hash!==payloadHash)) {
    // No cross-scope metadata or lookup result is returned.
    throw a03Fault('A03_REQUEST_CONFLICT')
  }
  return {operation,workspaceId,requestId,payloadHash,replayed:Boolean(bound),
    refs:bound?JSON.parse(bound.result_refs):null}
}

export function commitA03Intent(db, claim, result, refs) {
  if (!claim) return result
  if (!db.isTransaction || claim.replayed) throw a03Fault('A03_REQUEST_TRANSACTION_REQUIRED')
  // Store only opaque references and topology IDs, never input content.
  db.prepare(`INSERT INTO ct_a03_request_intents
    (operation,workspace_id,request_id,payload_hash,result_refs) VALUES(?,?,?,?,?)`)
    .run(claim.operation,claim.workspaceId,claim.requestId,claim.payloadHash,JSON.stringify(refs))
  return a03IntentResult(claim,result)
}

export function a03IntentResult(claim,result) {
  return {...result, a03Intent:{schemaVersion:a03Version,requestId:claim.requestId,
    payloadHash:claim.payloadHash,replayed:claim.replayed}}
}

