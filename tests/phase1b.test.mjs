import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { AgentRegistry } from '../src/agent-registry.mjs'
import { createRayaServer } from '../src/server.mjs'

function makeTempDir(prefix = 'raya-p1b-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('WorkBuddy Desktop Adapter: streams SSE turn & executes native session/steer without aborting', async () => {
  const dir = makeTempDir()
  const wsDir = path.join(dir, '02-测试事项')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n', 'utf8')

  let steeredText = null
  let releasePromptRes = null
  const mockWbGateway = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}

    if (req.url === '/api/v1/acp/connect') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ connectionId: 'wb-conn-1' }))
    }

    if (req.url === '/api/v1/acp') {
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { agentCapabilities: { loadSession: true } } }))
      }
      if (body.method === 'session/load') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }))
      }
      if (body.method === 'session/steer') {
        steeredText = body.params?.contentBlocks?.[0]?.text || ''
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { steered: true, ownerRequestId: 'req-1' } }))
        if (releasePromptRes) releasePromptRes()
        return
      }
      if (body.method === 'session/prompt') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'tool_call', kind: 'read', title: 'Read BRIEF.md' } },
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WB_START_' } } },
          })}\n\n`,
        )
        await new Promise((resolve) => {
          releasePromptRes = resolve
          setTimeout(resolve, 3000)
        })
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: steeredText ? `STEERED:${steeredText}` : 'UNSTEERED' },
              },
            },
          })}\n\n`,
        )
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { stopReason: 'end_turn' } })}\n\n`)
        res.end()
        return
      }
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((r) => mockWbGateway.listen(0, '127.0.0.1', r))
  const wbPort = mockWbGateway.address().port

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: dir,
    activeMatterRoot: wsDir,
    apiToken: 'tok-p1b-1234567890',
    wbDesktopProbe: async () => ({
      available: true,
      sidecars: [{ pid: process.pid, port: wbPort, password: 'secret', pacSock: '', sid: 'wb-sid-99' }],
    }),
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    // 1. /api/v6/agents/probe reports WorkBuddy ready with nativeSteer=true
    const probeRes = await fetch(`${base}/api/v6/agents/probe`)
    const probeBody = await probeRes.json()
    const wb = probeBody.agents.find((a) => a.id === 'WorkBuddy')
    assert.equal(wb.status, 'ready')
    assert.equal(wb.mode, 'wb-desktop-sse')
    assert.equal(wb.nativeSteer, true)

    // 2. Start WorkBuddy desktop turn
    const createRes = await fetch(`${base}/api/v6/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: '02', agent: 'WorkBuddy', prompt: '先读一下背景' }),
    })
    const { session } = await createRes.json()

    // Wait until mock WorkBuddy gateway is actively streaming session/prompt
    for (let i = 0; i < 100; i += 1) {
      if (releasePromptRes && app.store.getSession(session.id).state.phase === 'running') break
      await new Promise((r) => setTimeout(r, 30))
    }

    // 3. Send native steer while turn is running!
    const steerRes = await fetch(`${base}/api/v6/sessions/${session.id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '重点看竞品对比', mode: 'steer' }),
    })
    assert.equal(steerRes.status, 200)
    const steerBody = await steerRes.json()
    assert.equal(steerBody.receipt.steerStrategy, 'native_steer')
    assert.equal(steerBody.receipt.steered, true)

    // 4. Wait for completion and verify steered text reached the same turn without aborting
    let finalSess = null
    for (let i = 0; i < 60; i += 1) {
      finalSess = app.store.getSession(session.id)
      if (finalSess.state.phase === 'idle') break
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal(finalSess.state.phase, 'idle')
    assert.equal(finalSess.externalSid, 'wb-sid-99')
    const agentMsg = finalSess.messages.find((m) => m.role === 'agent')
    assert.ok(agentMsg.content.includes('WB_START_STEERED:重点看竞品对比'))
  } finally {
    await app.close()
    await new Promise((r) => mockWbGateway.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Native agy & zcode CLI adapters parse JSON responses and persist externalSid', async () => {
  const dir = makeTempDir('raya-cli-')
  const wsDir = path.join(dir, '02-测试事项')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n', 'utf8')

  const mockAgy = path.join(dir, 'mock-agy.mjs')
  writeFileSync(
    mockAgy,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ response: 'AGY_JSON_OK', conversation_id: 'agy-conv-7' }))\n`,
    'utf8',
  )
  chmodSync(mockAgy, 0o755)

  const mockZcode = path.join(dir, 'mock-zcode.mjs')
  writeFileSync(
    mockZcode,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ response: 'ZCODE_JSON_OK', sessionId: 'zc-sid-8' }))\n`,
    'utf8',
  )
  chmodSync(mockZcode, 0o755)

  const userCfg = path.join(dir, 'agents.json')
  writeFileSync(
    userCfg,
    JSON.stringify([
      { id: 'Antigravity', kind: 'agy', find: [], paths: [mockAgy], envKey: 'NO_AGY_ENV' },
      { id: 'ZCode', kind: 'zcode', find: [], paths: [mockZcode], envKey: 'NO_ZCODE_ENV' },
    ]),
    'utf8',
  )

  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    docsRoot: dir,
    activeMatterRoot: wsDir,
    agentRegistry: new AgentRegistry({ userConfigPath: userCfg }),
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`

    for (const [agent, expectedText, expectedSid] of [
      ['Antigravity', 'AGY_JSON_OK', 'agy-conv-7'],
      ['ZCode', 'ZCODE_JSON_OK', 'zc-sid-8'],
    ]) {
      const res = await fetch(`${base}/api/v6/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: '02', agent, prompt: '你好' }),
      })
      const { session } = await res.json()
      let doneSess = null
      for (let i = 0; i < 120; i += 1) {
        doneSess = app.store.getSession(session.id)
        if (doneSess.state.phase === 'idle') break
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.equal(doneSess.state.phase, 'idle')
      assert.equal(doneSess.externalSid, expectedSid)
      const msg = doneSess.messages.find((m) => m.role === 'agent')
      assert.ok(msg.content.includes(expectedText))
    }
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
