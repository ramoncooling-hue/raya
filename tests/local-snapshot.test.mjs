import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRayaServer } from '../src/server.mjs'

async function startTempServer(t) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'raya-local-snapshot-'))
  const dataDir = path.join(tmpRoot, 'data')
  const docsRoot = path.join(tmpRoot, 'docs')
  const wsDir = path.join(docsRoot, '02-测试工作区')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  const apiToken = 'test-local-snapshot-token-123456'
  const app = createRayaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    apiToken,
    docsRoot,
    activeMatterRoot: wsDir,
    enableWatcher: false,
    autoImportOnStart: false,
  })
  const { port } = await app.listen()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    await app.close()
    rmSync(tmpRoot, { recursive: true, force: true })
  })
  return { app, baseUrl, apiToken }
}

test('GET/POST /api/v6/local/matter-snapshot: baseline read, save v1/v2, and read previous version', async (t) => {
  const { baseUrl, apiToken } = await startTempServer(t)
  const endpoint = `${baseUrl}/api/v6/local/matter-snapshot`

  // 1. Initial baseline read before any snapshot exists
  const emptyRes = await fetch(`${endpoint}?workspaceId=02&matterId=raya`)
  assert.equal(emptyRes.status, 200)
  const emptyData = await emptyRes.json()
  assert.equal(emptyData.ok, true)
  assert.equal(emptyData.exists, false)
  assert.equal(emptyData.latestVersion, 0)
  assert.equal(emptyData.snapshot, null)

  // 2. Save v1 using same-origin valid Origin + application/json
  const saveV1Res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify({
      workspaceId: '02',
      matterId: 'raya',
      expectedVersion: 0,
      summary: '已完成第一版架构核对',
      next: '补充本机快照回归验证',
      evidence: ['[已完成] 调度可靠性', '小票 R-01 · 已交付'],
      restrictions: ['no-auto-write', 'no-remote-open'],
    }),
  })
  assert.equal(saveV1Res.status, 200)
  const saveV1 = await saveV1Res.json()
  assert.equal(saveV1.ok, true)
  assert.equal(saveV1.version, 1)
  assert.equal(saveV1.snapshot.summary, '已完成第一版架构核对')
  assert.deepEqual(saveV1.snapshot.restrictions, ['no-auto-write', 'no-remote-open'])

  // 3. Save v2 using Bearer auth (without Origin), preserving old restrictions
  const saveV2Res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiToken}`,
    },
    body: JSON.stringify({
      workspaceId: '02',
      matterId: 'raya',
      expectedVersion: 1,
      summary: '已完成第二版联调并留存证据',
      next: '进入人工复核',
      evidence: ['[已完成] 调度可靠性', '[已完成] 事项进度试用'],
      restrictions: ['no-auto-write', 'no-remote-open', 'local-only'],
    }),
  })
  assert.equal(saveV2Res.status, 200)
  const saveV2 = await saveV2Res.json()
  assert.equal(saveV2.ok, true)
  assert.equal(saveV2.version, 2)

  // 4. Read latest version
  const latestRes = await fetch(`${endpoint}?workspaceId=02&matterId=raya`)
  assert.equal(latestRes.status, 200)
  const latest = await latestRes.json()
  assert.equal(latest.exists, true)
  assert.equal(latest.latestVersion, 2)
  assert.equal(latest.snapshot.version, 2)
  assert.equal(latest.snapshot.summary, '已完成第二版联调并留存证据')

  // 5. Read previous version (v1) explicitly
  const prevRes = await fetch(`${endpoint}?workspaceId=02&matterId=raya&version=1`)
  assert.equal(prevRes.status, 200)
  const prev = await prevRes.json()
  assert.equal(prev.latestVersion, 2)
  assert.equal(prev.snapshot.version, 1)
  assert.equal(prev.snapshot.summary, '已完成第一版架构核对')

  // 6. Non-existent version returns 404
  const missingVerRes = await fetch(`${endpoint}?workspaceId=02&matterId=raya&version=99`)
  assert.equal(missingVerRes.status, 404)
  const missingVer = await missingVerRes.json()
  assert.equal(missingVer.ok, false)
  assert.equal(missingVer.code, 'SNAPSHOT_NOT_FOUND')
})

test('POST /api/v6/local/matter-snapshot: 409 conflict, restriction preservation, cross-workspace rejection, and no data leak', async (t) => {
  const { baseUrl, apiToken } = await startTempServer(t)
  const endpoint = `${baseUrl}/api/v6/local/matter-snapshot`
  const secretSummary = 'TOP-SECRET-ORIGINAL-SUMMARY-XYZ'
  const secretRestriction = 'keep-this-restriction-strictly'

  const initRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiToken}`,
    },
    body: JSON.stringify({
      workspaceId: '02',
      matterId: 'media',
      expectedVersion: 0,
      summary: secretSummary,
      next: '保持原有约束',
      evidence: ['[进行中] 工作流模板'],
      restrictions: [secretRestriction],
    }),
  })
  assert.equal(initRes.status, 200)

  // 1. Version conflict returns 409 and does NOT leak original snapshot data
  const conflictRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify({
      workspaceId: '02',
      matterId: 'media',
      expectedVersion: 0,
      summary: '盲覆盖尝试',
      next: '不应成功',
      evidence: [],
      restrictions: [secretRestriction],
    }),
  })
  assert.equal(conflictRes.status, 409)
  const conflictRaw = await conflictRes.text()
  const conflict = JSON.parse(conflictRaw)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'VERSION_CONFLICT')
  assert.equal(conflictRaw.includes(secretSummary), false)
  assert.equal(conflictRaw.includes(secretRestriction), false)

  // 2. Dropping old restriction is rejected (409) and does NOT leak old restriction
  const dropRestrictionRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify({
      workspaceId: '02',
      matterId: 'media',
      expectedVersion: 1,
      summary: '尝试去掉旧限制',
      next: '下一步',
      evidence: [],
      restrictions: [],
    }),
  })
  assert.equal(dropRestrictionRes.status, 409)
  const dropRaw = await dropRestrictionRes.text()
  const dropData = JSON.parse(dropRaw)
  assert.equal(dropData.ok, false)
  assert.equal(dropData.code, 'RESTRICTION_REMOVAL')
  assert.equal(dropRaw.includes(secretSummary), false)
  assert.equal(dropRaw.includes(secretRestriction), false)

  // 3. Cross-workspace reference in evidence is rejected (403)
  const crossWsRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify({
      workspaceId: '02',
      matterId: 'media',
      expectedVersion: 1,
      summary: '跨区引用测试',
      next: '下一步',
      evidence: ['ws:03:foreign-doc'],
      restrictions: [secretRestriction],
    }),
  })
  assert.equal(crossWsRes.status, 403)
  const crossWs = await crossWsRes.json()
  assert.equal(crossWs.ok, false)
  assert.equal(crossWs.code, 'CROSS_WORKSPACE_REFERENCE')

  // 4. Same-workspace ref followed by foreign-workspace ref in evidence (with Chinese punctuation) is rejected (403)
  const multiEvidenceRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify({
      workspaceId: '02',
      matterId: 'media',
      expectedVersion: 1,
      summary: '同区在前外区在后证据测试',
      next: '下一步',
      evidence: ['ws:02:local-ok，workspace:03:foreign-doc'],
      restrictions: [secretRestriction],
    }),
  })
  assert.equal(multiEvidenceRes.status, 403)
  const multiEvidence = await multiEvidenceRes.json()
  assert.equal(multiEvidence.ok, false)
  assert.equal(multiEvidence.code, 'CROSS_WORKSPACE_REFERENCE')

  // 5. Same-workspace ref followed by foreign-workspace ref in restrictions is also rejected (403)
  const multiRestrictionsRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify({
      workspaceId: '02',
      matterId: 'media',
      expectedVersion: 1,
      summary: '同区在前外区在后约束测试',
      next: '下一步',
      evidence: ['ws:02:local-only'],
      restrictions: [secretRestriction, 'ws:02:local-rule；ws:03:foreign-rule'],
    }),
  })
  assert.equal(multiRestrictionsRes.status, 403)
  const multiRestrictions = await multiRestrictionsRes.json()
  assert.equal(multiRestrictions.ok, false)
  assert.equal(multiRestrictions.code, 'CROSS_WORKSPACE_REFERENCE')
})

test('GET/POST /api/v6/local/matter-snapshot: security guards (workspace mount, safe IDs, content-type, origin/auth, proxy)', async (t) => {
  const { baseUrl } = await startTempServer(t)
  const endpoint = `${baseUrl}/api/v6/local/matter-snapshot`

  // 1. Unmounted workspace rejected
  const unmountedRes = await fetch(`${endpoint}?workspaceId=99&matterId=raya`)
  assert.equal(unmountedRes.status, 404)
  assert.equal((await unmountedRes.json()).code, 'WORKSPACE_NOT_MOUNTED')

  // 2. Unsafe or overly long IDs rejected
  const badIdRes = await fetch(`${endpoint}?workspaceId=02&matterId=../etc`)
  assert.equal(badIdRes.status, 400)
  assert.equal((await badIdRes.json()).code, 'INVALID_ID')

  const longId = 'a'.repeat(65)
  const longIdRes = await fetch(`${endpoint}?workspaceId=02&matterId=${longId}`)
  assert.equal(longIdRes.status, 400)
  assert.equal((await longIdRes.json()).code, 'INVALID_ID')

  // 3. Invalid version query rejected
  const badVerRes = await fetch(`${endpoint}?workspaceId=02&matterId=raya&version=0`)
  assert.equal(badVerRes.status, 400)
  assert.equal((await badVerRes.json()).code, 'INVALID_VERSION')

  // 4. Non-JSON Content-Type rejected (415)
  const badCtRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'text/plain',
      origin: baseUrl,
    },
    body: JSON.stringify({ workspaceId: '02', matterId: 'raya', expectedVersion: 0, summary: 'x', next: 'y' }),
  })
  assert.equal(badCtRes.status, 415)
  assert.equal((await badCtRes.json()).code, 'UNSUPPORTED_MEDIA_TYPE')

  // 5. Missing Origin AND unauthenticated POST rejected (403)
  const noOriginRes = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceId: '02', matterId: 'raya', expectedVersion: 0, summary: 'x', next: 'y' }),
  })
  assert.equal(noOriginRes.status, 403)
  assert.equal((await noOriginRes.json()).code, 'LOCAL_WRITE_AUTH_REQUIRED')

  // 6. Cross-origin POST rejected (403)
  const crossOriginRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://evil.example',
    },
    body: JSON.stringify({ workspaceId: '02', matterId: 'raya', expectedVersion: 0, summary: 'x', next: 'y' }),
  })
  assert.equal(crossOriginRes.status, 403)

  // 7. Forwarded / proxied request rejected (403 LOCAL_ONLY)
  const proxiedRes = await fetch(`${endpoint}?workspaceId=02&matterId=raya`, {
    headers: { 'x-forwarded-for': '203.0.113.10' },
  })
  assert.equal(proxiedRes.status, 403)
  assert.equal((await proxiedRes.json()).code, 'LOCAL_ONLY')
})
