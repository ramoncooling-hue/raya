import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildProjectHeatmap } from '../src/project-heatmap.mjs'

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raya-heatmap-'))
  const ws02 = path.join(root, '02-Alpha Workspace')
  const ws03 = path.join(root, '03-Product Workspace')

  const alpha = path.join(ws02, '产品板块', 'Alpha Portal')
  const beta = path.join(ws02, '产品板块', 'Beta Studio')
  const ignoredDot = path.join(ws02, '产品板块', '.hidden')
  const ignoredArchive = path.join(ws02, '产品板块', '99-archive')
  const delta = path.join(ws03, '业务板块', 'Delta Ops')
  const gamma = path.join(ws03, '业务板块', 'Gamma Analytics')

  for (const dir of [ws02, ws03, alpha, beta, ignoredDot, ignoredArchive, delta, gamma]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  fs.writeFileSync(
    path.join(alpha, 'BRIEF.md'),
    '# Alpha Portal\n面向合成演示团队的门户与工作流产品。\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(alpha, 'WORKORDERS.md'),
    [
      '# WORKORDERS',
      '- [ ] 完成首期公开接口联调',
      '- [ ] 补充接入文档模板',
      '',
      '| 日期 | 执行方 | 状态 | 事项 | 产出 |',
      '| --- | --- | --- | --- | --- |',
      '| 2026-12-20 | Claude | 已完成 | 完成首屏卡片交互重构 | `docs/card-ui.md` |',
      '| 2026-12-20 | Codex | 已完成 | 修复数据加载竞态 | `src/data.js` |',
      '| 2026-12-18 | Gemini | 已完成 | 整理内容目录结构 | `docs/catalog.md` |',
    ].join('\n'),
    'utf8',
  )

  fs.writeFileSync(
    path.join(delta, 'BRIEF.md'),
    '# Delta Ops\nDelta Ops 运维看板与日常巡检项目。\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(delta, 'WORKORDERS.md'),
    [
      '# WORKORDERS',
      '- [ ] 确认二期告警看板方案',
      '',
      '| 日期 | 执行方 | 状态 | 事项 | 产出 |',
      '| --- | --- | --- | --- | --- |',
      '| 2026-12-19 | Claude | 已完成 | 交付一期指标分析报告 | `reports/metrics.md` |',
      '| 2026-12-01 | Codex | 已完成 | 早期历史调研基线 | `reports/baseline.md` |',
    ].join('\n'),
    'utf8',
  )

  const workspaces = [
    { id: 'ws-02', name: '02-Alpha Workspace', path: ws02 },
    { id: 'ws-03', name: '03-Product Workspace', path: ws03 },
  ]

  return { root, workspaces, alpha, beta, delta, gamma }
}

test('project-heatmap 1: dynamically discovers subprojects and skips hidden/archive dirs', () => {
  const { root, workspaces } = makeFixture()
  try {
    const res = buildProjectHeatmap({
      workspaces,
      runs: [],
      days: 15,
      offsetDays: 0,
      now: new Date(2026, 11, 20, 12, 0, 0),
    })

    assert.equal(res.ok, true)
    const names = res.projects.map((p) => p.name)
    assert.ok(names.includes('Alpha Portal'))
    assert.ok(names.includes('Beta Studio'))
    assert.ok(names.includes('Delta Ops'))
    assert.ok(names.includes('Gamma Analytics'))
    assert.ok(!names.includes('.hidden'))
    assert.ok(!names.includes('99-archive'))
    // 03 root has no direct WORKORDERS.md records so it should not appear
    assert.ok(!names.includes('03-Product Workspace'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('project-heatmap 2: parses WORKORDERS table + openLoops and attributes/deduplicates Raya runs', () => {
  const { root, workspaces } = makeFixture()
  try {
    const runs = [
      // Duplicate of 2026-12-19 WORKORDERS record for Delta Ops -> should dedup
      {
        id: 'run-dup-1',
        workspaceId: 'ws-03',
        title: '【03 Delta Ops】交付一期指标分析报告',
        status: 'completed',
        agent: 'Claude',
        updatedAt: new Date(2026, 11, 19, 15, 0, 0).toISOString(),
      },
      // Distinct run attributed via 【03 delta ops】 (lowercase prefix normalization)
      {
        id: 'run-delta-2',
        workspaceId: 'ws-03',
        title: '【03 delta ops】补充巡检告警文案',
        status: 'completed',
        agent: 'Gemini',
        updatedAt: new Date(2026, 11, 20, 10, 30, 0).toISOString(),
      },
    ]

    const res = buildProjectHeatmap({
      workspaces,
      runs,
      days: 15,
      offsetDays: 0,
      now: new Date(2026, 11, 20, 18, 0, 0),
    })

    const alpha = res.projects.find((p) => p.name === 'Alpha Portal')
    assert.ok(alpha)
    assert.equal(alpha.briefSummary, '面向合成演示团队的门户与工作流产品。')
    assert.deepEqual(alpha.openLoops, ['完成首期公开接口联调', '补充接入文档模板'])
    assert.equal(alpha.total15d, 3)
    assert.equal(alpha.activeDays15d, 2)
    assert.equal(alpha.lastActiveDate, '2026-12-20')
    assert.equal(alpha.idleDays, 0)

    const delta = res.projects.find((p) => p.name === 'Delta Ops')
    assert.ok(delta)
    // 2026-12-19 (deduped to 1) + 2026-12-20 (1 from run); 2026-12-01 is outside 15d window
    assert.equal(delta.total15d, 2)
    assert.equal(delta.lastActiveDate, '2026-12-20')
    assert.equal(delta.idleDays, 0)
    const dec19 = delta.cells.find((c) => c.date === '2026-12-19')
    assert.equal(dec19.count, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('project-heatmap 3: sorts by heatScore desc and computes idleDays for zero-activity projects', () => {
  const { root, workspaces } = makeFixture()
  try {
    const res = buildProjectHeatmap({
      workspaces,
      runs: [],
      days: 15,
      offsetDays: 0,
      now: new Date(2026, 11, 20, 12, 0, 0),
    })

    // Alpha Portal (3 events incl. 2 today) > Delta Ops (1 event yesterday) > zero-activity projects
    assert.equal(res.projects[0].name, 'Alpha Portal')
    assert.equal(res.projects[1].name, 'Delta Ops')
    assert.ok(res.projects[0].heatScore > res.projects[1].heatScore)

    const beta = res.projects.find((p) => p.name === 'Beta Studio')
    assert.equal(beta.total15d, 0)
    assert.equal(beta.heatScore, 0)
    assert.equal(beta.lastActiveDate, null)
    assert.equal(beta.idleDays, null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('project-heatmap 4: shifts window correctly when offsetDays is 15', () => {
  const { root, workspaces } = makeFixture()
  try {
    const res = buildProjectHeatmap({
      workspaces,
      runs: [],
      days: 15,
      offsetDays: 15,
      now: new Date(2026, 11, 20, 12, 0, 0),
    })

    // End date = 2026-12-20 - 15d = 2026-12-05; start date = 2026-11-21
    assert.equal(res.window.offsetDays, 15)
    assert.equal(res.window.endDate, '2026-12-05')
    assert.equal(res.window.startDate, '2026-11-21')
    assert.equal(res.window.dates.length, 15)
    assert.equal(res.window.dates.some((d) => d.isToday), false)

    // Delta Ops has a 2026-12-01 record which falls inside this shifted window
    const delta = res.projects.find((p) => p.name === 'Delta Ops')
    assert.equal(delta.total15d, 1)
    const dec01 = delta.cells.find((c) => c.date === '2026-12-01')
    assert.equal(dec01.count, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
