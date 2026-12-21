import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { AgentRegistry, parseEnvFile } from '../src/agent-registry.mjs'
import { takeDirectorySnapshot, diffSnapshots } from '../src/fs-guard.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeTempDir(prefix = 'raya-p1a-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('AgentRegistry: loads bundled agents.json, merges user override, parses envFile, tracks cooldown', () => {
  const dir = makeTempDir()
  try {
    const envFile = path.join(dir, 'custom.env')
    writeFileSync(envFile, '# comment\nexport CUSTOM_API_KEY="demo-placeholder"\nMODEL_NAME=demo\n', { mode: 0o600 })
    const parsed = parseEnvFile(envFile)
    assert.equal(parsed.env.CUSTOM_API_KEY, 'demo-placeholder')
    assert.equal(parsed.env.MODEL_NAME, 'demo')

    const userCfg = path.join(dir, 'agents.json')
    writeFileSync(
      userCfg,
      JSON.stringify([{ id: 'CustomACP', kind: 'acp', find: ['node'], args: ['-v'], envFile }]),
      'utf8',
    )

    const reg = new AgentRegistry({ userConfigPath: userCfg, cooldownMs: 5000 })
    const specs = reg.loadSpecs()
    assert.ok(specs.some((s) => s.id === 'DSH'))
    assert.ok(specs.some((s) => s.id === 'CustomACP' && s.envFile === envFile))

    reg.recordFailure('DSH', 'auth expired')
    const cd = reg.getCooldown('DSH')
    assert.equal(cd.active, true)
    assert.equal(cd.reason, 'auth expired')
    reg.clearCooldown('DSH')
    assert.equal(reg.getCooldown('DSH'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs-guard: takeDirectorySnapshot & diffSnapshots detects created and modified files', () => {
  const dir = makeTempDir()
  try {
    writeFileSync(path.join(dir, 'a.txt'), 'hello', 'utf8')
    const snap1 = takeDirectorySnapshot(dir)
    writeFileSync(path.join(dir, 'b.txt'), 'new file', 'utf8')
    const snap2 = takeDirectorySnapshot(dir)
    const touched = diffSnapshots(snap1, snap2)
    assert.deepEqual(touched, ['b.txt'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('L1 Interactive ACP Permission Gate: suspends real ACP tool call until user approves via HTTP API', async () => {
  const dir = makeTempDir('raya-acp-')
  const dataDir = path.join(dir, 'data')
  const wsDir = path.join(dir, '02-测试事项')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n', 'utf8')

  // 创建一个真实可执行的 Mock ACP stdio 进程（实现 initialize / session/new / session/prompt + session/request_permission）
  const mockAcp = path.join(dir, 'mock-acp.mjs')
  writeFileSync(
    mockAcp,
    `#!/usr/bin/env node
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
let promptReqId = null
let permReqId = 9001

const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n')

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { agentCapabilities: { loadSession: false } } })
  }
  if (msg.method === 'session/new') {
    return send({ id: msg.id, result: { sessionId: 'acp-sid-42' } })
  }
  if (msg.method === 'session/prompt') {
    promptReqId = msg.id
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', kind: 'write', title: 'Write secret.txt' } } })
    send({
      id: permReqId,
      method: 'session/request_permission',
      params: {
        toolCall: { kind: 'write', title: 'Write secret.txt' },
        options: [
          { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'opt-reject', kind: 'reject_once', name: 'Reject once' },
        ],
      },
    })
    return
  }
  if (msg.id === permReqId && msg.result) {
    const outcome = msg.result.outcome || {}
    const granted = outcome.outcome === 'selected' && outcome.optionId === 'opt-allow'
    send({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: granted ? 'PERMISSION_GRANTED_AND_DONE' : 'PERMISSION_DENIED_CLEANLY' },
        },
      },
    })
    send({ id: promptReqId, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8',
  )
  chmodSync(mockAcp, 0o755)

  const userCfg = path.join(dir, 'agents.json')
  writeFileSync(
    userCfg,
    JSON.stringify([
      {
        id: 'MockACP',
        kind: 'acp',
        find: [],
        paths: [mockAcp],
        args: [],
        acceptsProactiveInput: true,
        nativeSteer: false,
        interactivePermission: true,
      },
    ]),
    'utf8',
  )

  const agentRegistry = new AgentRegistry({ userConfigPath: userCfg })
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    docsRoot: dir,
    activeMatterRoot: wsDir,
    apiToken: 'tok-p1a-1234567890',
    agentRegistry,
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1. 验证 /api/v6/agents/probe 能探测到 MockACP
    const probeRes = await fetch(`${base}/api/v6/agents/probe`)
    assert.equal(probeRes.status, 200)
    const probeBody = await probeRes.json()
    const mockInfo = probeBody.agents.find((a) => a.id === 'MockACP')
    assert.equal(mockInfo.status, 'ready')
    assert.equal(mockInfo.interactivePermission, true)

    // 2. 发起只读会话并派单，触发 MockACP 的 write 权限拦截并挂起
    const createRes = await fetch(`${base}/api/v6/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: '02',
        agent: 'MockACP',
        accessMode: 'read',
        prompt: '请尝试写文件触发真挂起拦截',
      }),
    })
    assert.equal(createRes.status, 200)
    const { session } = await createRes.json()

    // 3. 等待 ACP 触发审批单挂起
    let approval = null
    for (let i = 0; i < 100; i += 1) {
      const list = app.store.listPendingApprovals('02')
      approval = list.find((a) => a.session_id === session.id)
      if (approval) break
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(
      approval,
      `Expected ACP session/request_permission to create a pending approval; got session=${JSON.stringify(app.store.getSession(session.id))}`,
    )

    // 确认此时会话正处于 running + requiresAction 挂起态（尚未完成）
    const mid = app.store.getSession(session.id)
    assert.equal(mid.state.phase, 'running')
    assert.equal(mid.state.requiresAction.approval, 1)

    // 4. 调用审批接口放行，验证 resumedLiveTurn=true 且 ACP 恢复执行并输出 PERMISSION_GRANTED_AND_DONE
    const decideRes = await fetch(`${base}/api/v6/approvals/${approval.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', reason: '单测放行验证' }),
    })
    assert.equal(decideRes.status, 200)
    const decideBody = await decideRes.json()
    assert.equal(decideBody.resumedLiveTurn, true)

    // 5. 等待回合完成
    let finalSess = null
    for (let i = 0; i < 40; i += 1) {
      finalSess = app.store.getSession(session.id)
      if (finalSess.state.phase === 'idle') break
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(finalSess.state.phase, 'idle')
    assert.equal(finalSess.externalSid, 'acp-sid-42')
    const agentMsg = finalSess.messages.find((m) => m.role === 'agent')
    assert.ok(agentMsg.content.includes('PERMISSION_GRANTED_AND_DONE'))
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
