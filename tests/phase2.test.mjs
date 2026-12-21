import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { parseDispatchCommand } from '../src/channel-gateway.mjs'
import { FeishuWsChannel, buildFeishuCard } from '../src/channels/feishu-ws.mjs'
import { AgentRegistry } from '../src/agent-registry.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeTempDir(prefix = 'raya-p2-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('parseDispatchCommand parses #workspace, @agent alias, and /write mode', () => {
  const reg = new AgentRegistry()
  const r = parseDispatchCommand('#04 @wb /write 调研 Project Alpha 竞品', {
    resolveAgent: (tok) => reg.resolveAgent(tok),
  })
  assert.equal(r.ok, true)
  assert.equal(r.workspaceId, '04')
  assert.equal(r.agent, 'WorkBuddy')
  assert.equal(r.accessMode, 'write')
  assert.equal(r.prompt, '调研 Project Alpha 竞品')

  const r2 = parseDispatchCommand('顺便看下今天的 Open Loops', {
    defaultWorkspaceId: '02',
    defaultAgent: 'DSH',
    resolveAgent: (tok) => reg.resolveAgent(tok),
  })
  assert.equal(r2.ok, true)
  assert.equal(r2.workspaceId, '02')
  assert.equal(r2.agent, 'DSH')
  assert.equal(r2.accessMode, 'read')
})

test('FeishuWsChannel: open_id whitelist, 3s immediate ACK, dedup, quote-reply resume & card approval unlock', async () => {
  const dir = makeTempDir()
  const wsDir = path.join(dir, '02-测试事项')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n', 'utf8')

  const sentCards = []
  let cardSeq = 0
  const mockSdk = {
    Client: class {
      constructor() {
        this.im = {
          message: {
            create: async ({ data }) => {
              cardSeq += 1
              const msgId = `om_card_${cardSeq}`
              sentCards.push({ msgId, receiveId: data.receive_id, card: JSON.parse(data.content) })
              return { data: { message_id: msgId } }
            },
          },
        }
      }
    },
    EventDispatcher: class {
      register(handlers) {
        this.handlers = handlers
        return this
      }
    },
    WSClient: class {
      async start({ eventDispatcher }) {
        this.dispatcher = eventDispatcher
      }
      async close() {}
    },
  }

  // 使用无原生二进制的隔离注册表，确保走本地只读核验快速闭环
  const emptyCfg = path.join(dir, 'agents.json')
  writeFileSync(emptyCfg, JSON.stringify([{ id: 'MockBot', kind: 'cli', find: [], paths: [] }]), 'utf8')
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: dir,
    activeMatterRoot: wsDir,
    apiToken: 'tok-p2-secret-123456',
    agentRegistry: new AgentRegistry({ bundledConfigPath: emptyCfg, userConfigPath: emptyCfg }),
  })

  const feishu = new FeishuWsChannel({
    gateway: app.gateway,
    config: { configured: true, appId: 'cli_test', appSecret: 'sec_test', allowedOpenId: 'ou_raymond_only' },
    sdkLoader: async () => mockSdk,
  })
  app.gateway.registerChannel('feishu', feishu)
  const st = await feishu.start()
  assert.equal(st.connected, true)

  try {
    // 1. 非白名单 open_id 被立刻拒绝
    const unauth = feishu.handleMessageEvent({
      event_id: 'ev-unauth-1',
      sender: { sender_id: { open_id: 'ou_intruder' } },
      message: { message_id: 'om_bad', content: JSON.stringify({ text: '#02 @MockBot 越权测试' }) },
    })
    assert.equal(unauth.ignored, 'unauthorized_open_id')

    // 2. 白名单用户发任务：立刻 ACK，异步派单并推送受理卡 + 完成卡
    const ack1 = feishu.handleMessageEvent({
      event_id: 'ev-dispatch-1',
      sender: { sender_id: { open_id: 'ou_raymond_only' } },
      message: { message_id: 'om_user_1', content: JSON.stringify({ text: '#02 @MockBot 帮我巡检工作区' }) },
    })
    assert.equal(ack1.acked, true)

    // 等待派单与卡片回推完成
    for (let i = 0; i < 60; i += 1) {
      if (sentCards.length >= 2) break
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.ok(sentCards.some((c) => c.card.header.title.content.includes('已受理')))
    assert.ok(sentCards.some((c) => c.card.header.title.content.includes('任务完成')))
    const countAfterFirst = app.store.listSessionsSummary('02').length

    // 3. 同一 event_id 重复推送必须被幂等去重，绝不重复建会话
    feishu.handleMessageEvent({
      event_id: 'ev-dispatch-1',
      sender: { sender_id: { open_id: 'ou_raymond_only' } },
      message: { message_id: 'om_user_1', content: JSON.stringify({ text: '#02 @MockBot 帮我巡检工作区' }) },
    })
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(app.store.listSessionsSummary('02').length, countAfterFirst)

    // 4. 飞书审批卡片按钮回调解锁审批单（3s 内立即返回 toast ACK）
    const targetAp = app.store.createApproval({
      sessionId: app.store.listSessionsSummary('02')[0].id,
      workspaceId: '02',
      agent: 'MockBot',
      kind: 'approval',
      title: '飞书卡片审批测试',
      detail: '验证卡片回调解锁审批单',
    })
    const cardResp = feishu.handleCardActionEvent({
      header: { event_id: 'ev-card-approve-1' },
      operator: { open_id: 'ou_raymond_only' },
      action: { value: { action: 'approve', approvalId: targetAp.id } },
    })
    assert.equal(cardResp.toast.type, 'success')
    for (let i = 0; i < 40; i += 1) {
      if (app.store.getApproval(targetAp.id).status === 'approve') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(app.store.getApproval(targetAp.id).status, 'approve')

    // 5. 四类卡片结构校验
    assert.equal(buildFeishuCard('approval', { approvalId: 'ap-1', title: '测试' }).header.template, 'orange')
    assert.equal(buildFeishuCard('alert', { reason: '超时' }).header.template, 'red')
  } finally {
    await feishu.stop()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Mobile /m page & /api/v6/auth/session HttpOnly cookie exchange + /api/v6/channels/status', async () => {
  const dir = makeTempDir('raya-m-')
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    apiToken: 'mobile-secret-token-999999',
  })
  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    const mRes = await fetch(`${base}/m`)
    assert.equal(mRes.status, 200)
    const html = await mRes.text()
    assert.ok(html.includes('Raya · Mobile /m'))

    const badAuth = await fetch(`${base}/api/v6/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' }),
    })
    assert.equal(badAuth.status, 401)

    const okAuth = await fetch(`${base}/api/v6/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'mobile-secret-token-999999' }),
    })
    assert.equal(okAuth.status, 200)
    const setCookie = okAuth.headers.get('set-cookie') || ''
    assert.ok(setCookie.includes('raya_session=mobile-secret-token-999999'))
    assert.ok(setCookie.includes('HttpOnly'))
    assert.ok(setCookie.includes('SameSite=Strict'))

    const chRes = await fetch(`${base}/api/v6/channels/status`)
    assert.equal(chRes.status, 200)
    const chBody = await chRes.json()
    assert.equal(chBody.ok, true)
    assert.equal(chBody.mobile.path, '/m')
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
