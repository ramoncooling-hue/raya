import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRayaServer } from '../src/server.mjs'

function makeTempEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'raya-closeout-test-'))
  const dataDir = path.join(base, 'data')
  const docsRoot = path.join(base, 'docs')
  const wsDir = path.join(docsRoot, '02-raya-control-tower')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(wsDir, { recursive: true })
  return { base, dataDir, docsRoot, wsDir }
}

function makeServerConfig(env) {
  return {
    port: 0,
    host: '127.0.0.1',
    dataDir: env.dataDir,
    docsRoot: env.docsRoot,
    enableWatcher: false,
    disableWatchers: true,
    disableOrchAutoWake: true,
    disableBrainLocalCli: true,
    controlTowerStateFilePath: path.join(env.base, 'archived.json'),
    controlTowerGeminiTasksDir: path.join(env.base, 'no-gemini-tasks'),
    controlTowerAntigravityBrainDirs: [],
    freshWindowConfigDir: path.join(env.base, 'never'),
  }
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function seedAttempt(app, {
  rootRunId,
  runId,
  taskId,
  sessionId,
  workspaceId = '02',
  worker = 'Gemini',
  autoReview = false,
  title = '测试分支',
  summary = '分支交付报告',
  status = 'delivered',
  resolvedStatus = null,
  resolvedReason = '',
  deliveryMode = 'verified',
  failedReason = '执行失败',
}) {
  const { store, taskGraph, controlTower } = app
  const localReceipts = controlTower.localReceiptV2
  store.createSession({
    id: sessionId,
    workspaceId,
    agent: worker,
    title,
    accessMode: 'read',
    state: { phase: 'idle' },
  })
  taskGraph.submitPlan({
    workspaceId,
    tasks: [{ id: taskId, title, goal: summary, assignee: worker }],
  })
  taskGraph.startOrDispatchRun({
    taskId,
    runId,
    agent: worker,
    sessionRef: sessionId,
  })
  controlTower.registerDispatchGroup({
    taskId,
    runId,
    workspaceId,
    parentRunId: rootRunId === runId ? '' : rootRunId,
    parentTaskId: '',
    conversationId: '',
    issuer: 'Antigravity',
    issuerSource: 'antigravity',
  })
  const startEv = taskGraph.recordEvent({
    runId,
    taskId,
    type: 'started',
    summary: title,
    source: 'control-tower',
  })
  const attempt = {
    root: rootRunId,
    run: runId,
    task: taskId,
    session: sessionId,
    workspace: workspaceId,
    worker,
    criteria: title,
    work_item: runId,
    auto_review: autoReview ? 1 : 0,
    start_event: startEv.eventId,
  }
  taskGraph._inTransaction(() => {
    localReceipts.register({
      root: rootRunId,
      run: runId,
      task: taskId,
      session: sessionId,
      workspace: workspaceId,
      worker,
      criteria: title,
      autoReview,
      startEvent: startEv.eventId,
    })
  })

  if (status === 'failed') {
    const failEv = taskGraph.recordEvent({
      runId,
      taskId,
      type: 'failed',
      summary: failedReason,
      source: 'control-tower-lifecycle',
    })
    localReceipts.interruption(attempt, failEv.eventId, 'failed', failedReason)
    if (resolvedStatus) {
      controlTower.resolveNode({
        runId: rootRunId,
        nodeId: `ctev:${failEv.eventId}`,
        resolution: resolvedStatus,
        reason: resolvedReason || '已复盘忽略',
      })
    }
    return { attempt, failEventId: failEv.eventId }
  }

  if (status === 'delivered') {
    const delEv = taskGraph.recordEvent({
      runId,
      taskId,
      type: 'delivered',
      summary,
      source: 'control-tower-lifecycle',
    })
    if (deliveryMode === 'verified') {
      if (worker === 'DSH') {
        const sid = `acp-sid-${runId}`
        localReceipts.nativeAcp(attempt, sid)
        const witness = localReceipts.acpWitness(attempt, { sid, text: summary }, summary)
        localReceipts.delivery(attempt, delEv.eventId, witness, summary)
      } else {
        const sid = `sidebar.conversation.c_${runId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`
        const digest = sha(summary)
        localReceipts.native(attempt, { nativeSid: sid, nativeReceiptId: `rcpt-${runId}` })
        localReceipts.delivery(attempt, delEv.eventId, {
          nativeSid: sid,
          nativeReceiptId: `rcpt-${runId}`,
          deliveryId: `del-${runId}`,
          outputVersion: `sha256:${digest}`,
          artifactSha256: digest,
        }, summary)
      }
    } else if (deliveryMode === 'unverified') {
      localReceipts.delivery(attempt, delEv.eventId, null, summary)
    }
  }
  return { attempt, failEventId: null }
}

test('1. 已处置故障从阻塞态折叠，保留原事实，且全部失败被忽略时不得误标通过', async (t) => {
  const env = makeTempEnv()
  const app = createRayaServer(makeServerConfig(env))
  const { port } = await app.listen()
  t.after(async () => {
    await app.close()
    fs.rmSync(env.base, { recursive: true, force: true })
  })

  // Case A: 1 failed + 2 delivered => blocked before resolve, delivered_pending_review after resolve
  const rootA = 'ctrun-root-a'
  const seededFail = seedAttempt(app, {
    rootRunId: rootA,
    runId: rootA,
    taskId: 'task-a-1',
    sessionId: 'sess-a-1',
    worker: 'Gemini',
    status: 'failed',
    failedReason: '历史旧报错',
  })
  seedAttempt(app, {
    rootRunId: rootA,
    runId: 'ctrun-a-2',
    taskId: 'task-a-2',
    sessionId: 'sess-a-2',
    worker: 'Gemini',
    status: 'delivered',
    summary: '新分支交付完成 1',
  })
  seedAttempt(app, {
    rootRunId: rootA,
    runId: 'ctrun-a-3',
    taskId: 'task-a-3',
    sessionId: 'sess-a-3',
    worker: 'DSH',
    status: 'delivered',
    summary: '新分支交付完成 2',
  })

  const runBefore = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootA)
  assert.ok(runBefore)
  assert.equal(runBefore.receiptFlow.headerPhase, 'blocked')
  assert.equal(runBefore.receiptFlow.currentIncidentCount, 1)

  app.controlTower.resolveNode({
    runId: rootA,
    nodeId: `ctev:${seededFail.failEventId}`,
    resolution: 'ignored',
    reason: '历史旧报错已忽略',
  })

  // Original execution_failed fact must remain preserved
  const rawFactsA = app.controlTower.localReceiptV2.facts(rootA)
  assert.ok(rawFactsA.some((f) => f.phase === 'execution_failed'))

  const runA = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootA)
  assert.ok(runA)
  assert.equal(runA.receiptFlow.headerPhase, 'delivered_pending_review')
  assert.equal(runA.receiptFlow.currentIncidentCount, 0)
  assert.equal(runA.unresolvedErrorCount, 0)
  assert.equal(runA.totalBranchCount, 2)
  const failedNodeA = runA.receiptFlow.nodes.find((n) => n.phase === 'execution_failed')
  assert.equal(failedNodeA.resolvedByManual, true)
  assert.equal(failedNodeA.resolvedStatus, 'ignored')
  assert.equal(failedNodeA.resolvedReason, '历史旧报错已忽略')

  // Case B: ALL failed (ignored) => MUST stay blocked, never technical_complete
  const rootB = 'ctrun-root-b'
  seedAttempt(app, {
    rootRunId: rootB,
    runId: rootB,
    taskId: 'task-b-1',
    sessionId: 'sess-b-1',
    worker: 'Gemini',
    status: 'failed',
    resolvedStatus: 'ignored',
    resolvedReason: '全部失败均被忽略',
  })
  const runB = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootB)
  assert.ok(runB)
  assert.notEqual(runB.receiptFlow.headerPhase, 'technical_complete')
  assert.equal(runB.receiptFlow.headerPhase, 'blocked')

  // Trying closeout on empty deliverable ticket must fail 409
  const resB = await fetch(`http://127.0.0.1:${port}/api/v6/control-tower/runs/${rootB}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ source: 'local_desktop_owner', commander: 'Owner', summary: '尝试空收口' }),
  })
  assert.equal(resB.status, 409)
})

test('2. 多分支 DSH QA 收口推进至 technical_complete，幂等不重复写 fact，并解锁 tear 归档', async (t) => {
  const env = makeTempEnv()
  const app = createRayaServer(makeServerConfig(env))
  const { port } = await app.listen()
  const origin = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    fs.rmSync(env.base, { recursive: true, force: true })
  })

  const root = 'ctrun-multi-root'
  seedAttempt(app, {
    rootRunId: root,
    runId: root,
    taskId: 'task-m-1',
    sessionId: 'sess-m-1',
    worker: 'Gemini',
    status: 'failed',
    resolvedStatus: 'healed',
    resolvedReason: '已由后续修复',
  })
  seedAttempt(app, {
    rootRunId: root,
    runId: 'ctrun-m-2',
    taskId: 'task-m-2',
    sessionId: 'sess-m-2',
    worker: 'Gemini',
    status: 'delivered',
    deliveryMode: 'unverified',
    summary: '实现分支交付说明',
  })
  seedAttempt(app, {
    rootRunId: root,
    runId: 'ctrun-m-qa',
    taskId: 'task-m-qa',
    sessionId: 'sess-m-qa',
    worker: 'DSH',
    status: 'delivered',
    deliveryMode: 'verified',
    summary: 'DSH 独立 QA 核验通过',
  })

  const runBeforeClose = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === root)
  assert.ok(runBeforeClose)
  assert.notEqual(runBeforeClose.receiptFlow.headerPhase, 'technical_complete')

  const closeRes = await fetch(`${origin}/api/v6/control-tower/runs/${root}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({
      source: 'qa_branch',
      qaRunId: 'ctrun-m-qa',
      commander: 'Antigravity',
      summary: '全部有效分支经 DSH 核验通过',
    }),
  })
  assert.equal(closeRes.status, 200)
  const closeBody = await closeRes.json()
  assert.equal(closeBody.ok, true)
  assert.equal(closeBody.headerPhase, 'technical_complete')
  assert.equal(closeBody.passedCount, 2)

  const factsCountAfterFirst = app.store.db.prepare('SELECT count(*) AS n FROM ct_local_receipt_v2_facts').get().n

  // Verify idempotent repeat call does not write duplicate facts
  const repeatRes = await fetch(`${origin}/api/v6/control-tower/runs/${root}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({
      source: 'qa_branch',
      qaRunId: 'ctrun-m-qa',
      commander: 'Antigravity',
      summary: '重复调用幂等检查',
    }),
  })
  assert.equal(repeatRes.status, 200)
  const repeatBody = await repeatRes.json()
  assert.equal(repeatBody.ok, true)
  assert.equal(repeatBody.passedCount, 2)
  assert.equal(app.store.db.prepare('SELECT count(*) AS n FROM ct_local_receipt_v2_facts').get().n, factsCountAfterFirst)

  // Verify projected closeout metadata
  const runAfter = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === root)
  assert.equal(runAfter.receiptFlow.headerPhase, 'technical_complete')
  assert.equal(runAfter.receiptFlow.readState, 'awaiting_read')
  assert.equal(runAfter.receiptFlow.businessAcceptance, 'pending')
  assert.equal(runAfter.receiptFlow.technicalCloseout.commander, 'Antigravity')
  assert.equal(runAfter.receiptFlow.technicalCloseout.qaRunId, 'ctrun-m-qa')

  // Verify tear now returns 200
  const tearRes = await fetch(`${origin}/api/v6/control-tower/runs/${root}/tear`, {
    method: 'POST',
    headers: { Origin: origin },
  })
  assert.equal(tearRes.status, 200)
  const tearBody = await tearRes.json()
  assert.equal(tearBody.ok, true)
})

test('3. 安全拒绝边界：未处置失败、无效 QA、autoReview、受保护票、跨站或未鉴权', async (t) => {
  const env = makeTempEnv()
  const app = createRayaServer(makeServerConfig(env))
  const { port } = await app.listen()
  const origin = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    fs.rmSync(env.base, { recursive: true, force: true })
  })

  // Unresolved failure => 409
  const rootFail = 'ctrun-sec-fail'
  seedAttempt(app, {
    rootRunId: rootFail,
    runId: rootFail,
    taskId: 'task-sf-1',
    sessionId: 'sess-sf-1',
    worker: 'Gemini',
    status: 'failed',
  })
  seedAttempt(app, {
    rootRunId: rootFail,
    runId: 'ctrun-sf-qa',
    taskId: 'task-sf-qa',
    sessionId: 'sess-sf-qa',
    worker: 'DSH',
    status: 'delivered',
  })
  const rFail = await fetch(`${origin}/api/v6/control-tower/runs/${rootFail}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({ source: 'qa_branch', qaRunId: 'ctrun-sf-qa' }),
  })
  assert.equal(rFail.status, 409)

  // Invalid / non-QA worker => 409
  const rootBadQa = 'ctrun-sec-badqa'
  seedAttempt(app, {
    rootRunId: rootBadQa,
    runId: rootBadQa,
    taskId: 'task-sq-1',
    sessionId: 'sess-sq-1',
    worker: 'Gemini',
    status: 'delivered',
  })
  const rBadQa = await fetch(`${origin}/api/v6/control-tower/runs/${rootBadQa}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({ source: 'qa_branch', qaRunId: rootBadQa }),
  })
  assert.equal(rBadQa.status, 409)

  // auto_review=1 WITH review_assigned => 409 AUTO_REVIEW_REQUIRED
  const rootAuto = 'ctrun-sec-auto'
  const seededAuto = seedAttempt(app, {
    rootRunId: rootAuto,
    runId: rootAuto,
    taskId: 'task-sa-1',
    sessionId: 'sess-sa-1',
    worker: 'Gemini',
    autoReview: true,
    status: 'delivered',
  })
  const autoDelivery = app.controlTower.localReceiptV2.facts(rootAuto).find((f) => f.phase === 'delivered_pending_review')
  const autoAssigned = app.controlTower.localReceiptV2.assign(seededAuto.attempt, {
    reviewer: 'DSH',
    delivery: autoDelivery,
  })
  assert.ok(autoAssigned)
  autoAssigned.abort()
  seedAttempt(app, {
    rootRunId: rootAuto,
    runId: 'ctrun-sa-qa',
    taskId: 'task-sa-qa',
    sessionId: 'sess-sa-qa',
    worker: 'DSH',
    status: 'delivered',
  })
  const rAuto = await fetch(`${origin}/api/v6/control-tower/runs/${rootAuto}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({ source: 'qa_branch', qaRunId: 'ctrun-sa-qa' }),
  })
  assert.equal(rAuto.status, 409)
  const autoBody = await rAuto.json()
  assert.equal(autoBody.code, 'AUTO_REVIEW_REQUIRED')

  // receiptFlowJournal protected ticket => 409 FLOW_CLOSEOUT_AUTHORITY_REQUIRED
  const rootProtected = 'ctrun-sec-protected'
  seedAttempt(app, {
    rootRunId: rootProtected,
    runId: rootProtected,
    taskId: 'task-sp-1',
    sessionId: 'sess-sp-1',
    worker: 'Gemini',
    status: 'delivered',
  })
  app.store.db.exec('CREATE TABLE IF NOT EXISTS ct_receipt_flow_cases_v1 (case_id TEXT PRIMARY KEY, root_run_id TEXT UNIQUE NOT NULL, workspace_id TEXT NOT NULL, policy TEXT NOT NULL);CREATE TABLE IF NOT EXISTS ct_receipt_flow_obs_v1(seq INTEGER,case_id TEXT,event_id TEXT,run_id TEXT,task_id TEXT,fact TEXT);')
  app.store.db.prepare('INSERT INTO ct_receipt_flow_cases_v1 VALUES(?,?,?,?)').run('safe-closeout-test', rootProtected, '02', '{}')
  app.controlTower.receiptFlowJournal.enabled = true
  const rProtected = await fetch(`${origin}/api/v6/control-tower/runs/${rootProtected}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({ source: 'local_desktop_owner', commander: 'Owner' }),
  })
  assert.equal(rProtected.status, 409)
  const protectedBody = await rProtected.json()
  assert.equal(protectedBody.code, 'FLOW_CLOSEOUT_AUTHORITY_REQUIRED')

  // Bad origin / unauthed => 403
  const rBadOrigin = await fetch(`${origin}/api/v6/control-tower/runs/${rootBadQa}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: 'http://evil.example' },
    body: JSON.stringify({ source: 'local_desktop_owner', commander: 'Owner' }),
  })
  assert.equal(rBadOrigin.status, 403)

  const rNoAuth = await fetch(`${origin}/api/v6/control-tower/runs/${rootBadQa}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'qa_branch', qaRunId: rootBadQa }),
  })
  assert.equal(rNoAuth.status, 403)
})

test('4. auto_review=1 且未分配自动验收时，local_desktop_owner 与 qa_branch 均可收口并解锁 tear', async (t) => {
  const env = makeTempEnv()
  const app = createRayaServer(makeServerConfig(env))
  const { port } = await app.listen()
  const origin = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    fs.rmSync(env.base, { recursive: true, force: true })
  })

  // Case A: local_desktop_owner closeout
  const rootOwner = 'ctrun-auto-unassigned-owner'
  seedAttempt(app, {
    rootRunId: rootOwner,
    runId: rootOwner,
    taskId: 'task-auo-1',
    sessionId: 'sess-auo-1',
    worker: 'Gemini',
    autoReview: true,
    status: 'delivered',
    summary: '未分配自动验收的单分支交付',
  })
  const runOwnerBefore = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootOwner)
  assert.equal(runOwnerBefore.receiptFlow.headerPhase, 'delivered_pending_review')
  assert.equal(runOwnerBefore.receiptFlow.reviewerAvailability, 'not_connected')

  const ownerCloseRes = await fetch(`${origin}/api/v6/control-tower/runs/${rootOwner}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({ source: 'local_desktop_owner', commander: 'Owner', summary: '未分配自动验收分支本人收口' }),
  })
  assert.equal(ownerCloseRes.status, 200)
  const ownerCloseBody = await ownerCloseRes.json()
  assert.equal(ownerCloseBody.ok, true)
  assert.equal(ownerCloseBody.headerPhase, 'technical_complete')

  const ownerTearRes = await fetch(`${origin}/api/v6/control-tower/runs/${rootOwner}/tear`, {
    method: 'POST',
    headers: { Origin: origin },
  })
  assert.equal(ownerTearRes.status, 200)
  const ownerTearBody = await ownerTearRes.json()
  assert.equal(ownerTearBody.ok, true)
  assert.equal(ownerTearBody.archived, true)
  assert.equal(ownerTearBody.readConfirmed, true)

  // Case B: qa_branch closeout
  const rootQa = 'ctrun-auto-unassigned-qa'
  seedAttempt(app, {
    rootRunId: rootQa,
    runId: rootQa,
    taskId: 'task-auq-1',
    sessionId: 'sess-auq-1',
    worker: 'Gemini',
    autoReview: true,
    status: 'delivered',
    summary: '未分配自动验收的实现分支',
  })
  seedAttempt(app, {
    rootRunId: rootQa,
    runId: 'ctrun-auq-dsh',
    taskId: 'task-auq-dsh',
    sessionId: 'sess-auq-dsh',
    worker: 'DSH',
    status: 'delivered',
    summary: 'DSH 独立 QA 核验通过',
  })
  const runQaBefore = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootQa)
  assert.equal(runQaBefore.receiptFlow.reviewerAvailability, 'not_connected')

  const qaCloseRes = await fetch(`${origin}/api/v6/control-tower/runs/${rootQa}/technical-closeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({
      source: 'qa_branch',
      qaRunId: 'ctrun-auq-dsh',
      commander: 'Antigravity',
      summary: '未分配自动验收分支经 QA 核验收口',
    }),
  })
  assert.equal(qaCloseRes.status, 200)
  const qaCloseBody = await qaCloseRes.json()
  assert.equal(qaCloseBody.ok, true)
  assert.equal(qaCloseBody.headerPhase, 'technical_complete')

  const qaTearRes = await fetch(`${origin}/api/v6/control-tower/runs/${rootQa}/tear`, {
    method: 'POST',
    headers: { Origin: origin },
  })
  assert.equal(qaTearRes.status, 200)
  const qaTearBody = await qaTearRes.json()
  assert.equal(qaTearBody.ok, true)
  assert.equal(qaTearBody.archived, true)
  assert.equal(qaTearBody.readConfirmed, true)
})

test('5. legacy_accepted 本地小票支持同源 tear 查阅归档，且重启服务端后保持 archived/read 状态', async (t) => {
  const env = makeTempEnv()
  let app = createRayaServer(makeServerConfig(env))
  let app2 = null
  const { port } = await app.listen()
  const origin = `http://127.0.0.1:${port}`
  t.after(async () => {
    if (app2) await app2.close()
    if (app) await app.close()
    fs.rmSync(env.base, { recursive: true, force: true })
  })

  const rootLegacy = 'ctrun-legacy-acc'
  seedAttempt(app, {
    rootRunId: rootLegacy,
    runId: rootLegacy,
    taskId: 'task-legacy-1',
    sessionId: 'sess-legacy-1',
    worker: 'DSH',
    status: 'delivered',
    deliveryMode: 'verified',
    summary: 'DSH 原流程交付内容',
  })
  app.taskGraph.recordEvent({
    runId: rootLegacy,
    taskId: 'task-legacy-1',
    type: 'accepted',
    summary: 'Codex 原流程验收通过',
    source: 'Codex',
  })

  const runBefore = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootLegacy)
  assert.ok(runBefore)
  assert.equal(runBefore.accepted, true)
  assert.equal(runBefore.receiptFlow.headerPhase, 'legacy_accepted')
  assert.equal(runBefore.receiptFlow.legacyReview?.state, 'accepted')
  assert.equal(runBefore.receiptFlow.legacyReview?.actor, 'Codex')

  const tearRes = await fetch(`${origin}/api/v6/control-tower/runs/${rootLegacy}/tear`, {
    method: 'POST',
    headers: { Origin: origin },
  })
  assert.equal(tearRes.status, 200)
  const tearBody = await tearRes.json()
  assert.equal(tearBody.ok, true)
  assert.equal(tearBody.archived, true)
  assert.equal(tearBody.readConfirmed, true)

  const runAfter = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootLegacy)
  assert.equal(runAfter.archived, true)
  assert.equal(runAfter.receiptFlow.readState, 'read')
  assert.equal(runAfter.receiptFlow.archiveState, 'archived')
  assert.equal(runAfter.statusLabel, '原流程已验收 · 已查阅归档')

  await app.close()
  app = null
  app2 = createRayaServer(makeServerConfig(env))
  const runReloaded = app2.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootLegacy)
  assert.ok(runReloaded)
  assert.equal(runReloaded.archived, true)
  assert.equal(runReloaded.receiptFlow.readState, 'read')
  assert.equal(runReloaded.receiptFlow.archiveState, 'archived')
  assert.equal(runReloaded.statusLabel, '原流程已验收 · 已查阅归档')
})

test('6. DSH readonly_review 审批放行：匹配 heldSha 推进至 delivered_pending_review，重复/篡改/Gemini 缺证均返回 409 且带中文 error', async (t) => {
  const env = makeTempEnv()
  const app = createRayaServer(makeServerConfig(env))
  const { port } = await app.listen()
  const origin = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    fs.rmSync(env.base, { recursive: true, force: true })
  })

  // Case A: DSH readonly_review approve succeeds
  const rootDsh = 'ctrun-dsh-ro-ok'
  const dshSummary = 'DSH 只读模式交付正文（完整校验文本）'
  const seededDsh = seedAttempt(app, {
    rootRunId: rootDsh,
    runId: rootDsh,
    taskId: 'task-dsh-ro-ok',
    sessionId: 'sess-dsh-ro-ok',
    worker: 'DSH',
    status: 'running',
    summary: dshSummary,
  })
  app.controlTower.localReceiptV2.nativeAcp(seededDsh.attempt, 'acp-sid-dsh-ro-ok')
  app.store.addMessage({
    sessionId: 'sess-dsh-ro-ok',
    role: 'agent',
    who: 'DSH',
    content: dshSummary,
  })
  const dshDelEv = app.taskGraph.recordEvent({
    runId: rootDsh,
    taskId: 'task-dsh-ro-ok',
    type: 'delivered',
    summary: dshSummary,
    source: 'control-tower-lifecycle',
  })
  const dshAp = app.store.createApproval({
    sessionId: 'sess-dsh-ro-ok',
    workspaceId: '02',
    agent: 'DSH',
    kind: 'readonly_review',
    title: '只读模式检测到越界修改，待复核',
    detail: 'README.md',
  })
  app.controlTower.localReceiptV2.delivery(seededDsh.attempt, dshDelEv.eventId, null, dshSummary, {
    guardId: dshAp.id,
    heldSha: sha(dshSummary),
  })

  const dshBefore = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootDsh)
  assert.equal(dshBefore.receiptFlow.headerPhase, 'waiting_approval')
  assert.ok(dshBefore.receiptFlow.nodes.some((n) => n.phase === 'delivery_unverified'))

  const approveRes = await fetch(`${origin}/api/v6/approvals/${dshAp.id}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({ decision: 'approve', reason: '已核对只读复核，批准放行' }),
  })
  assert.equal(approveRes.status, 200)
  const approveBody = await approveRes.json()
  assert.equal(approveBody.ok, true)
  assert.equal(approveBody.deliveryVerified, true)

  const dshAfter = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootDsh)
  assert.equal(dshAfter.receiptFlow.headerPhase, 'delivered_pending_review')
  assert.notEqual(dshAfter.receiptFlow.headerPhase, 'technical_complete')

  // Case B: Repeat approve => 409 REVIEW_ALREADY_DECIDED with non-empty error
  const repeatRes = await fetch(`${origin}/api/v6/approvals/${dshAp.id}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({ decision: 'approve', reason: '重复点击审批放行' }),
  })
  assert.equal(repeatRes.status, 409)
  const repeatBody = await repeatRes.json()
  assert.equal(repeatBody.code, 'REVIEW_ALREADY_DECIDED')
  assert.equal(typeof repeatBody.error, 'string')
  assert.ok(repeatBody.error.trim().length > 0)

  // Case C: Tampered messages.content => 409 REVIEW_ARTIFACT_CHANGED with non-empty error
  const rootTamper = 'ctrun-dsh-ro-tamper'
  const origSummary = '原始只读交付正文'
  const seededTamper = seedAttempt(app, {
    rootRunId: rootTamper,
    runId: rootTamper,
    taskId: 'task-dsh-ro-tamper',
    sessionId: 'sess-dsh-ro-tamper',
    worker: 'DSH',
    status: 'running',
    summary: origSummary,
  })
  app.controlTower.localReceiptV2.nativeAcp(seededTamper.attempt, 'acp-sid-dsh-ro-tamper')
  app.store.addMessage({
    sessionId: 'sess-dsh-ro-tamper',
    role: 'agent',
    who: 'DSH',
    content: '被篡改后的交付正文',
  })
  const tamperDelEv = app.taskGraph.recordEvent({
    runId: rootTamper,
    taskId: 'task-dsh-ro-tamper',
    type: 'delivered',
    summary: origSummary,
    source: 'control-tower-lifecycle',
  })
  const tamperAp = app.store.createApproval({
    sessionId: 'sess-dsh-ro-tamper',
    workspaceId: '02',
    agent: 'DSH',
    kind: 'readonly_review',
    title: '只读模式检测到越界修改，待复核',
    detail: 'README.md',
  })
  app.controlTower.localReceiptV2.delivery(seededTamper.attempt, tamperDelEv.eventId, null, origSummary, {
    guardId: tamperAp.id,
    heldSha: sha(origSummary),
  })

  const tamperRes = await fetch(`${origin}/api/v6/approvals/${tamperAp.id}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({ decision: 'approve', reason: '尝试放行已篡改正文' }),
  })
  assert.equal(tamperRes.status, 409)
  const tamperBody = await tamperRes.json()
  assert.equal(tamperBody.code, 'REVIEW_ARTIFACT_CHANGED')
  assert.equal(typeof tamperBody.error, 'string')
  assert.ok(tamperBody.error.trim().length > 0)
  assert.equal(app.store.getApproval(tamperAp.id).status, 'pending')

  // Case D: Gemini readonly_review missing evidence => 409 REVIEW_ARTIFACT_CHANGED with non-empty error (no regression)
  const rootGem = 'ctrun-gem-ro-missing'
  const gemSummary = 'Gemini 只读交付正文'
  const seededGem = seedAttempt(app, {
    rootRunId: rootGem,
    runId: rootGem,
    taskId: 'task-gem-ro-missing',
    sessionId: 'sess-gem-ro-missing',
    worker: 'Gemini',
    status: 'running',
    summary: gemSummary,
  })
  app.controlTower.localReceiptV2.native(seededGem.attempt, {
    nativeSid: 'sidebar.conversation.c_gemromiss01',
    nativeReceiptId: 'rcpt-gem-ro-missing',
  })
  const gemDelEv = app.taskGraph.recordEvent({
    runId: rootGem,
    taskId: 'task-gem-ro-missing',
    type: 'delivered',
    summary: gemSummary,
    source: 'control-tower-lifecycle',
  })
  const gemAp = app.store.createApproval({
    sessionId: 'sess-gem-ro-missing',
    workspaceId: '02',
    agent: 'Gemini',
    kind: 'readonly_review',
    title: '只读模式检测到越界修改，待复核',
    detail: 'README.md',
  })
  app.controlTower.localReceiptV2.delivery(seededGem.attempt, gemDelEv.eventId, null, gemSummary, {
    guardId: gemAp.id,
    heldSha: sha(gemSummary),
  })

  const gemRes = await fetch(`${origin}/api/v6/approvals/${gemAp.id}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${app.apiToken}` },
    body: JSON.stringify({ decision: 'approve', reason: '尝试放行缺证的 Gemini 复核' }),
  })
  assert.equal(gemRes.status, 409)
  const gemBody = await gemRes.json()
  assert.equal(gemBody.code, 'REVIEW_ARTIFACT_CHANGED')
  assert.equal(typeof gemBody.error, 'string')
  assert.ok(gemBody.error.trim().length > 0)
  assert.equal(app.store.getApproval(gemAp.id).status, 'pending')
})

test('7. 零交付纯失败票未处置时 /tear 被拒，经 nodes/resolve 标记 ignored 后允许本机同源 /tear 归档', async (t) => {
  const env = makeTempEnv()
  const app = createRayaServer(makeServerConfig(env))
  const { port } = await app.listen()
  const origin = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    fs.rmSync(env.base, { recursive: true, force: true })
  })

  const rootFailOnly = 'ctrun-fail-only-disposed'
  const seeded = seedAttempt(app, {
    rootRunId: rootFailOnly,
    runId: rootFailOnly,
    taskId: 'task-fail-only-1',
    sessionId: 'sess-fail-only-1',
    worker: 'Gemini',
    status: 'failed',
    failedReason: 'spawn ENOENT',
  })

  // 未处置前，本机同源 /tear 必须被拒（LOCAL_RECEIPT_REVIEW_REQUIRED）
  const tearBeforeRes = await fetch(`${origin}/api/v6/control-tower/runs/${rootFailOnly}/tear`, {
    method: 'POST',
    headers: { Origin: origin },
  })
  assert.equal(tearBeforeRes.status, 400)
  const tearBeforeBody = await tearBeforeRes.json()
  assert.equal(tearBeforeBody.ok, false)
  assert.equal(tearBeforeBody.code, 'LOCAL_RECEIPT_REVIEW_REQUIRED')

  // 经 nodes/resolve 标记为 ignored
  const resolveRes = await fetch(`${origin}/api/v6/control-tower/nodes/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({
      runId: rootFailOnly,
      nodeId: `ctev:${seeded.failEventId}`,
      resolution: 'ignored',
      reason: '派发阶段 ENOENT 崩溃，已人工忽略',
    }),
  })
  assert.equal(resolveRes.status, 200)
  const resolveBody = await resolveRes.json()
  assert.equal(resolveBody.ok, true)

  // 处置后允许本机同源 /tear 归档
  const tearAfterRes = await fetch(`${origin}/api/v6/control-tower/runs/${rootFailOnly}/tear`, {
    method: 'POST',
    headers: { Origin: origin },
  })
  assert.equal(tearAfterRes.status, 200)
  const tearAfterBody = await tearAfterRes.json()
  assert.equal(tearAfterBody.ok, true)
  assert.equal(tearAfterBody.archived, true)
  assert.equal(tearAfterBody.readConfirmed, true)

  const runAfter = app.controlTower.listRuns({ includeArchived: true }).runs.find((r) => r.id === rootFailOnly)
  assert.ok(runAfter)
  assert.equal(runAfter.archived, true)
})
