import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { RayaStore } from '../src/store.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import { AdapterRuntime } from '../src/adapter-runtime.mjs'
import { RayaBrain } from '../src/raya-brain.mjs'
import { ChannelGateway } from '../src/channel-gateway.mjs'
import { buildFeishuCard } from '../src/channels/feishu-ws.mjs'
import { createInitialSessionState } from '../src/state-machine.mjs'

function makeTempDir(prefix = 'raya-s4-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('Step 4: Sticky mobile thread resolution prevents blind new sessions, confirms ambiguous L3 via card, and formats 3-line executive report', async () => {
  const dir = makeTempDir()
  try {
    const docsRoot = path.join(dir, 'docs')
    const ws04 = path.join(docsRoot, '04-industry-research')
    mkdirSync(ws04, { recursive: true })
    writeFileSync(path.join(ws04, 'BRIEF.md'), '# 04\n', 'utf8')

    const store = new RayaStore(path.join(dir, 'data'))
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: ws04 })
    const runtime = new AdapterRuntime({ registry })

    // 预先存在一个 #04 WorkBuddy 会话（模拟已吸纳或已进行中的对话）
    store.createSession({
      id: 'sess-04-wb-existing',
      workspaceId: '04',
      agent: 'WorkBuddy',
      title: '行业研究 BP 财务页优化',
      state: createInitialSessionState(),
    })

    const sentToExisting = []
    const createdNew = []
    const pushedCards = []

    const rayaBrain = new RayaBrain({
      store,
      registry,
      apiKey: '',
      disableLocalCli: true,
    })

    const gateway = new ChannelGateway({
      store,
      runtime,
      rayaBrain,
      dispatchNewSession: async (opts) => {
        const id = `sess-new-${createdNew.length + 1}`
        const session = store.createSession({
          id,
          workspaceId: opts.workspaceId,
          agent: opts.agent,
          accessMode: opts.accessMode || 'read',
          title: opts.title,
          state: createInitialSessionState(),
        })
        createdNew.push({ id, ...opts })
        return { ok: true, session }
      },
      sendToSession: async (sessionId, opts) => {
        sentToExisting.push({ sessionId, ...opts })
        return { ok: true }
      },
      decideApproval: async () => ({ ok: true }),
    })

    gateway.registerChannel('mock-feishu', {
      notify: async (kind, payload) => {
        pushedCards.push({ kind, payload, card: buildFeishuCard(kind, payload) })
        return { ok: true, messageId: `msg-${pushedCards.length}` }
      },
    })

    // 1. 显式 #04 @WorkBuddy 未带 /new -> 应粘性续接已有会话，绝不新建
    const r1 = await gateway.handleIncomingMessage({
      eventId: 'ev-s4-1',
      text: '#04 @WorkBuddy 把毛利率预测再核对一遍',
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.action, 'resume')
    assert.equal(r1.sessionId, 'sess-04-wb-existing')
    assert.equal(createdNew.length, 0)
    assert.equal(sentToExisting.length, 1)

    // 2. 口语化高置信度指令（L1 粘性续接）-> 自动归位到 #04 行业研究原会话
    const r2 = await gateway.handleIncomingMessage({
      eventId: 'ev-s4-2',
      text: '行业研究 BP 财务页加一页竞品估值对比',
    })
    assert.equal(r2.ok, true)
    assert.equal(r2.action, 'resume')
    assert.equal(r2.layer, 'L1')
    assert.equal(r2.sessionId, 'sess-04-wb-existing')
    assert.equal(createdNew.length, 0)

    // 3. 模糊口语指令（L3 歧义）-> 严禁新建，存入 pending_dispatches 并推送飞书一键归位确认卡
    const r3 = await gateway.handleIncomingMessage({
      eventId: 'ev-s4-3',
      text: '帮我把刚才那页字号调大一点',
    })
    assert.equal(r3.ok, true)
    assert.equal(r3.action, 'awaiting_confirm')
    assert.equal(r3.layer, 'L3')
    assert.equal(createdNew.length, 0)
    assert.equal(pushedCards.length, 1)
    assert.equal(pushedCards[0].kind, 'dispatch_confirm')
    assert.ok(pushedCards[0].card.header.title.content.includes('归位确认'))

    // 4. 点击飞书归位确认卡 [续接历史会话] -> 将挂起指令投递回原会话
    const r4 = await gateway.handleCardAction({
      eventId: 'ev-s4-4',
      action: 'confirm_resume',
      pendingDispatchId: r3.pendingDispatch.id,
      sessionId: 'sess-04-wb-existing',
    })
    assert.equal(r4.ok, true)
    assert.equal(r4.action, 'confirmed_resume')
    assert.equal(r4.sessionId, 'sess-04-wb-existing')
    assert.equal(sentToExisting.length, 3)

    // 5. 显式带 /new 才新建独立会话
    const r5 = await gateway.handleIncomingMessage({
      eventId: 'ev-s4-5',
      text: '#04 @WorkBuddy /new 另起一个投资人 Q&A 清单',
    })
    assert.equal(r5.ok, true)
    assert.equal(r5.action, 'dispatched')
    assert.equal(createdNew.length, 1)

    // 6. 验证完成通知为 3 行主管汇报卡 + 一键递交开发按钮
    const reportCard = buildFeishuCard('completed', {
      workspaceId: '04',
      agent: 'Antigravity',
      sessionId: 'sess-04-agy',
      summary: '已完成行业研究 BP 叙事架构规划',
      touchedFiles: ['03-deliverables/bp_plan.md'],
      durationMs: 1200,
    })
    const md = reportCard.elements[0].content
    assert.ok(md.includes('进度结论'))
    assert.ok(md.includes('产物目录'))
    assert.ok(md.includes('下一步'))
    const buttons = reportCard.elements[1].actions
    assert.ok(buttons.some((b) => b.value.action === 'relay_next' && b.value.targetAgent === 'Gemini'))
    assert.ok(buttons.some((b) => b.value.action === 'relay_next' && b.value.targetAgent === 'WorkBuddy'))

    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
