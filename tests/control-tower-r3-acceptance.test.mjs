import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { RayaStore } from '../src/store.mjs'
import { TaskGraph } from '../src/task-graph.mjs'
import { ControlTower } from '../src/control-tower.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RAYA_ROOT = path.resolve(__dirname, '..')

function makeEnv(prefix = 'raya-r3-') {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const dataDir = path.join(rootDir, 'data')
  const geminiTasksDir = path.join(rootDir, 'gemini-tasks')
  const stateFilePath = path.join(dataDir, 'control-tower-archived.json')
  const ws02Path = path.join(rootDir, '02-raya-control-tower')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(geminiTasksDir, { recursive: true })
  fs.mkdirSync(ws02Path, { recursive: true })

  const store = new RayaStore(dataDir)
  const taskGraph = new TaskGraph({ db: store.db })
  const registry = {
    listWorkspaces: () => [{ id: '02', name: '02-raya-control-tower', path: ws02Path }],
  }
  const makeTower = () =>
    new ControlTower({
      store,
      registry,
      taskGraph,
      geminiTasksDir,
      stateFilePath,
      antigravityBrainDirs: [],
    })
  const cleanup = () => {
    try {
      store.close()
    } catch {
      // ignore
    }
    fs.rmSync(rootDir, { recursive: true, force: true })
  }
  return { rootDir, ws02Path, store, taskGraph, makeTower, cleanup }
}

test('R3-1: 技术交付不等于已验收；缺 reviewer 时保持等待署名验收而不自动绿灯', () => {
  const env = makeEnv('raya-r3-unsigned-')
  try {
    const tower = env.makeTower()
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [
        { id: 'r3-deliv-only', title: '仅技术交付未验收', assignee: 'Gemini' },
        { id: 'r3-unsigned-acc', title: '无署名验收事件', assignee: 'Gemini' },
      ],
    })

    // 1) 仅 delivered
    const r1 = env.taskGraph.startOrDispatchRun({ taskId: 'r3-deliv-only', agent: 'Gemini', sessionRef: 'sess-r3-1' }).run
    tower.registerDispatchGroup({ taskId: 'r3-deliv-only', runId: r1.id, workspaceId: '02', issuer: 'Owner', issuerSource: 'raya-app-manual' })
    env.taskGraph.recordEvent({
      eventId: 'ev-r3-deliv-1',
      runId: r1.id,
      taskId: 'r3-deliv-only',
      type: 'delivered',
      summary: '已完成技术交付',
      source: 'agent',
    })

    // 2) delivered + 无可靠 reviewer 的 accepted（如 source: 'test' 且无 reviewer）
    const r2 = env.taskGraph.startOrDispatchRun({ taskId: 'r3-unsigned-acc', agent: 'Gemini', sessionRef: 'sess-r3-2' }).run
    tower.registerDispatchGroup({ taskId: 'r3-unsigned-acc', runId: r2.id, workspaceId: '02', issuer: 'Antigravity', issuerSource: 'explicit-dispatch' })
    env.taskGraph.recordEvent({
      eventId: 'ev-r3-deliv-2',
      runId: r2.id,
      taskId: 'r3-unsigned-acc',
      type: 'delivered',
      summary: '已完成技术交付',
      source: 'agent',
    })
    env.taskGraph.recordEvent({
      eventId: 'ev-r3-acc-unsigned',
      runId: r2.id,
      taskId: 'r3-unsigned-acc',
      type: 'accepted',
      summary: '自动通过（无署名）',
      source: 'test',
    })

    const snap = tower.listRuns({ workspaceId: '02' })
    const t1 = snap.runs.find((r) => r.id === r1.id)
    assert.ok(t1)
    assert.equal(t1.accepted, false)
    assert.equal(t1.headTone, 'review')
    assert.equal(t1.tone, 'ok')
    assert.equal(t1.statusLabel, '待验收')
    assert.equal(t1.nodes.some((n) => n.stepType === 'merge'), false)

    const t2 = snap.runs.find((r) => r.id === r2.id)
    assert.ok(t2)
    assert.equal(t2.accepted, false)
    assert.equal(t2.awaitingReviewerSignature, true)
    assert.equal(t2.headTone, 'review')
    assert.equal(t2.tone, 'ok')
    assert.equal(t2.statusLabel, '等待署名验收')
    assert.equal(t2.nodes.some((n) => n.stepType === 'merge'), false, '缺可靠 reviewer 不得生成绿色 merge 节点')
    assert.equal(t2.nodes.some((n) => n.reviewStatus === 'awaiting_signature'), true)
  } finally {
    env.cleanup()
  }
})

test('R3-2: 发起与执行不同，实际验收 Codex / ACV 两例绿尾真实署名且不覆盖原发起人', () => {
  const env = makeEnv('raya-r3-signed-')
  try {
    const tower = env.makeTower()
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [
        { id: 'r3-codex-acc', title: 'Owner 发起 Gemini 执行 Codex 验收', assignee: 'Gemini' },
        { id: 'r3-acv-acc', title: 'Antigravity 发起 Gemini 执行 ACV 验收', assignee: 'Gemini' },
      ],
    })

    const runCodex = env.taskGraph.startOrDispatchRun({ taskId: 'r3-codex-acc', agent: 'Gemini', sessionRef: 'sess-r3-codex' }).run
    tower.registerDispatchGroup({ taskId: 'r3-codex-acc', runId: runCodex.id, workspaceId: '02', issuer: 'Owner', issuerSource: 'raya-app-manual' })
    env.taskGraph.recordEvent({
      eventId: 'ev-codex-deliv',
      runId: runCodex.id,
      taskId: 'r3-codex-acc',
      type: 'delivered',
      summary: 'Gemini 交付',
      source: 'agent',
    })
    env.taskGraph.recordEvent({
      eventId: 'ev-codex-acc',
      runId: runCodex.id,
      taskId: 'r3-codex-acc',
      type: 'accepted',
      summary: 'Codex 复核通过',
      source: 'codex-cli',
      reviewer: 'Codex',
    })

    const runAcv = env.taskGraph.startOrDispatchRun({ taskId: 'r3-acv-acc', agent: 'Gemini', sessionRef: 'sess-r3-acv' }).run
    tower.registerDispatchGroup({ taskId: 'r3-acv-acc', runId: runAcv.id, workspaceId: '02', issuer: 'Antigravity', issuerSource: 'explicit-dispatch' })
    env.taskGraph.recordEvent({
      eventId: 'ev-acv-deliv',
      runId: runAcv.id,
      taskId: 'r3-acv-acc',
      type: 'delivered',
      summary: 'Gemini 交付',
      source: 'agent',
    })
    env.taskGraph.recordEvent({
      eventId: 'ev-acv-acc',
      runId: runAcv.id,
      taskId: 'r3-acv-acc',
      type: 'accepted',
      summary: 'ACV 独立验收通过',
      source: 'acv',
    })

    const snap = tower.listRuns({ workspaceId: '02' })

    const tCodex = snap.runs.find((r) => r.id === runCodex.id)
    assert.ok(tCodex)
    assert.equal(tCodex.issuer, 'Owner', '不得覆盖原发起人')
    assert.equal(tCodex.accepted, true)
    assert.equal(tCodex.headTone, 'ok')
    assert.equal(tCodex.reviewer, 'Codex')
    assert.equal(tCodex.reviewerLabel, 'Codex')
    const codexMerge = tCodex.nodes[tCodex.nodes.length - 1]
    assert.equal(codexMerge.stepType, 'merge')
    assert.equal(codexMerge.agent, 'Codex')
    assert.equal(codexMerge.reviewer, 'Codex')
    assert.equal(codexMerge.reviewStatus, 'accepted')
    assert.equal(codexMerge.title, '验收通过 · 合拢交付')
    assert.equal(codexMerge.jumpLabel, '')

    const tAcv = snap.runs.find((r) => r.id === runAcv.id)
    assert.ok(tAcv)
    assert.equal(tAcv.issuer, 'Antigravity', '不得覆盖原发起人')
    assert.equal(tAcv.accepted, true)
    assert.equal(tAcv.headTone, 'ok')
    assert.equal(tAcv.reviewer, 'ACV')
    assert.equal(tAcv.reviewerLabel, 'ACV')
    const acvMerge = tAcv.nodes[tAcv.nodes.length - 1]
    assert.equal(acvMerge.stepType, 'merge')
    assert.equal(acvMerge.agent, 'ACV')
    assert.equal(acvMerge.reviewer, 'ACV')
    assert.equal(acvMerge.reviewStatus, 'accepted')
    assert.equal(acvMerge.title, '验收通过 · 合拢交付')
  } finally {
    env.cleanup()
  }
})

test('R3-3: 退回历史保持橙不被回写；旧版/错版本 accepted 不生效，新 revision 合格验收后才收口', () => {
  const env = makeEnv('raya-r3-rework-')
  try {
    const tower = env.makeTower()
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'r3-rework-1', title: '退回后重交并按版本验收', assignee: 'Gemini' }],
    })

    const run = env.taskGraph.startOrDispatchRun({ taskId: 'r3-rework-1', agent: 'Gemini', sessionRef: 'sess-r3-rw' }).run
    tower.registerDispatchGroup({ taskId: 'r3-rework-1', runId: run.id, workspaceId: '02', issuer: 'Owner', issuerSource: 'raya-app-manual' })

    // v1 交付 -> Dot 退回
    env.taskGraph.recordEvent({
      eventId: 'ev-rw-deliv-v1',
      runId: run.id,
      taskId: 'r3-rework-1',
      type: 'delivered',
      summary: 'v1 交付',
      source: 'agent',
    })
    env.taskGraph.recordEvent({
      eventId: 'ev-rw-ret-v1',
      runId: run.id,
      taskId: 'r3-rework-1',
      type: 'decision',
      summary: 'Dot 退回：缺少边界校验',
      decision: 'changes_requested',
      source: 'dot-qa',
    })

    // 模拟当前版本推进到 v2（新 revision 交付）
    env.store.db.prepare('UPDATE ct_tasks SET output_version = 2 WHERE id = ?').run('r3-rework-1')
    env.taskGraph.recordEvent({
      eventId: 'ev-rw-deliv-v2',
      runId: run.id,
      taskId: 'r3-rework-1',
      type: 'delivered',
      summary: 'v2 交付完成',
      source: 'agent',
    })

    // 错误携带旧 outputVersion=1 的 accepted 事件：不得提前收口
    env.taskGraph.recordEvent({
      eventId: 'ev-rw-stale-acc',
      runId: run.id,
      taskId: 'r3-rework-1',
      type: 'accepted',
      summary: '旧版本 v1 误验收',
      source: 'codex-cli',
      decision: JSON.stringify({ outputVersion: 1, reviewer: 'Codex' }),
      outputVersion: 2,
    })

    let snap = tower.listRuns({ workspaceId: '02' })
    let ticket = snap.runs.find((r) => r.id === run.id)
    assert.equal(ticket.accepted, false, '旧版本 v1 的 accepted 不得验收 v2')
    assert.equal(ticket.headTone, 'review')
    assert.equal(ticket.nodes.some((n) => n.stepType === 'merge'), false)

    // 当前版本 v2 由 Dot 正式署名验收
    env.taskGraph.recordEvent({
      eventId: 'ev-rw-acc-v2',
      runId: run.id,
      taskId: 'r3-rework-1',
      type: 'accepted',
      summary: 'v2 复核通过',
      source: 'dot-qa',
      decision: JSON.stringify({ outputVersion: 2, reviewer: 'Dot' }),
      outputVersion: 2,
    })

    snap = tower.listRuns({ workspaceId: '02' })
    ticket = snap.runs.find((r) => r.id === run.id)
    assert.equal(ticket.accepted, true)
    assert.equal(ticket.headTone, 'ok')
    assert.equal(ticket.reviewer, 'Dot')

    // 历史退回节点必须保持橙色 changes_requested，不被回写为绿
    const returnedNode = ticket.nodes.find((n) => n.id === 'ctev:ev-rw-ret-v1')
    assert.ok(returnedNode)
    assert.equal(returnedNode.reviewStatus, 'changes_requested')
    assert.equal(returnedNode.reviewer, 'Dot')

    const mergeNode = ticket.nodes[ticket.nodes.length - 1]
    assert.equal(mergeNode.stepType, 'merge')
    assert.equal(mergeNode.agent, 'Dot')
    assert.equal(mergeNode.reviewer, 'Dot')
  } finally {
    env.cleanup()
  }
})

test('R3-4: 独立续发发起人与原发起人分离；跨源融合保留真实 reviewer 收尾不降格', () => {
  const env = makeEnv('raya-r3-fuse-')
  try {
    const tower = env.makeTower()
    env.taskGraph.submitPlan({
      workspaceId: '02',
      tasks: [{ id: 'r3-fuse-1', title: '跨源融合与续发发起人隔离', assignee: 'Gemini' }],
    })
    const run = env.taskGraph.startOrDispatchRun({ taskId: 'r3-fuse-1', agent: 'Gemini', sessionRef: 'sidebar.conversation.r3fuse' }).run
    tower.registerDispatchGroup({
      taskId: 'r3-fuse-1',
      runId: run.id,
      workspaceId: '02',
      conversationId: 'conv-r3-fuse-1',
      issuer: 'Owner',
      issuerSource: 'raya-app-manual',
    })
    env.taskGraph.recordEvent({
      eventId: 'ev-fuse-deliv',
      runId: run.id,
      taskId: 'r3-fuse-1',
      type: 'delivered',
      summary: '首轮交付',
      source: 'agent',
    })
    env.taskGraph.recordEvent({
      eventId: 'ev-fuse-acc',
      runId: run.id,
      taskId: 'r3-fuse-1',
      type: 'accepted',
      summary: 'ACV 验收通过',
      source: 'acv',
      reviewer: 'ACV',
    })

    // 模拟同 conversationId 下的 Source B 原生回执（不同 origin）
    fs.writeFileSync(
      path.join(env.rootDir, 'gemini-tasks', '20261216-r3fuse.json'),
      JSON.stringify({
        task_id: '20261216-r3fuse',
        dir: env.ws02Path,
        title: '跨源融合与续发发起人隔离',
        status: 'done',
        conv_id: 'sidebar.conversation.r3fuse',
        conversation_id: 'conv-r3-fuse-1',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }),
      'utf8',
    )

    const snap = tower.listRuns({ workspaceId: '02' })
    const fused = snap.runs.find((r) => r.conversationId === 'conv-r3-fuse-1')
    assert.ok(fused)
    assert.equal(fused.issuer, 'Owner')
    assert.equal(fused.accepted, true)
    assert.equal(fused.reviewer, 'ACV')
    const mergeNode = fused.nodes.find((n) => n.stepType === 'merge')
    assert.ok(mergeNode)
    assert.equal(mergeNode.agent, 'ACV', '跨源 merge 不得把真实 reviewer 收尾降格为 origin 发起人')
    assert.equal(mergeNode.reviewer, 'ACV')
  } finally {
    env.cleanup()
  }
})

test('R3-5: 前端 index.html 淡蓝待验收、浅深色 token、ACV/Dot 席位与角色隔离展示校验', () => {
  const html = fs.readFileSync(path.join(RAYA_ROOT, 'public', 'index.html'), 'utf8')
  assert.ok(html.includes('--head-review-bg:'), '缺少 --head-review-bg 浅/深色 token')
  assert.ok(html.includes('--review-pending:'), '缺少 --review-pending token')
  assert.ok(html.includes('.receipt-head.head-review'), '缺少 .receipt-head.head-review 样式')
  assert.ok(html.includes('.chip.review'), '缺少 .chip.review 样式')
  assert.ok(html.includes('status-review-awaiting'), '缺少 status-review-awaiting 样式与映射')
  assert.ok(html.includes("ACV: {"), 'AGENTS 缺少 ACV 席位')
  assert.ok(html.includes("Dot: {"), 'AGENTS 缺少 Dot 席位')
  assert.ok(html.includes('run.headTone || tone'), '票头应优先使用 headTone')
  assert.ok(html.includes('续发：'), '应支持独立展示续发发起人')
  assert.ok(html.includes('验收：'), '应支持独立展示验收人/待验收状态')
})
