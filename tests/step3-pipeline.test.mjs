import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { RayaStore } from '../src/store.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import { PipelineRunner } from '../src/pipeline-runner.mjs'
import { createInitialSessionState } from '../src/state-machine.mjs'

function makeTempDir(prefix = 'raya-s3-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('Step 3: PipelineRunner runs Stage 1 -> pauses in semi_auto -> advances to WorkBuddy carrying summary, files & cwd', async () => {
  const dir = makeTempDir()
  try {
    const docsRoot = path.join(dir, 'docs')
    const ws02 = path.join(docsRoot, '02-raya-control-tower')
    mkdirSync(ws02, { recursive: true })
    writeFileSync(path.join(ws02, 'BRIEF.md'), '# 02\n', 'utf8')
    writeFileSync(path.join(ws02, 'WORKORDERS.md'), '# WO\n\n| 日期 | Agent | 状态 | 承接任务 | 产出路径 | 遗留待办 |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n', 'utf8')

    const store = new RayaStore(path.join(dir, 'data'))
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: ws02 })

    const dispatches = []
    let seq = 0
    const runner = new PipelineRunner({
      store,
      registry,
      dispatchTurn: async ({ workspaceId, agent, accessMode, title, prompt }) => {
        seq += 1
        const id = `sess-pipe-${seq}`
        const session = store.createSession({
          id,
          workspaceId,
          agent,
          accessMode,
          title,
          state: createInitialSessionState(),
        })
        dispatches.push({ id, workspaceId, agent, accessMode, prompt })
        return { ok: true, session }
      },
    })

    // 1. 创建 semi_auto 两阶段流水线（Antigravity 只读规划 -> Gemini 写开发）
    const created = await runner.createPipeline({
      workspaceId: '02',
      title: '首页卡片升级',
      mode: 'semi_auto',
      stages: [
        { agent: 'Antigravity', accessMode: 'read', goal: '输出首页卡片设计方案' },
        { agent: 'Gemini', accessMode: 'write', goal: '落地首页卡片前端代码' },
      ],
    })
    assert.equal(created.ok, true)
    assert.equal(created.pipeline.status, 'running')
    assert.equal(created.pipeline.currentStage, 0)
    assert.equal(dispatches[0].agent, 'Antigravity')
    assert.equal(dispatches[0].accessMode, 'read')

    // 2. Stage 0 完成后，semi_auto 模式应暂停在 waiting_confirm
    const afterS0 = await runner.onSessionCompleted({
      sessionId: dispatches[0].id,
      summary: '已完成 3 栏卡片架构规划，建议复用现有 CSS token',
      touchedFiles: ['03-deliverables/home_card_plan.md'],
    })
    assert.equal(afterS0.status, 'waiting_confirm')
    assert.equal(afterS0.stages[0].status, 'done')
    assert.equal(dispatches.length, 1)

    // 3. Owner 一键递交，并动态切换下一棒执行者为 WorkBuddy
    const adv = await runner.advancePipeline(created.pipeline.id, { overrideAgent: 'WorkBuddy' })
    assert.equal(adv.ok, true)
    assert.equal(adv.pipeline.currentStage, 1)
    assert.equal(adv.pipeline.stages[1].agent, 'WorkBuddy')
    assert.equal(dispatches.length, 2)
    assert.equal(dispatches[1].agent, 'WorkBuddy')
    assert.equal(dispatches[1].workspaceId, '02')
    assert.ok(dispatches[1].prompt.includes('已完成 3 栏卡片架构规划'))
    assert.ok(dispatches[1].prompt.includes('03-deliverables/home_card_plan.md'))
    assert.ok(dispatches[1].prompt.includes(ws02))

    // 验证 WORKORDERS.md 已自动记录交接
    const woText = readFileSync(path.join(ws02, 'WORKORDERS.md'), 'utf8')
    assert.ok(woText.includes('Antigravity → WorkBuddy'))

    // 4. Stage 1 完成后整条流水线标记 completed
    const finalPipe = await runner.onSessionCompleted({
      sessionId: dispatches[1].id,
      summary: '代码与单测全部通过',
      touchedFiles: ['public/index.html'],
    })
    assert.equal(finalPipe.status, 'completed')

    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
