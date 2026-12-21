import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { GeminiManualWatcher, cleanSidebarDesc } from '../src/gemini-manual-watcher.mjs'
import { ControlTower } from '../src/control-tower.mjs'
import { RayaStore } from '../src/store.mjs'

function makeTmpDir(prefix = 'raya-gm-watcher-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockRegistry(docsRoot) {
  const ws02 = path.join(docsRoot, '02-raya-control-tower')
  const ws03 = path.join(docsRoot, '03-知识库系统')
  fs.mkdirSync(ws02, { recursive: true })
  fs.mkdirSync(ws03, { recursive: true })
  const list = [
    { id: '02', name: '02-raya-control-tower', desc: 'workspace-demo', path: ws02, mounted: true, openLoopCount: 0 },
    { id: '03', name: '03-知识库系统', desc: '知识库系统', path: ws03, mounted: true, openLoopCount: 0 },
  ]
  return {
    docsRoot,
    listWorkspaces: () => list,
    getWorkspaceContext: (id) => list.find((w) => w.id === String(id)) || null,
  }
}

test('cleanSidebarDesc: 清洗首尾引号与状态后缀', () => {
  assert.equal(cleanSidebarDesc('“Gemini 槽位 8 配置，已固定”，进行中'), 'Gemini 槽位 8 配置')
  assert.equal(cleanSidebarDesc('“调研 Raya 控制塔，需要注意”'), '调研 Raya 控制塔')
  assert.equal(cleanSidebarDesc('"Fix bug", in progress, pinned'), 'Fix bug')
  assert.equal(cleanSidebarDesc(''), 'Gemini 手动对话')
})

test('GeminiManualWatcher: 历史空闲会话不被收录（0 刷屏）', async () => {
  const tmp = makeTmpDir()
  try {
    const stateFile = path.join(tmp, 'gemini-manual-sessions.json')
    let changedCount = 0
    const watcher = new GeminiManualWatcher({
      stateFilePath: stateFile,
      execFileFn: (_cmd, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({
            ok: true,
            code: 0,
            gemini_running: true,
            conversations: [
              {
                id: 'sidebar.conversation.idle_hist_1',
                desc: '“昨天聊过的普通历史问题”，已固定',
                in_progress: false,
                needs_attention: false,
                selected: false,
              },
              {
                id: 'sidebar.conversation.idle_hist_2',
                desc: '“随便问问天气”',
                in_progress: false,
                needs_attention: false,
                selected: true,
              },
            ],
          }),
        )
      },
      onChanged: () => {
        changedCount += 1
      },
    })

    const res = await watcher.pollOnce()
    assert.equal(res.ok, true)
    assert.equal(res.changed, false)
    assert.equal(changedCount, 0)
    assert.equal(watcher.listManualSessions().length, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('GeminiManualWatcher: 方案 B 已派发与池子槽位即使 in_progress:true 也绝不重复收录', async () => {
  const tmp = makeTmpDir()
  try {
    const stateFile = path.join(tmp, 'gemini-manual-sessions.json')
    const excluded = new Set(['sidebar.conversation.scheme_b_active'])
    const watcher = new GeminiManualWatcher({
      stateFilePath: stateFile,
      getExcludedConvIds: () => excluded,
      execFileFn: (_cmd, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({
            ok: true,
            code: 0,
            gemini_running: true,
            conversations: [
              {
                id: 'sidebar.conversation.scheme_b_active',
                desc: '“方案 B 派发任务”，进行中',
                in_progress: true,
                needs_attention: false,
                selected: false,
              },
              {
                id: 'sidebar.conversation.pool_slot_8',
                desc: '“Gemini 槽位 8 配置，已固定”，进行中',
                in_progress: true,
                needs_attention: false,
                selected: true,
              },
              {
                id: 'sidebar.conversation.pool_hash',
                desc: '“task2Align·前端重构·#0252”，进行中',
                in_progress: true,
                needs_attention: false,
                selected: false,
              },
              {
                id: 'sidebar.conversation.gapp_pool',
                desc: '“Gapp-Pool-02”，进行中',
                in_progress: true,
                needs_attention: false,
                selected: false,
              },
            ],
          }),
        )
      },
    })

    const res = await watcher.pollOnce()
    assert.equal(res.ok, true)
    assert.equal(watcher.listManualSessions().length, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('GeminiManualWatcher + ControlTower: 手动会话 running -> needs_attention -> done 状态机与控制塔映射', async () => {
  const tmp = makeTmpDir()
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const archiveFile = path.join(tmp, 'archived.json')
    const stateFile = path.join(tmp, 'gemini-manual-sessions.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const registry = makeMockRegistry(docsRoot)

    let currentConv = {
      id: 'sidebar.conversation.manual_flow_1',
      desc: '“排查 02-raya-control-tower 控制塔性能”，进行中',
      in_progress: true,
      needs_attention: false,
      selected: true,
    }
    let changedEvents = 0

    const watcher = new GeminiManualWatcher({
      stateFilePath: stateFile,
      execFileFn: (_cmd, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({
            ok: true,
            code: 0,
            gemini_running: true,
            conversations: [currentConv],
          }),
        )
      },
      onChanged: () => {
        changedEvents += 1
      },
    })

    const ct = new ControlTower({
      store,
      registry,
      geminiTasksDir: geminiDir,
      stateFilePath: archiveFile,
      geminiManualWatcher: watcher,
    })

    // Step 1: in_progress: true -> running (tone: 'run', P1)
    await watcher.pollOnce()
    assert.equal(changedEvents, 1)
    let sessions = watcher.listManualSessions()
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].status, 'running')
    assert.equal(sessions[0].title, '排查 02-raya-control-tower 控制塔性能')

    let runs = ct.listRuns().runs
    assert.equal(runs.length, 1)
    assert.equal(runs[0].id, 'manual-gemini-manual_flow_1')
    assert.equal(runs[0].source, 'gemini-manual')
    assert.equal(runs[0].workspaceId, '02')
    assert.equal(runs[0].tone, 'run')
    assert.equal(runs[0].priority, 'P1')
    assert.equal(runs[0].statusLabel, '手动执行中')

    // Step 2: needs_attention: true -> warn (P0)
    currentConv = {
      id: 'sidebar.conversation.manual_flow_1',
      desc: '“排查 02-raya-control-tower 控制塔性能”，需要注意',
      in_progress: false,
      needs_attention: true,
      selected: true,
    }
    await watcher.pollOnce()
    assert.equal(changedEvents, 2)
    sessions = watcher.listManualSessions()
    assert.equal(sessions[0].status, 'needs_attention')

    runs = ct.listRuns().runs
    assert.equal(runs[0].tone, 'warn')
    assert.equal(runs[0].priority, 'P0')
    assert.equal(runs[0].statusLabel, '待确认')
    assert.equal(runs[0].nodes[0].status, 'pending_approval')

    // Step 3: both false -> done (tone: 'ok', P2)
    currentConv = {
      id: 'sidebar.conversation.manual_flow_1',
      desc: '“排查 02-raya-control-tower 控制塔性能”',
      in_progress: false,
      needs_attention: false,
      selected: false,
    }
    await watcher.pollOnce()
    assert.equal(changedEvents, 3)
    sessions = watcher.listManualSessions()
    assert.equal(sessions[0].status, 'done')
    assert.ok(sessions[0].completedAt)

    runs = ct.listRuns().runs
    assert.equal(runs[0].tone, 'ok')
    assert.equal(runs[0].priority, 'P2')
    assert.equal(runs[0].statusLabel, '手动已完工')
    assert.equal(runs[0].nodes[0].status, 'done')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ControlTower.listRuns(): Source B 与 Source C 同 conv_id 零重复，支持 tearRun / restoreRun 与 externalSid 直达', async () => {
  const tmp = makeTmpDir()
  try {
    const dataDir = path.join(tmp, 'data')
    const docsRoot = path.join(tmp, 'docs')
    const geminiDir = path.join(tmp, 'gemini-tasks')
    const archiveFile = path.join(tmp, 'archived.json')
    const stateFile = path.join(tmp, 'gemini-manual-sessions.json')
    fs.mkdirSync(geminiDir, { recursive: true })

    const store = new RayaStore(dataDir)
    const registry = makeMockRegistry(docsRoot)
    const ws02Path = registry.listWorkspaces()[0].path

    // Source B 已纳管 shared_b_c
    fs.writeFileSync(
      path.join(geminiDir, '20261215-b001.json'),
      JSON.stringify({
        task_id: '20261215-b001',
        dir: ws02Path,
        status: 'running',
        conv_title: '方案 B 派发任务',
        conv_id: 'sidebar.conversation.shared_b_c',
        created_at: '2026-12-15T08:00:00.000Z',
        updated_at: '2026-12-15T08:05:00.000Z',
      }),
      'utf8',
    )

    // 假设 watcher 即使未通过 getExcludedConvIds 过滤，ControlTower 的 _collectKnownGeminiConvIds 也必须二次兜底去重
    const watcher = new GeminiManualWatcher({
      stateFilePath: stateFile,
      execFileFn: (_cmd, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({
            ok: true,
            code: 0,
            gemini_running: true,
            conversations: [
              {
                id: 'sidebar.conversation.shared_b_c',
                desc: '“方案 B 派发任务”，进行中',
                in_progress: true,
                needs_attention: false,
                selected: false,
              },
              {
                id: 'sidebar.conversation.manual_only_99',
                desc: '“手动直接发起的独立分析”，进行中',
                in_progress: true,
                needs_attention: false,
                selected: true,
              },
            ],
          }),
        )
      },
    })

    await watcher.pollOnce()

    const ct = new ControlTower({
      store,
      registry,
      geminiTasksDir: geminiDir,
      stateFilePath: archiveFile,
      geminiManualWatcher: watcher,
    })

    const snap = ct.listRuns()
    assert.equal(
      snap.runs.some((r) => r.id === 'manual-gemini-shared_b_c'),
      false,
      'Source B 已纳管的 conv_id 绝不能在 Source C 重复生成小票',
    )
    assert.equal(
      snap.runs.filter((r) => r.nodes.some((n) => n.externalSid === 'sidebar.conversation.shared_b_c')).length,
      1,
      '同一个 conv_id 只能存在 1 张小票',
    )

    const manualRun = snap.runs.find((r) => r.id === 'manual-gemini-manual_only_99')
    assert.ok(manualRun, '纯手动对话应生成 Source C 小票')
    assert.equal(manualRun.source, 'gemini-manual')
    assert.equal(manualRun.workspaceId, 'manual-gemini')
    assert.equal(manualRun.workspaceName, 'Gemini 手动对话')
    assert.equal(manualRun.nodes[0].externalSid, 'sidebar.conversation.manual_only_99')
    assert.equal(manualRun.nodes[0].jumpLabel, '打开原会话')

    // tearRun / restoreRun
    const tearRes = ct.tearRun(manualRun.id)
    assert.equal(tearRes.ok, true)
    assert.equal(tearRes.archived, true)
    assert.equal(
      ct.listRuns().runs.some((r) => r.id === manualRun.id),
      false,
      '撕单后默认队列应隐藏该手动小票',
    )
    const withArch = ct.listRuns({ includeArchived: true }).runs.find((r) => r.id === manualRun.id)
    assert.ok(withArch)
    assert.equal(withArch.archived, true)
    assert.equal(withArch.statusLabel, '手动执行中')
    assert.equal(withArch.accepted,false,'归档不能代签或改写仍在执行的原生会话')

    const restoreRes = ct.restoreRun(manualRun.id)
    assert.equal(restoreRes.ok, true)
    assert.equal(restoreRes.archived, false)
    assert.equal(
      ct.listRuns().runs.some((r) => r.id === manualRun.id),
      true,
      '恢复后应重新出现在队列中',
    )

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
