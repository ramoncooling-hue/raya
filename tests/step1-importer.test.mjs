import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import os from 'node:os'

import { AgentRegistry } from '../src/agent-registry.mjs'
import { RayaStore } from '../src/store.mjs'
import { WorkspaceRegistry } from '../src/workspace-registry.mjs'
import { SessionImporter, scanAntigravitySessions, safeReadTailText } from '../src/session-importer.mjs'
import { resolveAgyCliTurnPlan } from '../src/adapter-runtime.mjs'

function makeTempDir(prefix = 'raya-s1-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('Step 1.1: agents.json strictly locks to 6 real seats with zero Claude Code or unmounted CLIs', () => {
  const reg = new AgentRegistry({ userConfigPath: '/nonexistent/override.json' })
  const specs = reg.loadSpecs()
  const ids = specs.map((s) => s.id)
  assert.deepEqual(ids, ['Antigravity', 'Gemini', 'WorkBuddy', 'Codex', 'DSH', 'ExternalBridge'])

  for (const forbidden of ['Claude Code', 'Qwen', 'Kimi', 'MiniMax', 'ZCode', 'OpenCode']) {
    assert.equal(ids.includes(forbidden), false, `Forbidden agent ${forbidden} must be removed`)
  }

  assert.equal(reg.resolveAgent('反重力')?.id, 'Antigravity')
  assert.equal(reg.resolveAgent('wb-dev')?.id, 'WorkBuddy')
  assert.equal(reg.resolveAgent('gemini-dev')?.id, 'Gemini')
  assert.equal(reg.resolveAgent('外部桥')?.id, 'ExternalBridge')

  const probed = reg.probeAll()
  const externalBridge = probed.find((a) => a.id === 'ExternalBridge')
  assert.equal(externalBridge.roleTag, 'bridge')
  assert.equal(externalBridge.acceptsProactiveInput, false)
})

test('Step 1.2: SessionImporter scans Antigravity/WorkBuddy/Codex/DSH read-only, maps cwd to workspaces & inbox, and supports assignWorkspace', () => {
  const dir = makeTempDir()
  try {
    const docsRoot = path.join(dir, 'docs')
    const ws02 = path.join(docsRoot, '02-raya-control-tower')
    const ws04 = path.join(docsRoot, '04-industry-research')
    mkdirSync(ws02, { recursive: true })
    mkdirSync(ws04, { recursive: true })
    writeFileSync(path.join(ws02, 'BRIEF.md'), '# 02\n', 'utf8')
    writeFileSync(path.join(ws04, 'BRIEF.md'), '# 04\n', 'utf8')

    // 1. Mock Antigravity brain transcript
    const agyRoot = path.join(dir, 'agy-brain')
    const agyLogDir = path.join(agyRoot, 'conv-agy-001', '.system_generated', 'logs')
    mkdirSync(agyLogDir, { recursive: true })
    writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      JSON.stringify({ role: 'user', cwd: ws02, content: '规划 Raya v1.1 三大愿景重构方案' }) + '\n',
      'utf8',
    )

    // 2. Mock WorkBuddy SQLite DB
    const wbDbPath = path.join(dir, 'workbuddy.db')
    const wbDb = new DatabaseSync(wbDbPath)
    wbDb.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, updated_at TEXT)')
    wbDb
      .prepare('INSERT INTO sessions (id, title, cwd, updated_at) VALUES (?, ?, ?, ?)')
      .run('wb-sid-001', '行业研究 BP 财务模型核对', ws04, '2026-12-11T08:00:00.000Z')
    wbDb.close()

    // 3. Mock Codex index + sessions dir
    const codexIndex = path.join(dir, 'codex-index.jsonl')
    const codexSessDir = path.join(dir, 'codex-sessions')
    mkdirSync(codexSessDir, { recursive: true })
    writeFileSync(
      codexIndex,
      [
        JSON.stringify({ id: 'cx-001', thread_name: '修复 adapter 续聊测试', updated_at: '2026-12-11T09:00:00.000Z' }),
        JSON.stringify({ id: 'cx-inbox', thread_name: '临时脚本调试', updated_at: '2026-12-11T07:00:00.000Z' }),
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      path.join(codexSessDir, 'cx-001.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx-001', cwd: path.join(ws02, '02-work', 'raya') } }) + '\n',
      'utf8',
    )

    // 4. Mock DSH sessions
    const dshDir = path.join(dir, 'dsh-sessions', '04-industry-research', 'dsh-s1')
    mkdirSync(dshDir, { recursive: true })
    writeFileSync(
      path.join(dshDir, 'meta.json'),
      JSON.stringify({ id: 'dsh-ext-01', title: '行业研究 Q&A 巡检', cwd: ws04 }),
      'utf8',
    )

    const store = new RayaStore(path.join(dir, 'data'))
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: ws02 })
    const importer = new SessionImporter({
      store,
      registry,
      paths: {
        antigravityBrainDir: agyRoot,
        workbuddyDbPath: wbDbPath,
        codexIndexPath: codexIndex,
        codexSessionsDir: codexSessDir,
        dshSessionsDir: path.join(dir, 'dsh-sessions'),
      },
    })

    const res1 = importer.importAll()
    assert.equal(res1.ok, true)
    assert.equal(res1.imported, 5)
    assert.equal(res1.updated, 0)

    const all = store.listSessionsSummary()
    assert.equal(all.find((s) => s.externalSid === 'conv-agy-001')?.workspaceId, '02')
    assert.equal(all.find((s) => s.externalSid === 'wb-sid-001')?.workspaceId, '04')
    assert.equal(all.find((s) => s.externalSid === 'cx-001')?.workspaceId, '02')
    assert.equal(all.find((s) => s.externalSid === 'dsh-ext-01')?.workspaceId, '04')

    const inboxSess = all.find((s) => s.externalSid === 'cx-inbox')
    assert.equal(inboxSess.workspaceId, 'inbox')
    assert.equal(inboxSess.origin, 'imported')

    // 手动归位后再次导入不覆盖已归位结果且幂等
    const assigned = store.assignSessionWorkspace(inboxSess.id, '04')
    assert.equal(assigned.workspaceId, '04')

    const res2 = importer.importAll()
    assert.equal(res2.imported, 0)
    assert.equal(res2.updated, 5)
    assert.equal(store.getSession(inboxSess.id).workspaceId, '04')

    // 确认源文件未被修改
    assert.ok(readFileSync(codexIndex, 'utf8').includes('cx-001'))
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 1.3: scanGeminiAppSessions excludes dispatched pool slots, maps pinned native convs, and respects user hide/noise filters', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raya-step1-gemini-'))
  try {
    const docsRoot = path.join(dir, 'Documents')
    const ws02 = path.join(docsRoot, '02-raya-control-tower')
    const ws03 = path.join(docsRoot, '03-indie-saas')
    const ws06 = path.join(docsRoot, '06-knowledge-garden')
    const ws07 = path.join(docsRoot, '07-collab-project')
    const ws12 = path.join(docsRoot, '12-energy-project')
    for (const p of [ws02, ws03, ws06, ws07, ws12]) mkdirSync(p, { recursive: true })

    // 1. Mock conv_pool.json (dispatched by Antigravity via gemini-app-run)
    const convPoolPath = path.join(dir, 'conv_pool.json')
    writeFileSync(
      convPoolPath,
      JSON.stringify({
        conversations: {
          'sidebar.conversation.c_pool01': {
            mount_dir: ws02,
            turns: 2,
            last_used_ts: 1797162393,
            conv_title: 'coreA·gemini_coreA_bac·#3638',
          },
        },
      }),
      'utf8',
    )

    // 2. Mock ~/.gemini/tasks/c_direct02/backup/...
    const tasksDir = path.join(dir, 'gemini-tasks')
    mkdirSync(path.join(tasksDir, 'c_direct02', 'backup', 'Users', 'tester', 'Documents', '07-collab-project'), {
      recursive: true,
    })

    // 3. Mock gemini-ax-helper sidebar dump (pinned native + dispatched slot + normal native)
    const sidebarDumpText = [
      '- AXButton | id=sidebar.conversation.c_direct02 | desc=collab project 2.0 AI 工作助理设计，已固定 | acts=AXShowMenu,AXPress',
      '- AXButton | id=sidebar.conversation.c_pin03 | desc=行业云方案业务梳理，已固定 | acts=AXShowMenu,AXPress',
      '- AXButton | id=sidebar.conversation.c_pin06 | desc=OntoThink UI 设计，已固定 | acts=AXShowMenu,AXPress',
      '- AXButton | id=sidebar.conversation.c_pin12 | desc=energy project 业务梳理，已固定 | acts=AXShowMenu,AXPress',
      '- AXButton | id=sidebar.conversation.c_pool01 | desc=“coreA·gemini_coreA_bac·#3638”，准备就绪 | acts=AXShowMenu,AXPress',
      '- AXButton | id=sidebar.conversation.c_manual03 | desc=随手问的一个问题 | acts=AXShowMenu,AXPress',
    ].join('\n')

    const store = new RayaStore(path.join(dir, 'data'))
    const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot: ws02 })
    const importer = new SessionImporter({
      store,
      registry,
      paths: {
        antigravityBrainDir: path.join(dir, 'none-agy'),
        workbuddyDbPath: path.join(dir, 'none-wb.db'),
        codexIndexPath: path.join(dir, 'none-cx.jsonl'),
        codexSessionsDir: path.join(dir, 'none-cx'),
        dshSessionsDir: path.join(dir, 'none-dsh'),
        geminiTasksDir: tasksDir,
        geminiConvPoolPath: convPoolPath,
        geminiTasksStateDir: path.join(dir, 'none-tasks-state'),
        geminiSidebarDumpText: sidebarDumpText,
        disableGeminiAxHelper: true,
      },
    })

    const res = importer.importAll()
    assert.equal(res.ok, true)
    // 5 条原生对话导入；被 conv_pool.json 记录的调度槽位 c_pool01 被过滤不伪装成原厂
    assert.equal(res.imported, 5)

    const all = store.listSessionsSummary()
    assert.equal(all.find((s) => s.externalSid === 'sidebar.conversation.c_pool01'), undefined)
    assert.equal(all.find((s) => s.externalSid === 'sidebar.conversation.c_direct02')?.workspaceId, '07')
    assert.equal(all.find((s) => s.externalSid === 'sidebar.conversation.c_direct02')?.pinned, true)
    assert.equal(all.find((s) => s.externalSid === 'sidebar.conversation.c_pin03')?.workspaceId, '03')
    assert.equal(all.find((s) => s.externalSid === 'sidebar.conversation.c_pin06')?.workspaceId, '06')
    assert.equal(all.find((s) => s.externalSid === 'sidebar.conversation.c_pin12')?.workspaceId, '12')

    // 验证右键隐藏/标为过程对话后，再次 importAll 不会复活
    const manual = all.find((s) => s.externalSid === 'sidebar.conversation.c_manual03')
    store.hideSession(manual.id, { reason: 'agent_noise', learnPattern: true })
    assert.equal(store.getSession(manual.id).hidden, true)
    assert.equal(store.getSession(manual.id).initiator, 'agent_spawned')
    const res2 = importer.importAll()
    assert.equal(res2.skipped, 1)

    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 1.5: scanAntigravitySessions reads conversation_summaries.db (native title, URL-decoded CJK cwd, noise filter, agv-desktop vs agv-cli)', () => {
  const dir = makeTempDir('raya-agv-db-')
  try {
    const agvRoot = path.join(dir, 'antigravity')
    const brainDir = path.join(agvRoot, 'brain')
    const cliBrainDir = path.join(dir, 'antigravity-cli', 'brain')
    mkdirSync(brainDir, { recursive: true })
    mkdirSync(cliBrainDir, { recursive: true })

    const dbPath = path.join(agvRoot, 'conversation_summaries.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        source TEXT,
        app_data_dir TEXT,
        nesting_depth INTEGER,
        killed INTEGER
      )
    `)

    const cjkUri = 'file:///Users/tester/Documents/02-raya-control-tower'
    const insert = db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, preview, last_modified_time, workspace_uris, source, app_data_dir, nesting_depth, killed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    // 1. 桌面端正常对话
    insert.run('desk-1111-aaaa', 'Raya 与 AGV 会话对齐方案', '预览文本', '2026-12-14 10:00:00', JSON.stringify([cjkUri]), 'CORTEX_TRAJECTORY_SOURCE_IDE', 'antigravity', 0, 0)
    // 2. CLI 端正常对话（无 title，用 /plan preview 兜底）
    insert.run('cli-2222-bbbb', '', '/plan 检查部署脚本状态', '2026-12-14 10:05:00', JSON.stringify([cjkUri]), 'CORTEX_TRAJECTORY_SOURCE_CLI', 'antigravity-cli', 0, 0)
    // 3. 子会话 nesting_depth > 0（应被过滤）
    insert.run('sub-3333-cccc', '子任务', '子任务', '2026-12-14 10:06:00', JSON.stringify([cjkUri]), 'CORTEX_TRAJECTORY_SOURCE_IDE', 'antigravity', 1, 0)
    // 4. killed = 1（应被过滤）
    insert.run('kill-4444-dddd', '已终止会话', '已终止', '2026-12-14 10:07:00', JSON.stringify([cjkUri]), 'CORTEX_TRAJECTORY_SOURCE_IDE', 'antigravity', 0, 1)
    // 5. 孤儿续聊注入 preview（应被过滤）
    insert.run('orphan-5555-eeee', '', '/plan 以下是该对话最近的历史上下文，请无缝续接并直接回答用户最新指令：', '2026-12-14 10:08:00', JSON.stringify([cjkUri]), 'CORTEX_TRAJECTORY_SOURCE_CLI', 'antigravity-cli', 0, 0)
    db.close()

    // 写入 CLI transcript 验证 cliBrainDir 路由
    const cliLogDir = path.join(cliBrainDir, 'cli-2222-bbbb', '.system_generated', 'logs')
    mkdirSync(cliLogDir, { recursive: true })
    writeFileSync(
      path.join(cliLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: '请检查部署脚本' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: '部署脚本检查完毕，一切正常。' }),
      ].join('\n'),
      'utf8',
    )

    const items = scanAntigravitySessions(brainDir, { limit: 20, summaryDbPath: dbPath, cliBrainDir })
    assert.equal(items.length, 2)

    const cliItem = items.find((x) => x.externalSid === 'cli-2222-bbbb')
    const deskItem = items.find((x) => x.externalSid === 'desk-1111-aaaa')
    assert.ok(cliItem)
    assert.ok(deskItem)
    assert.equal(deskItem.title, 'Raya 与 AGV 会话对齐方案')
    assert.equal(deskItem.nativeChannel, 'agv-desktop')
    assert.equal(deskItem.cwd, '/Users/tester/Documents/02-raya-control-tower')
    assert.equal(cliItem.title, '检查部署脚本状态')
    assert.equal(cliItem.nativeChannel, 'agv-cli')
    assert.equal(cliItem.messages.length, 2)
    assert.equal(cliItem.messages[1].content, '部署脚本检查完毕，一切正常。')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 1.6: safeReadTailText reads trailing messages from >1.1MB transcript.jsonl', () => {
  const dir = makeTempDir('raya-agv-tail-')
  try {
    const brainDir = path.join(dir, 'brain')
    const logDir = path.join(brainDir, 'big-conv-9999', '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const transcriptPath = path.join(logDir, 'transcript.jsonl')

    const lines = []
    const pad = 'x'.repeat(2000)
    // 构造超过 1.1MB 的头部历史消息
    for (let i = 0; i < 600; i += 1) {
      lines.push(JSON.stringify({ type: 'USER_INPUT', content: `历史消息 ${i} ${pad}` }))
    }
    lines.push(JSON.stringify({ type: 'USER_INPUT', content: '最新尾部指令：确认最终上线清单' }))
    lines.push(JSON.stringify({ type: 'PLANNER_RESPONSE', content: '最新尾部回复：上线清单已全部确认通过。' }))
    writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8')

    const tailRaw = safeReadTailText(transcriptPath, 1024 * 1024)
    assert.ok(tailRaw.includes('最新尾部指令：确认最终上线清单'))
    assert.ok(tailRaw.includes('最新尾部回复：上线清单已全部确认通过。'))

    const items = scanAntigravitySessions(brainDir, { limit: 10 })
    assert.equal(items.length, 1)
    const msgs = items[0].messages
    assert.ok(msgs.some((m) => m.content.includes('最新尾部回复：上线清单已全部确认通过。')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 1.7: SessionImporter.importAll + RayaStore refresh title in-place and skip derived agv-cli clone', () => {
  const dir = makeTempDir('raya-agv-dedup-')
  try {
    const agvRoot = path.join(dir, 'antigravity')
    const brainDir = path.join(agvRoot, 'brain')
    const cliBrainDir = path.join(dir, 'antigravity-cli', 'brain')
    mkdirSync(brainDir, { recursive: true })
    mkdirSync(cliBrainDir, { recursive: true })

    const dbPath = path.join(agvRoot, 'conversation_summaries.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        source TEXT,
        app_data_dir TEXT,
        nesting_depth INTEGER,
        killed INTEGER
      )
    `)
    db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, preview, last_modified_time, workspace_uris, source, app_data_dir, nesting_depth, killed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('desk-parent-001', '旧标题', '旧预览', '2026-12-14 09:00:00', '[]', 'CORTEX_TRAJECTORY_SOURCE_IDE', 'antigravity', 0, 0)
    db.close()

    const store = new RayaStore(path.join(dir, 'raya.sqlite'))
    const importer = new SessionImporter({
      store,
      paths: {
        antigravityBrainDir: brainDir,
        antigravitySummaryDbPath: dbPath,
        antigravityCliBrainDir: cliBrainDir,
        workbuddyDbPath: path.join(dir, 'none-wb.db'),
        codexIndexPath: path.join(dir, 'none-codex.jsonl'),
        codexSessionsDir: path.join(dir, 'none-codex'),
        dshSessionsDir: path.join(dir, 'none-dsh'),
      },
    })

    const r1 = importer.importAll()
    assert.equal(r1.imported, 1)
    const parent = store.listSessionsSummary().find((s) => s.externalSid === 'desk-parent-001')
    assert.ok(parent)
    assert.equal(parent.title, '旧标题')
    assert.equal(parent.nativeChannel, 'agv-desktop')

    // 模拟用户首次在 Raya 回复后绑定派生 CLI 通道 cli-child-999
    store.updateSessionState(parent.id, parent.state, {
      cliExternalSid: 'cli-child-999',
      nativeChannel: 'agv-desktop',
    })

    // 模拟 AGV DB 中父会话标题更新，且同时出现派生的 cli-child-999 记录
    const db2 = new DatabaseSync(dbPath)
    db2.prepare(`UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?`).run('AGV 原生更新后的标题', 'desk-parent-001')
    db2.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, preview, last_modified_time, workspace_uris, source, app_data_dir, nesting_depth, killed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('cli-child-999', '派生子对话', '派生子对话', '2026-12-14 10:15:00', '[]', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'antigravity-cli', 0, 0)
    db2.close()

    const r2 = importer.importAll()
    assert.equal(r2.imported, 0)
    assert.equal(r2.updated, 1)
    assert.equal(r2.skipped, 1)

    const all = store.listSessionsSummary()
    assert.equal(all.length, 1)
    assert.equal(all[0].title, 'AGV 原生更新后的标题')
    assert.equal(all[0].cliExternalSid, 'cli-child-999')

    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 1.8: resolveAgyCliTurnPlan handles desktop turn 1, desktop turn 2 (bound), and agv-cli turn 1', () => {
  // 1. 桌面端导入会话第 1 轮（未绑定 cliExternalSid）
  const plan1 = resolveAgyCliTurnPlan({
    session: {
      origin: 'imported',
      nativeChannel: 'agv-desktop',
      externalSid: '6ce82665-aaaa-bbbb-cccc-111122223333',
      cliExternalSid: null,
      title: '架构评审讨论',
      messages: [
        { role: 'user', who: 'Owner', content: '先看数据库迁移脚本' },
        { role: 'agent', who: 'Antigravity', content: '正在执行中，下方思维链与工具轨迹实时更新...' },
        { role: 'agent', who: 'Antigravity', content: '迁移脚本已检查，无破坏性变更。' },
      ],
    },
    prompt: '请输出上线步骤',
  })
  assert.equal(plan1.isDesktopImported, true)
  assert.equal(plan1.canResumeCli, false)
  assert.equal(plan1.resumeCliSid, null)
  assert.ok(plan1.effectivePrompt.startsWith('[续接 AGV 对话「架构评审讨论」(6ce82665)]'))
  assert.ok(plan1.effectivePrompt.includes('迁移脚本已检查，无破坏性变更。'))
  assert.equal(plan1.effectivePrompt.includes('正在执行中，下方思维链与工具轨迹实时更新'), false)

  // 2. 桌面端导入会话第 2 轮（已绑定 cliExternalSid，防裂变原生续聊）
  const plan2 = resolveAgyCliTurnPlan({
    session: {
      origin: 'imported',
      nativeChannel: 'agv-desktop',
      externalSid: '6ce82665-aaaa-bbbb-cccc-111122223333',
      cliExternalSid: '99ff0011-dddd-eeee-ffff-444455556666',
      title: '架构评审讨论',
      messages: [{ role: 'user', who: 'Owner', content: '上一轮消息' }],
    },
    prompt: '补充回滚方案',
  })
  assert.equal(plan2.isDesktopImported, true)
  assert.equal(plan2.canResumeCli, true)
  assert.equal(plan2.resumeCliSid, '99ff0011-dddd-eeee-ffff-444455556666')
  assert.equal(plan2.effectivePrompt, '补充回滚方案')

  // 3. agv-cli 导入会话第 1 轮（直接用 externalSid 原生续聊）
  const plan3 = resolveAgyCliTurnPlan({
    session: {
      origin: 'imported',
      nativeChannel: 'agv-cli',
      externalSid: '77aa88bb-1234-5678-90ab-cdef12345678',
      cliExternalSid: null,
      title: 'CLI 直接对话',
    },
    prompt: '继续执行测试',
  })
  assert.equal(plan3.isDesktopImported, false)
  assert.equal(plan3.canResumeCli, true)
  assert.equal(plan3.resumeCliSid, '77aa88bb-1234-5678-90ab-cdef12345678')
  assert.equal(plan3.effectivePrompt, '继续执行测试')
})
