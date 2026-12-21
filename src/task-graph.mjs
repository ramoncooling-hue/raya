import {ensureA03IdentitySchema,a03RequestId,a03Hash,readA03Intent,commitA03Intent,a03IntentResult} from './store.mjs'
// Raya 4.1 确定性任务图调度内核（SQLite 4 表 + 单事务幂等回执 + 版本波及复核）
import crypto from 'node:crypto'

const VALID_TASK_STATUSES = new Set([
  'pending',
  'ready',
  'running',
  'blocked',
  'delivered',
  'accepted',
  'needs_review',
  'cancelled',
])

const VALID_EVENT_TYPES = new Set([
  'started',
  'blocked',
  'resumed',
  'delivered',
  'accepted',
  'reopened',
  'decision',
  'failed',
  'cancelled',
])

function safeJsonParse(raw, fallback) {
  if (raw == null) return fallback
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function nextVersionString(currentVersion) {
  const clean = String(currentVersion || '').trim()
  const m = /^v(\d+)$/i.exec(clean)
  if (m) return `v${Number(m[1]) + 1}`
  if (!clean) return 'v1'
  return `${clean}.1`
}

function genId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
}

export class TaskGraph {
  constructor({ db, broadcast = () => {} } = {}) {
    if (!db) throw new Error('TaskGraph requires a SQLite db instance')
    this.db = db
    this.broadcast = typeof broadcast === 'function' ? broadcast : () => {}
    this._initSchema()
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ct_tasks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT DEFAULT '',
        assignee TEXT DEFAULT 'Gemini',
        status TEXT NOT NULL DEFAULT 'pending',
        acceptance_mode TEXT DEFAULT 'human',
        acceptance_criteria TEXT DEFAULT '',
        output_ref TEXT DEFAULT '',
        output_version TEXT DEFAULT '',
        current_run_id TEXT,
        decisions_json TEXT DEFAULT '[]',
        deadline_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ct_dependencies (
        task_id TEXT NOT NULL,
        depends_on_task_id TEXT NOT NULL,
        required_artifact TEXT DEFAULT '',
        required_version TEXT DEFAULT '',
        PRIMARY KEY (task_id, depends_on_task_id)
      );

      CREATE TABLE IF NOT EXISTS ct_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_ref TEXT DEFAULT '',
        input_versions_json TEXT DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'dispatched',
        superseded_by_run_id TEXT,
        block_id TEXT,
        block_reason TEXT,
        summary TEXT DEFAULT '',
        artifacts_json TEXT DEFAULT '[]',
        last_event_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ct_events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT,
        task_id TEXT NOT NULL,
        type TEXT NOT NULL,
        block_id TEXT,
        summary TEXT DEFAULT '',
        decision_text TEXT DEFAULT '',
        artifacts_json TEXT DEFAULT '[]',
        source TEXT DEFAULT 'agent',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ct_tasks_ws ON ct_tasks(workspace_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_ct_deps_dep ON ct_dependencies(depends_on_task_id);
      CREATE INDEX IF NOT EXISTS idx_ct_runs_task ON ct_runs(task_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_ct_events_task ON ct_events(task_id, created_at ASC);
    `)
    ensureA03IdentitySchema(this.db)
  }

  _inTransaction(fn) {
    const nested = this.db.isTransaction === true
    const savepoint = 'ct_graph_atomic_'+(this._txSerial=(this._txSerial||0)+1)
    this.db.exec(nested?'SAVEPOINT '+savepoint:'BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec(nested?'RELEASE '+savepoint:'COMMIT')
      return result
    } catch (err) {
      try {
        if(nested)this.db.exec('ROLLBACK TO '+savepoint+'; RELEASE '+savepoint)
        else this.db.exec('ROLLBACK')
      } catch {
        // ignore rollback failure
      }
      throw err
    }
  }

  _hydrateTask(row) {
    if (!row) return null
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      title: row.title,
      goal: row.goal || '',
      assignee: row.assignee || 'Gemini',
      status: row.status,
      acceptanceMode: row.acceptance_mode || 'human',
      acceptanceCriteria: row.acceptance_criteria || '',
      outputRef: row.output_ref || '',
      outputVersion: row.output_version || '',
      currentRunId: row.current_run_id || null,
      decisions: safeJsonParse(row.decisions_json, []),
      deadlineAt: row.deadline_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  _hydrateRun(row) {
    if (!row) return null
    return {
      id: row.id,
      taskId: row.task_id,
      agent: row.agent,
      sessionRef: row.session_ref || '',
      inputVersions: safeJsonParse(row.input_versions_json, {}),
      status: row.status,
      supersededByRunId: row.superseded_by_run_id || null,
      blockId: row.block_id || null,
      blockReason: row.block_reason || null,
      summary: row.summary || '',
      artifacts: safeJsonParse(row.artifacts_json, []),
      lastEventAt: row.last_event_at || null,
      createdAt: row.created_at,
    }
  }

  _hydrateEvent(row) {
    if (!row) return null
    return {
      eventId: row.event_id,
      runId: row.run_id || null,
      taskId: row.task_id,
      type: row.type,
      blockId: row.block_id || null,
      summary: row.summary || '',
      decisionText: row.decision_text || '',
      artifacts: safeJsonParse(row.artifacts_json, []),
      source: row.source || 'agent',
      createdAt: row.created_at,
    }
  }

  _detectCycle(allNodeIds, edges) {
    // 边方向：dependsOn -> taskId（上游指向下游）；DFS 三色标记检测环路
    const adj = new Map()
    for (const id of allNodeIds) adj.set(id, [])
    for (const e of edges) {
      if (e.taskId === e.dependsOnTaskId) return true
      if (!adj.has(e.dependsOnTaskId)) adj.set(e.dependsOnTaskId, [])
      if (!adj.has(e.taskId)) adj.set(e.taskId, [])
      adj.get(e.dependsOnTaskId).push(e.taskId)
    }

    const color = new Map() // 0/undefined=white, 1=gray, 2=black
    const dfs = (u) => {
      color.set(u, 1)
      for (const v of adj.get(u) || []) {
        const c = color.get(v) || 0
        if (c === 1) return true
        if (c === 0 && dfs(v)) return true
      }
      color.set(u, 2)
      return false
    }

    for (const node of adj.keys()) {
      if ((color.get(node) || 0) === 0) {
        if (dfs(node)) return true
      }
    }
    return false
  }

  _areAllUpstreamsAccepted(taskId) {
    const deps = this.db
      .prepare('SELECT depends_on_task_id FROM ct_dependencies WHERE task_id = ?')
      .all(taskId)
    if (deps.length === 0) return true
    const checkStmt = this.db.prepare('SELECT status FROM ct_tasks WHERE id = ?')
    for (const d of deps) {
      const up = checkStmt.get(d.depends_on_task_id)
      if (!up || up.status !== 'accepted') return false
    }
    return true
  }

  submitPlan({ workspaceId, tasks = [], dependencies = [], requestId = null, parentRunId, parentTaskId,
    conversationId, convId, parentConversationId, issuer, issuerSource, issuer_source } = {}) {
    const wsId = String(workspaceId || '').trim()
    const key = a03RequestId(requestId)
    if (!wsId) throw new Error('MISSING_WORKSPACE_ID')
    if (!Array.isArray(tasks)) throw new Error('INVALID_TASKS')
    if (!Array.isArray(dependencies)) throw new Error('INVALID_DEPENDENCIES')

    const normalizedTasks = tasks.map((t, idx) => {
      const id = String(t.id || (key ? `ct-${wsId}-a03-${a03Hash(key).slice(0,24)}-t${idx+1}` : `ct-${wsId}-t${idx + 1}`)).trim()
      if (this.receiptFlowJournal?.tracks('',id)) throw new Error('FLOW_BOUND_TASK_IMMUTABLE')
      return {
        id,
        workspaceId: wsId,
        title: String(t.title || id).trim(),
        goal: String(t.goal || '').trim(),
        assignee: String(t.assignee || 'Gemini').trim(),
        acceptanceMode: String(t.acceptanceMode || t.acceptance_mode || 'human').trim(),
        acceptanceCriteria: String(t.acceptanceCriteria || t.acceptance_criteria || '').trim(),
        deadlineAt: t.deadlineAt || t.deadline_at || null,
        dependsOn: Array.isArray(t.dependsOn || t.depends_on) ? (t.dependsOn || t.depends_on) : [],
      }
    })

    const edgeMap = new Map()
    const addEdge = (taskId, dependsOnTaskId, requiredArtifact = '', requiredVersion = '') => {
      const tid = String(taskId || '').trim()
      const depId = String(dependsOnTaskId || '').trim()
      if (!tid || !depId) return
      edgeMap.set(`${tid}::${depId}`, {
        taskId: tid,
        dependsOnTaskId: depId,
        requiredArtifact: String(requiredArtifact || ''),
        requiredVersion: String(requiredVersion || ''),
      })
    }

    for (const t of normalizedTasks) {
      for (const dep of t.dependsOn) {
        if (typeof dep === 'string') {
          addEdge(t.id, dep)
        } else if (dep && typeof dep === 'object') {
          addEdge(
            t.id,
            dep.dependsOnTaskId || dep.depends_on_task_id || dep.taskId || dep.id,
            dep.requiredArtifact || dep.required_artifact || '',
            dep.requiredVersion || dep.required_version || '',
          )
        }
      }
    }

    for (const d of dependencies) {
      if (!d || typeof d !== 'object') continue
      addEdge(
        d.taskId || d.task_id,
        d.dependsOnTaskId || d.depends_on_task_id,
        d.requiredArtifact || d.required_artifact || '',
        d.requiredVersion || d.required_version || '',
      )
    }

    const incomingEdges = [...edgeMap.values()]
    const payload = key ? {
      tasks:normalizedTasks.map(({dependsOn,...task})=>task),
      edges:[...edgeMap.keys()].sort().map(k=>edgeMap.get(k)),
      parentRunId:String(parentRunId||'').trim(),parentTaskId:String(parentTaskId||'').trim(),
      conversationId:String(conversationId||convId||parentConversationId||'').trim(),
      issuer:String(issuer||'').trim(),issuerSource:String(issuerSource||issuer_source||'').trim(),
    } : null
    return this._inTransaction(() => {
    const claim = readA03Intent(this.db,'submit_plan',wsId,key,payload)
    if (claim?.replayed) return a03IntentResult(claim,{ok:true,workspaceId:wsId,...claim.refs})

    // 合并本工作区既有任务与依赖进行全量 DFS 三色环路检测（发现环路直接抛错，绝不落库）
    const existingTasks = this.db
      .prepare('SELECT id FROM ct_tasks WHERE workspace_id = ?')
      .all(wsId)
    const existingTaskIds = new Set(existingTasks.map((r) => r.id))
    const existingEdges = existingTaskIds.size > 0
      ? this.db
          .prepare(
            `SELECT d.task_id, d.depends_on_task_id
             FROM ct_dependencies d
             JOIN ct_tasks t ON t.id = d.task_id
             WHERE t.workspace_id = ?`,
          )
          .all(wsId)
          .map((r) => ({ taskId: r.task_id, dependsOnTaskId: r.depends_on_task_id }))
      : []

    const allNodeIds = new Set([...existingTaskIds, ...normalizedTasks.map((t) => t.id)])
    const combinedEdges = [...existingEdges, ...incomingEdges]
    if (this._detectCycle(allNodeIds, combinedEdges)) {
      throw new Error('CYCLE_DETECTED')
    }

    const now = new Date().toISOString()
      const selectExisting = this.db.prepare('SELECT id, status, workspace_id FROM ct_tasks WHERE id = ?')
      const insertTask = this.db.prepare(`
        INSERT INTO ct_tasks (
          id, workspace_id, title, goal, assignee, status,
          acceptance_mode, acceptance_criteria, output_ref, output_version,
          current_run_id, decisions_json, deadline_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, '', '', NULL, '[]', ?, ?, ?)
      `)
      const updateTask = this.db.prepare(`
        UPDATE ct_tasks
        SET title = ?, goal = ?, assignee = ?, acceptance_mode = ?,
            acceptance_criteria = ?, deadline_at = ?, updated_at = ?
        WHERE id = ?
      `)
      const upsertDep = this.db.prepare(`
        INSERT INTO ct_dependencies (task_id, depends_on_task_id, required_artifact, required_version)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(task_id, depends_on_task_id) DO UPDATE SET
          required_artifact = excluded.required_artifact,
          required_version = excluded.required_version
      `)

      const taskIds = []
      for (const t of normalizedTasks) {
        const exists = selectExisting.get(t.id)
        if (exists) {
          if (exists.workspace_id !== wsId) throw new Error('TASK_WORKSPACE_CONFLICT')
          updateTask.run(
            t.title,
            t.goal,
            t.assignee,
            t.acceptanceMode,
            t.acceptanceCriteria,
            t.deadlineAt,
            now,
            t.id,
          )
        } else {
          insertTask.run(
            t.id,
            wsId,
            t.title,
            t.goal,
            t.assignee,
            t.acceptanceMode,
            t.acceptanceCriteria,
            t.deadlineAt,
            now,
            now,
          )
        }
        taskIds.push(t.id)
      }

      for (const e of incomingEdges) {
        // Do not use a title or conflicting project reference as a parent.
        // Preserve old dangling-dependency handling; the versioned interface
        // requires both endpoints to be evidenced in the named workspace.
        const from=selectExisting.get(e.taskId),to=selectExisting.get(e.dependsOnTaskId)
        if (key && (!from||!to||from.workspace_id!==wsId||to.workspace_id!==wsId)) {
          throw new Error('INVALID_A03_PLAN_DEPENDENCY')
        }
        upsertDep.run(e.taskId, e.dependsOnTaskId, e.requiredArtifact, e.requiredVersion)
      }

      // 重算本工作区所有 pending 任务：所有上游均 accepted 则推进为 ready
      const pendingTasks = this.db
        .prepare("SELECT id FROM ct_tasks WHERE workspace_id = ? AND status = 'pending'")
        .all(wsId)
      const markReady = this.db.prepare("UPDATE ct_tasks SET status = 'ready', updated_at = ? WHERE id = ?")
      for (const pt of pendingTasks) {
        if (this._areAllUpstreamsAccepted(pt.id)) {
          markReady.run(now, pt.id)
        }
      }

      const readyTaskIds = this.db
        .prepare("SELECT id FROM ct_tasks WHERE workspace_id = ? AND status = 'ready' ORDER BY created_at ASC, rowid ASC")
        .all(wsId)
        .map((r) => r.id)

      return commitA03Intent(this.db,claim,{ok:true,workspaceId:wsId,taskIds,readyTaskIds},{taskIds,readyTaskIds})
    })
  }

  startOrDispatchRun({ taskId, agent, sessionRef = '', runId = '', requestId = null } = {}) {
    const tid = String(taskId || '').trim()
    const key = a03RequestId(requestId)
    if (!tid) throw new Error('MISSING_TASK_ID')
    if (this.receiptFlowJournal?.tracks('',tid)) throw new Error('FLOW_BOUND_TASK_IMMUTABLE')

    const now = new Date().toISOString()
    return this._inTransaction(() => {
      const taskRow = this.db.prepare('SELECT * FROM ct_tasks WHERE id = ?').get(tid)
      if (!taskRow) throw new Error('TASK_NOT_FOUND')

      const resolvedAgent = String(agent || taskRow.assignee || 'Gemini').trim()
      const requestedRunId=String(runId||'').trim()
      const claim=readA03Intent(this.db,'start_run',taskRow.workspace_id,key,{
        taskId:tid,agent:resolvedAgent,sessionRef:String(sessionRef||''),requestedRunId
      })
      if (claim?.replayed) return a03IntentResult(claim,{
        ok:true,task:this._hydrateTask(taskRow),
        run:this._hydrateRun(this.db.prepare('SELECT * FROM ct_runs WHERE id=? AND task_id=?').get(claim.refs.runId,tid)),
        supersededRunId:claim.refs.supersededRunId
      })
      const newRunId = requestedRunId || genId('ctrun')

      // 记录当前所有上游 output_version 快照
      const upstreamRows = this.db
        .prepare(
          `SELECT d.depends_on_task_id, t.output_version
           FROM ct_dependencies d
           JOIN ct_tasks t ON t.id = d.depends_on_task_id
           WHERE d.task_id = ?`,
        )
        .all(tid)
      const inputVersions = {}
      for (const u of upstreamRows) {
        inputVersions[u.depends_on_task_id] = u.output_version || ''
      }

      const oldRunId = taskRow.current_run_id || null
      if (oldRunId) {
        this.db
          .prepare(
            `UPDATE ct_runs
             SET status = 'superseded', superseded_by_run_id = ?, last_event_at = ?
             WHERE id = ? AND status NOT IN ('superseded', 'cancelled')`,
          )
          .run(newRunId, now, oldRunId)
      }

      this.db
        .prepare(
          `INSERT INTO ct_runs (
            id, task_id, agent, session_ref, input_versions_json, status,
            superseded_by_run_id, block_id, block_reason, summary, artifacts_json, last_event_at, created_at
          ) VALUES (?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, '', '[]', ?, ?)`,
        )
        .run(
          newRunId,
          tid,
          resolvedAgent,
          String(sessionRef || ''),
          JSON.stringify(inputVersions),
          now,
          now,
        )

      this.db
        .prepare(
          `UPDATE ct_tasks
           SET current_run_id = ?, assignee = ?, status = 'running', updated_at = ?
           WHERE id = ?`,
        )
        .run(newRunId, resolvedAgent, now, tid)

      this.db.prepare(`INSERT INTO ct_a03_attempt_ids(workspace_id,run_id,logical_task_id,attempt_id,
          request_id,payload_hash,evidence_state) VALUES(?,?,?,?,?,?,'pending_group')`)
        .run(taskRow.workspace_id,newRunId,tid,newRunId,claim?.requestId||null,claim?.payloadHash||null)
      const run = this._hydrateRun(this.db.prepare('SELECT * FROM ct_runs WHERE id = ?').get(newRunId))
      const task = this._hydrateTask(this.db.prepare('SELECT * FROM ct_tasks WHERE id = ?').get(tid))
      return commitA03Intent(this.db,claim,{ok:true,task,run,supersededRunId:oldRunId},
        {runId:newRunId,taskId:tid,supersededRunId:oldRunId})
    })
  }

  _applyAcceptedInTx(taskRow, activeRunRow, { outputVersion, outputRef, artifacts, summary, now }) {
    const nextVersion = String(outputVersion || '').trim() || nextVersionString(taskRow.output_version)
    const nextOutputRef =
      String(outputRef || '').trim() ||
      (Array.isArray(artifacts) && artifacts.length > 0 ? String(artifacts[0]) : '') ||
      taskRow.output_ref ||
      ''

    if (activeRunRow) {
      const existingArts = safeJsonParse(activeRunRow.artifacts_json, [])
      const mergedArts = Array.isArray(artifacts) && artifacts.length > 0 ? artifacts : existingArts
      this.db
        .prepare(
          `UPDATE ct_runs
           SET status = 'delivered', summary = ?, artifacts_json = ?, last_event_at = ?
           WHERE id = ?`,
        )
        .run(summary || activeRunRow.summary || '', JSON.stringify(mergedArts), now, activeRunRow.id)
    }

    this.db
      .prepare(
        `UPDATE ct_tasks
         SET status = 'accepted', output_version = ?, output_ref = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextVersion, nextOutputRef, now, taskRow.id)

    const unlockedTaskIds = []
    const affectedReviewTaskIds = []

    const downstreams = this.db
      .prepare('SELECT task_id FROM ct_dependencies WHERE depends_on_task_id = ?')
      .all(taskRow.id)

    const getTask = this.db.prepare('SELECT * FROM ct_tasks WHERE id = ?')
    const getRun = this.db.prepare('SELECT * FROM ct_runs WHERE id = ?')
    const setStatus = this.db.prepare('UPDATE ct_tasks SET status = ?, updated_at = ? WHERE id = ?')

    for (const d of downstreams) {
      const child = getTask.get(d.task_id)
      if (!child || child.status === 'cancelled') continue

      if (child.status === 'pending') {
        if (this._areAllUpstreamsAccepted(child.id)) {
          setStatus.run('ready', now, child.id)
          unlockedTaskIds.push(child.id)
        }
        continue
      }

      // 若下游已经用过旧版上游产物（其当前 run 的 input_versions_json[taskId] 与新版本不一致），标为 needs_review
      if (child.current_run_id) {
        const childRun = getRun.get(child.current_run_id)
        if (childRun) {
          const inputVersions = safeJsonParse(childRun.input_versions_json, {})
          if (
            Object.prototype.hasOwnProperty.call(inputVersions, taskRow.id) &&
            String(inputVersions[taskRow.id] || '') !== nextVersion
          ) {
            setStatus.run('needs_review', now, child.id)
            affectedReviewTaskIds.push(child.id)
          }
        }
      }
    }

    if (activeRunRow?.id) this.db.prepare(`UPDATE ct_a03_attempt_ids SET output_version=?
       WHERE workspace_id=? AND logical_task_id=? AND run_id=?`)
       .run(nextVersion,taskRow.workspace_id,taskRow.id,activeRunRow.id)
    return { unlockedTaskIds, affectedReviewTaskIds, outputVersion: nextVersion }
  }

  recordEvent({
    eventId, requestId = null,
    runId = null,
    taskId = null,
    type,
    blockId = null,
    summary = '',
    decision = '',
    artifacts = [],
    outputRef = '',
    outputVersion = '',
    source = 'agent',
  } = {}) {
    const evType = String(type || '').trim()
    if (!VALID_EVENT_TYPES.has(evType)) {
      throw new Error(`INVALID_EVENT_TYPE:${evType}`)
    }
    const requestedEventId=String(eventId||'').trim()
    const evId = requestedEventId || genId('ctev')
    const key = a03RequestId(requestId)
    const cleanRunId = runId ? String(runId).trim() : null
    const cleanArtifacts = Array.isArray(artifacts) ? artifacts.map(String).filter(Boolean) : []
    const cleanSummary = String(summary || '')
    const cleanDecision = String(decision || '')
    const cleanSource = String(source || 'agent')
    const now = new Date().toISOString()

    return this._inTransaction(() => {
      // 1. 幂等去重
      const dup = this.db.prepare('SELECT event_id FROM ct_events WHERE event_id = ?').get(evId)
      if (dup && !key) {
        return { ok: true, deduplicated: true, eventId: evId }
      }

      // 2. 定位任务与执行实例
      let resolvedTaskId = taskId ? String(taskId).trim() : ''
      let explicitRunRow = null
      if (cleanRunId) {
        explicitRunRow = this.db.prepare('SELECT * FROM ct_runs WHERE id = ?').get(cleanRunId)
        if (!resolvedTaskId && explicitRunRow) {
          resolvedTaskId = explicitRunRow.task_id
        }
      }
      if (!resolvedTaskId) throw new Error('TASK_NOT_FOUND')

      const taskRow = this.db.prepare('SELECT * FROM ct_tasks WHERE id = ?').get(resolvedTaskId)
      if (!taskRow) throw new Error('TASK_NOT_FOUND')
      if (key && cleanRunId && explicitRunRow?.task_id !== taskRow.id) throw new Error('INVALID_A03_EVENT_RUN')
      const claim = readA03Intent(this.db,'record_event',taskRow.workspace_id,key,{
        requestedEventId,runId:cleanRunId,taskId:taskRow.id,type:evType,blockId:String(blockId||''),
        summary:cleanSummary,decision:cleanDecision,artifacts:cleanArtifacts,source:cleanSource,
        outputRef:String(outputRef||'').trim(),outputVersion:String(outputVersion||'').trim(),
      })
      if (claim?.replayed) return a03IntentResult(claim,{ok:true,deduplicated:true,...claim.refs})
      if (key && dup) throw new Error('A03_EVENT_ID_ALREADY_RECORDED')
      const committed = result=>commitA03Intent(this.db,claim,result,{
        eventId:result.eventId,taskId:taskRow.id,runId:result.run?.id||result.runId||null,
        ...(result.staleRunIgnored?{staleRunIgnored:true}:{})
      })

      // Generic events never authorize formal sign-off for an enrolled workflow.
      if (evType === 'accepted' && this.receiptFlowJournal?.tracks(cleanRunId || taskRow.current_run_id, taskRow.id)) {
        throw new Error('FLOW_BUSINESS_AUTHORITY_REQUIRED')
      }

      // 3. 防旧执行/迟到回执污染
      if (cleanRunId) {
        const isNotCurrent = taskRow.current_run_id && cleanRunId !== taskRow.current_run_id
        const isTerminalStale =
          explicitRunRow &&
          (explicitRunRow.status === 'superseded' || explicitRunRow.status === 'cancelled')
        if (isNotCurrent || isTerminalStale) {
          this.db
            .prepare(
              `INSERT INTO ct_events (
                event_id, run_id, task_id, type, block_id, summary, decision_text, artifacts_json, source, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              evId,
              cleanRunId,
              taskRow.id,
              evType,
              blockId ? String(blockId) : null,
              cleanSummary,
              cleanDecision,
              JSON.stringify(cleanArtifacts),
              cleanSource,
              now,
            )
          return committed({ok:true,staleRunIgnored:true,eventId:evId,taskId:taskRow.id,runId:cleanRunId})
        }
      }

      const activeRunId = cleanRunId || taskRow.current_run_id || null
      const activeRunRow = activeRunId
        ? this.db.prepare('SELECT * FROM ct_runs WHERE id = ?').get(activeRunId)
        : null

      // 4. resumed 时校验 blockId 匹配（不匹配直接拒绝且不写事件，避免误解阻）
      if (evType === 'resumed' && blockId && activeRunRow?.block_id && String(blockId) !== String(activeRunRow.block_id)) {
        return {
          ok: false,
          code: 'BLOCK_ID_MISMATCH',
          error: 'BLOCK_ID_MISMATCH',
          expectedBlockId: activeRunRow.block_id,
          providedBlockId: String(blockId),
        }
      }

      // 5. 写入事件日志
      const effectiveBlockId =
        evType === 'blocked'
          ? String(blockId || '').trim() || genId('blk')
          : blockId
            ? String(blockId).trim()
            : activeRunRow?.block_id || null

      this.db
        .prepare(
          `INSERT INTO ct_events (
            event_id, run_id, task_id, type, block_id, summary, decision_text, artifacts_json, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          evId,
          activeRunId,
          taskRow.id,
          evType,
          effectiveBlockId,
          cleanSummary,
          cleanDecision,
          JSON.stringify(cleanArtifacts),
          cleanSource,
          now,
        )

      let unlockedTaskIds = []
      let affectedReviewTaskIds = []

      // 6. 状态机流转
      if (evType === 'started') {
        if (activeRunRow) {
          this.db
            .prepare("UPDATE ct_runs SET status = 'running', summary = COALESCE(NULLIF(?, ''), summary), last_event_at = ? WHERE id = ?")
            .run(cleanSummary, now, activeRunRow.id)
        }
        this.db.prepare("UPDATE ct_tasks SET status = 'running', updated_at = ? WHERE id = ?").run(now, taskRow.id)
      } else if (evType === 'blocked') {
        if (activeRunRow) {
          this.db
            .prepare(
              `UPDATE ct_runs
               SET status = 'blocked', block_id = ?, block_reason = ?, summary = COALESCE(NULLIF(?, ''), summary), last_event_at = ?
               WHERE id = ?`,
            )
            .run(effectiveBlockId, cleanSummary, cleanSummary, now, activeRunRow.id)
        }
        this.db.prepare("UPDATE ct_tasks SET status = 'blocked', updated_at = ? WHERE id = ?").run(now, taskRow.id)
      } else if (evType === 'resumed') {
        const decisions = safeJsonParse(taskRow.decisions_json, [])
        if (cleanDecision) {
          decisions.push({
            text: cleanDecision,
            blockId: effectiveBlockId,
            source: cleanSource,
            at: now,
          })
        }
        if (activeRunRow) {
          this.db
            .prepare(
              `UPDATE ct_runs
               SET status = 'running', block_id = NULL, block_reason = NULL, summary = COALESCE(NULLIF(?, ''), summary), last_event_at = ?
               WHERE id = ?`,
            )
            .run(cleanSummary, now, activeRunRow.id)
        }
        this.db
          .prepare("UPDATE ct_tasks SET status = 'running', decisions_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(decisions), now, taskRow.id)
      } else if (evType === 'decision') {
        const decisions = safeJsonParse(taskRow.decisions_json, [])
        const text = cleanDecision || cleanSummary
        if (text) {
          decisions.push({ text, blockId: effectiveBlockId, source: cleanSource, at: now })
        }
        this.db
          .prepare('UPDATE ct_tasks SET decisions_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(decisions), now, taskRow.id)
      } else if (evType === 'delivered') {
        const nextOutputRef =
          String(outputRef || '').trim() ||
          (cleanArtifacts.length > 0 ? cleanArtifacts[0] : '') ||
          taskRow.output_ref ||
          ''
        if (activeRunRow) {
          this.db
            .prepare(
              `UPDATE ct_runs
               SET status = 'delivered', summary = ?, artifacts_json = ?, last_event_at = ?
               WHERE id = ?`,
            )
            .run(cleanSummary || activeRunRow.summary || '', JSON.stringify(cleanArtifacts), now, activeRunRow.id)
        }
        if (taskRow.acceptance_mode === 'auto' && (cleanArtifacts.length > 0 || nextOutputRef)) {
          const acc = this._applyAcceptedInTx(taskRow, activeRunRow, {
            outputVersion,
            outputRef: nextOutputRef,
            artifacts: cleanArtifacts,
            summary: cleanSummary,
            now,
          })
          unlockedTaskIds = acc.unlockedTaskIds
          affectedReviewTaskIds = acc.affectedReviewTaskIds
        } else {
          this.db
            .prepare("UPDATE ct_tasks SET status = 'delivered', output_ref = ?, updated_at = ? WHERE id = ?")
            .run(nextOutputRef, now, taskRow.id)
        }
      } else if (evType === 'accepted') {
        const acc = this._applyAcceptedInTx(taskRow, activeRunRow, {
          outputVersion,
          outputRef,
          artifacts: cleanArtifacts,
          summary: cleanSummary,
          now,
        })
        unlockedTaskIds = acc.unlockedTaskIds
        affectedReviewTaskIds = acc.affectedReviewTaskIds
      } else if (evType === 'reopened') {
        this.db.prepare("UPDATE ct_tasks SET status = 'ready', updated_at = ? WHERE id = ?").run(now, taskRow.id)
      } else if (evType === 'failed') {
        if (activeRunRow) {
          this.db
            .prepare(
              `UPDATE ct_runs
               SET status = 'failed', block_reason = ?, summary = COALESCE(NULLIF(?, ''), summary), last_event_at = ?
               WHERE id = ?`,
            )
            .run(cleanSummary, cleanSummary, now, activeRunRow.id)
        }
        this.db.prepare("UPDATE ct_tasks SET status = 'blocked', updated_at = ? WHERE id = ?").run(now, taskRow.id)
      } else if (evType === 'cancelled') {
        if (activeRunRow) {
          this.db.prepare("UPDATE ct_runs SET status = 'cancelled', last_event_at = ? WHERE id = ?").run(now, activeRunRow.id)
        }
        this.db.prepare("UPDATE ct_tasks SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, taskRow.id)
      }

      const updatedTask = this._hydrateTask(this.db.prepare('SELECT * FROM ct_tasks WHERE id = ?').get(taskRow.id))
      const updatedRun = activeRunId
        ? this._hydrateRun(this.db.prepare('SELECT * FROM ct_runs WHERE id = ?').get(activeRunId))
        : null

      return committed({ok:true,eventId:evId,task:updatedTask,run:updatedRun,unlockedTaskIds,affectedReviewTaskIds})
    })
  }

  // Product identity read API. A legacy row without evidence is deliberately
  // not adopted; display callers can keep using the canonical old aliases.
  getA03Identity({ workspaceId, runId } = {}) {
    const ws=String(workspaceId||'').trim(),rid=String(runId||'').trim()
    if (!ws||!rid) return null
    const row=this.db.prepare(`SELECT a.id AS run_id,a.task_id,t.workspace_id,t.current_run_id,
      i.logical_task_id,i.attempt_id,i.root_task_id,i.parent_run_id,i.parent_task_id,i.issuer,
      i.issuer_source,i.request_id,i.payload_hash,i.output_version,i.evidence_state
      FROM ct_runs a JOIN ct_tasks t ON t.id=a.task_id
      LEFT JOIN ct_a03_attempt_ids i ON i.run_id=a.id AND i.workspace_id=t.workspace_id
      WHERE a.id=? AND t.workspace_id=?`).get(rid,ws)
    if(!row) return null
    return {schemaVersion:1,workspaceId:ws,runId:row.run_id,logicalTaskId:row.logical_task_id||row.task_id,
      attemptId:row.attempt_id||row.run_id,current:row.current_run_id===rid,
      rootTaskId:row.root_task_id||null,parentRunId:row.parent_run_id||null,parentTaskId:row.parent_task_id||null,
      issuer:row.issuer||null,issuerSource:row.issuer_source||null,requestId:row.request_id||null,
      payloadHash:row.payload_hash||null,outputVersion:row.output_version||null,
      identityEvidence:row.evidence_state||'legacy_unverified'}
  }

  getA03Request({ workspaceId, operation, requestId } = {}) {
    const key=a03RequestId(requestId)
    if(!key||!['submit_plan','start_run','record_event'].includes(operation))return null
    const r=this.db.prepare(`SELECT workspace_id,payload_hash,result_refs FROM ct_a03_request_intents
      WHERE operation=? AND workspace_id=? AND request_id=?`)
      .get(operation,String(workspaceId||'').trim(),key)
    return r?{schemaVersion:1,workspaceId:r.workspace_id,operation,requestId:key,payloadHash:r.payload_hash,
      refs:JSON.parse(r.result_refs)}:null
  }

  bindA03DispatchGroup(workspaceId,runId,taskId) {
    if(!this.db.isTransaction) throw new Error('A03_GROUP_TRANSACTION_REQUIRED')
    const resolved=this.db.prepare(`SELECT g.*,i.evidence_state FROM ct_receipt_groups g
      JOIN ct_a03_attempt_ids i ON i.workspace_id=g.workspace_id AND i.run_id=g.run_id
        AND i.logical_task_id=g.task_id
      WHERE g.workspace_id=? AND g.run_id=? AND g.task_id=?`).get(workspaceId,runId,taskId)
    if(resolved?.evidence_state!=='pending_group') return false
    const pRun=resolved.parent_run_id||null,pTask=resolved.parent_task_id||null
    const isOriginal=(!pRun&&!pTask)||(pRun===runId&&(!pTask||pTask===taskId))
    let root=isOriginal?taskId:null, boundParentRun=null, boundParentTask=null
    if(!isOriginal && pRun && pRun!==runId){
      const parent=this.getA03Identity({workspaceId,runId:pRun})
      if(parent&&(!pTask||pTask===parent.logicalTaskId)){
        boundParentRun=pRun;boundParentTask=parent.logicalTaskId
        root=parent.rootTaskId
        if(!root&&parent.identityEvidence==='legacy_unverified'){
          const evidence=this.db.prepare(`SELECT task_id,run_id FROM ct_receipt_groups
            WHERE workspace_id=? AND task_id=? AND run_id=?
              AND COALESCE(parent_run_id,'') IN ('',run_id)
              AND COALESCE(parent_task_id,'') IN ('',task_id)`).get(workspaceId,boundParentTask,pRun)
          if(evidence)root=evidence.task_id
        }
      }
    }
    this.db.prepare(`UPDATE ct_a03_attempt_ids SET root_task_id=?,parent_run_id=?,parent_task_id=?,
      issuer=?,issuer_source=?,evidence_state=? WHERE workspace_id=? AND run_id=? AND logical_task_id=?`)
      .run(root,boundParentRun,boundParentTask,resolved.issuer||null,resolved.issuer_source||null,
        root?'proven':'unverified_parent',workspaceId,runId,taskId)
    return true
  }


  getWorkspaceDag(workspaceId) {
    const wsId = String(workspaceId || '').trim()
    const taskRows = this.db
      .prepare('SELECT * FROM ct_tasks WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(wsId)
    const tasks = taskRows.map((r) => this._hydrateTask(r))
    const taskMap = new Map(tasks.map((t) => [t.id, t]))

    const depRows = tasks.length > 0
      ? this.db
          .prepare(
            `SELECT d.*
             FROM ct_dependencies d
             JOIN ct_tasks t ON t.id = d.task_id
             WHERE t.workspace_id = ?`,
          )
          .all(wsId)
      : []

    const depsByTask = new Map()
    const childrenByTask = new Map()
    const inDegree = new Map()
    for (const t of tasks) {
      depsByTask.set(t.id, [])
      childrenByTask.set(t.id, [])
      inDegree.set(t.id, 0)
    }

    const dependencies = depRows.map((d) => {
      if (depsByTask.has(d.task_id)) depsByTask.get(d.task_id).push(d.depends_on_task_id)
      if (childrenByTask.has(d.depends_on_task_id) && inDegree.has(d.task_id)) {
        childrenByTask.get(d.depends_on_task_id).push(d.task_id)
        inDegree.set(d.task_id, (inDegree.get(d.task_id) || 0) + 1)
      }
      return {
        taskId: d.task_id,
        dependsOnTaskId: d.depends_on_task_id,
        requiredArtifact: d.required_artifact || '',
        requiredVersion: d.required_version || '',
      }
    })

    // Kahn 拓扑排序（保持原始创建顺序稳定）
    const queue = tasks.filter((t) => (inDegree.get(t.id) || 0) === 0).map((t) => t.id)
    const topoOrder = []
    while (queue.length > 0) {
      const cur = queue.shift()
      topoOrder.push(cur)
      for (const childId of childrenByTask.get(cur) || []) {
        const nextDeg = (inDegree.get(childId) || 0) - 1
        inDegree.set(childId, nextDeg)
        if (nextDeg === 0) queue.push(childId)
      }
    }
    for (const t of tasks) {
      if (!topoOrder.includes(t.id)) topoOrder.push(t.id)
    }

    const stages = topoOrder.map((id) => {
      const t = taskMap.get(id)
      const upIds = depsByTask.get(id) || []
      const waitingOn = upIds
        .filter((upId) => {
          const upTask = taskMap.get(upId)
          return !upTask || upTask.status !== 'accepted'
        })
        .map((upId) => {
          const upTask = taskMap.get(upId)
          return {
            taskId: upId,
            title: upTask ? upTask.title : upId,
            status: upTask ? upTask.status : 'missing',
          }
        })
      return {
        id: t.id,
        title: t.title,
        goal: t.goal,
        assignee: t.assignee,
        status: t.status,
        acceptanceMode: t.acceptanceMode,
        acceptanceCriteria: t.acceptanceCriteria,
        currentRunId: t.currentRunId,
        waitingOn,
        decisions: t.decisions,
        outputRef: t.outputRef,
        outputVersion: t.outputVersion,
        deadlineAt: t.deadlineAt,
      }
    })

    // 精准进度口径：有效 accepted 任务数 / 当前非 cancelled 任务总数
    const nonCancelled = tasks.filter((t) => t.status !== 'cancelled')
    const total = nonCancelled.length
    const accepted = nonCancelled.filter((t) => t.status === 'accepted').length
    const pct = total > 0 ? Math.round((accepted / total) * 100) : 0
    const label = total === 0 ? '待规划' : `${accepted}/${total}`

    const runRows = tasks.length > 0
      ? this.db
          .prepare(
            `SELECT r.*
             FROM ct_runs r
             JOIN ct_tasks t ON t.id = r.task_id
             WHERE t.workspace_id = ?
             ORDER BY r.created_at ASC, r.rowid ASC`,
          )
          .all(wsId)
      : []

    const eventRows = tasks.length > 0
      ? this.db
          .prepare(
            `SELECT e.*
             FROM ct_events e
             JOIN ct_tasks t ON t.id = e.task_id
             WHERE t.workspace_id = ?
             ORDER BY e.created_at ASC, e.rowid ASC`,
          )
          .all(wsId)
      : []

    const eventsByRun = new Map()
    for (const e of eventRows) {
      const hydrated = this._hydrateEvent(e)
      const key = hydrated.runId || `__task__:${hydrated.taskId}`
      const list = eventsByRun.get(key) || []
      list.push(hydrated)
      eventsByRun.set(key, list)
    }

    const runs = runRows.map((r) => {
      const hr = this._hydrateRun(r)
      return {
        ...hr,
        events: eventsByRun.get(hr.id) || [],
      }
    })

    return {
      workspaceId: wsId,
      progress: { accepted, total, pct, label },
      stages,
      dependencies,
      runs,
    }
  }

  listAllTaskReceipts({includeCancelledReceipt=null}={}) {
    const taskRows = this.db.prepare('SELECT * FROM ct_tasks ORDER BY updated_at DESC, rowid DESC').all()
    if (taskRows.length === 0) return []
    const runRows = this.db.prepare('SELECT * FROM ct_runs ORDER BY created_at ASC, rowid ASC').all()
    const eventRows = this.db.prepare('SELECT * FROM ct_events ORDER BY created_at ASC, rowid ASC').all()

    const taskMap = new Map(taskRows.map((r) => [r.id, this._hydrateTask(r)]))
    const eventsByRun = new Map()
    const eventsByTaskNoRun = new Map()
    for (const e of eventRows) {
      const he = this._hydrateEvent(e)
      if (he.runId) {
        const list = eventsByRun.get(he.runId) || []
        list.push(he)
        eventsByRun.set(he.runId, list)
      } else {
        const list = eventsByTaskNoRun.get(he.taskId) || []
        list.push(he)
        eventsByTaskNoRun.set(he.taskId, list)
      }
    }

    const receipts = []
    for (const r of runRows) {
      const hr = this._hydrateRun(r)
      const task = taskMap.get(hr.taskId)
      if (!task || (task.status === 'cancelled' &&
          (typeof includeCancelledReceipt!=='function'||includeCancelledReceipt(task,hr)!==true))) continue
      const runEvents = [...(eventsByRun.get(hr.id) || [])]
      if (task.currentRunId === hr.id) {
        for (const te of eventsByTaskNoRun.get(task.id) || []) {
          runEvents.push(te)
        }
        runEvents.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      }
      receipts.push({
        task,
        run: hr,
        events: runEvents,
      })
    }
    return receipts
  }
}

export { VALID_TASK_STATUSES, VALID_EVENT_TYPES }
