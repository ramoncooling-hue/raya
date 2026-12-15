import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import {
  SESSION_PHASES,
  ADMISSION,
  createInitialSessionState,
  reduceSessionEvent,
  computeCommandAdmission,
  capabilitiesFor,
} from '../src/state-machine.mjs'
import { validateApprovalDecision, validateQueueItem, QUEUE_LIMITS } from '../src/trust-and-queue.mjs'
import { RayaStore } from '../src/store.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import { buildSanitizedEnv } from '../src/adapter-runtime.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeTempDir(prefix = 'raya-test-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('state machine: 4 phases, dispatchId guard, RequiresAction lock & honest steer capabilities', () => {
  let st = createInitialSessionState()
  assert.equal(st.phase, SESSION_PHASES.IDLE)

  st = reduceSessionEvent(st, { type: 'TURN_STARTED', dispatchId: 'dsp-1' }).state
  assert.equal(st.phase, SESSION_PHASES.STARTING)

  st = reduceSessionEvent(st, { type: 'TRACE_STEP', substantive: true }).state
  assert.equal(st.phase, SESSION_PHASES.RUNNING)

  // Honest capability split: nativeSteer vs cancelAndRedirect
  const wbCaps = capabilitiesFor(st, { acceptsProactiveInput: true, nativeSteer: true, interactivePermission: true })
  assert.equal(wbCaps.nativeSteer, true)
  assert.equal(wbCaps.cancelAndRedirect, false)
  assert.equal(wbCaps.interactivePermission, true)

  const cliCaps = capabilitiesFor(st, { acceptsProactiveInput: true, nativeSteer: false, interactivePermission: false })
  assert.equal(cliCaps.nativeSteer, false)
  assert.equal(cliCaps.cancelAndRedirect, true)

  const steerReceipt = computeCommandAdmission(st, { mode: 'steer', acceptsProactiveInput: true, nativeSteer: false })
  assert.equal(steerReceipt.accepted, true)
  assert.equal(steerReceipt.admission, ADMISSION.NO_TURN)
  assert.equal(steerReceipt.steerStrategy, 'cancel_and_redirect')

  // RequiresAction locks queue & steer
  st = reduceSessionEvent(st, { type: 'REQUIRE_ACTION', kind: 'approval' }).state
  const blocked = computeCommandAdmission(st, { mode: 'queue', acceptsProactiveInput: true })
  assert.equal(blocked.accepted, false)
  assert.equal(blocked.code, 'requires_action')

  // Mismatched dispatchId is ignored
  const ignored = reduceSessionEvent(st, { type: 'TURN_COMPLETED', dispatchId: 'dsp-other' })
  assert.equal(ignored.ignored, 'dispatchId_mismatch')
  assert.equal(ignored.state.phase, SESSION_PHASES.RUNNING)

  // Matching dispatchId completes turn
  st = reduceSessionEvent(st, { type: 'TURN_COMPLETED', dispatchId: 'dsp-1' }).state
  assert.equal(st.phase, SESSION_PHASES.IDLE)
})

test('trust & queue limits: reject requires >=4 chars and queue enforces 20 items / 20k chars / 256KB', () => {
  assert.equal(validateApprovalDecision({ decision: 'reject', reason: '不行' }).ok, false)
  assert.equal(validateApprovalDecision({ decision: 'reject', reason: '方向不对需重做' }).ok, true)
  assert.equal(validateApprovalDecision({ decision: 'approve', reason: '' }).ok, true)

  assert.equal(validateQueueItem('   ', []).ok, false)
  assert.equal(validateQueueItem('a'.repeat(QUEUE_LIMITS.maxChars + 1), []).code, 'queueTooLarge')
  const full = Array.from({ length: QUEUE_LIMITS.maxItemsPerSession }, (_, i) => ({ id: String(i) }))
  assert.equal(validateQueueItem('hello', full).code, 'queueFull')
})

test('RayaStore: Startup Reconcile recovers interrupted sessions & channel_events deduplicates', () => {
  const dir = makeTempDir()
  try {
    const store = new RayaStore(dir)
    let st = createInitialSessionState()
    st = reduceSessionEvent(st, { type: 'TURN_STARTED', dispatchId: 'dsp-crash' }).state
    st = reduceSessionEvent(st, { type: 'TRACE_STEP', substantive: true }).state
    store.createSession({
      id: 'sess-crash',
      workspaceId: '02',
      agent: 'Codex',
      title: 'Crashed turn',
      accessMode: 'write',
      state: st,
    })
    store.setActiveProcess('sess-crash', { pid: 999999, pgid: 999999 })

    // Verify write holder detection
    assert.equal(store.getWorkspaceWriteHolder('02')?.id, 'sess-crash')

    // Startup Reconcile
    const orphanSeen = []
    const recovered = store.reconcileInterruptedSessions((info) => orphanSeen.push(info))
    assert.deepEqual(recovered, ['sess-crash'])
    assert.equal(orphanSeen.length, 1)
    assert.equal(orphanSeen[0].pgid, 999999)

    const after = store.getSession('sess-crash')
    assert.equal(after.state.phase, SESSION_PHASES.ERROR)
    assert.equal(after.state.errorReason, 'daemon_restarted')
    assert.equal(after.activePid, null)
    assert.equal(store.getWorkspaceWriteHolder('02'), null)

    // Summary listing returns session without messages array
    const summary = store.listSessionsSummary('02')
    assert.equal(summary.length, 1)
    assert.equal(summary[0].messages, undefined)

    // Idempotent channel event dedup
    assert.equal(store.claimChannelEvent('ev-123', 'feishu'), true)
    assert.equal(store.claimChannelEvent('ev-123', 'feishu'), false)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('WorkspaceRegistry: atomic prependWorkorder & Open Loops parsing', () => {
  const root = makeTempDir()
  try {
    const matterDir = path.join(root, '02-测试事项')
    mkdirSync(matterDir, { recursive: true })
    writeFileSync(path.join(matterDir, 'BRIEF.md'), '# 测试事项\n- 状态：进行中\n', 'utf8')
    writeFileSync(
      path.join(matterDir, 'WORKORDERS.md'),
      `# WORKORDERS\n\n- [ ] 待办一\n- [x] 已完成\n\n| 日期 | Agent | 状态 | 承接任务 | 产出路径 | 遗留待办 |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n| 2026-12-09 | Old | DONE | 旧任务 | — | — |\n`,
      'utf8',
    )

    const reg = new WorkspaceRegistry({ docsRoot: root, activeMatterRoot: matterDir })
    const res = reg.prependWorkorder('02', {
      agent: 'Raya',
      status: 'DONE',
      task: '原子写测试',
      outputPath: '02-work/raya',
      openLoop: '无',
    })
    assert.equal(res.ok, true)

    const content = readFileSync(path.join(matterDir, 'WORKORDERS.md'), 'utf8')
    const lines = content.split('\n')
    const sepIdx = lines.findIndex((l) => l.includes('| :--- |'))
    assert.ok(lines[sepIdx + 1].includes('原子写测试'))
    assert.ok(lines[sepIdx + 2].includes('旧任务'))

    const ctx = reg.getWorkspaceContext('02')
    assert.equal(ctx.openLoops.length, 2)
    assert.equal(ctx.openLoops.filter((l) => !l.done).length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('buildSanitizedEnv strips host session vars and sets RAYA_ACTIVE=1', () => {
  process.env.CLAUDECODE = '1'
  process.env.CODEX_THREAD_ID = 't-1'
  const env = buildSanitizedEnv()
  assert.equal(env.CLAUDECODE, undefined)
  assert.equal(env.CODEX_THREAD_ID, undefined)
  assert.equal(env.RAYA_ACTIVE, '1')
  delete process.env.CLAUDECODE
  delete process.env.CODEX_THREAD_ID
})

test('HTTP server: blocks cross-origin without Bearer, allows Bearer, and enforces single write lease', async () => {
  const dataDir = makeTempDir('raya-srv-')
  const app = createRayaServer({ port: 0, host: '127.0.0.1', dataDir, apiToken: 'test-secret-token-123456' })
  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1. Health check works on loopback without Origin
    const hRes = await fetch(`${base}/api/v6/health`)
    assert.equal(hRes.status, 200)
    assert.equal(hRes.headers.get('access-control-allow-origin'), null)
    const hBody = await hRes.json()
    assert.equal(hBody.ok, true)
    assert.equal(hBody.name, 'Raya')

    // 2. Malicious cross-origin request is blocked with 403
    const evilRes = await fetch(`${base}/api/v6/workspaces`, {
      headers: { Origin: 'https://evil.example' },
    })
    assert.equal(evilRes.status, 403)

    // 3. Valid Bearer token bypasses cross-origin block
    const authRes = await fetch(`${base}/api/v6/workspaces`, {
      headers: { Origin: 'https://evil.example', Authorization: 'Bearer test-secret-token-123456' },
    })
    assert.equal(authRes.status, 200)

    // 4. Single write lease per workspace: simulate an active running write session
    let st = createInitialSessionState()
    st = reduceSessionEvent(st, { type: 'TURN_STARTED', dispatchId: 'dsp-w1' }).state
    app.store.createSession({
      id: 'sess-w1',
      workspaceId: '02',
      agent: 'Codex',
      title: 'Active writer',
      accessMode: 'write',
      state: st,
    })

    const conflictRes = await fetch(`${base}/api/v6/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: '02', agent: 'DSH', accessMode: 'write', prompt: '尝试并发写' }),
    })
    assert.equal(conflictRes.status, 409)
    const conflictBody = await conflictRes.json()
    assert.equal(conflictBody.code, 'workspace_write_locked')
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
