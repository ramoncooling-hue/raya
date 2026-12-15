import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { createRayaServer } from '../src/server.mjs'

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-v6-api-'))
  const docsRoot = path.join(dir, 'docs')
  const wsDir = path.join(docsRoot, '02-raya-control-tower')
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(path.join(wsDir, '03-deliverables'), { recursive: true })
  mkdirSync(path.join(wsDir, '02-work'), { recursive: true })
  mkdirSync(path.join(wsDir, 'node_modules'), { recursive: true })
  mkdirSync(path.join(wsDir, '.git'), { recursive: true })
  writeFileSync(path.join(wsDir, 'BRIEF.md'), '# 测试工作区\n', 'utf8')
  writeFileSync(path.join(wsDir, 'WORKORDERS.md'), '# WO\n| 日期 |\n| :--- |\n', 'utf8')
  writeFileSync(path.join(wsDir, '03-deliverables', '20261213_交付物_v1.md'), '# 交付\n', 'utf8')
  writeFileSync(path.join(wsDir, '02-work', 'draft.md'), '# 草稿\n', 'utf8')
  writeFileSync(path.join(wsDir, 'node_modules', 'secret.js'), 'should hide', 'utf8')
  writeFileSync(path.join(wsDir, '.git', 'config'), 'should hide', 'utf8')
  writeFileSync(path.join(wsDir, '.DS_Store'), 'noise', 'utf8')
  writeFileSync(path.join(wsDir, 'big.txt'), 'X'.repeat(9000), 'utf8')
  writeFileSync(path.join(wsDir, 'blob.png'), Buffer.from([137, 80, 78, 71]), 'utf8')
  // 逃逸测试用：工作区之外的敏感文件
  writeFileSync(path.join(dir, 'outside-secret.txt'), 'LEAK-ME', 'utf8')
  return { dir, docsRoot, wsDir }
}

async function boot(t, extra = {}) {
  const { dir, docsRoot, wsDir } = setup()
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    apiToken: 'tok-v6-api-test-123456',
    docsRoot,
    activeMatterRoot: wsDir,
    enableWatcher: false,
    autoImportOnStart: false,
    ...extra,
  })
  const { host, port } = await app.listen()
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return `http://${host}:${port}`
}

test('v6 files: safe shallow tree, folders, deliverables, filters and root docs', async (t) => {
  const base = await boot(t)
  const res = await fetch(`${base}/api/v6/workspaces/02/files`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.workspaceId, '02')
  const names = body.tree.map((n) => n.name)
  assert.ok(names.includes('03-deliverables'))
  assert.ok(names.includes('02-work'))
  assert.ok(names.includes('BRIEF.md'))
  assert.ok(names.includes('WORKORDERS.md'))
  // 过滤项不出现
  assert.ok(!names.includes('node_modules'))
  assert.ok(!names.includes('.git'))
  assert.ok(!names.includes('.DS_Store'))
  // 最多 2 层：03-deliverables 含 children
  const deliv = body.tree.find((n) => n.name === '03-deliverables')
  assert.equal(deliv.type, 'dir')
  assert.ok(Array.isArray(deliv.children))
  assert.ok(deliv.children.some((c) => c.name === '20261213_交付物_v1.md'))
  // folders / rootDocs / deliverables
  assert.ok(body.folders.includes('03-deliverables'))
  assert.ok(body.folders.includes('02-work'))
  assert.deepEqual(body.rootDocs.map((n) => n.name).sort(), ['BRIEF.md', 'WORKORDERS.md'])
  assert.equal(body.deliverables.length, 1)
  assert.equal(body.deliverables[0].name, '20261213_交付物_v1.md')
})

test('v6 file-preview: reads text, truncates >8KB, returns binary meta, 404s missing', async (t) => {
  const base = await boot(t)
  // 文本预览
  let res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=BRIEF.md`)
  assert.equal(res.status, 200)
  let body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.binary, false)
  assert.match(body.preview, /测试工作区/)
  // 超大文件截断到 8KB
  res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=big.txt`)
  body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.binary, false)
  assert.equal(body.preview.length, 8192)
  assert.equal(body.truncated, true)
  // 二进制安全元信息
  res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=blob.png`)
  body = await res.json()
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.binary, true)
  assert.equal(body.preview, null)
  assert.equal(body.size, 4)
  // 不存在
  res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=nope.md`)
  assert.equal(res.status, 404)
})

test('v6 file-preview: blocks path traversal (403) via .. and absolute paths', async (t) => {
  const base = await boot(t)
  // 相对 .. 逃逸 → 403
  let res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=../outside-secret.txt`)
  assert.equal(res.status, 403)
  let body = await res.json()
  assert.equal(body.ok, false)
  assert.equal(body.code, 'path_escape')
  // URL 编码的 .. → URL 对象解码后仍被拦截
  res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=%2e%2e%2foutside-secret.txt`)
  assert.equal(res.status, 403)
  // 绝对路径 → 403
  res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=/etc/passwd`)
  assert.equal(res.status, 403)
  // 空 path → 403
  res = await fetch(`${base}/api/v6/workspaces/02/file-preview`)
  assert.equal(res.status, 403)
})

test('v6 file-preview: symlink escape blocked; legit nested path works', async (t) => {
  const { dir, docsRoot, wsDir } = setup()
  symlinkSync(path.join(dir, 'outside-secret.txt'), path.join(wsDir, 'escape-link.txt'))
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    apiToken: 'tok-v6-api-test-123456',
    docsRoot,
    activeMatterRoot: wsDir,
    enableWatcher: false,
    autoImportOnStart: false,
  })
  const { host, port } = await app.listen()
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://${host}:${port}`
  // 符号链接指向工作区外 → realpath 校验拦截（400 或 403）
  let res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=escape-link.txt`)
  assert.ok([400, 403].includes(res.status))
  const body = await res.json()
  assert.equal(body.ok, false)
  // 合法嵌套路径可读
  res = await fetch(`${base}/api/v6/workspaces/02/file-preview?path=03-deliverables%2F20261213_%E4%BA%A4%E4%BB%98%E7%89%A9_v1.md`)
  assert.equal(res.status, 200)
  const okBody = await res.json()
  assert.equal(okBody.ok, true)
  assert.match(okBody.preview, /交付/)
})

test('v6 agents/models: 4 seats, defaults, no network, WorkBuddy DSH-pool hint', async (t) => {
  const base = await boot(t)
  const res = await fetch(`${base}/api/v6/agents/models`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  const ids = body.seats.map((s) => s.id)
  assert.deepEqual(ids, ['Antigravity', 'DSH', 'WorkBuddy', 'Codex'])
  for (const seat of body.seats) {
    assert.ok(Array.isArray(seat.models) && seat.models.length > 0, `${seat.id} has models`)
    assert.ok(seat.defaultModel, `${seat.id} has defaultModel`)
    assert.ok(seat.source, `${seat.id} has source`)
  }
  const wb = body.seats.find((s) => s.id === 'WorkBuddy')
  assert.match(wb.poolHint, /0 端口/)
  const dsh = body.seats.find((s) => s.id === 'DSH')
  assert.ok(dsh.models.length >= 1)
})
