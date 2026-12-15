import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { RayaStore } from '../src/store.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import { AdapterRuntime } from '../src/adapter-runtime.mjs'
import { RayaBrain } from '../src/raya-brain.mjs'
import { HomeSteward } from '../src/home-steward.mjs'
import { createInitialSessionState } from '../src/state-machine.mjs'

function makeTempDir(prefix = 'raya-s2-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('Step 2: RayaBrain supports Channel A HTTP, Channel B agy-flash fallback, and injects decisions.jsonl into context', async () => {
  const dir = makeTempDir()
  try {
    const docsRoot = path.join(dir, 'docs')
    const ws02 = path.join(docsRoot, '02-raya-control-tower')
    mkdirSync(ws02, { recursive: true })
    writeFileSync(path.join(ws02, 'BRIEF.md'), '# 02\n', 'utf8')

    const store = new RayaStore(path.join(dir, 'data'))
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: ws02 })

    // 制造一条历史审批拒绝记录写入 decisions.jsonl
    store.createSession({
      id: 'sess-dec-1',
      workspaceId: '02',
      agent: 'Codex',
      title: '端口变更',
      state: createInitialSessionState(),
    })
    const ap = store.createApproval({
      sessionId: 'sess-dec-1',
      workspaceId: '02',
      agent: 'Codex',
      title: '禁止在未审批时改写生产配置',
      detail: 'test',
    })
    store.decideApproval(ap.id, { decision: 'reject', reason: '禁止绕过单测直接修改核心配置' })

    // 1. 验证 Channel A (HTTP Gemini API) + decisions.jsonl 反向注入
    let capturedBody = ''
    const brainHttp = new RayaBrain({
      store,
      registry,
      apiKey: 'fake-gemini-key',
      fetchImpl: async (_url, opts) => {
        capturedBody = opts.body
        return {
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        intent: 'multi_stage_pipeline',
                        confidence: 0.94,
                        reply: '已规划 2 阶段流水线',
                        workspaceId: '02',
                        stages: [
                          { agent: 'Antigravity', accessMode: 'read', goal: '规划架构' },
                          { agent: 'Gemini', accessMode: 'write', goal: '前端开发' },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        }
      },
    })

    const planHttp = await brainHttp.plan('先让反重力规划架构，再交给 Gemini 开发')
    assert.equal(planHttp.source, 'http')
    assert.equal(planHttp.intent, 'multi_stage_pipeline')
    assert.equal(planHttp.stages.length, 2)
    assert.equal(planHttp.recentDecisionsCount, 1)
    assert.ok(capturedBody.includes('禁止绕过单测直接修改核心配置'), 'decisions.jsonl must be injected into Brain context')

    // 2. 验证 Channel B (无 API Key 时自动回退到本机 agy --model flash)
    const brainCli = new RayaBrain({
      store,
      registry,
      apiKey: '',
      cliRunner: async (prompt) => {
        assert.ok(prompt.includes('禁止绕过单测直接修改核心配置'))
        return JSON.stringify({
          intent: 'resume_existing',
          confidence: 0.89,
          reply: '已锁定原会话',
          targetSessionId: 'sess-dec-1',
          workspaceId: '02',
          agent: 'Codex',
        })
      },
    })
    const planCli = await brainCli.plan('继续刚才那个端口变更会话')
    assert.equal(planCli.source, 'agy-flash')
    assert.equal(planCli.intent, 'resume_existing')
    assert.equal(planCli.targetSessionId, 'sess-dec-1')

    // 3. 验证 HomeSteward 接入 RayaBrain 输出多阶段规划草案
    const runtime = new AdapterRuntime({ registry })
    const steward = new HomeSteward({ store, registry, runtime, rayaBrain: brainHttp })
    const chatRes = await steward.handleHomeChat({ text: '先让反重力规划架构，再交给 Gemini 开发' })
    assert.equal(chatRes.ok, true)
    assert.equal(chatRes.loop, 'project_draft')
    assert.equal(chatRes.intent, 'multi_stage_pipeline')
    assert.equal(chatRes.stages.length, 2)

    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
